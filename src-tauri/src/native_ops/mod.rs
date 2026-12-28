use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, WebviewWindow};
use tokio::process::Command;

pub(super) const GIT_TIMEOUT: Duration = Duration::from_secs(15);
pub(super) const GIT_STATUS_TIMEOUT: Duration = Duration::from_secs(60);
pub(super) const GIT_WRITE_TIMEOUT: Duration = Duration::from_secs(120);
pub(super) const GIT_READ_TIMEOUT: Duration = Duration::from_secs(10);
pub(super) const WORKSPACE_LIST_TIMEOUT: Duration = Duration::from_secs(60);
pub(super) const GH_READ_TIMEOUT: Duration = Duration::from_secs(25);
pub(super) const GH_CREATE_TIMEOUT: Duration = Duration::from_secs(90);
pub(super) const PUSH_TIMEOUT: Duration = Duration::from_secs(120);
pub(super) const MANAGED_WORKTREE_REQUIRED: &str = "Git mutation requires a managed Peacock worktree";
pub(super) const MANAGED_PULL_REQUEST_REQUIRED: &str = "Pull requests require a managed Peacock worktree";
pub(super) const DIFF_MAX_BYTES: usize = 4 * 1024 * 1024;
pub(super) const UNTRACKED_LIMIT: usize = 200;
pub(super) const WORKSPACE_FILE_LIMIT: usize = 100_000;
pub(super) const SCAN_MAX_DEPTH: usize = 12;
pub(super) const PREVIEW_TEXT_LIMIT: usize = 2 * 1024 * 1024;
pub(super) const CONFIRM_APPROVAL_TTL: Duration = Duration::from_secs(120);


mod git;
mod link_preview;
mod onboarding;
mod pr;
mod usage;
mod workspace;
#[cfg(test)]
mod tests;

pub use git::*;
pub use link_preview::*;
pub use onboarding::*;
pub use pr::*;
pub use usage::*;
pub use workspace::*;

pub(crate) fn ensure_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != crate::lifecycle::MAIN_WINDOW {
        return Err("This command is only available from the main window".into());
    }
    Ok(())
}

pub(super) static CONFIRM_APPROVAL: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
pub(super) static INSTALL_GJC_RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(crate) fn require_destructive_approval() -> Result<(), String> {
    if native_smoke_mode() {
        return Ok(());
    }
    let mut slot = CONFIRM_APPROVAL
        .lock()
        .map_err(|_| "confirmation state unavailable".to_string())?;
    let granted = slot.take();
    if granted.is_some_and(|at| at.elapsed() <= CONFIRM_APPROVAL_TTL) {
        return Ok(());
    }
    Err("이 작업은 확인이 필요합니다.".into())
}

#[tauri::command]
pub async fn native_confirm_destructive(
    window: WebviewWindow,
    app: AppHandle,
    message: String,
    detail: Option<String>,
) -> Result<bool, String> {
    ensure_main(&window)?;
    let message = message.trim();
    if message.is_empty() || message.chars().count() > 2_000 {
        return Err("Confirmation message is invalid".into());
    }
    let detail = detail
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    if let Some(detail) = detail.as_deref() {
        if detail.chars().count() > 8_000 || detail.contains('\0') {
            return Err("Confirmation detail is invalid".into());
        }
    }
    let confirmed = crate::confirm_dialog::ask(&app, message.to_string(), detail).await?;
    if confirmed {
        if let Ok(mut slot) = CONFIRM_APPROVAL.lock() {
            *slot = Some(std::time::Instant::now());
        }
    }
    Ok(confirmed)
}

#[derive(Debug)]
pub(crate) struct SingleFlight {
    flag: &'static std::sync::atomic::AtomicBool,
}

impl SingleFlight {
    pub(crate) fn acquire(
        flag: &'static std::sync::atomic::AtomicBool,
        busy: &str,
    ) -> Result<Self, String> {
        flag.compare_exchange(
            false,
            true,
            std::sync::atomic::Ordering::SeqCst,
            std::sync::atomic::Ordering::SeqCst,
        )
        .map(|_| Self { flag })
        .map_err(|_| busy.to_string())
    }
}

impl Drop for SingleFlight {
    fn drop(&mut self) {
        self.flag
            .store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

pub(super) fn app_data(app: &AppHandle) -> Result<PathBuf, String> {
    #[cfg(debug_assertions)]
    if native_smoke_mode() {
        let path = std::env::var_os("PEACOCK_NATIVE_SMOKE_DATA").map(PathBuf::from)
            .filter(|path| path.is_absolute() && path.is_dir())
            .ok_or_else(|| "Smoke mode requires an isolated data directory".to_string())?;
        return Ok(path);
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("app data directory unavailable: {error}"))?;
    fs::create_dir_all(&dir).map_err(|error| format!("create app data directory: {error}"))?;
    Ok(dir)
}

pub(super) fn safe_store_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.len() > 128
        || name.starts_with('.')
        || !name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
        || name.contains("..")
    {
        return Err("invalid storage name".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn native_store_read(
    window: WebviewWindow,
    app: AppHandle,
    name: String,
) -> Result<Option<String>, String> {
    ensure_main(&window)?;
    safe_store_name(&name)?;
    let path = app_data(&app)?.join(&name);
    match fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("read {}: {error}", path.display())),
    }
}

pub(super) fn stored_setup_scripts(content: &str) -> Vec<String> {
    let Ok(value) = serde_json::from_str::<Value>(content) else {
        return Vec::new();
    };
    let map = value
        .get("projects")
        .and_then(Value::as_object)
        .or_else(|| value.as_object());
    let Some(map) = map else {
        return Vec::new();
    };
    let mut scripts = Vec::new();
    for entry in map.values() {
        if let Some(script) = entry.get("setupScript").and_then(Value::as_str) {
            if !script.trim().is_empty() {
                scripts.push(script.to_string());
            }
        }
    }
    scripts.sort();
    scripts
}

pub(super) fn stored_project_settings(content: &str, root: &str) -> Option<Value> {
    let value: Value = serde_json::from_str(content).ok()?;
    let map = value
        .get("projects")
        .and_then(Value::as_object)
        .or_else(|| value.as_object())?;
    if let Some(entry) = map.get(root) {
        return Some(entry.clone());
    }
    let canonical = fs::canonicalize(root).ok();
    if let Some(canonical) = canonical.as_ref() {
        if let Some(entry) = map.get(canonical.to_string_lossy().as_ref()) {
            return Some(entry.clone());
        }
        for (key, entry) in map {
            if fs::canonicalize(key).ok().as_ref() == Some(canonical) {
                return Some(entry.clone());
            }
        }
    }
    None
}

#[tauri::command]
pub async fn native_store_write(
    window: WebviewWindow,
    app: AppHandle,
    name: String,
    content: String,
) -> Result<(), String> {
    ensure_main(&window)?;
    safe_store_name(&name)?;
    let dir = app_data(&app)?;
    let path = dir.join(&name);
    if name == "project-settings.json" {
        let previous = fs::read_to_string(&path).unwrap_or_default();
        let next_scripts = stored_setup_scripts(&content);
        let changed = next_scripts != stored_setup_scripts(&previous);
        if changed && !next_scripts.is_empty() {
            require_destructive_approval()?;
        }
    }
    let temporary = dir.join(format!(".{}.{}.{}.tmp", name, std::process::id(), SIGNIN_SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary).map_err(|error| format!("create temp file: {error}"))?;
    use std::io::Write;
    if let Err(error) = file.write_all(content.as_bytes()).and_then(|_| fs::rename(&temporary, &path)) {
        let _ = fs::remove_file(&temporary);
        return Err(format!("save {}: {error}", path.display()));
    }
    Ok(())
}

#[tauri::command]
pub async fn native_data_dir(window: WebviewWindow, app: AppHandle) -> Result<String, String> {
    ensure_main(&window)?;
    Ok(app_data(&app)?.to_string_lossy().into_owned())
}

pub(super) async fn reveal_in_file_manager(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        return run_reveal_command(
            "/usr/bin/open",
            vec![path.as_os_str().to_os_string()],
        )
        .await;
    }
    #[cfg(target_os = "windows")]
    {
        return run_reveal_command("explorer", vec![path.as_os_str().to_os_string()]).await;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let program = find_executable("xdg-open")
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_else(|| "xdg-open".to_string());
        return run_reveal_command(&program, vec![path.as_os_str().to_os_string()]).await;
    }
    #[allow(unreachable_code)]
    {
        let _ = path;
        Err("Revealing folders is not supported on this platform".into())
    }
}

pub(super) async fn run_reveal_command(
    program: &str,
    args: Vec<std::ffi::OsString>,
) -> Result<(), String> {
    let mut command = Command::new(program);
    command
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let status = tokio::time::timeout(Duration::from_secs(10), command.status())
        .await
        .map_err(|_| format!("open {program} timed out"))?
        .map_err(|error| format!("open {program}: {error}"))?;
    if !status.success() {
        return Err(format!("open {program} failed with exit {}", status.code().unwrap_or(-1)));
    }
    Ok(())
}

#[tauri::command]
pub async fn native_reveal_data_folder(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    ensure_main(&window)?;
    let dir = app_data(&app)?;
    reveal_in_file_manager(&dir).await
}

#[tauri::command]
pub fn native_smoke_mode() -> bool {
    cfg!(debug_assertions) && std::env::var("PEACOCK_NATIVE_SMOKE_URL").is_ok()
}

pub(super) async fn pasteboard_command(program: &str, input: Option<&str>) -> Result<String, String> {
    use tokio::io::AsyncWriteExt;
    let mut child = tokio::process::Command::new(program)
        .env("LC_CTYPE", "UTF-8")
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| format!("클립보드를 열지 못했습니다: {error}"))?;
    let stdin = child.stdin.take();
    let output = tokio::time::timeout(Duration::from_secs(5), async move {
        if let (Some(text), Some(mut stdin)) = (input, stdin) {
            stdin
                .write_all(text.as_bytes())
                .await
                .map_err(|error| format!("클립보드에 쓰지 못했습니다: {error}"))?;
            let _ = stdin.shutdown().await;
        }
        child
            .wait_with_output()
            .await
            .map_err(|error| format!("클립보드를 읽지 못했습니다: {error}"))
    })
    .await
    .map_err(|_| "클립보드 응답이 없습니다.".to_string())??;
    if !output.status.success() {
        return Err("클립보드 명령이 실패했습니다.".into());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[tauri::command]
pub async fn native_clipboard_write(window: WebviewWindow, text: String) -> Result<(), String> {
    ensure_main(&window)?;
    if text.len() > 16 * 1024 * 1024 {
        return Err("클립보드에 넣기에는 너무 큽니다.".into());
    }
    pasteboard_command("/usr/bin/pbcopy", Some(&text)).await.map(|_| ())
}

#[tauri::command]
pub async fn native_clipboard_read(window: WebviewWindow) -> Result<String, String> {
    ensure_main(&window)?;
    pasteboard_command("/usr/bin/pbpaste", None).await
}

#[tauri::command]
pub async fn native_read_dropped_image(
    window: WebviewWindow,
    path: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    native_read_dropped_image_impl(path).await
}

pub(super) async fn native_read_dropped_image_impl(path: String) -> Result<Value, String> {
    const MAX_BYTES: u64 = 10 * 1024 * 1024;
    let path = PathBuf::from(path);
    if !path.is_absolute() {
        return Err("이미지를 읽지 못했습니다.".into());
    }
    let link_info = fs::symlink_metadata(&path)
        .map_err(|_| "이미지를 읽지 못했습니다.".to_string())?;
    if link_info.file_type().is_symlink() {
        return Err("이미지를 읽지 못했습니다.".into());
    }
    let info = fs::metadata(&path).map_err(|_| "이미지를 읽지 못했습니다.".to_string())?;
    if !info.is_file() || info.len() == 0 || info.len() > MAX_BYTES {
        return Err("이미지를 읽지 못했습니다.".into());
    }
    let mime = image_mime(&path)
        .filter(|mime| matches!(*mime, "image/png" | "image/jpeg" | "image/webp" | "image/gif"))
        .ok_or_else(|| "지원하지 않는 이미지 형식입니다.".to_string())?;
    let bytes = fs::read(&path).map_err(|_| "이미지를 읽지 못했습니다.".to_string())?;
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("image");
    Ok(json!({"name": name, "mimeType": mime, "data": STANDARD.encode(bytes)}))
}

const ATTACHMENT_STORAGE_MAX_BYTES: usize = 25 * 1024 * 1024;
const ATTACHMENT_IMAGE_MAX_BYTES: usize = 10 * 1024 * 1024;

#[tauri::command]
pub async fn native_save_attachment(
    window: WebviewWindow,
    app: AppHandle,
    name: String,
    extension: Option<String>,
    data: String,
) -> Result<String, String> {
    ensure_main(&window)?;
    let dir = app_data(&app)?.join("attachments");
    fs::create_dir_all(&dir).map_err(|error| format!("create attachments: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }
    let base = Path::new(&name)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("attachment");
    let mut safe_base: String = base
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if safe_base.trim_matches('.').is_empty() {
        safe_base = "attachment".to_string();
    }
    let ext = extension
        .unwrap_or_default()
        .trim()
        .trim_start_matches('.')
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .take(16)
        .collect::<String>()
        .to_ascii_lowercase();
    let bytes = STANDARD
        .decode(data.as_bytes())
        .map_err(|error| format!("invalid attachment data: {error}"))?;
    let name_extension = Path::new(&safe_base)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let effective_extension = if ext.is_empty() {
        name_extension.as_str()
    } else {
        ext.as_str()
    };
    let image_extension = matches!(
        effective_extension,
        "png" | "jpg" | "jpeg" | "webp" | "gif"
    );
    let limit = if image_extension {
        ATTACHMENT_IMAGE_MAX_BYTES
    } else {
        ATTACHMENT_STORAGE_MAX_BYTES
    };
    if bytes.is_empty() || bytes.len() > limit {
        return Err(format!("attachment exceeds the {} MiB limit", limit / (1024 * 1024)));
    }
    let mut file_name = if ext.is_empty() {
        safe_base
    } else if safe_base.to_ascii_lowercase().ends_with(&format!(".{ext}")) {
        safe_base
    } else {
        format!("{safe_base}.{ext}")
    };
    if file_name.len() > 180 {
        file_name = file_name.chars().take(180).collect();
    }
    let mut random = [0u8; 12];
    getrandom::getrandom(&mut random).map_err(|error| format!("attachment name failed: {error}"))?;
    let nonce: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let path = dir.join(format!("{stamp}-{nonce}-{file_name}"));
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    use std::io::Write;
    let mut file = options
        .open(&path)
        .map_err(|error| format!("write attachment: {error}"))?;
    file.write_all(&bytes)
        .map_err(|error| format!("write attachment: {error}"))?;
    Ok(path.to_string_lossy().into_owned())
}


pub(super) fn reads_repository(args: &[&str]) -> bool {
    let mut index = 0;
    while matches!(args.get(index), Some(&"-C") | Some(&"-c")) {
        index += 2;
    }
    while args.get(index).is_some_and(|argument| argument.starts_with("--")) {
        index += 1;
    }
    matches!(
        args.get(index),
        Some(&"status" | &"diff" | &"rev-parse" | &"rev-list" | &"ls-files" | &"log" | &"show" | &"for-each-ref" | &"symbolic-ref" | &"merge-base" | &"cat-file")
    )
}

pub(super) async fn run_command(
    program: &str,
    args: &[&str],
    cwd: Option<&Path>,
    timeout: Duration,
) -> Result<(String, String, i32), String> {
    run_command_limited(program, args, cwd, Some(timeout)).await
}

pub(super) async fn run_command_limited(
    program: &str,
    args: &[&str],
    cwd: Option<&Path>,
    timeout: Option<Duration>,
) -> Result<(String, String, i32), String> {
    let reader = if program == "git" && reads_repository(args) { find_executable("git") } else { None };
    let mut command = match reader {
        Some(path) => Command::new(path),
        None => Command::new(program),
    };
    command
        .args(args)
        .env(
            "PATH",
            crate::runtime_path(
                &std::env::var("PATH").unwrap_or_default(),
                std::env::var_os("HOME").map(PathBuf::from).as_deref(),
            ),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(directory) = cwd {
        command.current_dir(directory);
    }
    if program == "git" {
        command.env("GIT_TERMINAL_PROMPT", "0");
    }
    if Path::new(program)
        .file_name()
        .and_then(|value| value.to_str())
        .is_some_and(|name| name == "gh" || name == "gh.exe")
    {
        for (key, value) in [
            ("GH_PROMPT_DISABLED", "1"),
            ("GH_NO_UPDATE_NOTIFIER", "1"),
            ("GH_NO_EXTENSION_UPDATE_NOTIFIER", "1"),
            ("GH_SPINNER_DISABLED", "1"),
            ("GH_HOST", "github.com"),
            ("GIT_TERMINAL_PROMPT", "0"),
            ("NO_COLOR", "1"),
        ] {
            command.env(key, value);
        }
    }
    let child = command
        .spawn()
        .map_err(|error| format!("failed to start {program}: {error}"))?;
    let output = match timeout {
        Some(limit) => tokio::time::timeout(limit, child.wait_with_output())
            .await
            .map_err(|_| format!("{program} timed out"))?,
        None => child.wait_with_output().await,
    }
    .map_err(|error| format!("{program} failed: {error}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    let clipped_stdout = if stdout.len() > DIFF_MAX_BYTES {
        let mut end = DIFF_MAX_BYTES;
        while end > 0 && !stdout.is_char_boundary(end) {
            end -= 1;
        }
        stdout[..end].to_string()
    } else {
        stdout
    };
    Ok((
        clipped_stdout,
        stderr,
        output.status.code().unwrap_or(-1),
    ))
}


pub(crate) fn find_executable(name: &str) -> Option<PathBuf> {
    let found = find_executable_for(name, std::env::var_os("HOME").map(PathBuf::from));
    if cfg!(target_os = "macos") && name == "git" && found.as_deref() == Some(Path::new("/usr/bin/git")) {
        return developer_git().or(found);
    }
    found
}

fn developer_git() -> Option<PathBuf> {
    static RESOLVED: std::sync::Mutex<Option<Option<PathBuf>>> = std::sync::Mutex::new(None);
    let mut resolved = RESOLVED.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(known) = resolved.as_ref() {
        if known.as_deref().is_none_or(crate::is_executable_file) {
            return known.clone();
        }
    }
    let found = std::process::Command::new("/usr/bin/xcrun")
        .args(["--find", "git"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|text| PathBuf::from(text.trim()))
        .filter(|path| path.is_absolute() && crate::is_executable_file(path));
    *resolved = Some(found.clone());
    found
}

pub(super) fn find_executable_for(name: &str, home: Option<PathBuf>) -> Option<PathBuf> {
    let file_name = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    };
    if let Some(path_var) = std::env::var_os("PATH") {
        for directory in std::env::split_paths(&path_var) {
            let candidate = directory.join(&file_name);
            if crate::is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    if let Some(login_path) = crate::login_shell_path() {
        for directory in std::env::split_paths(std::ffi::OsStr::new(&login_path)) {
            let candidate = directory.join(&file_name);
            if crate::is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    for directory in crate::runtime_directories(home.as_deref()) {
        let candidate = directory.join(&file_name);
        if crate::is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    let candidate = PathBuf::from("/usr/bin").join(&file_name);
    if crate::is_executable_file(&candidate) {
        return Some(candidate);
    }
    None
}


pub(super) fn create_private_directory(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().mode(0o700).create(path)
}

#[cfg(not(unix))]
pub(super) fn create_private_directory(path: &Path) -> std::io::Result<()> {
    fs::create_dir(path)
}

#[cfg(unix)]
pub(super) fn write_private_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)
}

#[cfg(not(unix))]
pub(super) fn write_private_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(bytes)
}

pub(super) fn random_hex(bytes: usize) -> Result<String, String> {
    let mut buffer = vec![0u8; bytes];
    getrandom::getrandom(&mut buffer).map_err(|error| format!("random source unavailable: {error}"))?;
    Ok(buffer.iter().map(|byte| format!("{byte:02x}")).collect())
}


#[tauri::command]
pub async fn native_open_external(
    window: WebviewWindow,
    url: String,
) -> Result<(), String> {
    ensure_main(&window)?;
    let url = external_http_url(&url)?;
    let (_, stderr, code) = run_command(
        "/usr/bin/open",
        &[&url],
        None,
        Duration::from_secs(10),
    )
    .await?;
    if code != 0 {
        return Err(if stderr.trim().is_empty() {
            "Could not open link".into()
        } else {
            stderr.trim().to_string()
        });
    }
    Ok(())
}

#[tauri::command]
pub async fn native_create_dir(
    window: WebviewWindow,
    path: String,
) -> Result<(), String> {
    ensure_main(&window)?;
    if path.contains('\0') {
        return Err("Directory path is invalid".into());
    }
    let target = PathBuf::from(&path);
    if !target.is_absolute() {
        return Err("Directory path must be absolute".into());
    }
    std::fs::create_dir_all(&target).map_err(|error| format!("failed to create directory: {error}"))
}

#[tauri::command]
pub async fn native_reveal_folder(
    window: WebviewWindow,
    path: String,
) -> Result<(), String> {
    ensure_main(&window)?;
    let resolved = fs::canonicalize(&path).map_err(|error| format!("Folder unavailable: {error}"))?;
    if !resolved.is_dir() {
        return Err("Folder is not a directory".into());
    }
    reveal_in_file_manager(&resolved)
        .await
        .map_err(|error| format!("Could not reveal folder: {error}"))
}

pub(super) fn external_http_url(input: &str) -> Result<String, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("Invalid URL".into());
    }
    let rest = trimmed
        .strip_prefix("https://")
        .ok_or_else(|| "URL must use https".to_string())?;
    let host = rest.split('/').next().unwrap_or_default();
    if host.is_empty() || host.contains(char::is_whitespace) {
        return Err("Invalid URL host".into());
    }
    Ok(trimmed.to_string())
}


#[tauri::command]
pub async fn native_open_screen_recording_settings(window: WebviewWindow) -> Result<(), String> {
    ensure_main(&window)?;
    let program = find_executable("open")
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "/usr/bin/open".to_string());
    let args = vec![
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture".to_string(),
    ];
    let (_, stderr, code) = run_isolated_command(
        &program,
        &args,
        None,
        Duration::from_secs(10),
    )
    .await?;
    if code != 0 {
        return Err(if stderr.trim().is_empty() {
            format!("failed to open screen recording settings: exit {code}")
        } else {
            stderr.trim().to_string()
        });
    }
    Ok(())
}


const PASTE_IMAGE_MAX_BYTES: usize = 25 * 1024 * 1024;

pub(super) fn pasted_image_extension(mime_type: &str) -> Option<&'static str> {
    match mime_type {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        _ => None,
    }
}

#[tauri::command]
pub async fn native_save_pasted_image(
    window: WebviewWindow,
    mime_type: String,
    data: String,
) -> Result<String, String> {
    ensure_main(&window)?;
    native_save_pasted_image_impl(mime_type, data).await
}

pub(super) async fn native_save_pasted_image_impl(mime_type: String, data: String) -> Result<String, String> {
    let extension =
        pasted_image_extension(&mime_type).ok_or_else(|| "Pasted image type is not supported".to_string())?;
    let bytes = STANDARD
        .decode(data.as_bytes())
        .map_err(|_| "Pasted image data is invalid".to_string())?;
    if bytes.is_empty() {
        return Err("Pasted image is empty".into());
    }
    if bytes.len() > PASTE_IMAGE_MAX_BYTES {
        return Err("Pasted image is too large".into());
    }
    let directory = std::env::temp_dir().join("peacock-paste");
    create_private_directory_all(&directory)
        .map_err(|error| format!("create paste directory: {error}"))?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or(0);
    let path = directory.join(format!("paste-{stamp}-{}.{extension}", random_hex(4)?));
    write_private_file(&path, &bytes).map_err(|error| format!("write pasted image: {error}"))?;
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(unix)]
pub(super) fn create_private_directory_all(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().recursive(true).mode(0o700).create(path)
}

#[cfg(not(unix))]
pub(super) fn create_private_directory_all(path: &Path) -> std::io::Result<()> {
    fs::create_dir_all(path)
}

