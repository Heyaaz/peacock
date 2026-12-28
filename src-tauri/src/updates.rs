use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, WebviewWindow};
use tokio::process::Command;

const RELEASE_OWNER: &str = "Heyaaz";
const RELEASE_REPO: &str = "peacock";
const RELEASE_REPOS: [&str; 2] = [RELEASE_REPO, "themis"];
const RELEASE_API_TIMEOUT: Duration = Duration::from_secs(10);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(60);
const CHECKSUM_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
const GJC_UPDATE_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_CAPTURE: usize = 4 * 1024 * 1024;

static UPDATE_SEQUENCE: AtomicU64 = AtomicU64::new(1);
static APP_UPDATE_INSTALLING: AtomicBool = AtomicBool::new(false);
static GJC_UPDATE_INSTALLING: AtomicBool = AtomicBool::new(false);

const SWAP_SCRIPT: &str = r#"#!/bin/sh
set -u
PID="$1"
TARGET="$2"
STAGED="$3"
WORK="$4"
while kill -0 "$PID" 2>/dev/null; do sleep 1; done
NEW="$TARGET.update"
rm -rf "$NEW"
ditto "$STAGED" "$NEW" || exit 1
xattr -dr com.apple.quarantine "$NEW" 2>/dev/null
OLD="$TARGET.old"
rm -rf "$OLD"
mv "$TARGET" "$OLD" || exit 1
if ! mv "$NEW" "$TARGET"; then
  mv "$OLD" "$TARGET"
  exit 1
fi
rm -rf "$OLD" "$WORK"
open "$TARGET"
"#;

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or(0)
}

fn resolve_tool(name: &str, fallback: &str) -> String {
    crate::native_ops::find_executable(name)
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| fallback.to_string())
}

async fn run_capture(
    program: &str,
    args: &[String],
    timeout: Duration,
    isolated: bool,
) -> Result<(String, String, i32), String> {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if isolated {
        let path = crate::login_shell_path().unwrap_or_else(|| {
            crate::runtime_path(
                &std::env::var("PATH").unwrap_or_default(),
                std::env::var_os("HOME").map(std::path::PathBuf::from).as_deref(),
            )
        });
        command.env("PATH", path);
    }
    let child = command
        .spawn()
        .map_err(|error| format!("failed to start {program}: {error}"))?;
    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| format!("{program} timed out"))?
        .map_err(|error| format!("{program} failed: {error}"))?;
    if output.stdout.len() > MAX_CAPTURE {
        return Err(format!("{program} output exceeded 4 MiB"));
    }
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    Ok((stdout, stderr, output.status.code().unwrap_or(-1)))
}

fn take_number(input: &str) -> Option<(u64, &str)> {
    let digits = input
        .bytes()
        .take_while(|byte| byte.is_ascii_digit())
        .count();
    if digits == 0 {
        return None;
    }
    let value = input[..digits].parse::<u64>().ok()?;
    Some((value, &input[digits..]))
}

struct ParsedVersion<'a> {
    major: u64,
    minor: u64,
    patch: u64,
    prerelease: &'a str,
}

fn parse_version(value: &str) -> Option<ParsedVersion<'_>> {
    let trimmed = value.trim();
    let text = trimmed.strip_prefix('v').unwrap_or(trimmed);
    let (major, rest) = take_number(text)?;
    let rest = rest.strip_prefix('.')?;
    let (minor, rest) = take_number(rest)?;
    let rest = rest.strip_prefix('.')?;
    let (patch, rest) = take_number(rest)?;
    let prerelease = rest
        .strip_prefix('-')
        .map(|tail| {
            let count = tail
                .bytes()
                .take_while(|byte| {
                    byte.is_ascii_alphanumeric() || *byte == b'.' || *byte == b'-'
                })
                .count();
            &tail[..count]
        })
        .unwrap_or("");
    Some(ParsedVersion {
        major,
        minor,
        patch,
        prerelease,
    })
}

fn compare_versions(left: &str, right: &str) -> i32 {
    let (Some(a), Some(b)) = (parse_version(left), parse_version(right)) else {
        return 0;
    };
    for (one, other) in [
        (a.major, b.major),
        (a.minor, b.minor),
        (a.patch, b.patch),
    ] {
        if one != other {
            return if one < other { -1 } else { 1 };
        }
    }
    if a.prerelease == b.prerelease {
        return 0;
    }
    if a.prerelease.is_empty() {
        return 1;
    }
    if b.prerelease.is_empty() {
        return -1;
    }
    let parts_a: Vec<&str> = a.prerelease.split('.').collect();
    let parts_b: Vec<&str> = b.prerelease.split('.').collect();
    for index in 0..usize::max(parts_a.len(), parts_b.len()) {
        let Some(one) = parts_a.get(index).copied() else {
            return -1;
        };
        let Some(other) = parts_b.get(index).copied() else {
            return 1;
        };
        if one == other {
            continue;
        }
        let one_numeric = !one.is_empty() && one.bytes().all(|byte| byte.is_ascii_digit());
        let other_numeric = !other.is_empty() && other.bytes().all(|byte| byte.is_ascii_digit());
        if one_numeric && other_numeric {
            let left_number = one.parse::<u128>().unwrap_or(0);
            let right_number = other.parse::<u128>().unwrap_or(0);
            return if left_number < right_number { -1 } else { 1 };
        }
        if one_numeric != other_numeric {
            return if one_numeric { -1 } else { 1 };
        }
        return if one < other { -1 } else { 1 };
    }
    0
}

fn starts_with_version_tag(tag: &str) -> bool {
    let text = tag.strip_prefix('v').unwrap_or(tag);
    let Some((_, rest)) = take_number(text) else {
        return false;
    };
    let Some(rest) = rest.strip_prefix('.') else {
        return false;
    };
    let Some((_, rest)) = take_number(rest) else {
        return false;
    };
    let Some(rest) = rest.strip_prefix('.') else {
        return false;
    };
    take_number(rest).is_some()
}

fn encode_uri_component(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.as_bytes() {
        let ch = *byte as char;
        if ch.is_ascii_alphanumeric()
            || matches!(
                ch,
                '-' | '_' | '.' | '!' | '~' | '*' | '\'' | '(' | ')'
            )
        {
            encoded.push(ch);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

fn is_safe_asset_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name != "."
        && name != ".."
        && !name.starts_with('.')
        && !name.contains('/')
        && !name.contains('\\')
        && !name.chars().any(|ch| ch.is_control())
}

fn asset_name(entry: &Value) -> Option<&str> {
    entry.get("name").and_then(Value::as_str)
}

fn repository_url(value: &str, path: &str) -> bool {
    RELEASE_REPOS
        .iter()
        .any(|repo| value.starts_with(&format!("https://github.com/{RELEASE_OWNER}/{repo}/{path}")))
}

fn asset_url(entry: &Value) -> Option<&str> {
    entry
        .get("browser_download_url")
        .and_then(Value::as_str)
        .filter(|value| repository_url(value, "releases/download/"))
}

fn release_asset(release: &Value) -> Option<Value> {
    let assets = release.get("assets")?.as_array()?;
    let is_mac_zip = |entry: &&Value| -> bool {
        let Some(name) = asset_name(entry) else {
            return false;
        };
        let lower = name.to_ascii_lowercase();
        is_safe_asset_name(name)
            && lower.ends_with(".zip")
            && (lower.contains("darwin") || lower.contains("macos") || lower.contains("mac"))
    };
    let archive = assets
        .iter()
        .find(|entry| {
            is_mac_zip(entry)
                && !asset_name(entry)
                    .map(|name| name.to_ascii_lowercase().contains("native"))
                    .unwrap_or(false)
        })
        .or_else(|| assets.iter().find(is_mac_zip))?;
    let archive_name = asset_name(archive)?;
    let archive_url = asset_url(archive)?;
    let checksum_name = format!("{archive_name}.sha256");
    let checksum = assets
        .iter()
        .find(|entry| asset_name(entry) == Some(checksum_name.as_str()))?;
    let checksum_url = asset_url(checksum)?;
    Some(json!({
        "archiveUrl": archive_url,
        "checksumUrl": checksum_url,
        "archiveName": archive_name,
    }))
}

async fn github_get(
    url: &str,
    user_agent: &str,
    max_seconds: u64,
) -> Result<(u16, String), ()> {
    let curl = resolve_tool("curl", "/usr/bin/curl");
    let marker = "\n__THEMIS_HTTP_STATUS__";
    let args = vec![
        "-sSL".to_string(),
        "--proto".to_string(),
        "=https".to_string(),
        "--max-time".to_string(),
        max_seconds.to_string(),
        "-H".to_string(),
        "Accept: application/vnd.github+json".to_string(),
        "-H".to_string(),
        "X-GitHub-Api-Version: 2022-11-28".to_string(),
        "-H".to_string(),
        format!("User-Agent: {user_agent}"),
        "-w".to_string(),
        format!("{marker}%{{http_code}}"),
        url.to_string(),
    ];
    let (stdout, _, code) = run_capture(
        &curl,
        &args,
        Duration::from_secs(max_seconds + 5),
        false,
    )
    .await
    .map_err(|_| ())?;
    if code != 0 {
        return Err(());
    }
    let index = stdout.rfind(marker).ok_or(())?;
    let status = stdout[index + marker.len()..]
        .trim()
        .parse::<u16>()
        .map_err(|_| ())?;
    Ok((status, stdout[..index].to_string()))
}

async fn check_latest_release(current_version: &str) -> Value {
    let checked_at_ms = now_millis();
    let unknown = |reason: &str| {
        json!({
            "state": "unknown",
            "currentVersion": current_version,
            "reason": reason,
            "checkedAtMs": checked_at_ms,
        })
    };
    let url = format!(
        "https://api.github.com/repos/{RELEASE_OWNER}/{RELEASE_REPO}/releases/latest"
    );
    let user_agent = format!("Themis/{current_version}");
    let Ok((status, body)) =
        github_get(&url, &user_agent, RELEASE_API_TIMEOUT.as_secs()).await
    else {
        return unknown("unreachable");
    };
    if status == 404 {
        return unknown("not-found");
    }
    if status == 403 || status == 429 {
        return unknown("rate-limited");
    }
    if !(200..300).contains(&status) {
        return unknown("unreachable");
    }
    let Ok(release) = serde_json::from_str::<Value>(&body) else {
        return unknown("invalid-response");
    };
    let tag = release
        .get("tag_name")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !starts_with_version_tag(tag) {
        return unknown("invalid-response");
    }
    let latest_version = tag.strip_prefix('v').unwrap_or(tag);
    if compare_versions(latest_version, current_version) <= 0 {
        return json!({
            "state": "current",
            "currentVersion": current_version,
            "latestVersion": latest_version,
            "checkedAtMs": checked_at_ms,
        });
    }
    let release_url = release
        .get("html_url")
        .and_then(Value::as_str)
        .filter(|value| repository_url(value, ""))
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!(
                "https://github.com/{RELEASE_OWNER}/{RELEASE_REPO}/releases/tag/{}",
                encode_uri_component(tag)
            )
        });
    let mut result = json!({
        "state": "available",
        "currentVersion": current_version,
        "latestVersion": latest_version,
        "releaseUrl": release_url,
        "checkedAtMs": checked_at_ms,
    });
    if let Some(asset) = release_asset(&release) {
        if let Some(object) = result.as_object_mut() {
            object.insert("asset".to_string(), asset);
        }
    }
    result
}

fn parse_checksum(text: &str) -> Option<String> {
    let digest = text.trim().split_whitespace().next()?;
    if digest.len() == 64 && digest.chars().all(|ch| ch.is_ascii_hexdigit()) {
        Some(digest.to_ascii_lowercase())
    } else {
        None
    }
}

fn create_work_dir() -> Result<PathBuf, String> {
    let root = std::env::temp_dir();
    for _ in 0..16 {
        let sequence = UPDATE_SEQUENCE.fetch_add(1, Ordering::SeqCst);
        let candidate = root.join(format!(
            "themis-update-{}-{}-{sequence}",
            std::process::id(),
            now_millis()
        ));
        match fs::create_dir(&candidate) {
            Ok(()) => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(&candidate, fs::Permissions::from_mode(0o700));
                }
                return Ok(candidate);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(format!("업데이트 작업 폴더를 만들지 못했습니다: {error}"))
            }
        }
    }
    Err("업데이트 작업 폴더를 만들지 못했습니다.".into())
}

fn app_bundle_path() -> Result<PathBuf, String> {
    let executable =
        std::env::current_exe().map_err(|_| "앱 번들 경로를 찾지 못했습니다.".to_string())?;
    let text = executable.to_string_lossy();
    let marker = text
        .rfind(".app/")
        .ok_or_else(|| "앱 번들 경로를 찾지 못했습니다.".to_string())?;
    let path = PathBuf::from(&text[..marker + ".app".len()]);
    if !path.is_dir() {
        return Err("앱 번들 경로를 찾지 못했습니다.".into());
    }
    Ok(path)
}

struct CodeSignInfo {
    team_id: String,
    authorities: Vec<String>,
}

fn trusted_team_id(team_id: &str) -> bool {
    !team_id.is_empty()
        && team_id != "not set"
        && team_id.len() >= 5
        && team_id.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

async fn codesign_info(codesign: &str, app: &Path) -> Result<CodeSignInfo, String> {
    let (stdout, stderr, code) = run_capture(
        codesign,
        &[
            "-d".to_string(),
            "--verbose=4".to_string(),
            app.to_string_lossy().into_owned(),
        ],
        COMMAND_TIMEOUT,
        false,
    )
    .await
    .map_err(|error| format!("업데이트 서명을 확인하지 못했습니다: {error}"))?;
    if code != 0 {
        return Err("업데이트 서명을 확인하지 못했습니다. 릴리스 페이지에서 직접 내려받아 주세요.".into());
    }
    let combined = format!("{stdout}\n{stderr}");
    let mut team_id = String::new();
    let mut authorities = Vec::new();
    for line in combined.lines() {
        let line = line.trim();
        if let Some(value) = line.strip_prefix("TeamIdentifier=") {
            team_id = value.trim().to_string();
        } else if let Some(value) = line.strip_prefix("Authority=") {
            authorities.push(value.trim().to_string());
        }
    }
    Ok(CodeSignInfo {
        team_id,
        authorities,
    })
}

fn signature_policy(current: &CodeSignInfo, staged: &CodeSignInfo) -> Result<(), String> {
    if !trusted_team_id(&current.team_id) {
        return Ok(());
    }
    if staged.team_id != current.team_id {
        return Err("업데이트 서명이 현재 앱과 같은 개발자 팀이 아닙니다. 릴리스 페이지에서 직접 내려받아 주세요.".into());
    }
    if !staged
        .authorities
        .iter()
        .any(|value| value.starts_with("Developer ID Application:"))
    {
        return Err("업데이트가 Developer ID로 서명되지 않았습니다. 릴리스 페이지에서 직접 내려받아 주세요.".into());
    }
    Ok(())
}

async fn plist_value(app: &Path, key: &str) -> Result<String, String> {
    let plist_buddy = if Path::new("/usr/libexec/PlistBuddy").is_file() {
        "/usr/libexec/PlistBuddy".to_string()
    } else {
        resolve_tool("PlistBuddy", "/usr/libexec/PlistBuddy")
    };
    let plist = app.join("Contents").join("Info.plist");
    let (stdout, stderr, code) = run_capture(
        &plist_buddy,
        &[
            "-c".to_string(),
            format!("Print :{key}"),
            plist.to_string_lossy().into_owned(),
        ],
        COMMAND_TIMEOUT,
        false,
    )
    .await?;
    let value = stdout.trim();
    if code != 0 || value.is_empty() {
        return Err(format!(
            "앱 번들 정보를 읽지 못했습니다{}.",
            if stderr.trim().is_empty() {
                String::new()
            } else {
                format!(": {}", stderr.trim())
            }
        ));
    }
    Ok(value.to_string())
}

async fn verify_staged_bundle(current: &Path, staged: &Path) -> Result<(), String> {
    let codesign = resolve_tool("codesign", "/usr/bin/codesign");
    let (_, _, code) = run_capture(
        &codesign,
        &[
            "--verify".to_string(),
            "--deep".to_string(),
            "--strict".to_string(),
            staged.to_string_lossy().into_owned(),
        ],
        COMMAND_TIMEOUT,
        false,
    )
    .await
    .map_err(|error| format!("업데이트 서명을 확인하지 못했습니다: {error}"))?;
    if code != 0 {
        return Err("업데이트 서명을 확인하지 못했습니다. 릴리스 페이지에서 직접 내려받아 주세요.".into());
    }
    let staged_info = codesign_info(&codesign, staged).await?;
    let current_info = codesign_info(&codesign, current).await?;
    signature_policy(&current_info, &staged_info)?;
    let current_bundle = plist_value(current, "CFBundleIdentifier").await?;
    let staged_bundle = plist_value(staged, "CFBundleIdentifier").await?;
    if current_bundle != staged_bundle {
        return Err("업데이트 앱이 현재 앱과 다른 번들입니다. 릴리스 페이지에서 직접 내려받아 주세요.".into());
    }
    let executable = plist_value(staged, "CFBundleExecutable").await?;
    if !staged
        .join("Contents")
        .join("MacOS")
        .join(&executable)
        .is_file()
    {
        return Err("업데이트 앱에서 실행 파일을 찾지 못했습니다. 릴리스 페이지에서 직접 내려받아 주세요.".into());
    }
    Ok(())
}

async fn stage_update(
    current_bundle: &Path,
    work: &Path,
    archive_name: &str,
    archive_url: &str,
    checksum_url: &str,
) -> Result<PathBuf, String> {
    let curl = resolve_tool("curl", "/usr/bin/curl");
    let archive_path = work.join(archive_name);
    let download_args = vec![
        "-fsSL".to_string(),
        "--max-time".to_string(),
        DOWNLOAD_TIMEOUT.as_secs().to_string(),
        "-o".to_string(),
        archive_path.to_string_lossy().into_owned(),
        archive_url.to_string(),
    ];
    let (_, download_error, download_code) = run_capture(
        &curl,
        &download_args,
        DOWNLOAD_TIMEOUT + Duration::from_secs(10),
        false,
    )
    .await
    .map_err(|error| format!("업데이트 파일을 내려받지 못했습니다: {error}"))?;
    if download_code != 0 {
        return Err(if download_error.trim().is_empty() {
            format!("업데이트 파일을 내려받지 못했습니다 ({download_code}).")
        } else {
            format!("업데이트 파일을 내려받지 못했습니다: {}", download_error.trim())
        });
    }
    let checksum_args = vec![
        "-fsSL".to_string(),
        "--max-time".to_string(),
        CHECKSUM_TIMEOUT.as_secs().to_string(),
        checksum_url.to_string(),
    ];
    let (checksum_body, checksum_error, checksum_code) = run_capture(
        &curl,
        &checksum_args,
        CHECKSUM_TIMEOUT + Duration::from_secs(5),
        false,
    )
    .await
    .map_err(|error| format!("체크섬을 내려받지 못했습니다: {error}"))?;
    if checksum_code != 0 {
        return Err(if checksum_error.trim().is_empty() {
            format!("체크섬을 내려받지 못했습니다 ({checksum_code}).")
        } else {
            format!("체크섬을 내려받지 못했습니다: {}", checksum_error.trim())
        });
    }
    let published = parse_checksum(&checksum_body).ok_or_else(|| {
        "릴리스의 체크섬 파일을 읽지 못했습니다. 릴리스 페이지에서 내려받아 주세요.".to_string()
    })?;
    let shasum = resolve_tool("shasum", "/usr/bin/shasum");
    let (hash_output, hash_error, hash_code) = run_capture(
        &shasum,
        &[
            "-a".to_string(),
            "256".to_string(),
            archive_path.to_string_lossy().into_owned(),
        ],
        CHECKSUM_TIMEOUT,
        false,
    )
    .await
    .map_err(|error| format!("체크섬을 계산하지 못했습니다: {error}"))?;
    if hash_code != 0 {
        return Err(format!("체크섬을 계산하지 못했습니다: {}", hash_error.trim()));
    }
    let actual = hash_output
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if actual != published {
        return Err("내려받은 파일이 공개된 체크섬과 다릅니다. 다시 시도해 주세요.".into());
    }
    let unpacked = work.join("unpacked");
    fs::create_dir_all(&unpacked)
        .map_err(|error| format!("업데이트 압축을 풀 폴더를 만들지 못했습니다: {error}"))?;
    let ditto = resolve_tool("ditto", "/usr/bin/ditto");
    let (_, unzip_error, unzip_code) = run_capture(
        &ditto,
        &[
            "-x".to_string(),
            "-k".to_string(),
            archive_path.to_string_lossy().into_owned(),
            unpacked.to_string_lossy().into_owned(),
        ],
        DOWNLOAD_TIMEOUT,
        false,
    )
    .await
    .map_err(|error| format!("업데이트 압축 파일을 풀지 못했습니다: {error}"))?;
    if unzip_code != 0 {
        return Err(if unzip_error.trim().is_empty() {
            format!("업데이트 압축 파일을 풀지 못했습니다 ({unzip_code}).")
        } else {
            format!("업데이트 압축 파일을 풀지 못했습니다: {}", unzip_error.trim())
        });
    }
    let entries = fs::read_dir(&unpacked)
        .map_err(|error| format!("업데이트 압축 파일을 읽지 못했습니다: {error}"))?;
    let mut staged: Option<PathBuf> = None;
    for entry in entries {
        let entry =
            entry.map_err(|error| format!("업데이트 압축 파일을 읽지 못했습니다: {error}"))?;
        let file_type = entry
            .file_type()
            .map_err(|error| format!("업데이트 압축 파일을 읽지 못했습니다: {error}"))?;
        if file_type.is_dir() && entry.file_name().to_string_lossy().ends_with(".app") {
            staged = Some(entry.path());
            break;
        }
    }
    let staged = staged
        .ok_or_else(|| "릴리스 압축 파일에서 앱 번들을 찾지 못했습니다.".to_string())?;
    verify_staged_bundle(current_bundle, &staged).await?;
    Ok(staged)
}

async fn install_app_update(app: AppHandle, current_version: String) -> Result<Value, String> {
    let status = check_latest_release(&current_version).await;
    if status.get("state").and_then(Value::as_str) != Some("available") {
        return Err("설치할 새 버전이 없습니다.".into());
    }
    let latest_version = status
        .get("latestVersion")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let asset = status.get("asset").ok_or_else(|| {
        "이 릴리스에는 앱 설치 파일이 없습니다. 릴리스 페이지에서 내려받아 주세요.".to_string()
    })?;
    let archive_name = asset
        .get("archiveName")
        .and_then(Value::as_str)
        .unwrap_or("");
    let archive_url = asset
        .get("archiveUrl")
        .and_then(Value::as_str)
        .unwrap_or("");
    let checksum_url = asset
        .get("checksumUrl")
        .and_then(Value::as_str)
        .unwrap_or("");
    let checksum_suffix = format!("{archive_name}.sha256");
    let encoded_archive_name = encode_uri_component(archive_name);
    let encoded_checksum_suffix = encode_uri_component(&checksum_suffix);
    let archive_name_matches = archive_url.ends_with(archive_name)
        || archive_url.ends_with(encoded_archive_name.as_str());
    let checksum_suffix_matches = checksum_url.ends_with(checksum_suffix.as_str())
        || checksum_url.ends_with(encoded_checksum_suffix.as_str());
    if !is_safe_asset_name(archive_name)
        || !archive_name.to_ascii_lowercase().ends_with(".zip")
        || !repository_url(archive_url, "releases/download/")
        || !repository_url(checksum_url, "releases/download/")
        || !archive_name_matches
        || !checksum_suffix_matches
    {
        return Err(
            "이 릴리스에는 앱 설치 파일이 없습니다. 릴리스 페이지에서 내려받아 주세요.".into(),
        );
    }
    let bundle = app_bundle_path()?;
    let parent = bundle
        .parent()
        .ok_or_else(|| "앱 번들 경로를 찾지 못했습니다.".to_string())?;
    let writable_args = vec![
        "-c".to_string(),
        "test -w \"$1\"".to_string(),
        "sh".to_string(),
        parent.to_string_lossy().into_owned(),
    ];
    let (_, _, writable_code) =
        run_capture("/bin/sh", &writable_args, COMMAND_TIMEOUT, false).await?;
    if writable_code != 0 {
        return Err(
            "앱을 바꿀 수 없는 위치에서 실행 중입니다. Applications 폴더로 옮긴 뒤 다시 시도해 주세요."
                .into(),
        );
    }
    let work = create_work_dir()?;
    let staged = match stage_update(
        &bundle,
        &work,
        archive_name,
        archive_url,
        checksum_url,
    )
    .await
    {
        Ok(staged) => staged,
        Err(error) => {
            let _ = fs::remove_dir_all(&work);
            return Err(error);
        }
    };
    let script_path = work.join("install.sh");
    if let Err(error) = fs::write(&script_path, SWAP_SCRIPT) {
        let _ = fs::remove_dir_all(&work);
        return Err(format!("업데이트 설치 스크립트를 만들지 못했습니다: {error}"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(error) =
            fs::set_permissions(&script_path, fs::Permissions::from_mode(0o755))
        {
            let _ = fs::remove_dir_all(&work);
            return Err(format!(
                "업데이트 설치 스크립트를 준비하지 못했습니다: {error}"
            ));
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let args = vec![
            script_path.to_string_lossy().into_owned(),
            std::process::id().to_string(),
            bundle.to_string_lossy().into_owned(),
            staged.to_string_lossy().into_owned(),
            work.to_string_lossy().into_owned(),
        ];
        let mut command = std::process::Command::new("/bin/sh");
        command
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0);
        if let Err(error) = command.spawn() {
            let _ = fs::remove_dir_all(&work);
            return Err(format!("업데이트 설치를 시작하지 못했습니다: {error}"));
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (&script_path, &staged);
        let _ = fs::remove_dir_all(&work);
        return Err("이 플랫폼에서는 앱 업데이트를 설치할 수 없습니다.".into());
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(800)).await;
        app.exit(0);
    });
    Ok(json!({"state": "restarting", "version": latest_version}))
}

#[tauri::command]
pub async fn native_app_update_check(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<Value, String> {
    crate::native_ops::ensure_main(&window)?;
    let current_version = app.package_info().version.to_string();
    Ok(check_latest_release(&current_version).await)
}

#[tauri::command]
pub async fn native_app_update_install(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<Value, String> {
    crate::native_ops::ensure_main(&window)?;
    crate::native_ops::require_destructive_approval()?;
    let _flight = crate::native_ops::SingleFlight::acquire(
        &APP_UPDATE_INSTALLING,
        "App update installation is already in progress",
    )?;
    let current_version = app.package_info().version.to_string();
    install_app_update(app, current_version).await
}

fn find_marker(haystack: &str, marker: &str) -> Option<(usize, usize)> {
    let lower = haystack.to_ascii_lowercase();
    let needle = marker.to_ascii_lowercase();
    lower
        .find(&needle)
        .map(|index| (index, index + needle.len()))
}

fn parse_version_at(text: &str) -> Option<(String, usize)> {
    let bytes = text.as_bytes();
    let mut index = 0usize;
    for part in 0..3 {
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index == start {
            return None;
        }
        if part < 2 {
            if bytes.get(index) != Some(&b'.') {
                return None;
            }
            index += 1;
        }
    }
    let mut end = index;
    if let Some(byte) = bytes.get(end) {
        if *byte == b'-' || *byte == b'+' {
            let mut cursor = end + 1;
            while cursor < bytes.len()
                && (bytes[cursor].is_ascii_alphanumeric()
                    || bytes[cursor] == b'.'
                    || bytes[cursor] == b'-')
            {
                cursor += 1;
            }
            if cursor > end + 1 {
                end = cursor;
            }
        }
    }
    Some((text[..end].to_string(), end))
}

fn extract_current_gjc_version(output: &str) -> Option<String> {
    let mut best: Option<(usize, String)> = None;
    if let Some((start, end)) = find_marker(output, "current version:") {
        let tail = output[end..].trim_start();
        if let Some((version, _)) = parse_version_at(tail) {
            best = Some((start, version));
        }
    }
    if let Some((start, end)) = find_marker(output, "gjc/") {
        if let Some((version, _)) = parse_version_at(&output[end..]) {
            if best.as_ref().map_or(true, |(current, _)| start < *current) {
                best = Some((start, version));
            }
        }
    }
    best.map(|(_, version)| version)
}

fn extract_available_gjc_version(output: &str) -> Option<String> {
    let (_, end) = find_marker(output, "new version available:")?;
    let tail = output[end..].trim_start();
    parse_version_at(tail).map(|(version, _)| version)
}

fn gjc_output_is_up_to_date(output: &str) -> bool {
    let lower = output.to_ascii_lowercase();
    [
        "up to date",
        "up to-date",
        "up-to date",
        "up-to-date",
        "latest version",
        "no update",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn parse_gjc_update_check(output: &str) -> Result<Value, String> {
    let current_version = extract_current_gjc_version(output)
        .ok_or_else(|| "GJC 업데이트 확인 결과에서 현재 버전을 읽지 못했습니다.".to_string())?;
    let offered = extract_available_gjc_version(output);
    let latest_version = offered.clone().unwrap_or_else(|| current_version.clone());
    let update_available = match offered {
        Some(offered) => offered != current_version,
        None => latest_version != current_version && !gjc_output_is_up_to_date(output),
    };
    Ok(json!({
        "currentVersion": current_version,
        "latestVersion": latest_version,
        "updateAvailable": update_available,
    }))
}

async fn run_gjc(
    app: &AppHandle,
    args: &[&str],
    timeout: Duration,
) -> Result<(String, String, i32), String> {
    let program = crate::host_exec::resolve_gjc_for(app)?;
    let program_text = program.to_string_lossy().into_owned();
    let owned: Vec<String> = args.iter().map(|value| value.to_string()).collect();
    run_capture(&program_text, &owned, timeout, true).await
}

async fn check_gjc_update(app: &AppHandle) -> Result<Value, String> {
    let (stdout, stderr, code) = run_gjc(app, &["update", "--check"], GJC_UPDATE_TIMEOUT).await?;
    if code != 0 {
        return Err(if stderr.trim().is_empty() {
            format!("gjc update --check failed with exit {code}")
        } else {
            stderr.trim().to_string()
        });
    }
    parse_gjc_update_check(&format!("{stdout}\n{stderr}"))
}

async fn install_gjc_update(app: &AppHandle) -> Result<Value, String> {
    let (_, stderr, code) = run_gjc(app, &["update"], GJC_UPDATE_TIMEOUT).await?;
    if code != 0 {
        return Err(if stderr.trim().is_empty() {
            format!("gjc update failed with exit {code}")
        } else {
            stderr.trim().to_string()
        });
    }
    check_gjc_update(app).await
}

#[tauri::command]
pub async fn native_gjc_update_check(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<Value, String> {
    crate::native_ops::ensure_main(&window)?;
    check_gjc_update(&app).await
}

#[tauri::command]
pub async fn native_gjc_update_install(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<Value, String> {
    crate::native_ops::ensure_main(&window)?;
    crate::native_ops::require_destructive_approval()?;
    let _flight = crate::native_ops::SingleFlight::acquire(
        &GJC_UPDATE_INSTALLING,
        "GJC update installation is already in progress",
    )?;
    install_gjc_update(&app).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_asset_selects_macos_archive_and_checksum() {
        let prefix =
            format!("https://github.com/{RELEASE_OWNER}/{RELEASE_REPO}/releases/download/v0.6.2/");
        let archive = "Themis-0.6.2-darwin-arm64.zip";
        let checksum = format!("{archive}.sha256");
        let legacy_archive = "Themis-Native-0.6.2-darwin-arm64.zip";
        let archive_url = format!("{prefix}{archive}");
        let checksum_url = format!("{prefix}{checksum}");
        let legacy_url = format!("{prefix}{legacy_archive}");
        let release = json!({
            "assets": [
                { "name": legacy_archive, "browser_download_url": legacy_url },
                { "name": archive, "browser_download_url": archive_url.clone() },
                { "name": checksum, "browser_download_url": checksum_url.clone() }
            ]
        });

        let selected = release_asset(&release).expect("release asset");

        assert_eq!(selected["archiveName"].as_str(), Some(archive));
        assert_eq!(selected["archiveUrl"].as_str(), Some(archive_url.as_str()));
        assert_eq!(selected["checksumUrl"].as_str(), Some(checksum_url.as_str()));

        let renamed: Value =
            serde_json::from_str(&release.to_string().replace("Heyaaz/peacock/", "Heyaaz/themis/")).unwrap();
        assert!(release_asset(&renamed).is_some());
        let foreign: Value =
            serde_json::from_str(&release.to_string().replace("Heyaaz/peacock/", "Heyaaz/themis-other/")).unwrap();
        assert!(release_asset(&foreign).is_none());
    }
}

#[cfg(test)]
mod signature_policy_tests {
    use super::{signature_policy, CodeSignInfo};

    fn info(team: &str, authorities: &[&str]) -> CodeSignInfo {
        CodeSignInfo {
            team_id: team.to_string(),
            authorities: authorities.iter().map(|value| value.to_string()).collect(),
        }
    }

    #[test]
    fn ad_hoc_app_accepts_an_ad_hoc_release_checked_by_checksum() {
        assert!(signature_policy(&info("not set", &[]), &info("not set", &[])).is_ok());
    }

    #[test]
    fn developer_id_app_requires_the_same_team() {
        let current = info("ABCDE12345", &["Developer ID Application: Themis (ABCDE12345)"]);
        assert!(signature_policy(&current, &info("not set", &[])).is_err());
        assert!(signature_policy(&current, &info("ZZZZZ99999", &["Developer ID Application: Other (ZZZZZ99999)"])).is_err());
        assert!(signature_policy(&current, &info("ABCDE12345", &["Apple Development: dev"])).is_err());
        assert!(signature_policy(&current, &info("ABCDE12345", &["Developer ID Application: Themis (ABCDE12345)"])).is_ok());
    }
}
