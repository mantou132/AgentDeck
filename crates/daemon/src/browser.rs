use std::{
    env,
    fs::{self, File},
    io::{self, Cursor, Read, Write},
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

use anyhow::{Context, Result, bail};

use crate::{
    acp_agent,
    app_data::{self, AppPaths},
    screen_capture, ui,
};

const RELEASE_LATEST_URL: &str = "https://github.com/mantou132/browser4agent/releases/latest";
const RELEASE_DOWNLOAD_BASE_URL: &str =
    "https://github.com/mantou132/browser4agent/releases/download";
const RELEASE_LATEST_DOWNLOAD_BASE_URL: &str =
    "https://github.com/mantou132/browser4agent/releases/latest/download";
const BROWSER4AGENT_SITE_URL: &str = "https://browser4agent.xianqiao.wang";

const VERSION_CHECK_TIMEOUT: Duration = Duration::from_secs(10);
const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_READ_TIMEOUT: Duration = Duration::from_secs(60);
const DOWNLOAD_TOTAL_TIMEOUT: Duration = Duration::from_secs(300);

pub(crate) async fn run_command(paths: &AppPaths, args: &[String]) -> Result<i32> {
    if !args.is_empty() {
        let binary = resolve_binary(paths, true).await?;
        let status = Command::new(&binary)
            .args(args)
            .status()
            .with_context(|| format!("failed to run {}", binary.display()))?;
        return Ok(status.code().unwrap_or(1));
    }

    let binary = resolve_binary(paths, false).await?;
    run_setup(&binary)?;

    anstream::println!();
    if screen_capture::list_browser_tabs().await.is_some() {
        ui::success("Browser extension is connected.");
    } else {
        ui::note(format!(
            "Install the browser4agent extension to finish setup: {}",
            ui::underline(BROWSER4AGENT_SITE_URL)
        ));
        open_in_browser(BROWSER4AGENT_SITE_URL);
    }
    Ok(0)
}

async fn resolve_binary(paths: &AppPaths, passthrough: bool) -> Result<PathBuf> {
    let managed = paths.browser_binary();
    if let Some(existing) = find_in_path(&managed) {
        if !passthrough {
            ui::note(format!(
                "Using existing browser4agent: {}",
                existing.display()
            ));
        }
        return Ok(existing);
    }
    if managed.is_file() {
        if !passthrough {
            update_managed_if_needed(paths, &managed).await;
        }
        return Ok(managed);
    }
    download_release(paths, passthrough, None).await
}

async fn update_managed_if_needed(paths: &AppPaths, managed: &Path) {
    let latest_tag = match fetch_latest_tag().await {
        Ok(tag) => tag,
        Err(err) => {
            ui::note(format!(
                "Could not check for browser4agent updates ({err}); using installed copy."
            ));
            return;
        }
    };
    let latest_version = latest_tag.strip_prefix('v').unwrap_or(&latest_tag);
    let current = installed_version(managed);
    if current.as_deref() == Some(latest_version) {
        ui::note(format!("browser4agent is up to date ({latest_tag})."));
        return;
    }

    match current {
        Some(current) => ui::note(format!(
            "Updating browser4agent ({current} -> {latest_tag})..."
        )),
        None => ui::note(format!("Updating browser4agent to {latest_tag}...")),
    }
    if let Err(err) = download_release(paths, false, Some(&latest_tag)).await {
        ui::note(format!(
            "Failed to update browser4agent ({err}); using installed copy."
        ));
    }
}

async fn fetch_latest_tag() -> Result<String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(VERSION_CHECK_TIMEOUT)
        .timeout(VERSION_CHECK_TIMEOUT)
        .user_agent(format!("agentdeckd/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .context("failed to create HTTP client")?;

    let response = client
        .head(RELEASE_LATEST_URL)
        .send()
        .await
        .with_context(|| format!("failed to check {RELEASE_LATEST_URL}"))?;
    let location = response
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|value| value.to_str().ok())
        .context("latest release response missing redirect location")?;
    parse_release_tag(location)
        .map(str::to_string)
        .with_context(|| format!("unexpected release redirect location: {location}"))
}

fn parse_release_tag(location: &str) -> Option<&str> {
    let without_query = location.split(['?', '#']).next()?;
    let tag = without_query.trim_end_matches('/').rsplit_once("/tag/")?.1;
    (!tag.is_empty()).then_some(tag)
}

fn installed_version(binary: &Path) -> Option<String> {
    let output = Command::new(binary).arg("--version").output().ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_version_output(&stdout)
}

fn parse_version_output(output: &str) -> Option<String> {
    let token = output.split_whitespace().last()?;
    let version = token.strip_prefix('v').unwrap_or(token);
    if version.starts_with(|c: char| c.is_ascii_digit()) {
        Some(version.to_string())
    } else {
        None
    }
}

pub(crate) fn open_in_browser(url: &str) {
    let mut cmd = if cfg!(target_os = "macos") {
        let mut c = Command::new("open");
        c.arg(url);
        c
    } else if cfg!(windows) {
        let mut c = Command::new("cmd");
        c.args(["/C", "start", "", url]);
        c
    } else {
        let mut c = Command::new("xdg-open");
        c.arg(url);
        c
    };
    let _ = cmd
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
}

fn release_asset(os: &str, arch: &str) -> Result<&'static str> {
    match (os, arch) {
        ("macos", "aarch64") => Ok("browser4agent-aarch64-apple-darwin.tar.gz"),
        ("macos", "x86_64") => Ok("browser4agent-x86_64-apple-darwin.tar.gz"),
        ("linux", "x86_64") => Ok("browser4agent-x86_64-unknown-linux-gnu.tar.gz"),
        ("linux", "aarch64") => Ok("browser4agent-aarch64-unknown-linux-gnu.tar.gz"),
        ("windows", "x86_64") => Ok("browser4agent-x86_64-pc-windows-msvc.zip"),
        ("windows", "aarch64") => Ok("browser4agent-aarch64-pc-windows-msvc.zip"),
        _ => bail!("unsupported platform for browser4agent prebuilt binary: {os}/{arch}"),
    }
}

fn find_in_path(exclude: &Path) -> Option<PathBuf> {
    acp_agent::user_path_entries()
        .into_iter()
        .map(|dir| dir.join(app_data::BROWSER_BINARY_NAME))
        .find(|candidate| candidate.is_file() && candidate != exclude)
}

async fn download_release(
    paths: &AppPaths,
    passthrough: bool,
    tag: Option<&str>,
) -> Result<PathBuf> {
    let asset = release_asset(env::consts::OS, env::consts::ARCH)?;
    let archive_url = match tag {
        Some(tag) => format!("{RELEASE_DOWNLOAD_BASE_URL}/{tag}/{asset}"),
        None => format!("{RELEASE_LATEST_DOWNLOAD_BASE_URL}/{asset}"),
    };

    if passthrough {
        eprintln!("Downloading {asset}...");
    } else {
        ui::note(format!("Downloading {asset}..."));
    }

    let client = reqwest::Client::builder()
        .connect_timeout(DOWNLOAD_CONNECT_TIMEOUT)
        .read_timeout(DOWNLOAD_READ_TIMEOUT)
        .timeout(DOWNLOAD_TOTAL_TIMEOUT)
        .user_agent(format!("agentdeckd/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .context("failed to create HTTP client")?;

    let archive_bytes = client
        .get(&archive_url)
        .send()
        .await
        .with_context(|| format!("failed to download {archive_url}"))?
        .error_for_status()
        .with_context(|| format!("download failed for {archive_url}"))?
        .bytes()
        .await
        .context("failed to read browser4agent archive")?;

    let dest = paths.browser_binary();
    app_data::ensure_dir(&paths.browser_dir())?;
    let staging = dest.with_extension(format!("{}.tmp", std::process::id()));
    let extracted = extract_binary(&archive_bytes, asset, &staging);
    if let Err(err) = extracted {
        let _ = fs::remove_file(&staging);
        return Err(err);
    }

    replace_binary(&staging, &dest)?;
    if passthrough {
        eprintln!("Installed browser4agent to {}", dest.display());
    } else if tag.is_some() {
        ui::success(format!("Updated browser4agent at {}", dest.display()));
    } else {
        ui::success(format!("Installed browser4agent to {}", dest.display()));
    }
    Ok(dest)
}

fn extract_binary(archive_bytes: &[u8], asset: &str, dest: &Path) -> Result<()> {
    let target_name = if asset.ends_with(".zip") {
        "browser4agent.exe"
    } else {
        "browser4agent"
    };

    if asset.ends_with(".tar.gz") {
        let gz = flate2::read::GzDecoder::new(Cursor::new(archive_bytes));
        let mut archive = tar::Archive::new(gz);
        for entry in archive.entries().context("failed to read tar archive")? {
            let mut entry = entry.context("failed to read tar entry")?;
            let path = entry.path().context("failed to read tar entry path")?;
            if path.file_name().and_then(|n| n.to_str()) == Some(target_name) {
                write_executable(&mut entry, dest)?;
                return Ok(());
            }
        }
        bail!("{target_name} not found in {asset}");
    }

    if asset.ends_with(".zip") {
        let mut archive = zip::ZipArchive::new(Cursor::new(archive_bytes))
            .context("failed to read zip archive")?;
        for index in 0..archive.len() {
            let mut entry = archive
                .by_index(index)
                .context("failed to read zip entry")?;
            let Some(enclosed) = entry.enclosed_name() else {
                continue;
            };
            if enclosed.file_name().and_then(|n| n.to_str()) == Some(target_name) {
                write_executable(&mut entry, dest)?;
                return Ok(());
            }
        }
        bail!("{target_name} not found in {asset}");
    }

    bail!("unsupported browser4agent archive format: {asset}");
}

fn write_executable(reader: &mut impl Read, dest: &Path) -> Result<()> {
    let mut file =
        File::create(dest).with_context(|| format!("failed to create {}", dest.display()))?;
    io::copy(reader, &mut file).with_context(|| format!("failed to write {}", dest.display()))?;
    file.flush()
        .with_context(|| format!("failed to flush {}", dest.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dest, fs::Permissions::from_mode(0o755))
            .with_context(|| format!("failed to mark {} executable", dest.display()))?;
    }
    Ok(())
}

fn replace_binary(staging: &Path, dest: &Path) -> Result<()> {
    #[cfg(windows)]
    if dest.exists() {
        let backup = dest.with_extension("exe.old");
        let _ = fs::remove_file(&backup);
        let _ = fs::rename(dest, &backup);
    }
    if let Err(err) = fs::rename(staging, dest) {
        let _ = fs::remove_file(staging);
        return Err(err).with_context(|| format!("failed to install {}", dest.display()));
    }
    Ok(())
}

fn run_setup(binary: &Path) -> Result<()> {
    let status = Command::new(binary)
        .args(["--setup", "skills"])
        .status()
        .with_context(|| format!("failed to run {}", binary.display()))?;
    if !status.success() {
        bail!("browser4agent setup exited with status {status}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_asset_maps_supported_platforms() {
        assert_eq!(
            release_asset("macos", "aarch64").unwrap(),
            "browser4agent-aarch64-apple-darwin.tar.gz"
        );
        assert_eq!(
            release_asset("macos", "x86_64").unwrap(),
            "browser4agent-x86_64-apple-darwin.tar.gz"
        );
        assert_eq!(
            release_asset("linux", "x86_64").unwrap(),
            "browser4agent-x86_64-unknown-linux-gnu.tar.gz"
        );
        assert_eq!(
            release_asset("linux", "aarch64").unwrap(),
            "browser4agent-aarch64-unknown-linux-gnu.tar.gz"
        );
        assert_eq!(
            release_asset("windows", "x86_64").unwrap(),
            "browser4agent-x86_64-pc-windows-msvc.zip"
        );
        assert_eq!(
            release_asset("windows", "aarch64").unwrap(),
            "browser4agent-aarch64-pc-windows-msvc.zip"
        );
        assert!(release_asset("freebsd", "x86_64").is_err());
    }

    #[test]
    fn parse_release_tag_extracts_tag_from_redirect_location() {
        assert_eq!(
            parse_release_tag("https://github.com/mantou132/browser4agent/releases/tag/v0.8.0"),
            Some("v0.8.0")
        );
        assert_eq!(
            parse_release_tag("https://github.com/mantou132/browser4agent/releases/tag/v0.8.0/"),
            Some("v0.8.0")
        );
        assert_eq!(
            parse_release_tag(
                "https://github.com/mantou132/browser4agent/releases/tag/v0.8.0?ref=latest"
            ),
            Some("v0.8.0")
        );
        assert_eq!(
            parse_release_tag("https://github.com/mantou132/browser4agent/releases"),
            None
        );
        assert_eq!(
            parse_release_tag("https://github.com/mantou132/browser4agent/releases/tag/"),
            None
        );
    }

    #[test]
    fn parse_version_output_reads_clap_version_line() {
        assert_eq!(
            parse_version_output("browser4agent 0.8.0\n"),
            Some("0.8.0".to_string())
        );
        assert_eq!(parse_version_output("v0.8.0\n"), Some("0.8.0".to_string()));
        assert_eq!(parse_version_output(""), None);
        assert_eq!(parse_version_output("browser4agent unknown"), None);
    }

    #[test]
    fn extract_binary_unpacks_tar_gz_and_zip() {
        let dir = env::temp_dir().join(format!("agentdeck-browser-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();

        // tar.gz
        let mut tar_buf = Vec::new();
        {
            let gz = flate2::write::GzEncoder::new(&mut tar_buf, flate2::Compression::default());
            let mut builder = tar::Builder::new(gz);
            let payload = b"#!/bin/sh\necho ok\n";
            let mut header = tar::Header::new_gnu();
            header.set_size(payload.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            builder
                .append_data(&mut header, "browser4agent", &payload[..])
                .unwrap();
            builder.into_inner().unwrap().finish().unwrap();
        }
        let tar_dest = dir.join("browser4agent");
        extract_binary(
            &tar_buf,
            "browser4agent-aarch64-apple-darwin.tar.gz",
            &tar_dest,
        )
        .unwrap();
        assert_eq!(fs::read(&tar_dest).unwrap(), b"#!/bin/sh\necho ok\n");

        // zip
        let mut zip_buf = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut zip_buf);
            let options = zip::write::SimpleFileOptions::default();
            writer.start_file("browser4agent.exe", options).unwrap();
            writer.write_all(b"MZ-test").unwrap();
            writer.finish().unwrap();
        }
        let zip_dest = dir.join("browser4agent.exe");
        extract_binary(
            zip_buf.get_ref(),
            "browser4agent-x86_64-pc-windows-msvc.zip",
            &zip_dest,
        )
        .unwrap();
        assert_eq!(fs::read(&zip_dest).unwrap(), b"MZ-test");

        let _ = fs::remove_dir_all(&dir);
    }
}
