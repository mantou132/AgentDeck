use std::{
    fs::{self, File},
    io::{ErrorKind, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

use super::{CheckResult, CheckStatus, redact::Redactor};
use crate::app_data::AppPaths;

const LOG_TAIL_BYTES: u64 = 64 * 1024;
const MAX_LOG_ISSUES: usize = 8;

pub(super) fn check_logs(paths: &AppPaths, redactor: &Redactor) -> CheckResult {
    let logs_dir = paths.logs_dir();
    let entries = match fs::read_dir(&logs_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return CheckResult {
                id: "logs",
                label: "Logs",
                status: CheckStatus::Warn,
                summary: "no log files found yet".into(),
                details: vec![format!("dir: {}", redactor.path(&logs_dir))],
            };
        }
        Err(error) => {
            return CheckResult {
                id: "logs",
                label: "Logs",
                status: CheckStatus::Warn,
                summary: "cannot read logs directory".into(),
                details: vec![
                    format!("dir: {}", redactor.path(&logs_dir)),
                    format!("error: {}", redactor.text(&error.to_string())),
                ],
            };
        }
    };

    let mut log_files: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file()
                && path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with("agentdeckd.") && name.ends_with(".log"))
        })
        .collect();
    // Daily log filenames sort chronologically (`agentdeckd.YYYY-MM-DD.log`).
    log_files.sort();

    let Some(latest) = log_files.pop() else {
        return CheckResult {
            id: "logs",
            label: "Logs",
            status: CheckStatus::Warn,
            summary: "no log files found yet".into(),
            details: vec![format!("dir: {}", redactor.path(&logs_dir))],
        };
    };

    let tail = match read_file_tail(&latest, LOG_TAIL_BYTES) {
        Ok(tail) => tail,
        Err(error) => {
            return CheckResult {
                id: "logs",
                label: "Logs",
                status: CheckStatus::Warn,
                summary: "failed to read latest log file".into(),
                details: vec![
                    format!("file: {}", redactor.path(&latest)),
                    format!("error: {}", redactor.text(&error.to_string())),
                ],
            };
        }
    };

    let stats = extract_recent_log_issues(&tail, MAX_LOG_ISSUES, redactor);
    let mut details = vec![format!("latest: {}", redactor.path(&latest))];
    details.extend(stats.lines);

    let (status, summary) = if stats.error_count > 0 {
        (
            CheckStatus::Warn,
            format!(
                "{} recent error{}, {} warning{} in latest log",
                stats.error_count,
                if stats.error_count == 1 { "" } else { "s" },
                stats.warn_count,
                if stats.warn_count == 1 { "" } else { "s" }
            ),
        )
    } else if stats.warn_count > 0 {
        (
            CheckStatus::Ok,
            format!(
                "no recent errors ({} warning{} in latest log)",
                stats.warn_count,
                if stats.warn_count == 1 { "" } else { "s" }
            ),
        )
    } else {
        (CheckStatus::Ok, "no recent errors in latest log".into())
    };

    CheckResult {
        id: "logs",
        label: "Logs",
        status,
        summary,
        details,
    }
}

pub(super) fn read_file_tail(path: &Path, max_bytes: u64) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let len = file.metadata()?.len();
    let truncated = len > max_bytes;
    if truncated {
        file.seek(SeekFrom::End(-(max_bytes as i64)))?;
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    let text = String::from_utf8_lossy(&bytes);
    if truncated {
        if let Some((_, rest)) = text.split_once('\n') {
            return Ok(rest.to_owned());
        }
    }
    Ok(text.into_owned())
}

pub(super) struct LogIssues {
    pub(super) error_count: usize,
    pub(super) warn_count: usize,
    pub(super) lines: Vec<String>,
}

pub(super) fn extract_recent_log_issues(
    text: &str,
    max_lines: usize,
    redactor: &Redactor,
) -> LogIssues {
    let mut errors = Vec::new();
    let mut warns = Vec::new();

    for raw in text.lines() {
        let line = raw.trim();
        if line.contains(" ERROR ") {
            errors.push(redactor.text(line));
        } else if line.contains(" WARN ") {
            warns.push(redactor.text(line));
        }
    }

    let error_count = errors.len();
    let warn_count = warns.len();
    let lines = if !errors.is_empty() {
        let start = errors.len().saturating_sub(max_lines);
        errors[start..].to_vec()
    } else {
        let start = warns.len().saturating_sub(max_lines);
        warns[start..].to_vec()
    };

    LogIssues {
        error_count,
        warn_count,
        lines,
    }
}
