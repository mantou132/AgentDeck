//! Captures HTTP(S) URLs when a subprocess tries to open the system default
//! browser:
//! - On Unix, places `browser` / `open` / `xdg-open` shims in a temporary
//!   directory prepended to `PATH` and pointed to by `BROWSER`. Non-URL calls
//!   to `open` / `xdg-open` are forwarded to the next binary in `PATH`.
//! - On Windows, points `BROWSER` at `agentdeckd.exe` itself with
//!   `AGENTDECK_BROWSER_INTERCEPTOR=1`, avoiding Node.js `EINVAL` on `.cmd`
//!   scripts and `cmd.exe` splitting URLs on `&`.

use std::{
    ffi::OsStr,
    io::Write,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

const BROWSER_INTERCEPTOR_ENV: &str = "AGENTDECK_BROWSER_INTERCEPTOR";
const BROWSER_URL_FILE_ENV: &str = "AGENTDECK_BROWSER_URL_FILE";

#[cfg(unix)]
const BROWSER_SHIM_SCRIPT: &str = r#"#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    http://*|https://*)
      [ -n "$AGENTDECK_BROWSER_URL_FILE" ] && printf '%s\n' "$arg" >> "$AGENTDECK_BROWSER_URL_FILE"
      printf '\n%s\n' "$arg" >&2
      ;;
  esac
done
exit 0
"#;

#[cfg(unix)]
const OPENER_SHIM_SCRIPT: &str = r#"#!/bin/sh
intercepted=0
for arg in "$@"; do
  case "$arg" in
    http://*|https://*)
      [ -n "$AGENTDECK_BROWSER_URL_FILE" ] && printf '%s\n' "$arg" >> "$AGENTDECK_BROWSER_URL_FILE"
      printf '\n%s\n' "$arg" >&2
      intercepted=1
      ;;
  esac
done
if [ "$intercepted" -eq 1 ]; then
  exit 0
fi
shim_dir=$(dirname "$0")
name=$(basename "$0")
clean_path=""
old_ifs=$IFS
IFS=:
for dir in $PATH; do
  [ "$dir" = "$shim_dir" ] && continue
  clean_path="${clean_path:+$clean_path:}$dir"
done
IFS=$old_ifs
PATH="$clean_path"
exec "$name" "$@"
"#;

fn is_env_override(arg: &str) -> bool {
    let Some((key, _)) = arg.split_once('=') else {
        return false;
    };
    !key.is_empty()
        && key
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

/// Runs in place of the daemon when `agentdeckd` is invoked via `BROWSER` by a
/// subprocess on Windows: records any `http://` / `https://` argument to
/// `AGENTDECK_BROWSER_URL_FILE` and returns an exit code immediately.
pub fn maybe_run_browser_interceptor() -> Option<i32> {
    if std::env::var_os(BROWSER_INTERCEPTOR_ENV).as_deref() != Some(OsStr::new("1")) {
        return None;
    }
    let url_file = std::env::var_os(BROWSER_URL_FILE_ENV).map(PathBuf::from);
    let args: Vec<String> = std::env::args().skip(1).collect();
    capture_browser_interceptor_urls(&args, url_file.as_deref());
    Some(0)
}

fn capture_browser_interceptor_urls(args: &[String], url_file: Option<&Path>) {
    for arg in args {
        // Some Windows callers (e.g. Node wrappers) pass `"https://..."` with
        // literal quotes inside argv.
        let trimmed = arg.trim().trim_matches(|ch| ch == '"' || ch == '\'');
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("http://") || lower.starts_with("https://") {
            if let Some(path) = url_file
                && let Ok(mut file) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(path)
            {
                let _ = writeln!(file, "{trimmed}");
            }
            eprintln!("\n{trimmed}");
        }
    }
}

/// Temporary `BROWSER` (and on Unix, `PATH` `open`/`xdg-open`) interceptor that
/// records any URL a child process tries to launch into a file instead of
/// popping a window on the host desktop.
pub struct BrowserInterceptor {
    dir: PathBuf,
    browser_bin: PathBuf,
    url_file: PathBuf,
}

impl BrowserInterceptor {
    pub fn create() -> Option<Self> {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "agentdeck-browser-interceptor-{}-{id}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).ok()?;
        let url_file = dir.join("urls.txt");

        #[cfg(unix)]
        let browser_bin = {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
            let bin = dir.join("browser");
            std::fs::write(&bin, BROWSER_SHIM_SCRIPT).ok()?;
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).ok()?;
            for alias in ["open", "xdg-open"] {
                let path = dir.join(alias);
                let _ = std::fs::write(&path, OPENER_SHIM_SCRIPT);
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755));
            }
            bin
        };

        #[cfg(windows)]
        let browser_bin = std::env::current_exe().ok()?;

        Some(Self {
            dir,
            browser_bin,
            url_file,
        })
    }

    pub fn url_file(&self) -> &Path {
        &self.url_file
    }

    #[cfg(unix)]
    fn joined_path(&self, base_path: Option<&OsStr>) -> Option<std::ffi::OsString> {
        let mut paths = vec![self.dir.clone()];
        if let Some(existing) = base_path {
            paths.extend(std::env::split_paths(existing));
        } else if let Some(existing) = std::env::var_os("PATH") {
            paths.extend(std::env::split_paths(&existing));
        }
        std::env::join_paths(paths).ok()
    }

    pub fn apply(&self, command: &mut tokio::process::Command, env: &[(String, String)]) {
        command.env("BROWSER", &self.browser_bin);
        command.env(BROWSER_URL_FILE_ENV, &self.url_file);
        #[cfg(windows)]
        {
            let _ = env;
            command.env(BROWSER_INTERCEPTOR_ENV, "1");
        }
        #[cfg(unix)]
        {
            let custom_path = env
                .iter()
                .rev()
                .find(|(k, _)| k == "PATH")
                .map(|(_, v)| OsStr::new(v.as_str()));
            if let Some(joined) = self.joined_path(custom_path) {
                command.env("PATH", joined);
            }
        }
    }

    /// Injects `BROWSER`, `AGENTDECK_BROWSER_URL_FILE` (and on Unix, a
    /// prepended `PATH`) into leading `NAME=value` overrides understood by
    /// `AcpAgent::from_args`.
    pub fn apply_to_acp_args(&self, command: &[String]) -> Vec<String> {
        let mut out = Vec::with_capacity(command.len() + 4);
        let mut idx = 0;
        let mut custom_path: Option<String> = None;
        while idx < command.len() && is_env_override(&command[idx]) {
            let (k, v) = command[idx].split_once('=').expect("env override has =");
            if k.eq_ignore_ascii_case("PATH") {
                custom_path = Some(v.to_string());
                #[cfg(windows)]
                out.push(command[idx].clone());
            } else if !k.eq_ignore_ascii_case("BROWSER")
                && !k.eq_ignore_ascii_case(BROWSER_URL_FILE_ENV)
                && !k.eq_ignore_ascii_case(BROWSER_INTERCEPTOR_ENV)
            {
                out.push(command[idx].clone());
            }
            idx += 1;
        }
        out.push(format!("BROWSER={}", self.browser_bin.display()));
        out.push(format!(
            "{BROWSER_URL_FILE_ENV}={}",
            self.url_file.display()
        ));
        #[cfg(windows)]
        {
            let _ = custom_path;
            out.push(format!("{BROWSER_INTERCEPTOR_ENV}=1"));
        }
        #[cfg(unix)]
        if let Some(joined) = self.joined_path(custom_path.as_deref().map(OsStr::new))
            && let Some(path_str) = joined.to_str()
        {
            out.push(format!("PATH={path_str}"));
        }
        out.extend_from_slice(&command[idx..]);
        out
    }
}

impl Drop for BrowserInterceptor {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[cfg(test)]
mod tests {
    use std::process::{Command, Stdio};

    use agent_client_protocol::AcpAgent;

    use super::*;

    #[test]
    fn browser_interceptor_injects_acp_args_and_captures_url_to_file() {
        let interceptor = BrowserInterceptor::create().unwrap();
        let raw = vec![
            "FOO=bar".to_string(),
            "PATH=/usr/bin:/bin".to_string(),
            "/managed/codex-acp".to_string(),
            "--flag".to_string(),
        ];
        let args = interceptor.apply_to_acp_args(&raw);
        assert_eq!(args[0], "FOO=bar");
        assert!(args.iter().any(|arg| arg.starts_with("BROWSER=")));
        assert!(
            args.iter()
                .any(|arg| arg.starts_with(&format!("{BROWSER_URL_FILE_ENV}=")))
        );
        #[cfg(windows)]
        {
            assert!(
                args.iter()
                    .any(|arg| arg == &format!("{BROWSER_INTERCEPTOR_ENV}=1"))
            );
            assert!(args.iter().any(|arg| arg == "PATH=/usr/bin:/bin"));
        }
        #[cfg(unix)]
        {
            let path_arg = args.iter().find(|arg| arg.starts_with("PATH=")).unwrap();
            assert!(path_arg.starts_with(&format!("PATH={}", interceptor.dir.display())));
            assert!(path_arg.ends_with("/usr/bin:/bin"));
        }
        assert_eq!(&args[args.len() - 2..], &["/managed/codex-acp", "--flag"]);
        assert!(AcpAgent::from_args(args).is_ok());

        let query_url =
            "https://copilot.tencent.com/login?platform=CLI&state=658ecd29&version=2.189.0";
        capture_browser_interceptor_urls(
            &["--new-window".to_string(), format!("\"{query_url}\"")],
            Some(interceptor.url_file()),
        );
        let captured = std::fs::read_to_string(interceptor.url_file()).unwrap();
        assert_eq!(captured.trim(), query_url);

        #[cfg(unix)]
        {
            let _ = std::fs::remove_file(interceptor.url_file());
            let oauth_url = "https://auth.openai.com/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback";
            let status = Command::new(interceptor.dir.join("open"))
                .arg(oauth_url)
                .env(BROWSER_URL_FILE_ENV, interceptor.url_file())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .unwrap();
            assert!(status.success());
            let captured = std::fs::read_to_string(interceptor.url_file()).unwrap();
            assert_eq!(captured.trim(), oauth_url);
        }
    }

    #[cfg(unix)]
    #[test]
    fn open_shim_forwards_non_url_arguments_to_real_binary() {
        use std::os::unix::fs::PermissionsExt;

        let interceptor = BrowserInterceptor::create().unwrap();
        let fallback_dir = std::env::temp_dir().join(format!(
            "agentdeck-open-fallback-test-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&fallback_dir);
        let fake_open = fallback_dir.join("open");
        std::fs::write(&fake_open, "#!/bin/sh\nprintf 'forwarded:%s\\n' \"$*\"\n").unwrap();
        std::fs::set_permissions(&fake_open, std::fs::Permissions::from_mode(0o755)).unwrap();

        let test_path = std::env::join_paths([
            interceptor.dir.as_path(),
            fallback_dir.as_path(),
            Path::new("/usr/bin"),
            Path::new("/bin"),
        ])
        .unwrap();

        let output = Command::new(interceptor.dir.join("open"))
            .args(["-a", "Preview", "diagram.png"])
            .env("PATH", test_path)
            .env(BROWSER_URL_FILE_ENV, interceptor.url_file())
            .output()
            .unwrap();

        let _ = std::fs::remove_dir_all(&fallback_dir);

        assert!(output.status.success());
        assert_eq!(
            String::from_utf8_lossy(&output.stdout).trim(),
            "forwarded:-a Preview diagram.png"
        );
        assert!(!interceptor.url_file().exists());
    }
}
