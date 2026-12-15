use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tokio::process::{ChildStdin, Command};

const GIT_TIMEOUT: Duration = Duration::from_secs(15);
const GIT_STATUS_TIMEOUT: Duration = Duration::from_secs(60);
const GIT_WRITE_TIMEOUT: Duration = Duration::from_secs(120);
const GIT_READ_TIMEOUT: Duration = Duration::from_secs(10);
const WORKSPACE_LIST_TIMEOUT: Duration = Duration::from_secs(60);
const GH_READ_TIMEOUT: Duration = Duration::from_secs(25);
const GH_CREATE_TIMEOUT: Duration = Duration::from_secs(90);
const PUSH_TIMEOUT: Duration = Duration::from_secs(120);
const MANAGED_WORKTREE_REQUIRED: &str = "Git mutation requires a managed Peacock worktree";
const MANAGED_PULL_REQUEST_REQUIRED: &str = "Pull requests require a managed Peacock worktree";
const DIFF_MAX_BYTES: usize = 4 * 1024 * 1024;
const UNTRACKED_LIMIT: usize = 200;
const WORKSPACE_FILE_LIMIT: usize = 100_000;
const SCAN_MAX_DEPTH: usize = 12;
const PREVIEW_TEXT_LIMIT: usize = 2 * 1024 * 1024;
const CONFIRM_APPROVAL_TTL: Duration = Duration::from_secs(120);

pub(crate) fn ensure_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != crate::lifecycle::MAIN_WINDOW {
        return Err("This command is only available from the main window".into());
    }
    Ok(())
}

static CONFIRM_APPROVAL: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
static INSTALL_GJC_RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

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
    let mut text = message.to_string();
    if let Some(detail) = detail.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        if detail.chars().count() > 8_000 || detail.contains('\0') {
            return Err("Confirmation detail is invalid".into());
        }
        text.push_str("\n\n");
        text.push_str(detail);
    }
    let confirmed = tokio::task::spawn_blocking(move || {
        use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
        app.dialog()
            .message(text)
            .title("Peacock")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancel)
            .blocking_show()
    })
    .await
    .map_err(|error| format!("confirmation dialog failed: {error}"))?;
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

fn app_data(app: &AppHandle) -> Result<PathBuf, String> {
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

fn safe_store_name(name: &str) -> Result<(), String> {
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

fn stored_setup_scripts(content: &str) -> Vec<String> {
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

fn stored_project_settings(content: &str, root: &str) -> Option<Value> {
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

async fn reveal_in_file_manager(path: &Path) -> Result<(), String> {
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

async fn run_reveal_command(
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

async fn pasteboard_command(program: &str, input: Option<&str>) -> Result<String, String> {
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

async fn native_read_dropped_image_impl(path: String) -> Result<Value, String> {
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

#[tauri::command]
pub async fn native_inspect_workspace(
    window: WebviewWindow,
    workspace: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let path = PathBuf::from(&workspace);
    if !path.is_absolute() || !path.is_dir() {
        return Ok(json!({"broad": false, "git": false}));
    }
    let resolved = fs::canonicalize(&path).unwrap_or(path);
    let mut broad_paths = Vec::new();
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        broad_paths.push(home.clone());
        for name in ["Documents", "Desktop", "Downloads"] {
            broad_paths.push(home.join(name));
        }
    }
    let broad = resolved.parent().is_none()
        || broad_paths
            .iter()
            .any(|candidate| fs::canonicalize(candidate).unwrap_or_else(|_| candidate.clone()) == resolved);
    let git = run_command(
        "git",
        &[
            "-C",
            resolved.to_string_lossy().as_ref(),
            "rev-parse",
            "--git-common-dir",
        ],
        None,
        GIT_TIMEOUT,
    )
    .await
    .map(|(stdout, _, code)| code == 0 && !stdout.trim().is_empty())
    .unwrap_or(false);
    Ok(json!({"broad": broad, "git": git}))
}

async fn run_command(
    program: &str,
    args: &[&str],
    cwd: Option<&Path>,
    timeout: Duration,
) -> Result<(String, String, i32), String> {
    run_command_limited(program, args, cwd, Some(timeout)).await
}

async fn run_command_limited(
    program: &str,
    args: &[&str],
    cwd: Option<&Path>,
    timeout: Option<Duration>,
) -> Result<(String, String, i32), String> {
    let mut command = Command::new(program);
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

fn scan_workspace(workspace: &Path, limit: usize) -> Value {
    let skipped = [".git", ".hg", ".svn", "node_modules"];
    let mut files = Vec::new();
    let mut level: Vec<String> = vec![String::new()];
    for _depth in 0..=SCAN_MAX_DEPTH {
        if level.is_empty() {
            break;
        }
        let mut next = Vec::new();
        for relative in level {
            let directory = if relative.is_empty() {
                workspace.to_path_buf()
            } else {
                workspace.join(&relative)
            };
            let Ok(read) = fs::read_dir(&directory) else {
                continue;
            };
            let mut entries: Vec<_> = read.flatten().collect();
            entries.sort_by_key(|entry| entry.file_name());
            for entry in entries {
                let name = entry.file_name().to_string_lossy().into_owned();
                let child = if relative.is_empty() {
                    name.clone()
                } else {
                    format!("{relative}/{name}")
                };
                let Ok(file_type) = entry.file_type() else {
                    continue;
                };
                if file_type.is_dir() {
                    if !skipped.contains(&name.as_str()) {
                        next.push(child);
                    }
                } else if file_type.is_file() {
                    if files.len() == limit {
                        return json!({"files": files, "truncated": true, "source": "scan"});
                    }
                    files.push(child);
                }
            }
        }
        level = next;
    }
    json!({"files": files, "truncated": false, "source": "scan"})
}

async fn git_workspace_files(root: &str, limit: usize) -> Option<(Vec<String>, bool)> {
    use tokio::io::AsyncReadExt;
    let mut child = Command::new("git")
        .args([
            "-C",
            root,
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
        ])
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let mut seen: HashSet<String> = HashSet::new();
    let mut files: Vec<String> = Vec::new();
    let mut pending: Vec<u8> = Vec::new();
    let mut truncated = false;
    let mut chunk = vec![0u8; 64 * 1024];
    let scan = async {
        'read: loop {
            let count = stdout.read(&mut chunk).await.ok()?;
            if count == 0 {
                break;
            }
            pending.extend_from_slice(&chunk[..count]);
            while let Some(end) = pending.iter().position(|byte| *byte == 0) {
                let entry: Vec<u8> = pending.drain(..=end).collect();
                let name = String::from_utf8_lossy(&entry[..entry.len() - 1]).into_owned();
                if name.is_empty() || !seen.insert(name.clone()) {
                    continue;
                }
                if files.len() == limit {
                    truncated = true;
                    break 'read;
                }
                files.push(name);
            }
        }
        Some(())
    };
    tokio::time::timeout(WORKSPACE_LIST_TIMEOUT, scan).await.ok()??;
    if truncated {
        let _ = child.start_kill();
        let _ = child.wait().await;
        return Some((files, true));
    }
    let status = child.wait().await.ok()?;
    if !status.success() {
        return None;
    }
    Some((files, false))
}

#[tauri::command]
pub async fn native_workspace_files(
    window: WebviewWindow,
    workspace: String,
    limit: Option<usize>,
) -> Result<Value, String> {
    ensure_main(&window)?;
    native_workspace_files_impl(workspace, limit).await
}

async fn native_workspace_files_impl(
    workspace: String,
    limit: Option<usize>,
) -> Result<Value, String> {
    let root = PathBuf::from(&workspace);
    let limit = limit.unwrap_or(WORKSPACE_FILE_LIMIT).max(1);
    if !root.is_dir() {
        return Err("Workspace must be an existing directory".into());
    }
    let root_text = root.to_string_lossy().into_owned();
    let key = (root_text.clone(), limit);
    if let Some(hit) = workspace_list_cache()
        .lock()
        .ok()
        .and_then(|cache| cache.get(&key, std::time::Instant::now()))
    {
        return Ok(hit);
    }
    let listed = if let Some((files, truncated)) = git_workspace_files(&root_text, limit).await {
        json!({"files": files, "truncated": truncated, "source": "git"})
    } else {
        let workspace_owned = root.clone();
        tauri::async_runtime::spawn_blocking(move || scan_workspace(&workspace_owned, limit))
            .await
            .map_err(|error| format!("workspace scan failed: {error}"))?
    };
    if let Ok(mut cache) = workspace_list_cache().lock() {
        cache.put(key, std::time::Instant::now(), listed.clone());
    }
    Ok(listed)
}

const WORKSPACE_LIST_CACHE_TTL: Duration = Duration::from_secs(10);

#[derive(Default)]
struct WorkspaceListCache {
    entries: std::collections::HashMap<(String, usize), (std::time::Instant, Value)>,
}

impl WorkspaceListCache {
    fn get(&self, key: &(String, usize), now: std::time::Instant) -> Option<Value> {
        self.entries.get(key).and_then(|(stored, value)| {
            (now.saturating_duration_since(*stored) < WORKSPACE_LIST_CACHE_TTL).then(|| value.clone())
        })
    }

    fn put(&mut self, key: (String, usize), now: std::time::Instant, value: Value) {
        self.entries
            .retain(|_, (stored, _)| now.saturating_duration_since(*stored) < WORKSPACE_LIST_CACHE_TTL);
        self.entries.insert(key, (now, value));
    }
}

fn workspace_list_cache() -> &'static std::sync::Mutex<WorkspaceListCache> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<WorkspaceListCache>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(WorkspaceListCache::default()))
}

fn mime_for_path(path: &Path) -> Option<&'static str> {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    Some(match extension.as_str() {
        "txt" => "text/plain",
        "md" | "markdown" => "text/markdown",
        "json" => "application/json",
        "yaml" | "yml" => "application/yaml",
        "toml" => "application/toml",
        "xml" => "application/xml",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "css" | "scss" => "text/css",
        "js" | "jsx" | "mjs" | "cjs" => "text/javascript",
        "ts" | "tsx" => "text/typescript",
        "py" => "text/x-python",
        "rb" => "text/x-ruby",
        "go" => "text/x-go",
        "rs" => "text/x-rust",
        "java" => "text/x-java-source",
        "kt" | "kts" => "text/x-kotlin",
        "swift" => "text/x-swift",
        "c" | "h" => "text/x-c",
        "cc" | "cpp" | "hpp" => "text/x-c++",
        "sh" | "bash" | "zsh" | "fish" => "text/x-shellscript",
        "sql" => "application/sql",
        "graphql" => "application/graphql",
        "ini" | "conf" | "config" | "properties" => "text/plain",
        _ => return None,
    })
}

fn image_mime(path: &Path) -> Option<&'static str> {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    Some(match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        _ => return None,
    })
}

#[tauri::command]
pub async fn native_preview_file(
    window: WebviewWindow,
    workspace: String,
    file_path: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    native_preview_file_impl(workspace, file_path).await
}

async fn native_preview_file_impl(workspace: String, file_path: String) -> Result<Value, String> {
    let workspace_path = fs::canonicalize(&workspace)
        .map_err(|error| format!("workspace unavailable: {error}"))?;
    let requested = if Path::new(&file_path).is_absolute() {
        PathBuf::from(&file_path)
    } else {
        workspace_path.join(&file_path)
    };
    let resolved = fs::canonicalize(&requested)
        .map_err(|error| format!("preview target unavailable: {error}"))?;
    if resolved != workspace_path && !resolved.starts_with(&workspace_path) {
        return Err("Preview file must be inside the session workspace".into());
    }
    let info = fs::metadata(&resolved).map_err(|error| format!("preview target unavailable: {error}"))?;
    if !info.is_file() {
        return Err("Preview target is not a file".into());
    }
    let name = resolved
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_default();
    let size = info.len();
    let extension = resolved
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let base = |kind: &str, mime: &str| {
        json!({
            "path": resolved.to_string_lossy(),
            "name": name,
            "kind": kind,
            "mimeType": mime,
            "size": size
        })
    };
    if let Some(mime) = image_mime(&resolved) {
        if size > 20 * 1024 * 1024 {
            return Err("Image preview exceeds 20 MiB".into());
        }
        let bytes = fs::read(&resolved).map_err(|error| format!("read image: {error}"))?;
        let mut value = base("image", mime);
        value["dataUrl"] = Value::String(format!("data:{mime};base64,{}", STANDARD.encode(bytes)));
        return Ok(value);
    }
    if extension == "pdf" {
        if size > 30 * 1024 * 1024 {
            return Err("PDF preview exceeds 30 MiB".into());
        }
        let bytes = fs::read(&resolved).map_err(|error| format!("read pdf: {error}"))?;
        let mut value = base("pdf", "application/pdf");
        value["dataUrl"] = Value::String(format!(
            "data:application/pdf;base64,{}",
            STANDARD.encode(bytes)
        ));
        return Ok(value);
    }
    if let Some(mime) = mime_for_path(&resolved) {
        if size as usize > PREVIEW_TEXT_LIMIT {
            return Err("Text preview exceeds 2 MiB".into());
        }
        let content = String::from_utf8_lossy(&fs::read(&resolved).map_err(|error| format!("read file: {error}"))?)
            .into_owned();
        let kind = if extension == "md" || extension == "markdown" {
            "markdown"
        } else if extension == "html" || extension == "htm" {
            "html"
        } else {
            "text"
        };
        let mut value = base(kind, mime);
        value["content"] = Value::String(content);
        return Ok(value);
    }
    Ok(base("unsupported", "application/octet-stream"))
}

fn parse_status_header(header: &str) -> (String, Option<String>, i32, i32) {
    if let Some(rest) = header.strip_prefix("Initial commit on ") {
        return (rest.trim().to_string(), None, 0, 0);
    }
    if header.starts_with("HEAD (no branch)") {
        return (String::new(), None, 0, 0);
    }
    let Some((branch_part, upstream_part)) = header.split_once("...") else {
        return (header.trim().to_string(), None, 0, 0);
    };
    let branch = branch_part.trim().to_string();
    let mut upstream = upstream_part.trim().to_string();
    let mut ahead = 0;
    let mut behind = 0;
    if let Some(start) = upstream.find(" [") {
        let suffix = &upstream[start + 2..];
        let detail = suffix.trim_end_matches(']');
        for part in detail.split(',') {
            let part = part.trim();
            if let Some(value) = part.strip_prefix("ahead ") {
                ahead = value.parse().unwrap_or(0);
            } else if let Some(value) = part.strip_prefix("behind ") {
                behind = value.parse().unwrap_or(0);
            }
        }
        upstream = upstream[..start].trim().to_string();
    }
    let upstream = if upstream.is_empty() {
        None
    } else {
        Some(upstream)
    };
    (branch, upstream, ahead, behind)
}

fn status_snapshot(workspace: &str, stdout: &str) -> Value {
    let mut branch = String::new();
    let mut upstream: Option<String> = None;
    let mut ahead = 0;
    let mut behind = 0;
    let mut files = Vec::new();
    let entries: Vec<&str> = stdout.split('\0').filter(|entry| !entry.is_empty()).collect();
    let mut index = 0;
    while index < entries.len() {
        let entry = entries[index];
        index += 1;
        if let Some(header) = entry.strip_prefix("## ") {
            let parsed = parse_status_header(header);
            branch = parsed.0;
            upstream = parsed.1;
            ahead = parsed.2;
            behind = parsed.3;
            continue;
        }
        if entry.len() < 4 {
            continue;
        }
        let bytes = entry.as_bytes();
        let index_status = (bytes[0] as char).to_string();
        let working_tree = (bytes[1] as char).to_string();
        let file_path = entry[3..].to_string();
        if !file_path.contains('\r') && !file_path.contains('\n') && !file_path.contains('\0') {
            files.push(json!({
                "path": file_path,
                "index": index_status,
                "workingTree": working_tree
            }));
        }
        if index_status == "R" || index_status == "C" {
            index += 1;
        }
    }
    let mut value = json!({
        "workspace": workspace,
        "branch": branch,
        "ahead": ahead,
        "behind": behind,
        "files": files
    });
    if let Some(upstream) = upstream {
        value["upstream"] = Value::String(upstream);
    }
    value
}

async fn git_status_value(workspace: &str) -> Result<Value, String> {
    let (stdout, _, code) = run_command(
        "git",
        &[
            "-C",
            workspace,
            "status",
            "--porcelain=v1",
            "-z",
            "--branch",
        ],
        None,
        GIT_STATUS_TIMEOUT,
    )
    .await?;
    if code != 0 {
        return Ok(json!({
            "workspace": workspace,
            "branch": "",
            "ahead": 0,
            "behind": 0,
            "files": []
        }));
    }
    Ok(status_snapshot(workspace, &stdout))
}

#[tauri::command]
pub async fn native_git_status(
    window: WebviewWindow,
    workspace: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    git_status_value(&workspace).await
}

fn changed_files_from_diff(diff: &str) -> Vec<Value> {
    let mut files = Vec::new();
    for section in diff.split("diff --git ").skip(1) {
        let header = section.lines().next().unwrap_or("");
        let path = header
            .rfind(" b/")
            .map(|index| header[index + 3..].trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| header.to_string());
        files.push(json!({
            "id": path,
            "path": path,
            "patch": format!("diff --git {section}")
        }));
    }
    files
}

fn safe_git_path(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with('/')
        && !path.contains('\0')
        && !path.contains('\r')
        && !path.contains('\n')
        && !path.split('/').any(|segment| segment == "..")
}

#[tauri::command]
pub async fn native_git_diff(
    window: WebviewWindow,
    session_id: String,
    workspace: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let inside = run_command(
        "git",
        &["-C", &workspace, "rev-parse", "--is-inside-work-tree"],
        None,
        GIT_TIMEOUT,
    )
    .await
    .map(|(stdout, _, code)| code == 0 && stdout.trim() == "true")
    .unwrap_or(false);
    if !inside {
        return Ok(json!({
            "sessionId": session_id,
            "workspace": workspace,
            "files": [],
            "error": "이 작업 폴더는 Git 저장소가 아니어서 변경 내용을 볼 수 없습니다."
        }));
    }
    let tracked = run_command(
        "git",
        &["-C", &workspace, "diff", "--no-ext-diff", "HEAD"],
        None,
        GIT_TIMEOUT,
    )
    .await;
    let mut files = match tracked {
        Ok((stdout, _, code)) if code == 0 => changed_files_from_diff(&stdout),
        Ok((stdout, _, _)) if !stdout.is_empty() => changed_files_from_diff(&stdout),
        Ok(_) => {
            let fallback = run_command(
                "git",
                &["-C", &workspace, "diff", "--no-ext-diff", "--cached"],
                None,
                GIT_TIMEOUT,
            )
            .await
            .map(|(stdout, _, code)| {
                if code == 0 || !stdout.is_empty() {
                    changed_files_from_diff(&stdout)
                } else {
                    Vec::new()
                }
            })
            .unwrap_or_default();
            fallback
        }
        Err(error) => {
            return Ok(json!({
                "sessionId": session_id,
                "workspace": workspace,
                "files": [],
                "error": error
            }));
        }
    };
    if let Ok((stdout, _, code)) = run_command(
        "git",
        &[
            "-C",
            &workspace,
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
        ],
        None,
        GIT_TIMEOUT,
    )
    .await
    {
        if code == 0 {
            for file in stdout
                .split('\0')
                .filter(|entry| !entry.is_empty())
                .take(UNTRACKED_LIMIT)
            {
                if let Ok((diff, _, _)) = run_command(
                    "git",
                    &[
                        "-C",
                        &workspace,
                        "diff",
                        "--no-ext-diff",
                        "--no-index",
                        "--",
                        "/dev/null",
                        file,
                    ],
                    None,
                    GIT_TIMEOUT,
                )
                .await
                {
                    let normalized = file.replace('\\', "/");
                    for mut entry in changed_files_from_diff(&diff) {
                        entry["id"] = Value::String(file.to_string());
                        entry["path"] = Value::String(normalized.clone());
                        files.push(entry);
                    }
                }
            }
        }
    }
    Ok(json!({
        "sessionId": session_id,
        "workspace": workspace,
        "files": files
    }))
}

async fn validate_paths(workspace: &str, paths: &[String]) -> Result<(), String> {
    if paths.is_empty() || paths.len() > 500 {
        return Err("Paths are required".into());
    }
    if paths.iter().any(|path| !safe_git_path(path)) {
        return Err("Path is not an eligible repository-relative changed file".into());
    }
    let status = git_status_value(workspace).await?;
    let allowed: HashSet<&str> = status
        .get("files")
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| entry.get("path").and_then(Value::as_str))
                .collect()
        })
        .unwrap_or_default();
    if paths.iter().any(|path| !allowed.contains(path.as_str())) {
        return Err("Path is not an eligible repository-relative changed file".into());
    }
    Ok(())
}

async fn managed_worktree_root(workspace: &str, requirement: &str) -> Result<PathBuf, String> {
    managed_worktree(workspace, requirement)
        .await
        .map(|(root, _)| root)
}

async fn managed_worktree(workspace: &str, requirement: &str) -> Result<(PathBuf, PathBuf), String> {
    let candidate = PathBuf::from(workspace);
    if !candidate.is_absolute() || !candidate.is_dir() {
        return Err(requirement.into());
    }
    let resolved = fs::canonicalize(&candidate).map_err(|_| requirement.to_string())?;
    let resolved_text = resolved.to_string_lossy().into_owned();
    let (stdout, _, code) = run_command(
        "git",
        &[
            "-C",
            &resolved_text,
            "rev-parse",
            "--show-toplevel",
            "--git-dir",
            "--git-common-dir",
        ],
        None,
        GIT_TIMEOUT,
    )
    .await?;
    let reported: Vec<&str> = stdout.lines().map(str::trim).collect();
    if code != 0 || reported.len() < 3 || reported.iter().take(3).any(|line| line.is_empty()) {
        return Err(requirement.into());
    }
    let resolve_reported = |value: &str| -> Option<PathBuf> {
        let path = PathBuf::from(value);
        let absolute = if path.is_absolute() { path } else { resolved.join(path) };
        fs::canonicalize(absolute).ok()
    };
    let top_level = resolve_reported(reported[0]).ok_or_else(|| requirement.to_string())?;
    if top_level != resolved {
        return Err("Managed worktree path verification failed".into());
    }
    let git_dir = resolve_reported(reported[1]).ok_or_else(|| requirement.to_string())?;
    let common_dir = resolve_reported(reported[2]).ok_or_else(|| requirement.to_string())?;
    if git_dir == common_dir {
        return Err(requirement.into());
    }
    let source = match (common_dir.file_name().and_then(|name| name.to_str()), common_dir.parent()) {
        (Some(".git"), Some(parent)) => parent.to_path_buf(),
        _ => return Err(requirement.into()),
    };
    let (Some(source_parent), Some(source_name)) = (
        source.parent(),
        source.file_name().and_then(|name| name.to_str()),
    ) else {
        return Err(requirement.into());
    };
    let home = source_parent.join(format!("{source_name}.gajae-worktrees"));
    let home = fs::canonicalize(&home).map_err(|_| requirement.to_string())?;
    if resolved.parent() != Some(home.as_path()) || resolved.file_name().is_none() {
        return Err(requirement.into());
    }
    Ok((resolved, source))
}

#[tauri::command]
pub async fn native_git_stage(
    window: WebviewWindow,
    workspace: String,
    paths: Vec<String>,
) -> Result<Value, String> {
    ensure_main(&window)?;
    native_git_stage_impl(workspace, paths).await
}

async fn native_git_stage_impl(workspace: String, paths: Vec<String>) -> Result<Value, String> {
    let root = managed_worktree_root(&workspace, MANAGED_WORKTREE_REQUIRED).await?;
    let root_text = root.to_string_lossy().into_owned();
    validate_paths(&root_text, &paths).await?;
    let mut args = vec!["-C", root_text.as_str(), "add", "--"];
    args.extend(paths.iter().map(String::as_str));
    let (_, stderr, code) = run_command("git", &args, None, GIT_WRITE_TIMEOUT).await?;
    if code != 0 {
        return Err(format!("git add failed: {}", stderr.trim()));
    }
    git_status_value(&root_text).await
}

#[tauri::command]
pub async fn native_git_unstage(
    window: WebviewWindow,
    workspace: String,
    paths: Vec<String>,
) -> Result<Value, String> {
    ensure_main(&window)?;
    native_git_unstage_impl(workspace, paths).await
}

async fn native_git_unstage_impl(workspace: String, paths: Vec<String>) -> Result<Value, String> {
    let root = managed_worktree_root(&workspace, MANAGED_WORKTREE_REQUIRED).await?;
    let root_text = root.to_string_lossy().into_owned();
    validate_paths(&root_text, &paths).await?;
    let mut args = vec!["-C", root_text.as_str(), "restore", "--staged", "--"];
    args.extend(paths.iter().map(String::as_str));
    let (_, stderr, code) = run_command("git", &args, None, GIT_WRITE_TIMEOUT).await?;
    if code != 0 {
        return Err(format!("git restore --staged failed: {}", stderr.trim()));
    }
    git_status_value(&root_text).await
}

#[tauri::command]
pub async fn native_git_commit(
    window: WebviewWindow,
    workspace: String,
    message: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    native_git_commit_impl(workspace, message).await
}

async fn native_git_commit_impl(workspace: String, message: String) -> Result<Value, String> {
    let text = message.trim();
    if text.is_empty() || text.chars().count() > 512 {
        return Err("Commit message is required and bounded".into());
    }
    let root = managed_worktree_root(&workspace, MANAGED_WORKTREE_REQUIRED).await?;
    let root_text = root.to_string_lossy().into_owned();
    let (_, stderr, code) = run_command_limited(
        "git",
        &["-C", root_text.as_str(), "commit", "-m", text],
        None,
        None,
    )
    .await?;
    if code != 0 {
        return Err(format!("git commit failed: {}", stderr.trim()));
    }
    git_status_value(&root_text).await
}

async fn current_branch(workspace: &str) -> Result<String, String> {
    let (stdout, _, code) = run_command(
        "git",
        &["-C", workspace, "branch", "--show-current"],
        None,
        GIT_TIMEOUT,
    )
    .await?;
    if code != 0 {
        return Err("Could not determine the current branch".into());
    }
    Ok(stdout.trim().to_string())
}

async fn default_branch(workspace: &str) -> Option<String> {
    let (stdout, _, code) = run_command(
        "git",
        &[
            "-C",
            workspace,
            "symbolic-ref",
            "--short",
            "-q",
            "refs/remotes/origin/HEAD",
        ],
        None,
        GIT_TIMEOUT,
    )
    .await
    .ok()?;
    if code != 0 {
        return None;
    }
    let reference = stdout.trim();
    reference
        .strip_prefix("origin/")
        .map(|value| value.to_string())
        .filter(|value| !value.is_empty())
}

async fn upstream_branch(workspace: &str) -> Option<String> {
    let (stdout, _, code) = run_command(
        "git",
        &[
            "-C",
            workspace,
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            "@{u}",
        ],
        None,
        GIT_TIMEOUT,
    )
    .await
    .ok()?;
    if code != 0 {
        return None;
    }
    let value = stdout.trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

pub(crate) fn find_executable(name: &str) -> Option<PathBuf> {
    find_executable_for(name, std::env::var_os("HOME").map(PathBuf::from))
}

fn find_executable_for(name: &str, home: Option<PathBuf>) -> Option<PathBuf> {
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

#[tauri::command]
pub async fn native_omp_config(
    window: WebviewWindow,
    app: AppHandle,
    args: Vec<String>,
    cwd: Option<String>,
) -> Result<String, String> {
    ensure_main(&window)?;
    let program = crate::host_exec::resolve_omp_for(&app)?;
    let mut full = vec!["config".to_string()];
    full.extend(args);
    let program_text = program.to_string_lossy().into_owned();
    let refs: Vec<&str> = full.iter().map(String::as_str).collect();
    let cwd_path = cwd.map(PathBuf::from).filter(|path| path.is_dir());
    let (stdout, stderr, code) = run_command(
        &program_text,
        &refs,
        cwd_path.as_deref(),
        Duration::from_secs(30),
    )
    .await?;
    if code != 0 {
        return Err(if stderr.trim().is_empty() {
            format!("omp config failed with exit {code}")
        } else {
            stderr.trim().to_string()
        });
    }
    Ok(stdout)
}

#[tauri::command]
pub async fn native_omp_version(window: WebviewWindow, app: AppHandle) -> Result<String, String> {
    ensure_main(&window)?;
    let program = crate::host_exec::resolve_omp_for(&app)?;
    let program_text = program.to_string_lossy().into_owned();
    let (stdout, stderr, code) =
        run_command(&program_text, &["--version"], None, Duration::from_secs(10)).await?;
    if code != 0 {
        return Err(if stderr.trim().is_empty() {
            format!("omp --version failed with exit {code}")
        } else {
            stderr.trim().to_string()
        });
    }
    Ok(stdout.trim().to_string())
}

fn resolve_workspace_file_path(workspace: &str, relative_path: &str) -> Result<PathBuf, String> {
    if relative_path.is_empty()
        || Path::new(&relative_path).is_absolute()
        || relative_path.contains('\0')
        || relative_path.contains('\r')
        || relative_path.contains('\n')
    {
        return Err("Mentioned file must be a workspace-relative path".into());
    }
    let root = fs::canonicalize(workspace).map_err(|error| format!("workspace unavailable: {error}"))?;
    let resolved = fs::canonicalize(root.join(relative_path))
        .map_err(|error| format!("mentioned file unavailable: {error}"))?;
    if resolved == root || !resolved.starts_with(&root) {
        return Err("Mentioned file must be inside the session workspace".into());
    }
    let info = fs::metadata(&resolved).map_err(|error| format!("mentioned file unavailable: {error}"))?;
    if !info.is_file() {
        return Err("Mentioned path is not a file".into());
    }
    Ok(resolved)
}

#[tauri::command]
pub async fn native_resolve_workspace_file(
    window: WebviewWindow,
    workspace: String,
    relative_path: String,
) -> Result<String, String> {
    ensure_main(&window)?;
    resolve_workspace_file_path(&workspace, &relative_path)
        .map(|resolved| resolved.to_string_lossy().into_owned())
}

const ATTACHMENT_MAX_BYTES: u64 = 25 * 1024 * 1024;

fn attachment_mime(path: &Path) -> &'static str {
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match extension.as_str() {
        "txt" | "ini" | "conf" | "config" | "properties" => "text/plain",
        "md" | "markdown" => "text/markdown",
        "json" => "application/json",
        "yaml" | "yml" => "application/yaml",
        "toml" => "application/toml",
        "xml" => "application/xml",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "scss" => "text/x-scss",
        "js" | "jsx" | "mjs" | "cjs" => "text/javascript",
        "ts" | "tsx" => "text/typescript",
        "py" => "text/x-python",
        "rb" => "text/x-ruby",
        "go" => "text/x-go",
        "rs" => "text/x-rust",
        "java" => "text/x-java-source",
        "kt" | "kts" => "text/x-kotlin",
        "swift" => "text/x-swift",
        "c" | "h" => "text/x-c",
        "cc" | "cpp" | "hpp" => "text/x-c++",
        "sh" | "bash" | "zsh" | "fish" => "text/x-shellscript",
        "sql" => "application/sql",
        "graphql" => "application/graphql",
        _ => "application/octet-stream",
    }
}

#[tauri::command]
pub async fn native_workspace_file_info(
    window: WebviewWindow,
    workspace: String,
    relative_path: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    native_workspace_file_info_impl(workspace, relative_path).await
}

async fn native_workspace_file_info_impl(
    workspace: String,
    relative_path: String,
) -> Result<Value, String> {
    let resolved = resolve_workspace_file_path(&workspace, &relative_path)?;
    let info = fs::metadata(&resolved).map_err(|error| format!("mentioned file unavailable: {error}"))?;
    let name = resolved
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_default();
    if info.len() > ATTACHMENT_MAX_BYTES {
        return Err(format!("{name} exceeds the 25 MiB limit"));
    }
    Ok(json!({
        "path": resolved.to_string_lossy(),
        "name": name,
        "mimeType": attachment_mime(&resolved),
        "size": info.len(),
    }))
}

fn pushes_to_upstream(branch: &str, upstream: Option<&str>) -> bool {
    if branch.is_empty() {
        return false;
    }
    let Some(upstream) = upstream else {
        return false;
    };
    match upstream.split_once('/') {
        Some((_, tail)) => tail == branch,
        None => upstream == branch,
    }
}

static GIT_PUSH_RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
pub async fn native_git_push(window: WebviewWindow, workspace: String) -> Result<Value, String> {
    ensure_main(&window)?;
    require_destructive_approval()?;
    let _flight = SingleFlight::acquire(&GIT_PUSH_RUNNING, "A git push is already in progress")?;
    native_git_push_impl(workspace).await
}

async fn native_git_push_impl(workspace: String) -> Result<Value, String> {
    let root = managed_worktree_root(&workspace, MANAGED_WORKTREE_REQUIRED).await?;
    let workspace = root.to_string_lossy().into_owned();
    let branch = current_branch(&workspace).await?;
    if branch.is_empty() {
        return Err("Cannot push a detached HEAD; check out a branch first".into());
    }
    if let Some(default) = default_branch(&workspace).await {
        if branch == default {
            return Err(format!(
                "Refusing to push the default branch ({branch}); push a work branch and open a pull request"
            ));
        }
    } else if branch == "main" || branch == "master" {
        return Err(format!(
            "Refusing to push the default branch ({branch}); push a work branch and open a pull request"
        ));
    }
    let upstream = upstream_branch(&workspace).await;
    let matches_upstream = pushes_to_upstream(&branch, upstream.as_deref());
    let args: Vec<&str> = if matches_upstream {
        vec!["-C", &workspace, "push"]
    } else {
        vec!["-C", &workspace, "push", "-u", "origin", "HEAD"]
    };
    let (_, stderr, code) = run_command("git", &args, None, PUSH_TIMEOUT).await?;
    if code != 0 {
        return Err(format!("git push failed: {}", stderr.trim()));
    }
    git_status_value(&workspace).await
}

const PULL_FIELDS: &str = "number,title,state,isDraft,url,author,headRefName,baseRefName,reviewDecision,updatedAt,statusCheckRollup";

const DETAIL_LIMIT: usize = 200;
const DETAIL_SCAN_LIMIT: usize = 1_000;

fn credential_run_end(chars: &[char], start: usize, accept: impl Fn(char) -> bool) -> usize {
    let mut end = start;
    while end < chars.len() && accept(chars[end]) {
        end += 1;
    }
    end
}

fn credential_end(chars: &[char], index: usize) -> Option<usize> {
    let literal = |offset: usize, text: &str| {
        text.chars()
            .enumerate()
            .all(|(position, expected)| chars.get(offset + position) == Some(&expected))
    };
    if chars[index] == 'g'
        && chars.get(index + 1) == Some(&'h')
        && matches!(chars.get(index + 2), Some('p' | 'o' | 'u' | 's' | 'r'))
        && chars.get(index + 3) == Some(&'_')
    {
        let end = credential_run_end(chars, index + 4, |ch| ch.is_ascii_alphanumeric());
        if end - (index + 4) >= 10 {
            return Some(end);
        }
    }
    if literal(index, "github_pat_") {
        let start = index + "github_pat_".len();
        let end = credential_run_end(chars, start, |ch| ch.is_ascii_alphanumeric() || ch == '_');
        if end - start >= 10 {
            return Some(end);
        }
    }
    let segment = |ch: char| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-';
    let first_end = credential_run_end(chars, index, segment);
    if first_end - index >= 30 && chars.get(first_end) == Some(&'.') {
        let second_start = first_end + 1;
        let second_end = credential_run_end(chars, second_start, segment);
        if second_end - second_start >= 20 && chars.get(second_end) == Some(&'.') {
            let third_start = second_end + 1;
            let third_end = credential_run_end(chars, third_start, segment);
            if third_end - third_start >= 20 {
                return Some(third_end);
            }
        }
    }
    None
}

fn redact_credentials(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut output = String::with_capacity(text.len());
    let mut index = 0;
    while index < chars.len() {
        if let Some(end) = credential_end(&chars, index) {
            output.push_str("[redacted]");
            index = end;
        } else {
            output.push(chars[index]);
            index += 1;
        }
    }
    output
}

fn redact_detail(text: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let scanned: String = collapsed.chars().take(DETAIL_SCAN_LIMIT).collect();
    let redacted = redact_credentials(&scanned);
    if redacted.chars().count() > DETAIL_LIMIT {
        format!("{}…", redacted.chars().take(DETAIL_LIMIT - 1).collect::<String>())
    } else {
        redacted
    }
}

fn github_cli_missing(lower: &str) -> bool {
    lower.contains("enoent")
        || lower.contains("command not found")
        || lower.contains("not recognized as an internal or external command")
        || (lower.contains("failed to start")
            && (lower.contains("no such file") || lower.contains("not found")))
}

fn classify_github_failure(message: &str) -> Value {
    let lower = message.to_lowercase();
    if github_cli_missing(&lower) {
        return json!({"state": "no-cli", "detail": "GitHub CLI(gh)를 찾을 수 없습니다."});
    }
    let reason = redact_detail(message);
    if ["gh auth login", "not logged", "authentication", "bad credentials", "http 401", "401 unauthorized"]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        return json!({
            "state": "unauthenticated",
            "detail": redact_detail(&format!("GitHub 인증이 필요합니다. {reason}"))
        });
    }
    if [
        "could not resolve host",
        "no such host",
        "dial tcp",
        "network is unreachable",
        "connection refused",
        "i/o timeout",
        "timed out",
        "timeout",
        "proxy",
        "tls handshake",
        "http 50",
        "http 429",
        "rate limit",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
    {
        return json!({
            "state": "unreachable",
            "detail": if reason.is_empty() { "GitHub에 연결할 수 없습니다.".to_string() } else { reason }
        });
    }
    json!({
        "state": "error",
        "detail": if reason.is_empty() { "GitHub 정보를 읽지 못했습니다.".to_string() } else { reason }
    })
}

fn parse_github_remote(url: &str) -> Option<(String, String)> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (host, path) = if let Some(rest) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .or_else(|| trimmed.strip_prefix("ssh://"))
        .or_else(|| trimmed.strip_prefix("git://"))
    {
        let (host_part, path_part) = rest.split_once('/')?;
        let host = host_part.rsplit('@').next().unwrap_or(host_part);
        let host = host.split(':').next().unwrap_or(host);
        (host.to_string(), path_part.to_string())
    } else {
        let (host_part, path_part) = trimmed.split_once(':')?;
        let host = host_part.rsplit('@').next().unwrap_or(host_part);
        (host.to_string(), path_part.to_string())
    };
    if host.to_lowercase() != "github.com" {
        return None;
    }
    let segments: Vec<&str> = path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    if segments.len() != 2 {
        return None;
    }
    let owner = segments[0];
    let name = segments[1].strip_suffix(".git").unwrap_or(segments[1]);
    if owner.is_empty() || name.is_empty() {
        return None;
    }
    Some((owner.to_string(), name.to_string()))
}

fn parse_pull(value: &Value) -> Value {
    let source = value.as_object();
    let field_str = |key: &str| -> String {
        source
            .and_then(|map| map.get(key))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let nested = |parent: &str, key: &str| -> String {
        source
            .and_then(|map| map.get(parent))
            .and_then(Value::as_object)
            .and_then(|map| map.get(key))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let state = match field_str("state").to_lowercase().as_str() {
        "open" => "open",
        "merged" => "merged",
        _ => "closed",
    };
    let review = match field_str("reviewDecision").trim().to_uppercase().as_str() {
        "APPROVED" => "approved",
        "CHANGES_REQUESTED" => "changes-requested",
        "REVIEW_REQUIRED" => "review-required",
        _ => "none",
    };
    let mut failing = 0u64;
    let mut pending = 0u64;
    let mut total = 0u64;
    if let Some(entries) = source
        .and_then(|map| map.get("statusCheckRollup"))
        .and_then(Value::as_array)
    {
        total = entries.len() as u64;
        for entry in entries {
            let status = entry
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_uppercase();
            let conclusion = entry
                .get("conclusion")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_uppercase();
            let state = entry
                .get("state")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_uppercase();
            if ["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "STALE"]
                .contains(&conclusion.as_str())
                || ["FAILURE", "ERROR"].contains(&state.as_str())
            {
                failing += 1;
            } else if (!status.is_empty() && status != "COMPLETED")
                || ["PENDING", "EXPECTED"].contains(&state.as_str())
            {
                pending += 1;
            }
        }
    }
    let ci_state = if total == 0 {
        "none"
    } else if failing > 0 {
        "failing"
    } else if pending > 0 {
        "pending"
    } else {
        "passing"
    };
    json!({
        "number": source.and_then(|map| map.get("number")).and_then(Value::as_u64).unwrap_or(0),
        "title": field_str("title"),
        "state": state,
        "draft": source.and_then(|map| map.get("isDraft")).and_then(Value::as_bool).unwrap_or(false),
        "url": field_str("url"),
        "author": nested("author", "login"),
        "headRefName": field_str("headRefName"),
        "baseRefName": field_str("baseRefName"),
        "review": review,
        "ci": {"state": ci_state, "total": total, "failing": failing, "pending": pending, "failedRuns": []},
        "updatedAt": field_str("updatedAt"),
    })
}

fn parse_pr_url(stdout: &str) -> Option<(String, u64)> {
    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some((prefix, number)) = trimmed.rsplit_once("/pull/") {
            if prefix.starts_with("https://github.com/") && !number.is_empty() {
                if let Ok(parsed) = number.parse::<u64>() {
                    return Some((trimmed.to_string(), parsed));
                }
            }
        }
    }
    None
}

async fn git_read(workspace: &str, args: &[&str]) -> Result<String, String> {
    let mut full = vec!["-C", workspace];
    full.extend_from_slice(args);
    let (stdout, stderr, code) = run_command("git", &full, None, GIT_READ_TIMEOUT).await?;
    if code != 0 {
        return Err(if stderr.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            stderr.trim().to_string()
        });
    }
    Ok(stdout)
}

async fn gh_json(workspace: &str, args: &[&str]) -> Result<Value, String> {
    let program = find_executable("gh")
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|| "gh".to_string());
    let (stdout, stderr, code) = run_command(&program, args, Some(Path::new(workspace)), GH_READ_TIMEOUT).await?;
    if code != 0 {
        let message = if !stderr.trim().is_empty() {
            stderr.trim().to_string()
        } else {
            stdout.trim().to_string()
        };
        return Err(message);
    }
    serde_json::from_str::<Value>(stdout.trim()).map_err(|error| format!("invalid gh json: {error}"))
}

async fn pr_open_pull(workspace: &str, repo: &str, branch: &str, fork: bool, owner: &str) -> Result<Option<Value>, String> {
    let fields = format!("{PULL_FIELDS},isCrossRepository,headRepositoryOwner");
    let listed = gh_json(
        workspace,
        &[
            "pr",
            "list",
            "--repo",
            repo,
            "--head",
            branch,
            "--state",
            "open",
            "--limit",
            "20",
            "--json",
            &fields,
        ],
    )
    .await?;
    if let Some(entries) = listed.as_array() {
        for entry in entries {
            let cross = entry.get("isCrossRepository").and_then(Value::as_bool).unwrap_or(false);
            let entry_owner = entry
                .get("headRepositoryOwner")
                .and_then(|value| value.get("login"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            let ours = if fork {
                cross && entry_owner.eq_ignore_ascii_case(owner)
            } else {
                !cross
            };
            if ours {
                return Ok(Some(parse_pull(entry)));
            }
        }
    }
    Ok(None)
}

async fn pr_locate(workspace: &str, branch: &str, owner: &str, name: &str) -> Result<Option<Value>, String> {
    let pushed_to = format!("{owner}/{name}");
    let info = gh_json(
        workspace,
        &["repo", "view", &pushed_to, "--json", "isFork,parent,defaultBranchRef"],
    )
    .await?;
    let own_default = info
        .get("defaultBranchRef")
        .and_then(|value| value.get("name"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let parent = info.get("parent");
    let parent_owner = parent
        .and_then(|value| value.get("owner"))
        .and_then(|value| value.get("login"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let parent_name = parent
        .and_then(|value| value.get("name"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let fork = info.get("isFork").and_then(Value::as_bool).unwrap_or(false)
        && !parent_owner.is_empty()
        && !parent_name.is_empty();
    let (repo, base) = if fork {
        let upstream_repo = format!("{parent_owner}/{parent_name}");
        let upstream = gh_json(
            workspace,
            &["repo", "view", &upstream_repo, "--json", "defaultBranchRef"],
        )
        .await?;
        let base = upstream
            .get("defaultBranchRef")
            .and_then(|value| value.get("name"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        (upstream_repo, base)
    } else {
        (pushed_to.clone(), own_default.clone())
    };
    if base.is_empty() {
        return Err("저장소의 기본 브랜치를 알 수 없습니다.".into());
    }
    if branch == base || branch == own_default {
        return Ok(None);
    }
    Ok(Some(json!({
        "repo": repo,
        "base": base,
        "branch": branch,
        "head": if fork { format!("{owner}:{branch}") } else { branch.to_string() },
        "fork": fork,
    })))
}

async fn pr_is_pushed(workspace: &str, remote: &str, branch: &str) -> bool {
    let reference = format!("refs/remotes/{remote}/{branch}");
    if git_read(workspace, &["rev-parse", "--verify", "--quiet", &reference])
        .await
        .is_err()
    {
        return false;
    }
    match git_read(workspace, &["rev-list", "--count", &format!("{reference}..HEAD")]).await {
        Ok(stdout) => stdout.trim().parse::<u64>().map(|count| count == 0).unwrap_or(false),
        Err(_) => false,
    }
}

async fn pr_latest_commit(workspace: &str) -> Value {
    match git_read(workspace, &["log", "-1", "--format=%s%x1f%b"]).await {
        Ok(stdout) => {
            let mut parts = stdout.split('\u{1f}');
            let subject = parts.next().unwrap_or_default().trim();
            let body = parts.collect::<Vec<_>>().join("\u{1f}");
            let body = body.trim();
            json!({
                "title": subject.chars().take(256).collect::<String>(),
                "body": body.chars().take(60_000).collect::<String>(),
            })
        }
        Err(_) => json!({"title": "", "body": ""}),
    }
}

async fn pr_find_inner(workspace: &str) -> Value {
    let branch = match git_read(workspace, &["branch", "--show-current"]).await {
        Ok(stdout) => stdout.trim().to_string(),
        Err(error) => {
            return json!({"state": "error", "detail": redact_detail(&error)});
        }
    };
    if branch.is_empty() {
        return json!({"state": "no-branch"});
    }
    let configured = git_read(workspace, &["config", "--get", &format!("branch.{branch}.remote")])
        .await
        .unwrap_or_default()
        .trim()
        .to_string();
    let remote = if configured.is_empty() || configured == "." {
        "origin".to_string()
    } else {
        configured
    };
    let remotes = match git_read(workspace, &["remote"]).await {
        Ok(stdout) => stdout,
        Err(error) => {
            return json!({"state": "error", "detail": redact_detail(&error)});
        }
    };
    let names: Vec<&str> = remotes.lines().map(str::trim).filter(|line| !line.is_empty()).collect();
    if names.is_empty() || !names.contains(&remote.as_str()) {
        return json!({"state": "no-remote"});
    }
    let url = match git_read(workspace, &["remote", "get-url", &remote]).await {
        Ok(stdout) => stdout.trim().to_string(),
        Err(_) => return json!({"state": "no-remote"}),
    };
    if url.is_empty() {
        return json!({"state": "no-remote"});
    }
    let Some((owner, name)) = parse_github_remote(&url) else {
        return json!({"state": "not-github", "remote": url});
    };
    let target = match pr_locate(workspace, &branch, &owner, &name).await {
        Ok(Some(target)) => target,
        Ok(None) => return json!({"state": "default-branch", "branch": branch}),
        Err(error) => return classify_github_failure(&error),
    };
    let repo = target.get("repo").and_then(Value::as_str).unwrap_or_default();
    let fork = target.get("fork").and_then(Value::as_bool).unwrap_or(false);
    let pull = match pr_open_pull(workspace, repo, &branch, fork, &owner).await {
        Ok(pull) => pull,
        Err(error) => return classify_github_failure(&error),
    };
    let pushed = pr_is_pushed(workspace, &remote, &branch).await;
    let draft = pr_latest_commit(workspace).await;
    json!({
        "state": "ok",
        "value": {"target": target, "pull": pull, "pushed": pushed, "draft": draft},
    })
}

#[cfg(unix)]
fn create_private_directory(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().mode(0o700).create(path)
}

#[cfg(not(unix))]
fn create_private_directory(path: &Path) -> std::io::Result<()> {
    fs::create_dir(path)
}

#[cfg(unix)]
fn write_private_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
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
fn write_private_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(bytes)
}

fn random_hex(bytes: usize) -> Result<String, String> {
    let mut buffer = vec![0u8; bytes];
    getrandom::getrandom(&mut buffer).map_err(|error| format!("random source unavailable: {error}"))?;
    Ok(buffer.iter().map(|byte| format!("{byte:02x}")).collect())
}

struct PullRequestBodyFile {
    directory: PathBuf,
    file: PathBuf,
}

impl PullRequestBodyFile {
    fn create(body: &str) -> Result<Self, String> {
        let directory = std::env::temp_dir().join(format!("peacock-pr-{}", random_hex(8)?));
        create_private_directory(&directory)
            .map_err(|error| format!("create pull request body directory: {error}"))?;
        let file = directory.join("body.md");
        let created = Self { directory, file };
        write_private_file(&created.file, body.as_bytes())
            .map_err(|error| format!("write pull request body: {error}"))?;
        Ok(created)
    }
}

impl Drop for PullRequestBodyFile {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.directory);
    }
}

fn same_pull_request_target(expected: &Value, actual: &Value) -> bool {
    ["repo", "base", "branch", "head"]
        .iter()
        .all(|key| expected.get(*key).and_then(Value::as_str) == actual.get(*key).and_then(Value::as_str))
        && expected.get("fork").and_then(Value::as_bool).unwrap_or(false)
            == actual.get("fork").and_then(Value::as_bool).unwrap_or(false)
}

#[tauri::command]
pub async fn native_pr_find(
    window: WebviewWindow,
    workspace: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    native_pr_find_impl(workspace).await
}

async fn native_pr_find_impl(workspace: String) -> Result<Value, String> {
    let root = managed_worktree_root(&workspace, MANAGED_PULL_REQUEST_REQUIRED).await?;
    Ok(pr_find_inner(&root.to_string_lossy()).await)
}

static PR_CREATE_RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
pub async fn native_pr_create(
    window: WebviewWindow,
    workspace: String,
    title: String,
    body: String,
    confirmed: Option<Value>,
) -> Result<Value, String> {
    ensure_main(&window)?;
    require_destructive_approval()?;
    let _flight = SingleFlight::acquire(&PR_CREATE_RUNNING, "A pull request creation is already in progress")?;
    native_pr_create_impl(workspace, title, body, confirmed).await
}

async fn native_pr_create_impl(
    workspace: String,
    title: String,
    body: String,
    confirmed: Option<Value>,
) -> Result<Value, String> {
    let title = title.trim().to_string();
    if title.is_empty() || title.contains('\n') || title.contains('\r') || title.chars().count() > 256 {
        return Err("Pull request title must be one line of at most 256 characters".into());
    }
    let body = body.replace("\r\n", "\n").trim_end().to_string();
    if body.chars().count() > 60_000 || body.contains('\0') {
        return Err("Pull request body must be at most 60000 characters".into());
    }
    let root = managed_worktree_root(&workspace, MANAGED_PULL_REQUEST_REQUIRED).await?;
    let workspace = root.to_string_lossy().into_owned();
    let found = pr_find_inner(&workspace).await;
    if found.get("state").and_then(Value::as_str) != Some("ok") {
        return Ok(found);
    }
    let value = found.get("value").cloned().unwrap_or_else(|| json!({}));
    let target = value.get("target").cloned().unwrap_or_else(|| json!({}));
    if let Some(expected) = confirmed.as_ref().filter(|expected| !expected.is_null()) {
        if !same_pull_request_target(expected, &target) {
            return Ok(json!({
                "state": "error",
                "detail": "확인한 뒤 대상이 바뀌었습니다. 다시 확인해 주세요.",
            }));
        }
    }
    if let Some(pull) = value.get("pull").filter(|pull| !pull.is_null()) {
        return Ok(json!({"state": "ok", "value": pull}));
    }
    let branch = target.get("branch").and_then(Value::as_str).unwrap_or_default().to_string();
    if value.get("pushed").and_then(Value::as_bool) != Some(true) {
        return Ok(json!({"state": "not-pushed", "branch": branch}));
    }
    let repo = target.get("repo").and_then(Value::as_str).unwrap_or_default();
    let base = target.get("base").and_then(Value::as_str).unwrap_or_default();
    let head = target.get("head").and_then(Value::as_str).unwrap_or_default();
    let program = find_executable("gh")
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|| "gh".to_string());
    let body_file = PullRequestBodyFile::create(&body)?;
    let body_path = body_file.file.to_string_lossy().into_owned();
    let result = run_command(
        &program,
        &[
            "pr",
            "create",
            "--repo",
            repo,
            "--head",
            head,
            "--base",
            base,
            "--title",
            &title,
            "--body-file",
            &body_path,
        ],
        Some(Path::new(&workspace)),
        GH_CREATE_TIMEOUT,
    )
    .await;
    drop(body_file);
    let (stdout, stderr, code) = match result {
        Ok(value) => value,
        Err(error) => return Ok(classify_github_failure(&error)),
    };
    if code != 0 {
        let message = if stderr.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            stderr.trim().to_string()
        };
        if message.to_lowercase().contains("already exists") {
            let fork = target.get("fork").and_then(Value::as_bool).unwrap_or(false);
            let owner = head.split(':').next().unwrap_or_default();
            if let Ok(Some(existing)) = pr_open_pull(&workspace, repo, &branch, fork, owner).await {
                return Ok(json!({"state": "ok", "value": existing}));
            }
        }
        return Ok(classify_github_failure(&message));
    }
    let Some((url, number)) = parse_pr_url(&stdout) else {
        return Ok(json!({
            "state": "error",
            "detail": redact_detail(&format!("gh가 PR 주소를 알려 주지 않았습니다: {stdout}")),
        }));
    };
    let summary = match gh_json(&workspace, &["pr", "view", &url, "--json", PULL_FIELDS]).await {
        Ok(view) => parse_pull(&view),
        Err(_) => json!({
            "number": number,
            "title": title,
            "state": "open",
            "draft": false,
            "url": url,
            "author": "",
            "headRefName": branch,
            "baseRefName": base,
            "review": "none",
            "ci": {"state": "none", "total": 0, "failing": 0, "pending": 0, "failedRuns": []},
            "updatedAt": "",
        }),
    };
    Ok(json!({"state": "ok", "value": summary}))
}

fn valid_tool_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
}

#[tauri::command]
pub async fn native_find_executable(
    window: WebviewWindow,
    name: String,
) -> Result<Option<String>, String> {
    ensure_main(&window)?;
    if !valid_tool_name(&name) {
        return Err("invalid executable name".into());
    }
    Ok(find_executable(&name).map(|path| path.to_string_lossy().into_owned()))
}

async fn run_isolated_command(
    program: &str,
    args: &[String],
    cwd: Option<&Path>,
    timeout: Duration,
) -> Result<(String, String, i32), String> {
    let mut command = Command::new(program);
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
    let child = command
        .spawn()
        .map_err(|error| format!("failed to start {program}: {error}"))?;
    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| format!("{program} timed out"))?
        .map_err(|error| format!("{program} failed: {error}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    Ok((stdout, stderr, output.status.code().unwrap_or(-1)))
}

#[tauri::command]
pub async fn native_program_version(
    window: WebviewWindow,
    program: String,
    args: Vec<String>,
) -> Result<String, String> {
    ensure_main(&window)?;
    let resolved = if program.contains('/') {
        let path = PathBuf::from(&program);
        if crate::is_executable_file(&path) {
            path
        } else {
            return Err(format!("{program} not found"));
        }
    } else {
        find_executable(&program).ok_or_else(|| format!("{program} not found"))?
    };
    let program_text = resolved.to_string_lossy().into_owned();
    let (stdout, stderr, code) = run_isolated_command(
        &program_text,
        &args,
        None,
        Duration::from_secs(5),
    )
    .await?;
    if code != 0 {
        return Err(if stderr.trim().is_empty() {
            format!("{program} --version failed with exit {code}")
        } else {
            stderr.trim().to_string()
        });
    }
    Ok(stdout.trim().to_string())
}

fn gjc_stats_db_candidates(home: &Path) -> Vec<PathBuf> {
    let agent_dir = std::env::var_os("GJC_CODING_AGENT_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".gjc").join("agent"));
    let beside = agent_dir
        .parent()
        .map(|parent| parent.join("stats.db"))
        .unwrap_or_else(|| home.join(".gjc").join("stats.db"));
    vec![beside, home.join(".gjc").join("stats.db")]
}

#[tauri::command]
pub async fn native_gjc_json(
    window: WebviewWindow,
    app: AppHandle,
    args: Vec<String>,
    cwd: Option<String>,
) -> Result<String, String> {
    ensure_main(&window)?;
    let program = crate::host_exec::resolve_gjc_for(&app)?;
    let program_text = program.to_string_lossy().into_owned();
    let cwd_path = cwd.map(PathBuf::from).filter(|path| path.is_dir());
    let (stdout, stderr, code) = run_isolated_command(
        &program_text,
        &args,
        cwd_path.as_deref(),
        Duration::from_secs(30),
    )
    .await?;
    if code != 0 {
        return Err(if stderr.trim().is_empty() {
            format!("gjc failed with exit {code}")
        } else {
            stderr.trim().to_string()
        });
    }
    Ok(stdout)
}

#[tauri::command]
pub fn native_gjc_stats_db_path(
    window: WebviewWindow,
) -> Result<Option<String>, String> {
    ensure_main(&window)?;
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
        return Ok(None);
    };
    Ok(gjc_stats_db_candidates(&home)
        .into_iter()
        .find(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned()))
}

fn validate_usage_sql(sql: &str) -> Result<String, String> {
    let trimmed = sql.trim().trim_end_matches(';').trim_end();
    if trimmed.is_empty() || trimmed.len() > 20_000 || trimmed.contains('\0') || trimmed.contains(';') {
        return Err("invalid sql".into());
    }
    if trimmed.contains("/*") || trimmed.contains("--") {
        return Err("invalid sql".into());
    }
    if trimmed.lines().any(|line| line.trim_start().starts_with('.')) {
        return Err("invalid sql".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    let is_select = lower.starts_with("select ") || lower.starts_with("select\n") || lower.starts_with("select\r");
    let is_schema = lower == "pragma table_info(messages)";
    if !is_select && !is_schema {
        return Err("invalid sql".into());
    }
    Ok(trimmed.to_string())
}

#[tauri::command]
pub async fn native_sqlite_json(
    window: WebviewWindow,
    db_path: String,
    sql: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let sql = validate_usage_sql(&sql)?;
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "home directory unavailable".to_string())?;
    let path = fs::canonicalize(&db_path).map_err(|error| format!("database unavailable: {error}"))?;
    if !path.is_file() {
        return Err("database is not a file".into());
    }
    let allowed = gjc_stats_db_candidates(&home)
        .into_iter()
        .filter_map(|candidate| fs::canonicalize(candidate).ok())
        .any(|candidate| candidate == path);
    if !allowed {
        return Err("database is not the GJC stats database".into());
    }
    let path_text = path.to_string_lossy().into_owned();
    let sqlite = find_executable("sqlite3")
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "/usr/bin/sqlite3".to_string());
    let args = vec![
        "-safe".to_string(),
        "-readonly".to_string(),
        "-json".to_string(),
        "-init".to_string(),
        "/dev/null".to_string(),
        "-cmd".to_string(),
        ".timeout 2000".to_string(),
        path_text,
        sql,
    ];
    let (stdout, stderr, code) = run_command(
        &sqlite,
        &args.iter().map(String::as_str).collect::<Vec<_>>(),
        None,
        Duration::from_secs(10),
    )
    .await?;
    if code != 0 {
        return Err(if stderr.trim().is_empty() {
            format!("sqlite3 failed with exit {code}")
        } else {
            stderr.trim().to_string()
        });
    }
    if stdout.trim().is_empty() {
        return Ok(json!([]));
    }
    serde_json::from_str(&stdout).map_err(|error| format!("sqlite3 returned invalid JSON: {error}"))
}

fn session_content_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| {
                let object = block.as_object()?;
                if object.get("type").and_then(Value::as_str) == Some("text") {
                    object.get("text").and_then(Value::as_str)
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn parse_session_file_text(text: &str) -> Value {
    let mut title = String::new();
    let mut items = Vec::new();
    let mut index = 0usize;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let record_type = record.get("type").and_then(Value::as_str).unwrap_or_default();
        if record_type == "title" {
            if let Some(value) = record.get("title").and_then(Value::as_str) {
                if !value.trim().is_empty() {
                    title = value.trim().to_string();
                }
            }
            continue;
        }
        if record_type != "message" {
            continue;
        }
        let Some(message) = record.get("message") else {
            continue;
        };
        let role = message
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if role.is_empty() {
            continue;
        }
        let content = message
            .get("content")
            .map(session_content_text)
            .unwrap_or_default();
        items.push(json!({
            "itemId": format!("history-{index}"),
            "role": role,
            "text": content,
        }));
        index += 1;
    }
    json!({"title": title, "items": items})
}

#[tauri::command]
pub async fn native_session_text(
    window: WebviewWindow,
    path: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "home directory unavailable".to_string())?;
    let root = home.join(".omp").join("agent").join("sessions");
    let root = fs::canonicalize(&root).map_err(|error| format!("sessions directory unavailable: {error}"))?;
    let resolved = fs::canonicalize(&path).map_err(|error| format!("session file unavailable: {error}"))?;
    if !resolved.starts_with(&root) {
        return Err("session file is outside the OMP sessions directory".into());
    }
    let info = fs::metadata(&resolved).map_err(|error| format!("read session metadata: {error}"))?;
    if info.len() > 64 * 1024 * 1024 {
        return Err("session file is too large to index".into());
    }
    let text = fs::read_to_string(&resolved).map_err(|error| format!("read session file: {error}"))?;
    Ok(parse_session_file_text(&text))
}

const LINK_MAX_URL: usize = 2048;
const LINK_MAX_BODY: usize = 512 * 1024;
const LINK_HEADER_ALLOWANCE: usize = 64 * 1024;
const LINK_MAX_REDIRECTS: usize = 5;
const LINK_HOP_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, PartialEq, Eq)]
struct LinkUrl {
    https: bool,
    host: String,
    literal: Option<Ipv4Addr>,
    port: u16,
    path: String,
}

impl LinkUrl {
    fn default_port(&self) -> bool {
        self.port == if self.https { 443 } else { 80 }
    }

    fn scheme(&self) -> &'static str {
        if self.https {
            "https"
        } else {
            "http"
        }
    }

    fn authority(&self) -> String {
        if self.default_port() {
            self.host.clone()
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }

    fn to_url(&self) -> String {
        format!("{}://{}{}", self.scheme(), self.authority(), self.path)
    }

    fn hostname(&self) -> &str {
        self.host.trim_end_matches('.')
    }
}

struct LinkResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl LinkResponse {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }
}

fn private_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    a == 0
        || a == 10
        || (a == 100 && (64..=127).contains(&b))
        || a == 127
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 192 && b == 88 && c == 99)
        || (a == 192 && b == 168)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224
}

fn private_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return private_ipv4(mapped);
    }
    let s = ip.segments();
    if s[..6].iter().all(|segment| *segment == 0) {
        return true;
    }
    if s[0] == 0x64 && s[1] == 0xff9b {
        if s[2..6].iter().all(|segment| *segment == 0) {
            let embedded = Ipv4Addr::new((s[6] >> 8) as u8, (s[6] & 0xff) as u8, (s[7] >> 8) as u8, (s[7] & 0xff) as u8);
            return private_ipv4(embedded);
        }
        if s[2] == 1 {
            return true;
        }
    }
    (s[0] == 0x100 && s[1] == 0 && s[2] == 0 && s[3] == 0)
        || (s[0] == 0x2001 && (s[1] & 0xfff0) == 0x20)
        || (s[0] == 0x2001 && s[1] == 0xdb8)
        || s[0] == 0x2002
        || (s[0] & 0xfe00) == 0xfc00
        || (s[0] & 0xffc0) == 0xfe80
        || (s[0] & 0xff00) == 0xff00
}

fn private_address(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(value) => private_ipv4(*value),
        IpAddr::V6(value) => private_ipv6(*value),
    }
}

fn ipv4_number(part: &str) -> Option<u64> {
    if part.is_empty() {
        return None;
    }
    let (digits, radix) = if let Some(hex) = part.strip_prefix("0x").or_else(|| part.strip_prefix("0X")) {
        (hex, 16)
    } else if part.len() > 1 && part.starts_with('0') {
        (&part[1..], 8)
    } else {
        (part, 10)
    };
    if digits.is_empty() {
        return Some(0);
    }
    if !digits.chars().all(|ch| ch.is_digit(radix)) {
        return None;
    }
    u64::from_str_radix(digits, radix).ok()
}

fn host_ends_in_number(host: &str) -> bool {
    let mut labels: Vec<&str> = host.split('.').collect();
    if labels.len() > 1 && labels.last() == Some(&"") {
        labels.pop();
    }
    let Some(last) = labels.last() else {
        return false;
    };
    if last.is_empty() {
        return false;
    }
    if last.chars().all(|ch| ch.is_ascii_digit()) {
        return true;
    }
    last.strip_prefix("0x")
        .or_else(|| last.strip_prefix("0X"))
        .is_some_and(|rest| rest.chars().all(|ch| ch.is_ascii_hexdigit()))
}

fn parse_ipv4_host(host: &str) -> Option<Ipv4Addr> {
    let mut parts: Vec<&str> = host.split('.').collect();
    if parts.len() > 1 && parts.last() == Some(&"") {
        parts.pop();
    }
    if parts.is_empty() || parts.len() > 4 {
        return None;
    }
    let numbers: Vec<u64> = parts.iter().map(|part| ipv4_number(part)).collect::<Option<Vec<_>>>()?;
    let (last, head) = numbers.split_last()?;
    if head.iter().any(|value| *value > 255) {
        return None;
    }
    if *last >= 256u64.pow((5 - numbers.len()) as u32) {
        return None;
    }
    let mut address = *last;
    for (index, value) in head.iter().enumerate() {
        address += value * 256u64.pow((3 - index) as u32);
    }
    Some(Ipv4Addr::from(address as u32))
}

fn punycode_digit(value: u32) -> char {
    if value < 26 {
        (b'a' + value as u8) as char
    } else {
        (b'0' + (value - 26) as u8) as char
    }
}

fn punycode_adapt(delta: u32, points: u32, first: bool) -> u32 {
    const BASE: u32 = 36;
    const T_MIN: u32 = 1;
    const T_MAX: u32 = 26;
    const SKEW: u32 = 38;
    const DAMP: u32 = 700;
    let mut delta = if first { delta / DAMP } else { delta / 2 };
    delta += delta / points;
    let mut k = 0;
    while delta > ((BASE - T_MIN) * T_MAX) / 2 {
        delta /= BASE - T_MIN;
        k += BASE;
    }
    k + (BASE - T_MIN + 1) * delta / (delta + SKEW)
}

fn punycode_encode(input: &str) -> Option<String> {
    const BASE: u32 = 36;
    const T_MIN: u32 = 1;
    const T_MAX: u32 = 26;
    let chars: Vec<u32> = input.chars().map(|ch| ch as u32).collect();
    let mut output: String = input.chars().filter(char::is_ascii).collect();
    let basic = output.len() as u32;
    let mut handled = basic;
    if basic > 0 {
        output.push('-');
    }
    let mut n: u32 = 128;
    let mut delta: u32 = 0;
    let mut bias: u32 = 72;
    while (handled as usize) < chars.len() {
        let next = chars.iter().copied().filter(|value| *value >= n).min()?;
        delta = delta.checked_add((next - n).checked_mul(handled + 1)?)?;
        n = next;
        for &value in &chars {
            if value < n {
                delta = delta.checked_add(1)?;
            }
            if value == n {
                let mut q = delta;
                let mut k = BASE;
                loop {
                    let threshold = if k <= bias {
                        T_MIN
                    } else if k >= bias + T_MAX {
                        T_MAX
                    } else {
                        k - bias
                    };
                    if q < threshold {
                        break;
                    }
                    output.push(punycode_digit(threshold + (q - threshold) % (BASE - threshold)));
                    q = (q - threshold) / (BASE - threshold);
                    k += BASE;
                }
                output.push(punycode_digit(q));
                bias = punycode_adapt(delta, handled + 1, handled == basic);
                delta = 0;
                handled += 1;
            }
        }
        delta = delta.checked_add(1)?;
        n += 1;
    }
    Some(output)
}

fn link_host_ascii(host: &str) -> Option<String> {
    let mut labels = Vec::new();
    for label in host.split('.') {
        if label.is_ascii() {
            labels.push(label.to_ascii_lowercase());
        } else {
            labels.push(format!("xn--{}", punycode_encode(&label.to_lowercase())?));
        }
    }
    Some(labels.join("."))
}

fn public_link_hostname(host: &str) -> bool {
    let trimmed = host.trim_end_matches('.');
    trimmed.contains('.')
        && trimmed != "localhost"
        && ![".localhost", ".local", ".internal", ".home.arpa", ".test", ".invalid", ".example"]
            .iter()
            .any(|suffix| trimmed.ends_with(suffix))
}

fn encode_link_path(path: &str) -> String {
    let mut encoded = String::with_capacity(path.len());
    for byte in path.bytes() {
        match byte {
            b'"' => encoded.push_str("%22"),
            b'<' => encoded.push_str("%3C"),
            b'>' => encoded.push_str("%3E"),
            b'`' => encoded.push_str("%60"),
            b'{' => encoded.push_str("%7B"),
            b'}' => encoded.push_str("%7D"),
            0x80..=0xff => encoded.push_str(&format!("%{byte:02X}")),
            _ => encoded.push(byte as char),
        }
    }
    encoded
}

fn remove_dot_segments(path: &str) -> String {
    let mut output: Vec<&str> = Vec::new();
    let segments: Vec<&str> = path.split('/').collect();
    let last = segments.len().saturating_sub(1);
    for (index, segment) in segments.iter().enumerate().skip(1) {
        match *segment {
            "." => {
                if index == last {
                    output.push("");
                }
            }
            ".." => {
                output.pop();
                if index == last {
                    output.push("");
                }
            }
            other => output.push(other),
        }
    }
    format!("/{}", output.join("/"))
}

fn parse_link_url(input: &str) -> Result<LinkUrl, String> {
    if input.is_empty() || input.len() > LINK_MAX_URL {
        return Err("Invalid URL".into());
    }
    let text = input.trim_matches(|ch: char| ch <= ' ');
    if text.is_empty() || text.chars().any(|ch| ch.is_control() || ch.is_whitespace() || ch == '\\') {
        return Err("Invalid URL".into());
    }
    let Some(colon) = text.find(':') else {
        return Err("Invalid URL".into());
    };
    let scheme = text[..colon].to_ascii_lowercase();
    if scheme.is_empty()
        || !scheme.starts_with(|ch: char| ch.is_ascii_alphabetic())
        || !scheme.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '-' | '.'))
    {
        return Err("Invalid URL".into());
    }
    if scheme != "http" && scheme != "https" {
        return Err("URL is not public".into());
    }
    let Some(rest) = text[colon + 1..].strip_prefix("//") else {
        return Err("Invalid URL".into());
    };
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let remainder = &rest[authority_end..];
    let remainder = remainder.split('#').next().unwrap_or_default();
    if authority.contains('@') {
        return Err("URL is not public".into());
    }
    if authority.starts_with('[') {
        return Err("URL is not public".into());
    }
    let https = scheme == "https";
    let (host_part, port_part) = match authority.rsplit_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    if host_part.contains(':') || host_part.contains('%') || host_part.is_empty() {
        return Err("Invalid URL".into());
    }
    let port = match port_part {
        None | Some("") => {
            if https {
                443
            } else {
                80
            }
        }
        Some(value) => {
            if !value.chars().all(|ch| ch.is_ascii_digit()) {
                return Err("Invalid URL".into());
            }
            value.parse::<u16>().map_err(|_| "Invalid URL".to_string())?
        }
    };
    let host = link_host_ascii(host_part).ok_or_else(|| "Invalid URL".to_string())?;
    if host.len() > 253 || host.starts_with('.') || host.contains("..") {
        return Err("Invalid URL".into());
    }
    if !host.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.')) {
        return Err("Invalid URL".into());
    }
    if host.trim_end_matches('.').split('.').any(|label| label.len() > 63) {
        return Err("Invalid URL".into());
    }
    let (host, literal) = if host_ends_in_number(&host) {
        let address = parse_ipv4_host(&host).ok_or_else(|| "Invalid URL".to_string())?;
        (address.to_string(), Some(address))
    } else {
        (host, None)
    };
    if !public_link_hostname(&host) {
        return Err("URL is not public".into());
    }
    let (path_part, query_part) = match remainder.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (remainder, None),
    };
    let path_text = if path_part.is_empty() { "/" } else { path_part };
    let mut path = encode_link_path(&remove_dot_segments(path_text));
    if let Some(query) = query_part {
        path.push('?');
        path.push_str(&encode_link_path(query));
    }
    Ok(LinkUrl { https, host, literal, port, path })
}

fn resolve_link_redirect(base: &LinkUrl, location: &str) -> Result<LinkUrl, String> {
    let location = location.trim();
    if location.is_empty() {
        return Err("Invalid redirect".into());
    }
    let scheme_end = location.find(|ch: char| !(ch.is_ascii_alphanumeric() || matches!(ch, '+' | '-' | '.')));
    let has_scheme = location.starts_with(|ch: char| ch.is_ascii_alphabetic())
        && scheme_end.is_some_and(|index| location[index..].starts_with(':'));
    let absolute = if has_scheme {
        location.to_string()
    } else if let Some(rest) = location.strip_prefix("//") {
        format!("{}://{}", base.scheme(), rest)
    } else if location.starts_with('/') {
        format!("{}://{}{}", base.scheme(), base.authority(), location)
    } else if location.starts_with('?') {
        let path = base.path.split('?').next().unwrap_or("/");
        format!("{}://{}{}{}", base.scheme(), base.authority(), path, location)
    } else if location.starts_with('#') {
        base.to_url()
    } else {
        let path = base.path.split('?').next().unwrap_or("/");
        let directory = &path[..path.rfind('/').map(|index| index + 1).unwrap_or(0)];
        format!("{}://{}{}{}", base.scheme(), base.authority(), directory, location)
    };
    parse_link_url(&absolute).map_err(|_| "Invalid redirect".to_string())
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|window| window == needle)
}

fn parse_link_response(raw: &[u8]) -> Result<LinkResponse, String> {
    let mut offset = 0;
    loop {
        let end = find_subslice(&raw[offset..], b"\r\n\r\n")
            .map(|position| position + offset)
            .ok_or_else(|| "Invalid response".to_string())?;
        let head = String::from_utf8_lossy(&raw[offset..end]).into_owned();
        let mut lines = head.split("\r\n");
        let status = lines
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse::<u16>().ok())
            .ok_or_else(|| "Invalid response".to_string())?;
        let headers: Vec<(String, String)> = lines
            .filter_map(|line| {
                line.split_once(':')
                    .map(|(key, value)| (key.trim().to_ascii_lowercase(), value.trim().to_string()))
            })
            .collect();
        offset = end + 4;
        if (100..200).contains(&status) && status != 101 {
            continue;
        }
        return Ok(LinkResponse { status, headers, body: raw[offset..].to_vec() });
    }
}

fn html_content_type(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    ["text/html", "application/xhtml+xml"].iter().any(|prefix| {
        lower
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.is_empty() || rest.trim_start().starts_with(';'))
    })
}

async fn follow_link<R, RF, F, FF>(
    start: LinkUrl,
    resolve: R,
    fetch: F,
) -> Result<(LinkUrl, String), String>
where
    R: Fn(LinkUrl) -> RF,
    RF: Future<Output = Result<Vec<IpAddr>, String>>,
    F: Fn(LinkUrl, Vec<IpAddr>) -> FF,
    FF: Future<Output = Result<LinkResponse, String>>,
{
    let mut current = start;
    let mut redirects = 0usize;
    loop {
        let hop = async {
            let addresses = resolve(current.clone()).await?;
            if addresses.is_empty() || addresses.iter().any(private_address) {
                return Err("URL resolves to a private address".to_string());
            }
            fetch(current.clone(), addresses).await
        };
        let response = tokio::time::timeout(LINK_HOP_TIMEOUT, hop)
            .await
            .map_err(|_| "Link preview timed out".to_string())??;
        if (300..400).contains(&response.status) {
            if let Some(location) = response.header("location") {
                if redirects >= LINK_MAX_REDIRECTS {
                    return Err("Too many redirects".into());
                }
                current = resolve_link_redirect(&current, location)?;
                redirects += 1;
                continue;
            }
        }
        if !(200..300).contains(&response.status) {
            return Err(format!("HTTP {}", response.status));
        }
        if let Some(content_type) = response.header("content-type") {
            if !html_content_type(content_type) {
                return Err("URL did not return HTML".into());
            }
        }
        if response.body.len() > LINK_MAX_BODY {
            return Err("Response too large".into());
        }
        let html = String::from_utf8_lossy(&response.body).into_owned();
        return Ok((current, html));
    }
}

async fn resolve_link_host(target: LinkUrl) -> Result<Vec<IpAddr>, String> {
    if let Some(address) = target.literal {
        return Ok(vec![IpAddr::V4(address)]);
    }
    let host = target.hostname().to_string();
    let resolved = tokio::net::lookup_host((host.as_str(), target.port))
        .await
        .map_err(|error| format!("Could not resolve {host}: {error}"))?;
    let mut addresses: Vec<IpAddr> = Vec::new();
    for socket in resolved {
        let address = socket.ip();
        if !addresses.contains(&address) {
            addresses.push(address);
        }
    }
    Ok(addresses)
}

async fn fetch_link_once(target: LinkUrl, addresses: Vec<IpAddr>) -> Result<LinkResponse, String> {
    use tokio::io::AsyncReadExt;
    let mut command = Command::new("/usr/bin/curl");
    command.args([
        "-q",
        "-sS",
        "-g",
        "--noproxy",
        "*",
        "--proto",
        "=http,https",
        "--max-time",
        "8",
        "--max-filesize",
        "524288",
        "-A",
        "Peacock/1.0",
        "-D",
        "-",
        "-o",
        "-",
    ]);
    if target.literal.is_none() {
        let pinned: Vec<String> = addresses
            .iter()
            .map(|address| match address {
                IpAddr::V4(value) => value.to_string(),
                IpAddr::V6(value) => format!("[{value}]"),
            })
            .collect();
        command.arg("--resolve");
        command.arg(format!("{}:{}:{}", target.host, target.port, pinned.join(",")));
    }
    command.arg("--url").arg(target.to_url());
    command
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|error| format!("failed to start curl: {error}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "curl stdout unavailable".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "curl stderr unavailable".to_string())?;
    let stderr_reader = tokio::spawn(async move {
        let mut collected = Vec::new();
        let _ = stderr.take(16_000).read_to_end(&mut collected).await;
        collected
    });
    let cap = LINK_MAX_BODY + LINK_HEADER_ALLOWANCE;
    let mut raw = Vec::new();
    stdout
        .take(cap as u64 + 1)
        .read_to_end(&mut raw)
        .await
        .map_err(|error| format!("curl output: {error}"))?;
    if raw.len() > cap {
        let _ = child.kill().await;
        return Err("Response too large".into());
    }
    let status = child
        .wait()
        .await
        .map_err(|error| format!("curl failed: {error}"))?;
    let detail = String::from_utf8_lossy(&stderr_reader.await.unwrap_or_default()).into_owned();
    match status.code() {
        Some(0) => parse_link_response(&raw),
        Some(63) => Err("Response too large".into()),
        Some(28) => Err("Link preview timed out".into()),
        code => Err(if detail.trim().is_empty() {
            format!("link preview failed with exit {}", code.unwrap_or(-1))
        } else {
            redact_detail(&detail)
        }),
    }
}

fn decode_code_point(value: Option<u32>) -> char {
    value.and_then(char::from_u32).unwrap_or('\u{FFFD}')
}

fn decode_html_entities(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(amp) = rest.find('&') {
        output.push_str(&rest[..amp]);
        let tail = &rest[amp..];
        let semicolon = tail
            .char_indices()
            .take(12)
            .find(|(_, ch)| *ch == ';')
            .map(|(index, _)| index);
        let decoded = semicolon.and_then(|end| {
            let entity = &tail[1..end];
            let lower = entity.to_ascii_lowercase();
            let character = match lower.as_str() {
                "amp" => Some('&'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "lt" => Some('<'),
                "gt" => Some('>'),
                _ => {
                    if let Some(hex) = lower.strip_prefix("#x") {
                        (!hex.is_empty() && hex.chars().all(|ch| ch.is_ascii_hexdigit()))
                            .then(|| decode_code_point(u32::from_str_radix(hex, 16).ok()))
                    } else if let Some(decimal) = lower.strip_prefix('#') {
                        (!decimal.is_empty() && decimal.chars().all(|ch| ch.is_ascii_digit()))
                            .then(|| decode_code_point(decimal.parse::<u32>().ok()))
                    } else {
                        None
                    }
                }
            };
            character.map(|value| (value, end + 1))
        });
        match decoded {
            Some((character, consumed)) => {
                output.push(character);
                rest = &tail[consumed..];
            }
            None => {
                output.push('&');
                rest = &tail[1..];
            }
        }
    }
    output.push_str(rest);
    output
}

fn html_text(raw: &str) -> String {
    decode_html_entities(&raw.split_whitespace().collect::<Vec<_>>().join(" "))
}

fn html_attribute(tag: &str, name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let needle = format!("{name}=");
    let start = lower.find(&needle)?;
    let rest = &tag[start + needle.len()..];
    let quote = rest.chars().next()?;
    if quote == '"' || quote == '\'' {
        let end = rest[1..].find(quote)?;
        Some(rest[1..1 + end].to_string())
    } else {
        let end = rest.find(|ch: char| ch.is_whitespace() || ch == '>').unwrap_or(rest.len());
        Some(rest[..end].to_string())
    }
}

fn html_meta(html: &str, key: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let mut search_from = 0usize;
    while let Some(offset) = lower[search_from..].find("<meta") {
        let start = search_from + offset;
        let end = lower[start..].find('>').map(|value| start + value + 1).unwrap_or(html.len());
        let tag = &html[start..end];
        let matches = html_attribute(tag, "property")
            .or_else(|| html_attribute(tag, "name"))
            .is_some_and(|value| value.eq_ignore_ascii_case(key));
        if matches {
            if let Some(content) = html_attribute(tag, "content") {
                return Some(html_text(&content));
            }
        }
        search_from = end;
        if search_from >= html.len() {
            break;
        }
    }
    None
}

fn first_meta(html: &str, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| html_meta(html, key).filter(|value| !value.is_empty()))
}

fn parse_link_preview_html(url: &str, hostname: &str, html: &str) -> Value {
    let lower = html.to_ascii_lowercase();
    let title_tag = lower.find("<title").and_then(|start| {
        let content_start = lower[start..].find('>').map(|value| start + value + 1)?;
        let end = lower[content_start..].find("</title").map(|value| content_start + value)?;
        Some(html_text(&html[content_start..end]))
    });
    let title = first_meta(html, &["og:title", "twitter:title"])
        .or(title_tag.filter(|value| !value.is_empty()))
        .unwrap_or_else(|| hostname.to_string());
    let description = first_meta(html, &["og:description", "twitter:description", "description"])
        .unwrap_or_default();
    let site_name = first_meta(html, &["og:site_name"]).unwrap_or_else(|| hostname.to_string());
    let mut value = json!({
        "url": url,
        "title": title,
        "description": description,
        "siteName": site_name,
    });
    if let Some(image) = first_meta(html, &["og:image", "twitter:image"]) {
        value["image"] = Value::String(image);
    }
    value
}

fn validate_repo_run_args(program: &str, args: &[String]) -> Result<(), String> {
    if program == "git" {
        let mut index = 0;
        while index < args.len() {
            if args[index] == "-C" {
                let Some(path) = args.get(index + 1) else {
                    return Err("Repository command arguments are invalid".into());
                };
                if !Path::new(path).is_absolute() {
                    return Err("Repository command arguments are invalid".into());
                }
                index += 2;
            } else {
                break;
            }
        }
        let Some(subcommand) = args.get(index).map(String::as_str) else {
            return Err("Repository command arguments are invalid".into());
        };
        const ALLOWED: [&str; 15] = [
            "worktree",
            "rev-parse",
            "remote",
            "for-each-ref",
            "branch",
            "show-ref",
            "fetch",
            "status",
            "rev-list",
            "diff",
            "log",
            "merge-base",
            "ls-files",
            "cat-file",
            "check-ref-format",
        ];
        if !ALLOWED.contains(&subcommand) {
            return Err("Repository command is not allowed".into());
        }
        for argument in &args[index + 1..] {
            let lower = argument.to_ascii_lowercase();
            if lower == "-c"
                || lower.starts_with("--config-env")
                || lower.starts_with("--exec-path")
                || lower.starts_with("--exec=")
                || lower.starts_with("--upload-pack")
                || lower.starts_with("--receive-pack")
                || lower.starts_with("--ext-diff")
                || lower.starts_with("--textconv")
                || lower == "--git-dir"
                || lower.starts_with("--git-dir=")
                || lower == "--work-tree"
                || lower.starts_with("--work-tree=")
                || lower.contains("ext::")
            {
                return Err("Repository command arguments are invalid".into());
            }
        }
        if subcommand == "worktree" {
            let action = args.get(index + 1).map(String::as_str).unwrap_or("");
            if !matches!(action, "list" | "add" | "remove" | "prune") {
                return Err("Repository command is not allowed".into());
            }
        }
        if subcommand == "remote" {
            let action = args[index + 1..]
                .iter()
                .find(|argument| !argument.starts_with('-'))
                .map(String::as_str)
                .unwrap_or("");
            if !matches!(action, "" | "get-url" | "show") {
                return Err("Repository command is not allowed".into());
            }
        }
        return Ok(());
    }
    if program == "gh" {
        let Some(subcommand) = args.first().map(String::as_str) else {
            return Err("Repository command arguments are invalid".into());
        };
        let action = args.get(1).map(String::as_str).unwrap_or("");
        let allowed = match subcommand {
            "pr" => matches!(action, "view" | "list" | "status" | "checks" | "diff"),
            "issue" => matches!(action, "view" | "list"),
            "run" => action == "view",
            "api" => {
                let lower: Vec<String> = args.iter().map(|value| value.to_ascii_lowercase()).collect();
                !lower.iter().any(|value| {
                    value.starts_with("-x")
                        || value.starts_with("--method")
                        || value.starts_with("-f")
                        || value.starts_with("--field")
                        || value.starts_with("--input")
                        || value == "-d"
                        || value.starts_with("--raw-field")
                        || value.starts_with("--hostname")
                })
            }
            _ => false,
        };
        if !allowed {
            return Err("Repository command is not allowed".into());
        }
        return Ok(());
    }
    Err("Only git and gh can be run".into())
}

#[tauri::command]
pub async fn native_repo_run(
    window: WebviewWindow,
    program: String,
    args: Vec<String>,
    cwd: Option<String>,
    timeout_ms: Option<u64>,
    keep_tail: Option<usize>,
) -> Result<Value, String> {
    ensure_main(&window)?;
    if program != "git" && program != "gh" {
        return Err("Only git and gh can be run".into());
    }
    if args.len() > 500
        || args
            .iter()
            .any(|argument| argument.len() > 16_384 || argument.contains('\0'))
    {
        return Err("Repository command arguments are invalid".into());
    }
    validate_repo_run_args(&program, &args)?;
    let resolved = find_executable(&program)
        .ok_or_else(|| format!("{program}: command not found (ENOENT)"))?;
    let resolved_text = resolved.to_string_lossy().into_owned();
    let cwd_path = match cwd {
        Some(value) => {
            let path = PathBuf::from(value);
            if !path.is_absolute() || !path.is_dir() {
                return Err("Repository working directory is invalid".into());
            }
            Some(path)
        }
        None => None,
    };
    let default_timeout = if program == "git" { GIT_READ_TIMEOUT } else { GH_READ_TIMEOUT };
    let timeout = timeout_ms
        .map(|value| Duration::from_millis(value.clamp(1_000, 120_000)))
        .unwrap_or(default_timeout);
    let mut command = Command::new(&resolved_text);
    command
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(directory) = cwd_path.as_deref() {
        command.current_dir(directory);
    }
    if program == "git" {
        command.env("GIT_TERMINAL_PROMPT", "0");
    } else {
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
    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| format!("{program} timed out"))?
        .map_err(|error| format!("{program} failed: {error}"))?;
    let raw_stdout = output.stdout;
    let stdout_bytes: &[u8] = if let Some(limit) = keep_tail {
        if raw_stdout.len() > limit {
            &raw_stdout[raw_stdout.len() - limit..]
        } else {
            &raw_stdout
        }
    } else if raw_stdout.len() > 4 * 1024 * 1024 {
        return Err(format!("{program} output exceeded 4 MiB"));
    } else {
        &raw_stdout
    };
    let stdout = String::from_utf8_lossy(stdout_bytes).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    Ok(json!({
        "stdout": stdout,
        "stderr": stderr.chars().take(16_000).collect::<String>(),
        "code": output.status.code().unwrap_or(-1),
    }))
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

fn external_http_url(input: &str) -> Result<String, String> {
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

fn read_tail_text(path: &Path, max_bytes: u64) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = fs::File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    let start = size.saturating_sub(max_bytes);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buffer = Vec::new();
    file.take(max_bytes).read_to_end(&mut buffer).ok()?;
    Some(String::from_utf8_lossy(&buffer).into_owned())
}

fn list_dir_names(parent: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(parent) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|entry| entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect();
    names.sort();
    names.reverse();
    names
}

fn newest_codex_rollouts(root: &Path, limit: usize) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let sessions = root.join("sessions");
    for year in list_dir_names(&sessions) {
        for month in list_dir_names(&sessions.join(&year)) {
            for day in list_dir_names(&sessions.join(&year).join(&month)) {
                let directory = sessions.join(&year).join(&month).join(&day);
                let Ok(entries) = fs::read_dir(&directory) else {
                    continue;
                };
                let mut names: Vec<String> = entries
                    .flatten()
                    .filter(|entry| entry.file_type().map(|kind| kind.is_file()).unwrap_or(false))
                    .filter_map(|entry| entry.file_name().into_string().ok())
                    .filter(|name| name.ends_with(".jsonl"))
                    .collect();
                names.sort();
                names.reverse();
                for name in names {
                    files.push(directory.join(name));
                    if files.len() >= limit {
                        return files;
                    }
                }
            }
        }
    }
    files
}

static ANTIGRAVITY_CACHE: std::sync::LazyLock<
    std::sync::Mutex<Option<(String, std::time::Instant, Value)>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(None));
static ANTIGRAVITY_RUN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn run_antigravity_usage(program_text: &str, now_value: u64) -> Value {
    let args = vec!["-p".to_string(), "/usage".to_string()];
    let cwd = std::env::temp_dir();
    let result = run_isolated_command(
        program_text,
        &args,
        Some(&cwd),
        Duration::from_secs(25),
    )
    .await;
    let value = match result {
        Ok((stdout, _, code)) => json!({
            "installed": true,
            "ok": code == 0,
            "stdout": if code == 0 { stdout } else { String::new() },
            "recordedAtMs": now_value,
        }),
        Err(_) => json!({
            "installed": true,
            "ok": false,
            "stdout": "",
            "recordedAtMs": now_value,
        }),
    };
    if let Ok(mut guard) = ANTIGRAVITY_CACHE.lock() {
        *guard = Some((program_text.to_string(), std::time::Instant::now(), value.clone()));
    }
    value
}

#[tauri::command]
pub async fn native_model_usage_inputs(
    window: WebviewWindow,
    app: AppHandle,
    claude_months: Vec<String>,
    now_ms: Option<u64>,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "home directory unavailable".to_string())?;
    let now_value = now_ms.unwrap_or_else(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_millis() as u64)
            .unwrap_or(0)
    });
    let codex_home = std::env::var_os("CODEX_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    let codex_root = codex_home.unwrap_or_else(|| home.join(".codex"));
    let codex_tails: Vec<String> = newest_codex_rollouts(&codex_root, 6)
        .into_iter()
        .filter_map(|file| read_tail_text(&file, 512 * 1024))
        .collect();
    let claude_override = std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    let claude_config = claude_override
        .clone()
        .unwrap_or_else(|| home.join(".claude"));
    let settings_file = if claude_override.is_some() {
        claude_config.join(".claude.json")
    } else {
        home.join(".claude.json")
    };
    let claude_signed_in_as = fs::read_to_string(&settings_file)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| {
            value
                .get("oauthAccount")
                .and_then(|oauth| oauth.get("emailAddress"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        });
    let history = claude_config.join("usage-history");
    let claude_months_value: Vec<Value> = claude_months
        .into_iter()
        .filter(|month| {
            month.len() == 7
                && month.as_bytes()[4] == b'-'
                && month
                    .chars()
                    .enumerate()
                    .all(|(index, ch)| index == 4 || ch.is_ascii_digit())
        })
        .take(2)
        .map(|month| {
            let path = history.join(format!("usage-{month}.jsonl"));
            json!({
                "month": month,
                "tail": read_tail_text(&path, 512 * 1024),
            })
        })
        .collect();

    let executable = crate::host_exec::configured_agent(&app, "antigravity")
        .filter(|path| crate::is_executable_file(path))
        .or_else(|| find_executable("agy"));
    let antigravity = match executable {
        None => json!({"installed": false, "ok": false, "stdout": "", "recordedAtMs": now_value}),
        Some(program) => {
            let program_text = program.to_string_lossy().into_owned();
            let cached = ANTIGRAVITY_CACHE
                .lock()
                .ok()
                .and_then(|guard| guard.as_ref().cloned());
            if let Some((cached_executable, at, value)) = cached {
                if cached_executable == program_text && at.elapsed() < Duration::from_secs(600) {
                    value
                } else {
                    let _guard = ANTIGRAVITY_RUN.lock().await;
                    let cached = ANTIGRAVITY_CACHE
                        .lock()
                        .ok()
                        .and_then(|guard| guard.as_ref().cloned());
                    match cached {
                        Some((cached_executable, at, value))
                            if cached_executable == program_text
                                && at.elapsed() < Duration::from_secs(600) =>
                        {
                            value
                        }
                        _ => run_antigravity_usage(&program_text, now_value).await,
                    }
                }
            } else {
                let _guard = ANTIGRAVITY_RUN.lock().await;
                let cached = ANTIGRAVITY_CACHE
                    .lock()
                    .ok()
                    .and_then(|guard| guard.as_ref().cloned());
                match cached {
                    Some((cached_executable, at, value))
                        if cached_executable == program_text
                            && at.elapsed() < Duration::from_secs(600) =>
                    {
                        value
                    }
                    _ => run_antigravity_usage(&program_text, now_value).await,
                }
            }
        }
    };
    Ok(json!({
        "nowMs": now_value,
        "codexTails": codex_tails,
        "claudeMonths": claude_months_value,
        "claudeSignedInAs": claude_signed_in_as,
        "claudeConfigDir": claude_config.to_string_lossy(),
        "antigravity": antigravity,
    }))
}

struct SignInProcess {
    id: u64,
    writer: std::sync::Arc<tokio::sync::Mutex<Option<ChildStdin>>>,
    kill: tokio::sync::watch::Sender<bool>,
    done: tokio::sync::watch::Receiver<bool>,
}

static ONBOARDING_SIGNIN: std::sync::LazyLock<
    tokio::sync::Mutex<Option<SignInProcess>>,
> = std::sync::LazyLock::new(|| tokio::sync::Mutex::new(None));
static SIGNIN_SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[tauri::command]
pub async fn native_onboarding_signin_start(
    window: WebviewWindow,
    app: AppHandle,
    executable: Option<String>,
    provider: String,
) -> Result<(), String> {
    ensure_main(&window)?;
    if provider.is_empty()
        || provider.len() > 64
        || !provider
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
    {
        return Err("Unknown sign-in provider".into());
    }
    let _ = executable;
    let path = crate::host_exec::resolve_gjc_for(&app)
        .map_err(|_| "GJC is not installed".to_string())?;
    let mut slot = ONBOARDING_SIGNIN.lock().await;
    if slot.is_some() {
        return Err("A sign-in is already in progress".into());
    }
    let mut child = Command::new(&path)
        .args(["auth-broker", "login", &provider])
        .env(
            "PATH",
            crate::runtime_path(
                &std::env::var("PATH").unwrap_or_default(),
                std::env::var_os("HOME").map(PathBuf::from).as_deref(),
            ),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| format!("failed to start GJC sign-in: {error}"))?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "GJC sign-in stdin unavailable".to_string())?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "GJC sign-in stdout unavailable".to_string())?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| "GJC sign-in stderr unavailable".to_string())?;
    let id = SIGNIN_SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let (kill_tx, mut kill_rx) = tokio::sync::watch::channel(false);
    let (done_tx, done_rx) = tokio::sync::watch::channel(false);
    *slot = Some(SignInProcess {
        id,
        writer: std::sync::Arc::new(tokio::sync::Mutex::new(Some(stdin))),
        kill: kill_tx,
        done: done_rx,
    });
    drop(slot);
    let stdout_app = app.clone();
    let stdout_task = tokio::spawn(async move {
        let mut buffer = [0u8; 4096];
        let mut carry = Vec::new();
        loop {
            match tokio::io::AsyncReadExt::read(&mut stdout, &mut buffer).await {
                Ok(0) => {
                    let text = decode_utf8_chunk(&mut carry, &[], true);
                    if !text.is_empty() {
                        let _ = stdout_app.emit_to("main",
                            "native:onboarding",
                            json!({"kind": "stdout", "text": text}),
                        );
                    }
                    break;
                }
                Ok(read) => {
                    let text = decode_utf8_chunk(&mut carry, &buffer[..read], false);
                    if !text.is_empty() {
                        let _ = stdout_app.emit_to("main",
                            "native:onboarding",
                            json!({"kind": "stdout", "text": text}),
                        );
                    }
                }
                Err(_) => break,
            }
        }
    });
    let diagnostics = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    let diagnostics_task = diagnostics.clone();
    let stderr_task = tokio::spawn(async move {
        let mut buffer = [0u8; 4096];
        let mut carry = Vec::new();
        loop {
            match tokio::io::AsyncReadExt::read(&mut stderr, &mut buffer).await {
                Ok(0) => {
                    let text = decode_utf8_chunk(&mut carry, &[], true);
                    append_signin_diagnostic(&diagnostics_task, &text);
                    break;
                }
                Ok(read) => {
                    let text = decode_utf8_chunk(&mut carry, &buffer[..read], false);
                    append_signin_diagnostic(&diagnostics_task, &text);
                }
                Err(_) => break,
            }
        }
    });
    let wait_app = app.clone();
    tokio::spawn(async move {
        let mut cancelled = false;
        let exit_result = loop {
            if *kill_rx.borrow() {
                cancelled = true;
                break None;
            }
            tokio::select! {
                result = child.wait() => break Some(result),
                changed = kill_rx.changed() => {
                    if changed.is_err() {
                        break None;
                    }
                }
            }
        };
        let exit_result = match exit_result {
            Some(result) => Some(result),
            None => {
                let pid = child.id().map(|value| value as i32);
                if cancelled {
                    #[cfg(unix)]
                    if let Some(pid) = pid {
                        unsafe {
                            libc::kill(pid, libc::SIGTERM);
                        }
                    }
                    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
                    loop {
                        tokio::select! {
                            result = child.wait() => break Some(result),
                            _ = tokio::time::sleep_until(deadline) => {
                                let _ = child.start_kill();
                                break Some(child.wait().await);
                            }
                        }
                    }
                } else {
                    let _ = child.start_kill();
                    Some(child.wait().await)
                }
            }
        };
        let code = match &exit_result {
            Some(Ok(status)) => status.code(),
            _ => None,
        };
        let _ = stdout_task.await;
        let _ = stderr_task.await;
        let stderr_tail = diagnostics
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        let mut slot = ONBOARDING_SIGNIN.lock().await;
        if slot.as_ref().map(|process| process.id) == Some(id) {
            *slot = None;
        }
        drop(slot);
        let _ = done_tx.send(true);
        let _ = wait_app.emit_to("main",
            "native:onboarding",
            json!({"kind": "exit", "code": code, "stderr": stderr_tail}),
        );
    });
    Ok(())
}

fn decode_utf8_chunk(carry: &mut Vec<u8>, chunk: &[u8], final_chunk: bool) -> String {
    let mut data = std::mem::take(carry);
    data.extend_from_slice(chunk);
    let mut output = String::new();
    loop {
        match std::str::from_utf8(&data) {
            Ok(text) => {
                output.push_str(text);
                data.clear();
                break;
            }
            Err(error) => {
                let valid = error.valid_up_to();
                if valid > 0 {
                    if let Ok(text) = std::str::from_utf8(&data[..valid]) {
                        output.push_str(text);
                    }
                }
                match error.error_len() {
                    Some(length) => {
                        output.push('\u{FFFD}');
                        data.drain(..valid + length);
                    }
                    None if final_chunk => {
                        output.push_str(&String::from_utf8_lossy(&data[valid..]));
                        data.clear();
                        break;
                    }
                    None => {
                        data.drain(..valid);
                        *carry = data;
                        return output;
                    }
                }
            }
        }
    }
    *carry = data;
    output
}

fn append_signin_diagnostic(diagnostics: &std::sync::Arc<std::sync::Mutex<String>>, text: &str) {
    if text.is_empty() {
        return;
    }
    if let Ok(mut guard) = diagnostics.lock() {
        guard.push_str(text);
        let length = guard.len();
        if length > 4000 {
            let cut = length - 4000;
            let adjusted = guard
                .char_indices()
                .map(|(index, _)| index)
                .find(|index| *index >= cut)
                .unwrap_or(length);
            let remainder = guard[adjusted..].to_string();
            *guard = remainder;
        }
    }
}

#[tauri::command]
pub async fn native_onboarding_signin_write(
    window: WebviewWindow,
    text: String,
) -> Result<(), String> {
    ensure_main(&window)?;
    if text.len() > 8192
        || text.trim().is_empty()
        || text.contains('\0')
        || text.contains('\r')
        || text.contains('\n')
    {
        return Err("Sign-in answer is invalid".into());
    }
    let slot = ONBOARDING_SIGNIN.lock().await;
    let process = slot
        .as_ref()
        .ok_or_else(|| "No sign-in is waiting for an answer".to_string())?;
    let mut writer = process.writer.lock().await;
    let stdin = writer
        .as_mut()
        .ok_or_else(|| "Sign-in input is closed".to_string())?;
    tokio::io::AsyncWriteExt::write_all(stdin, format!("{text}\n").as_bytes())
        .await
        .map_err(|error| format!("failed to write sign-in answer: {error}"))?;
    tokio::io::AsyncWriteExt::flush(stdin)
        .await
        .map_err(|error| format!("failed to flush sign-in answer: {error}"))?;
    Ok(())
}

#[tauri::command]
pub async fn native_onboarding_signin_cancel(window: WebviewWindow) -> Result<(), String> {
    ensure_main(&window)?;
    cancel_onboarding_signin().await;
    Ok(())
}

async fn cancel_onboarding_signin() {
    let (kill, mut done) = {
        let slot = ONBOARDING_SIGNIN.lock().await;
        match slot.as_ref() {
            Some(process) => (process.kill.clone(), process.done.clone()),
            None => return,
        }
    };
    let _ = kill.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(4), async {
        if *done.borrow() {
            return;
        }
        while done.changed().await.is_ok() {
            if *done.borrow() {
                break;
            }
        }
    })
    .await;
}

pub async fn shutdown_onboarding_signin() {
    cancel_onboarding_signin().await;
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

fn stable_release_tag(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 6
        && bytes[0] == b'v'
        && bytes[1..]
            .iter()
            .all(|byte| byte.is_ascii_digit() || *byte == b'.')
        && bytes[1..].iter().filter(|byte| **byte == b'.').count() == 2
        && bytes[1..].split(|byte| *byte == b'.').all(|part| !part.is_empty())
}

fn format_curl_failure(context: &str, code: i32, stderr: &str) -> String {
    let detail = stderr.trim();
    if detail.is_empty() {
        format!("{context} with exit {code}")
    } else {
        format!("{context} with exit {code}: {detail}")
    }
}

async fn download_gjc_streaming(
    app: &AppHandle,
    curl: &str,
    url: &str,
    temporary: &Path,
    max_time: Duration,
) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options
        .open(temporary)
        .await
        .map_err(|error| format!("GJC download temp failed: {error}"))?;
    let mut child = Command::new(curl)
        .args(["-fsSL", "--max-time", "180", url])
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
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| format!("GJC download failed: {error}"))?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "GJC download failed: missing output pipe".to_string())?;
    let stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| "GJC download failed: missing diagnostic pipe".to_string())?;
    let stderr_task = tokio::spawn(async move {
        let mut output = Vec::new();
        let _ = stderr_pipe
            .take(64 * 1024)
            .read_to_end(&mut output)
            .await;
        String::from_utf8_lossy(&output).into_owned()
    });
    let mut hasher = Sha256::new();
    let mut received = 0u64;
    let mut last_emit = 0u64;
    let mut buffer = [0u8; 64 * 1024];
    let download = tokio::time::timeout(max_time, async {
        loop {
            let read = stdout
                .read(&mut buffer)
                .await
                .map_err(|error| format!("GJC download failed: {error}"))?;
            if read == 0 {
                break;
            }
            file.write_all(&buffer[..read])
                .await
                .map_err(|error| format!("GJC download failed: {error}"))?;
            hasher.update(&buffer[..read]);
            received += read as u64;
            if received - last_emit >= 256 * 1024 {
                last_emit = received;
                let _ = app.emit_to(
                    "main",
                    "native:onboarding",
                    json!({"type": "install-progress", "receivedBytes": received}),
                );
            }
        }
        file.flush()
            .await
            .map_err(|error| format!("GJC download failed: {error}"))
    })
    .await;
    let downloaded = match download {
        Ok(result) => result,
        Err(_) => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            let _ = stderr_task.await;
            return Err("GJC download failed: timed out".into());
        }
    };
    if let Err(error) = downloaded {
        let _ = child.start_kill();
        let _ = child.wait().await;
        let _ = stderr_task.await;
        return Err(error);
    }
    let status = child
        .wait()
        .await
        .map_err(|error| format!("GJC download failed: {error}"))?;
    let stderr = stderr_task.await.unwrap_or_default();
    if !status.success() {
        return Err(format_curl_failure(
            "GJC download failed",
            status.code().unwrap_or(-1),
            &stderr,
        ));
    }
    let _ = app.emit_to(
        "main",
        "native:onboarding",
        json!({"type": "install-progress", "receivedBytes": received}),
    );
    Ok(format!("{:x}", hasher.finalize()))
}

#[tauri::command]
pub async fn native_install_gjc(window: WebviewWindow, app: AppHandle) -> Result<Value, String> {
    ensure_main(&window)?;
    require_destructive_approval()?;
    let _flight = SingleFlight::acquire(&INSTALL_GJC_RUNNING, "GJC installation is already in progress")?;
    let asset = match std::env::consts::ARCH {
        "aarch64" => "gjc-darwin-arm64",
        "x86_64" => "gjc-darwin-x64",
        other => return Err(format!("No GJC release binary for macOS {other}")),
    };
    let curl = find_executable("curl")
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "/usr/bin/curl".to_string());
    let release_url =
        "https://api.github.com/repos/Yeachan-Heo/gajae-code/releases/latest";
    let (release_body, stderr, code) = run_isolated_command(
        &curl,
        &[
            "-fsSL".to_string(),
            "--max-time".to_string(),
            "30".to_string(),
            "-H".to_string(),
            "Accept: application/vnd.github+json".to_string(),
            release_url.to_string(),
        ],
        None,
        Duration::from_secs(35),
    )
    .await?;
    if code != 0 {
        return Err(format_curl_failure("Release lookup download failed", code, &stderr));
    }
    let release: Value =
        serde_json::from_str(&release_body).map_err(|error| format!("Release lookup returned invalid JSON: {error}"))?;
    let tag = release
        .get("tag_name")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !stable_release_tag(tag) {
        return Err(format!("Unexpected GJC release tag: {tag}"));
    }
    let download_origin =
        "https://github.com/Yeachan-Heo/gajae-code/releases/download";
    let checksum_url = format!("{download_origin}/{tag}/gajae-release-binaries.sha256");
    let (checksums, checksum_stderr, checksum_code) = run_isolated_command(
        &curl,
        &["-fsSL".to_string(), "--max-time".to_string(), "30".to_string(), checksum_url],
        None,
        Duration::from_secs(35),
    )
    .await?;
    if checksum_code != 0 {
        return Err(format_curl_failure("Checksum download failed", checksum_code, &checksum_stderr));
    }
    let expected = checksums
        .lines()
        .find_map(|line| {
            let mut parts = line.trim().splitn(2, ' ');
            let hash = parts.next()?;
            let name = parts.next()?.trim_start_matches('*').trim();
            let base = name.rsplit('/').next().unwrap_or(name);
            if base == asset && hash.len() == 64 && hash.chars().all(|ch| ch.is_ascii_hexdigit()) {
                Some(hash.to_ascii_lowercase())
            } else {
                None
            }
        })
        .ok_or_else(|| format!("gajae-release-binaries.sha256 does not list {asset}"))?;
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "home directory unavailable".to_string())?;
    let directory = std::env::var_os("GJC_INSTALL_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local").join("bin"));
    fs::create_dir_all(&directory)
        .map_err(|error| format!("create install directory: {error}"))?;
    let target = directory.join("gjc");
    if target.exists() {
        return Err(format!(
            "{} already exists; use gjc update instead",
            target.display()
        ));
    }
    let mut random = [0u8; 8];
    getrandom::getrandom(&mut random).map_err(|error| format!("download temp name failed: {error}"))?;
    let nonce: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    let temporary = directory.join(format!(".gjc-download-{}-{nonce}", std::process::id()));
    let cleanup = |path: &Path| {
        let _ = fs::remove_file(path);
    };
    let asset_url = format!("{download_origin}/{tag}/{asset}");
    let actual = match download_gjc_streaming(
        &app,
        &curl,
        &asset_url,
        &temporary,
        Duration::from_secs(180),
    )
    .await
    {
        Ok(hash) => hash,
        Err(error) => {
            cleanup(&temporary);
            return Err(error);
        }
    };
    if actual != expected {
        cleanup(&temporary);
        return Err(format!("GJC checksum mismatch for {asset}"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&temporary, fs::Permissions::from_mode(0o755))
            .map_err(|error| {
                cleanup(&temporary);
                format!("chmod GJC failed: {error}")
            })?;
    }
    if target.exists() {
        cleanup(&temporary);
        return Err(format!(
            "{} already exists; use gjc update instead",
            target.display()
        ));
    }
    fs::hard_link(&temporary, &target).map_err(|error| {
        cleanup(&temporary);
        format!("install GJC failed: {error}")
    })?;
    cleanup(&temporary);
    let target_text = target.to_string_lossy().into_owned();
    let (version_output, version_stderr, version_code) = run_isolated_command(
        &target_text,
        &["--version".to_string()],
        None,
        Duration::from_secs(30),
    )
    .await?;
    if version_code != 0 {
        return Err(format!(
            "Installed GJC did not run: {}",
            if version_stderr.trim().is_empty() {
                format!("exit {version_code}")
            } else {
                version_stderr.trim().to_string()
            }
        ));
    }
    let version = version_output
        .split_whitespace()
        .find(|token| {
            token.contains('.')
                && token
                    .trim_start_matches('v')
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-'))
                && token.chars().any(|ch| ch.is_ascii_digit())
        })
        .map(|token| token.trim_start_matches('v').to_string())
        .ok_or_else(|| format!("Installed GJC did not report a version: {}", version_output.trim()))?;
    Ok(json!({"executable": target_text, "version": version}))
}

#[tauri::command]
pub async fn native_link_preview(
    window: WebviewWindow,
    url: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let start = parse_link_url(&url)?;
    let (resolved, html) = follow_link(start, resolve_link_host, fetch_link_once).await?;
    Ok(parse_link_preview_html(&resolved.to_url(), resolved.hostname(), &html))
}

const PASTE_IMAGE_MAX_BYTES: usize = 25 * 1024 * 1024;

fn pasted_image_extension(mime_type: &str) -> Option<&'static str> {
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

async fn native_save_pasted_image_impl(mime_type: String, data: String) -> Result<String, String> {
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
fn create_private_directory_all(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().recursive(true).mode(0o700).create(path)
}

#[cfg(not(unix))]
fn create_private_directory_all(path: &Path) -> std::io::Result<()> {
    fs::create_dir_all(path)
}

const GJC_STATE_PATTERN: &str = ".gjc/";

fn gjc_state_ignored(current: &str) -> bool {
    current
        .lines()
        .any(|line| matches!(line.trim(), ".gjc" | ".gjc/" | "/.gjc" | "/.gjc/"))
}

async fn exclude_gjc_state(workspace: &str) -> Result<bool, String> {
    let (stdout, _, code) = run_command(
        "git",
        &["-C", workspace, "rev-parse", "--git-common-dir"],
        None,
        GIT_TIMEOUT,
    )
    .await?;
    let reported = stdout.trim();
    if code != 0 || reported.is_empty() {
        return Ok(false);
    }
    let reported_path = PathBuf::from(reported);
    let common_dir = if reported_path.is_absolute() {
        reported_path
    } else {
        Path::new(workspace).join(reported_path)
    };
    let file = common_dir.join("info").join("exclude");
    let current = match fs::read_to_string(&file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(format!("read {}: {error}", file.display())),
    };
    if gjc_state_ignored(&current) {
        return Ok(true);
    }
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("create {}: {error}", parent.display()))?;
    }
    let separator = if current.is_empty() || current.ends_with('\n') { "" } else { "\n" };
    let mut handle = fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(&file)
        .map_err(|error| format!("open {}: {error}", file.display()))?;
    use std::io::Write;
    handle
        .write_all(format!("{separator}{GJC_STATE_PATTERN}\n").as_bytes())
        .map_err(|error| format!("write {}: {error}", file.display()))?;
    Ok(true)
}

#[tauri::command]
pub async fn native_exclude_gjc_state(
    window: WebviewWindow,
    workspace: String,
) -> Result<bool, String> {
    ensure_main(&window)?;
    native_exclude_gjc_state_impl(workspace).await
}

async fn native_exclude_gjc_state_impl(workspace: String) -> Result<bool, String> {
    let path = PathBuf::from(&workspace);
    if !path.is_absolute() || !path.is_dir() {
        return Err("Workspace must be an absolute directory".into());
    }
    Ok(exclude_gjc_state(&workspace).await.unwrap_or(false))
}

const COPY_FILE_MAX_BYTES: u64 = 10 * 1024 * 1024;
const COPY_FILES_LIMIT: usize = 50;
const COPY_PATH_LIMIT: usize = 512;
const SETUP_SCRIPT_LIMIT: usize = 8000;
const SETUP_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const SETUP_OUTPUT_LIMIT: usize = 32 * 1024;
const SETUP_KILL_GRACE: Duration = Duration::from_secs(2);

fn normalize_copy_path(value: &str) -> Option<String> {
    let text = value.trim();
    if text.is_empty() || text.chars().count() > COPY_PATH_LIMIT {
        return None;
    }
    if text.chars().any(|ch| (ch as u32) < 32 || ch as u32 == 127) || text.contains('\\') {
        return None;
    }
    if text.starts_with('/') || text.starts_with('~') || text.ends_with('/') {
        return None;
    }
    let segments: Vec<&str> = text
        .split('/')
        .filter(|segment| !segment.is_empty() && *segment != ".")
        .collect();
    if segments.is_empty() {
        return None;
    }
    if segments
        .iter()
        .any(|segment| *segment == ".." || segment.eq_ignore_ascii_case(".git"))
    {
        return None;
    }
    Some(segments.join("/"))
}

fn strictly_inside(parent: &Path, child: &Path) -> bool {
    child != parent && child.starts_with(parent)
}

fn nearest_existing(path: &Path) -> PathBuf {
    let mut current = path.to_path_buf();
    loop {
        if fs::symlink_metadata(&current).is_ok() {
            return current;
        }
        match current.parent() {
            Some(parent) => current = parent.to_path_buf(),
            None => return current,
        }
    }
}

fn copy_one_project_file(
    source_root: &Path,
    source_real: &Path,
    target_root: &Path,
    target_real: &Path,
    tracked: &HashSet<String>,
    file: &str,
) -> Result<(), &'static str> {
    let source = source_root.join(file);
    let destination = target_root.join(file);
    let info = match fs::symlink_metadata(&source) {
        Ok(info) => info,
        Err(error)
            if error.kind() == std::io::ErrorKind::NotFound
                || error.raw_os_error() == Some(libc::ENOTDIR) =>
        {
            return Err("missing");
        }
        Err(_) => return Err("failed"),
    };
    if info.file_type().is_symlink() {
        return Err("symlink");
    }
    if !info.is_file() {
        return Err("not-a-file");
    }
    if info.len() > COPY_FILE_MAX_BYTES {
        return Err("too-large");
    }
    match fs::canonicalize(&source) {
        Ok(real) if strictly_inside(source_real, &real) => {}
        Ok(_) => return Err("outside"),
        Err(_) => return Err("failed"),
    }
    if tracked.contains(file) {
        return Err("tracked");
    }
    if fs::symlink_metadata(&destination).is_ok() {
        return Err("exists");
    }
    let folder = destination.parent().ok_or("failed")?;
    let ancestor = fs::canonicalize(nearest_existing(folder)).map_err(|_| "failed")?;
    if ancestor != target_real && !strictly_inside(target_real, &ancestor) {
        return Err("outside");
    }
    fs::create_dir_all(folder).map_err(|_| "failed")?;
    let created = fs::canonicalize(folder).map_err(|_| "failed")?;
    if created != target_real && !strictly_inside(target_real, &created) {
        return Err("outside");
    }
    let mut reader = fs::File::open(&source).map_err(|_| "failed")?;
    let mut writer = match fs::OpenOptions::new().write(true).create_new(true).open(&destination) {
        Ok(handle) => handle,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => return Err("exists"),
        Err(_) => return Err("failed"),
    };
    if std::io::copy(&mut reader, &mut writer).is_err() {
        drop(writer);
        let _ = fs::remove_file(&destination);
        return Err("failed");
    }
    let _ = fs::set_permissions(&destination, info.permissions());
    Ok(())
}

async fn tracked_among(directory: &Path, files: &[String]) -> Result<HashSet<String>, String> {
    if files.is_empty() {
        return Ok(HashSet::new());
    }
    let directory_text = directory.to_string_lossy().into_owned();
    let mut args = vec![
        "-C",
        directory_text.as_str(),
        "--literal-pathspecs",
        "ls-files",
        "-z",
        "--",
    ];
    args.extend(files.iter().map(String::as_str));
    let (stdout, stderr, code) = run_command("git", &args, None, GIT_TIMEOUT).await?;
    if code != 0 {
        return Err(stderr.trim().to_string());
    }
    Ok(stdout
        .split('\0')
        .filter(|entry| !entry.is_empty())
        .map(str::to_string)
        .collect())
}

async fn copy_project_files(source_root: &Path, target_root: &Path, requested: &[String]) -> Value {
    let mut skipped: Vec<Value> = Vec::new();
    let mut wanted: Vec<String> = Vec::new();
    for file in requested {
        match normalize_copy_path(file) {
            None => skipped.push(json!({"path": file, "reason": "invalid"})),
            Some(normalized) => {
                if !wanted.contains(&normalized) {
                    wanted.push(normalized);
                }
            }
        }
    }
    if wanted.is_empty() {
        return json!({"copied": Vec::<String>::new(), "skipped": skipped});
    }
    let prepared = async {
        let source_real = fs::canonicalize(source_root).map_err(|error| error.to_string())?;
        let target_real = fs::canonicalize(target_root).map_err(|error| error.to_string())?;
        let mut tracked = tracked_among(source_root, &wanted).await?;
        tracked.extend(tracked_among(target_root, &wanted).await?);
        Ok::<_, String>((source_real, target_real, tracked))
    }
    .await;
    let Ok((source_real, target_real, tracked)) = prepared else {
        for file in &wanted {
            skipped.push(json!({"path": file, "reason": "failed"}));
        }
        return json!({"copied": Vec::<String>::new(), "skipped": skipped});
    };
    let source_root = source_root.to_path_buf();
    let target_root = target_root.to_path_buf();
    let worked = tauri::async_runtime::spawn_blocking(move || {
        let mut copied: Vec<String> = Vec::new();
        let mut refused: Vec<(String, &'static str)> = Vec::new();
        for file in &wanted {
            match copy_one_project_file(&source_root, &source_real, &target_root, &target_real, &tracked, file) {
                Ok(()) => copied.push(file.clone()),
                Err(reason) => refused.push((file.clone(), reason)),
            }
        }
        (copied, refused)
    })
    .await;
    match worked {
        Ok((copied, refused)) => {
            for (path, reason) in refused {
                skipped.push(json!({"path": path, "reason": reason}));
            }
            json!({"copied": copied, "skipped": skipped})
        }
        Err(error) => json!({
            "copied": Vec::<String>::new(),
            "skipped": [{"path": format!("{error}"), "reason": "failed"}],
        }),
    }
}

fn interpreter_path(base: &str) -> String {
    let mut entries: Vec<String> = base
        .split(':')
        .filter(|entry| !entry.is_empty())
        .map(str::to_string)
        .collect();
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        for relative in [".local/bin", ".bun/bin", ".nvm/current/bin", ".volta/bin"] {
            let candidate = home.join(relative).to_string_lossy().into_owned();
            if !entries.contains(&candidate) {
                entries.push(candidate);
            }
        }
    }
    for fixed in ["/opt/homebrew/bin", "/usr/local/bin"] {
        if !entries.iter().any(|entry| entry == fixed) {
            entries.push(fixed.to_string());
        }
    }
    entries.join(":")
}

struct SetupRun {
    status: &'static str,
    exit_code: Option<i32>,
    output: String,
    duration_ms: u128,
}

#[cfg(unix)]
fn signal_process_group(pid: u32, signal: i32) {
    unsafe {
        libc::kill(-(pid as i32), signal);
    }
}

#[cfg(not(unix))]
fn signal_process_group(_pid: u32, _signal: i32) {}

async fn run_setup_script(
    script: &str,
    cwd: &Path,
    extra_env: &[(&str, &str)],
    timeout: Duration,
    output_limit: usize,
) -> SetupRun {
    use std::sync::{Arc, Mutex as StdMutex};
    use tokio::io::AsyncReadExt;
    #[cfg(unix)]
    use std::os::unix::process::CommandExt;
    let started = std::time::Instant::now();
    let finish = |status: &'static str, exit_code: Option<i32>, output: Vec<u8>| SetupRun {
        status,
        exit_code,
        output: String::from_utf8_lossy(&output).into_owned(),
        duration_ms: started.elapsed().as_millis(),
    };
    let mut command = Command::new("/bin/sh");
    command
        .arg("-c")
        .arg(script)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.as_std_mut().process_group(0);
    let base_path = crate::login_shell_path()
        .or_else(|| std::env::var("PATH").ok())
        .unwrap_or_default();
    command.env("PATH", interpreter_path(&base_path));
    for (key, value) in extra_env {
        command.env(key, value);
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return finish("error", None, error.to_string().into_bytes()),
    };
    let pid = child.id();
    let tail: Arc<StdMutex<Vec<u8>>> = Arc::new(StdMutex::new(Vec::new()));
    let mut readers = Vec::new();
    if let Some(mut stdout) = child.stdout.take() {
        let tail = Arc::clone(&tail);
        readers.push(tokio::spawn(async move {
            let mut buffer = vec![0u8; 8192];
            while let Ok(count) = stdout.read(&mut buffer).await {
                if count == 0 {
                    break;
                }
                append_tail(&tail, &buffer[..count], output_limit);
            }
        }));
    }
    if let Some(mut stderr) = child.stderr.take() {
        let tail = Arc::clone(&tail);
        readers.push(tokio::spawn(async move {
            let mut buffer = vec![0u8; 8192];
            while let Ok(count) = stderr.read(&mut buffer).await {
                if count == 0 {
                    break;
                }
                append_tail(&tail, &buffer[..count], output_limit);
            }
        }));
    }
    let outcome = tokio::time::timeout(timeout, child.wait()).await;
    let (status, exit_code) = match outcome {
        Ok(Ok(exit)) => match exit.code() {
            Some(0) => ("ok", Some(0)),
            Some(code) => ("failed", Some(code)),
            None => ("failed", None),
        },
        Ok(Err(_)) => ("error", None),
        Err(_) => {
            if let Some(pid) = pid {
                signal_process_group(pid, libc::SIGTERM);
            }
            if tokio::time::timeout(SETUP_KILL_GRACE, child.wait()).await.is_err() {
                if let Some(pid) = pid {
                    signal_process_group(pid, libc::SIGKILL);
                }
                let _ = child.wait().await;
            }
            ("timeout", None)
        }
    };
    for reader in readers {
        if tokio::time::timeout(SETUP_KILL_GRACE, reader).await.is_err() {
            continue;
        }
    }
    let output = tail.lock().map(|guard| guard.clone()).unwrap_or_default();
    finish(status, exit_code, output)
}

fn append_tail(tail: &std::sync::Mutex<Vec<u8>>, chunk: &[u8], limit: usize) {
    if let Ok(mut guard) = tail.lock() {
        guard.extend_from_slice(chunk);
        if guard.len() > limit {
            let excess = guard.len() - limit;
            guard.drain(..excess);
        }
    }
}

#[tauri::command]
pub async fn native_worktree_prepare(
    window: WebviewWindow,
    app: AppHandle,
    source_root: String,
    worktree_path: String,
    branch: String,
    copy_files: Vec<String>,
    setup_script: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let _ = (copy_files, setup_script);
    let stored = app_data(&app)
        .ok()
        .and_then(|dir| fs::read_to_string(dir.join("project-settings.json")).ok())
        .and_then(|text| stored_project_settings(&text, &source_root));
    let trusted_script = stored
        .as_ref()
        .and_then(|entry| entry.get("setupScript"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let trusted_copy: Vec<String> = stored
        .as_ref()
        .and_then(|entry| entry.get("copyFiles"))
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    native_worktree_prepare_impl(source_root, worktree_path, branch, trusted_copy, trusted_script).await
}

async fn native_worktree_prepare_impl(
    source_root: String,
    worktree_path: String,
    branch: String,
    copy_files: Vec<String>,
    setup_script: String,
) -> Result<Value, String> {
    if copy_files.len() > COPY_FILES_LIMIT {
        return Err("Project copy files has too many entries".into());
    }
    if setup_script.chars().count() > SETUP_SCRIPT_LIMIT || setup_script.contains('\0') {
        return Err("Project setup script is invalid".into());
    }
    if branch.is_empty() || branch.len() > 256 || branch.chars().any(char::is_control) {
        return Err("Worktree branch is invalid".into());
    }
    let (worktree, source) = managed_worktree(&worktree_path, "Worktree preparation requires a managed Peacock worktree").await?;
    let requested_source = fs::canonicalize(&source_root)
        .map_err(|error| format!("source workspace unavailable: {error}"))?;
    if requested_source != source {
        return Err("Worktree does not belong to the source workspace".into());
    }
    let mut report = serde_json::Map::new();
    if !copy_files.is_empty() {
        report.insert("copy".into(), copy_project_files(&source, &worktree, &copy_files).await);
    }
    if !setup_script.trim().is_empty() {
        let source_text = source.to_string_lossy().into_owned();
        let worktree_text = worktree.to_string_lossy().into_owned();
        let run = run_setup_script(
            &setup_script,
            &worktree,
            &[
                ("PEACOCK_ROOT_PATH", source_text.as_str()),
                ("PEACOCK_WORKTREE_PATH", worktree_text.as_str()),
                ("PEACOCK_WORKTREE_BRANCH", branch.as_str()),
            ],
            SETUP_TIMEOUT,
            SETUP_OUTPUT_LIMIT,
        )
        .await;
        let mut setup = json!({
            "status": run.status,
            "output": run.output,
            "durationMs": run.duration_ms as u64,
        });
        if let Some(code) = run.exit_code {
            setup["exitCode"] = json!(code);
        }
        report.insert("setup".into(), setup);
    }
    Ok(Value::Object(report))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reads_a_dropped_png_payload() {
        let dir = std::env::temp_dir().join(format!("peacock-dropped-image-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("shot.png");
        fs::write(&path, [137, 80, 78, 71]).unwrap();
        let value = native_read_dropped_image_impl(path.to_string_lossy().into_owned()).await.unwrap();
        assert_eq!(value["name"], "shot.png");
        assert_eq!(value["mimeType"], "image/png");
        assert_eq!(value["data"], "iVBORw==");
        let text = dir.join("note.txt");
        fs::write(&text, b"hello").unwrap();
        assert!(native_read_dropped_image_impl(text.to_string_lossy().into_owned()).await.is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_status_header_with_ahead_and_behind() {
        let parsed = parse_status_header("main...origin/main [ahead 2, behind 1]");
        assert_eq!(parsed.0, "main");
        assert_eq!(parsed.1.as_deref(), Some("origin/main"));
        assert_eq!(parsed.2, 2);
        assert_eq!(parsed.3, 1);
    }

    #[test]
    fn parses_status_without_upstream() {
        let parsed = parse_status_header("feature/test");
        assert_eq!(parsed.0, "feature/test");
        assert_eq!(parsed.1, None);
        assert_eq!(parsed.2, 0);
        assert_eq!(parsed.3, 0);
    }

    #[test]
    fn parses_status_snapshot_branch_and_files() {
        let snapshot = status_snapshot(
            "/tmp/repo",
            "## main...origin/main [behind 3]\0 M src/a.ts\0?? new.txt\0",
        );
        assert_eq!(snapshot["branch"], "main");
        assert_eq!(snapshot["upstream"], "origin/main");
        assert_eq!(snapshot["behind"], 3);
        let files = snapshot["files"].as_array().unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(files[0]["path"], "src/a.ts");
        assert_eq!(files[0]["workingTree"], "M");
    }

    #[test]
    fn parses_changed_files_from_diff() {
        let files = changed_files_from_diff(
            "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -0,0 +1 @@\n+x\n",
        );
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["path"], "a.txt");
    }

    #[test]
    fn rejects_unsafe_git_paths() {
        assert!(safe_git_path("src/a.ts"));
        assert!(!safe_git_path("../secret"));
        assert!(!safe_git_path("/abs"));
    }

    #[test]
    fn parses_session_text_messages_and_title() {
        let text = concat!(
            "{\"type\":\"title\",\"title\":\"Fix login\"}\n",
            "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"hello\"}]}}\n",
            "{\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"content\":\"world\"}}\n",
            "{\"type\":\"custom\",\"customType\":\"ignored\"}\n"
        );
        let parsed = parse_session_file_text(text);
        assert_eq!(parsed["title"], "Fix login");
        assert_eq!(parsed["items"].as_array().unwrap().len(), 2);
        assert_eq!(parsed["items"][0]["itemId"], "history-0");
        assert_eq!(parsed["items"][1]["text"], "world");
    }

    #[test]
    fn link_urls_accept_public_hosts_and_normalize_them() {
        let url = parse_link_url("HTTPS://Example.COM:8443/a/../b?q=1#frag").unwrap();
        assert!(url.https);
        assert_eq!(url.host, "example.com");
        assert_eq!(url.port, 8443);
        assert_eq!(url.to_url(), "https://example.com:8443/b?q=1");
        assert_eq!(parse_link_url("http://example.com").unwrap().to_url(), "http://example.com/");
        assert_eq!(parse_link_url("https://example.com:443/x").unwrap().to_url(), "https://example.com/x");
        assert_eq!(parse_link_url("https://example.com/a b").unwrap_err(), "Invalid URL");
        assert!(parse_link_url("https://8.8.8.8/").unwrap().literal.is_some());
    }

    #[test]
    fn link_urls_do_not_block_hosts_that_merely_start_with_ipv6_prefixes() {
        for host in ["fcc.gov", "fda.gov", "fdic.gov", "fe80.example.com", "fd.example.org", "fc.com"] {
            let url = format!("https://{host}/");
            assert!(parse_link_url(&url).is_ok(), "{host} should be allowed");
        }
    }

    #[test]
    fn link_urls_reject_private_and_unusual_hosts() {
        for blocked in [
            "http://localhost/",
            "http://app.localhost/",
            "http://printer.local/",
            "http://db.internal/",
            "http://router.home.arpa/",
            "http://site.test/",
            "http://site.invalid/",
            "http://site.example/",
            "http://intranet/",
            "http://[::1]/",
            "http://[2001:db8::1]/",
            "https://user:pass@example.com/",
            "https://user@example.com/",
            "https://example.com\\@127.0.0.1/",
            "ftp://example.com/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https:example.com",
            "example.com",
            "",
            "https://",
            "https://exa mple.com/",
            "https://example.com:99999/",
            "https://example.com:80a/",
            "https://exa%6dple.com/",
        ] {
            assert!(parse_link_url(blocked).is_err(), "{blocked} should be rejected");
        }
    }

    #[test]
    fn link_urls_resolve_numeric_ipv4_spellings_before_judging_them() {
        for spelled in [
            "http://127.0.0.1/",
            "http://0x7f.0.0.1/",
            "http://0x7f000001/",
            "http://2130706433/",
            "http://0177.0.0.1/",
            "http://127.1/",
            "http://127.0.1/",
            "http://0/",
            "http://169.254.169.254/latest/meta-data/",
            "http://0xa9.0xfe.0xa9.0xfe/",
            "http://10.0.0.1./",
            "http://192.168.1.1/",
        ] {
            let url = parse_link_url(spelled).unwrap_or_else(|error| panic!("{spelled}: {error}"));
            let address = url.literal.unwrap_or_else(|| panic!("{spelled} should be numeric"));
            assert!(private_address(&IpAddr::V4(address)), "{spelled} -> {address}");
        }
        assert_eq!(parse_link_url("http://0x7f.0.0.1/").unwrap().host, "127.0.0.1");
        assert_eq!(parse_link_url("http://2130706433/").unwrap().host, "127.0.0.1");
        assert_eq!(parse_link_url("http://134744072/").unwrap().host, "8.8.8.8");
        assert_eq!(parse_link_url("http://256.1.1.1/").unwrap_err(), "Invalid URL");
        assert_eq!(parse_link_url("http://1.2.3.4.5/").unwrap_err(), "Invalid URL");
        assert_eq!(parse_link_url("http://example.0x/").unwrap_err(), "Invalid URL");
        assert_eq!(parse_link_url("http://999999999999/").unwrap_err(), "Invalid URL");
    }

    #[test]
    fn private_address_covers_reserved_ranges() {
        for address in [
            "0.0.0.0", "10.1.2.3", "100.64.0.1", "100.127.255.255", "127.0.0.1", "169.254.169.254",
            "172.16.0.1", "172.31.255.255", "192.0.0.1", "192.0.2.5", "192.88.99.1", "192.168.0.1",
            "198.18.0.1", "198.19.255.255", "198.51.100.1", "203.0.113.9", "224.0.0.1", "240.0.0.1",
            "255.255.255.255", "::", "::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::7f00:1",
            "64:ff9b::7f00:1", "64:ff9b:1::1", "100::1", "2001:20::1", "2001:db8::1", "2002::1",
            "fc00::1", "fd12:3456::1", "fe80::1", "febf::1", "ff02::1",
        ] {
            let ip: IpAddr = address.parse().unwrap();
            assert!(private_address(&ip), "{address} should be private");
        }
        for address in [
            "8.8.8.8", "1.1.1.1", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1",
            "198.17.0.1", "198.20.0.1", "223.255.255.255", "::ffff:8.8.8.8", "2606:4700:4700::1111",
            "64:ff9b::808:808", "fec0::1",
        ] {
            let ip: IpAddr = address.parse().unwrap();
            assert!(!private_address(&ip), "{address} should be public");
        }
    }

    #[test]
    fn punycode_encodes_international_hostnames() {
        assert_eq!(punycode_encode("bücher").as_deref(), Some("bcher-kva"));
        assert_eq!(punycode_encode("münchen").as_deref(), Some("mnchen-3ya"));
        assert_eq!(punycode_encode("☃").as_deref(), Some("n3h"));
        assert_eq!(punycode_encode("日本語").as_deref(), Some("wgv71a119e"));
        assert_eq!(
            parse_link_url("https://Bücher.example.de/x").unwrap().host,
            "xn--bcher-kva.example.de"
        );
        assert_eq!(parse_link_url("https://日本語.jp/").unwrap().host, "xn--wgv71a119e.jp");
    }

    #[test]
    fn redirects_resolve_against_the_current_address() {
        let base = parse_link_url("https://example.com/docs/guide/index.html?x=1").unwrap();
        let go = |location: &str| resolve_link_redirect(&base, location).map(|url| url.to_url());
        assert_eq!(go("https://other.com/a"), Ok("https://other.com/a".into()));
        assert_eq!(go("//cdn.example.net/a"), Ok("https://cdn.example.net/a".into()));
        assert_eq!(go("/root"), Ok("https://example.com/root".into()));
        assert_eq!(go("next.html"), Ok("https://example.com/docs/guide/next.html".into()));
        assert_eq!(go("../up"), Ok("https://example.com/docs/up".into()));
        assert_eq!(go("?q=2"), Ok("https://example.com/docs/guide/index.html?q=2".into()));
        assert_eq!(go("#top"), Ok("https://example.com/docs/guide/index.html?x=1".into()));
        for blocked in [
            "http://127.0.0.1/admin",
            "http://localhost/",
            "ftp://example.com/",
            "javascript:alert(1)",
            "http://user:pw@example.com/",
            "http://[::1]/",
            "",
        ] {
            let result = go(blocked);
            match blocked {
                "http://127.0.0.1/admin" => assert!(result.is_ok(), "numeric hosts are judged after DNS: {result:?}"),
                _ => assert_eq!(result, Err("Invalid redirect".into()), "{blocked}"),
            }
        }
    }

    #[test]
    fn link_responses_parse_headers_and_skip_interim_blocks() {
        let raw = b"HTTP/1.1 100 Continue\r\n\r\nHTTP/2 200 \r\nContent-Type: text/html; charset=utf-8\r\nLocation: /x\r\n\r\n<html>";
        let response = parse_link_response(raw).unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(response.header("content-type"), Some("text/html; charset=utf-8"));
        assert_eq!(response.header("location"), Some("/x"));
        assert_eq!(response.body, b"<html>");
        assert!(parse_link_response(b"HTTP/1.1 200 OK\r\nno terminator").is_err());
        assert!(parse_link_response(b"garbage\r\n\r\n").is_err());
    }

    #[test]
    fn only_html_content_types_are_previewed() {
        for accepted in ["text/html", "TEXT/HTML; charset=utf-8", "text/html ;charset=x", "application/xhtml+xml", "application/xhtml+xml; charset=utf-8"] {
            assert!(html_content_type(accepted), "{accepted}");
        }
        for rejected in ["application/json", "image/png", "text/htmlx", "text/plain", "application/octet-stream", "text/html5"] {
            assert!(!html_content_type(rejected), "{rejected}");
        }
    }

    fn page(body: &str) -> LinkResponse {
        LinkResponse {
            status: 200,
            headers: vec![("content-type".into(), "text/html; charset=utf-8".into())],
            body: body.as_bytes().to_vec(),
        }
    }

    fn redirect(status: u16, location: &str) -> LinkResponse {
        LinkResponse {
            status,
            headers: vec![("location".into(), location.into())],
            body: Vec::new(),
        }
    }

    fn public_ip() -> Result<Vec<IpAddr>, String> {
        Ok(vec![IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34))])
    }

    fn resolve_like_dns(target: &LinkUrl) -> Result<Vec<IpAddr>, String> {
        match target.literal {
            Some(address) => Ok(vec![IpAddr::V4(address)]),
            None => public_ip(),
        }
    }

    async fn follow_with(
        start: &str,
        resolver: impl Fn(&LinkUrl) -> Result<Vec<IpAddr>, String>,
        pages: impl Fn(&LinkUrl) -> Result<LinkResponse, String>,
    ) -> Result<(LinkUrl, String), String> {
        follow_link(
            parse_link_url(start).unwrap(),
            |target| {
                let result = resolver(&target);
                async move { result }
            },
            |target, _addresses| {
                let result = pages(&target);
                async move { result }
            },
        )
        .await
    }

    #[tokio::test]
    async fn follow_link_returns_the_final_page() {
        let (url, html) = follow_with(
            "https://short.example.com/x",
            |_| public_ip(),
            |target| match target.hostname() {
                "short.example.com" => Ok(redirect(301, "https://www.example.com/real")),
                _ => Ok(page("<title>Real</title>")),
            },
        )
        .await
        .unwrap();
        assert_eq!(url.to_url(), "https://www.example.com/real");
        assert_eq!(html, "<title>Real</title>");
    }

    #[tokio::test]
    async fn follow_link_rechecks_every_redirect_target() {
        let loopback = follow_with(
            "https://example.com/",
            resolve_like_dns,
            |target| match target.hostname() {
                "example.com" => Ok(redirect(302, "http://127.0.0.1:8080/admin")),
                other => panic!("must not fetch {other}"),
            },
        )
        .await;
        assert_eq!(loopback.unwrap_err(), "URL resolves to a private address");

        let metadata = follow_with(
            "https://example.com/",
            resolve_like_dns,
            |target| match target.hostname() {
                "example.com" => Ok(redirect(307, "http://0xa9fea9fe/latest/meta-data/")),
                other => panic!("must not fetch {other}"),
            },
        )
        .await;
        assert_eq!(metadata.unwrap_err(), "URL resolves to a private address");

        let rebinding = follow_with(
            "https://example.com/",
            |target| match target.hostname() {
                "example.com" => public_ip(),
                _ => Ok(vec![IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5))]),
            },
            |target| match target.hostname() {
                "example.com" => Ok(redirect(302, "https://internal-looking.example.org/")),
                other => panic!("must not fetch {other}"),
            },
        )
        .await;
        assert_eq!(rebinding.unwrap_err(), "URL resolves to a private address");

        let scheme = follow_with(
            "https://example.com/",
            |_| public_ip(),
            |_| Ok(redirect(302, "file:///etc/passwd")),
        )
        .await;
        assert_eq!(scheme.unwrap_err(), "Invalid redirect");
    }

    #[tokio::test]
    async fn follow_link_rejects_a_host_with_any_private_record() {
        let mixed = follow_with(
            "https://example.com/",
            |_| Ok(vec![IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), IpAddr::V6(Ipv6Addr::LOCALHOST)]),
            |_| panic!("must not fetch"),
        )
        .await;
        assert_eq!(mixed.unwrap_err(), "URL resolves to a private address");
        let none = follow_with("https://example.com/", |_| Ok(Vec::new()), |_| panic!("must not fetch")).await;
        assert_eq!(none.unwrap_err(), "URL resolves to a private address");
        let failed = follow_with(
            "https://example.com/",
            |_| Err("Could not resolve example.com".into()),
            |_| panic!("must not fetch"),
        )
        .await;
        assert_eq!(failed.unwrap_err(), "Could not resolve example.com");
    }

    #[tokio::test]
    async fn follow_link_limits_redirects_and_checks_the_response() {
        let looping = follow_with(
            "https://example.com/a",
            |_| public_ip(),
            |_| Ok(redirect(302, "/a")),
        )
        .await;
        assert_eq!(looping.unwrap_err(), "Too many redirects");

        let json = follow_with(
            "https://example.com/",
            |_| public_ip(),
            |_| {
                Ok(LinkResponse {
                    status: 200,
                    headers: vec![("content-type".into(), "application/json".into())],
                    body: b"{}".to_vec(),
                })
            },
        )
        .await;
        assert_eq!(json.unwrap_err(), "URL did not return HTML");

        let missing = follow_with(
            "https://example.com/",
            |_| public_ip(),
            |_| Ok(LinkResponse { status: 404, headers: Vec::new(), body: Vec::new() }),
        )
        .await;
        assert_eq!(missing.unwrap_err(), "HTTP 404");

        let large = follow_with(
            "https://example.com/",
            |_| public_ip(),
            |_| Ok(page(&"x".repeat(LINK_MAX_BODY + 1))),
        )
        .await;
        assert_eq!(large.unwrap_err(), "Response too large");

        let untyped = follow_with(
            "https://example.com/",
            |_| public_ip(),
            |_| Ok(LinkResponse { status: 200, headers: Vec::new(), body: b"<title>x</title>".to_vec() }),
        )
        .await;
        assert!(untyped.is_ok());

        let redirect_without_location = follow_with(
            "https://example.com/",
            |_| public_ip(),
            |_| Ok(LinkResponse { status: 302, headers: Vec::new(), body: Vec::new() }),
        )
        .await;
        assert_eq!(redirect_without_location.unwrap_err(), "HTTP 302");
    }

    fn serve_once(
        listener: std::net::TcpListener,
        response: Vec<u8>,
    ) -> std::thread::JoinHandle<String> {
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut buffer = [0u8; 1024];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let count = stream.read(&mut buffer).unwrap();
                if count == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..count]);
            }
            let _ = stream.write_all(&response);
            let _ = stream.flush();
            String::from_utf8_lossy(&request).into_owned()
        })
    }

    fn http_response(status: &str, headers: &[&str], body: &[u8]) -> Vec<u8> {
        let mut response = format!("HTTP/1.1 {status}\r\n").into_bytes();
        for header in headers {
            response.extend_from_slice(header.as_bytes());
            response.extend_from_slice(b"\r\n");
        }
        response.extend_from_slice(format!("Content-Length: {}\r\nConnection: close\r\n\r\n", body.len()).as_bytes());
        response.extend_from_slice(body);
        response
    }

    #[tokio::test]
    async fn curl_fetch_pins_the_validated_address_and_returns_headers_and_body() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = serve_once(
            listener,
            http_response("200 OK", &["Content-Type: text/html; charset=utf-8"], b"<title>Pinned</title>"),
        );
        let target = parse_link_url(&format!("http://pinned.example.com:{port}/page?x=1")).unwrap();
        let response = fetch_link_once(target, vec![IpAddr::V4(Ipv4Addr::LOCALHOST)]).await.unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(response.header("content-type"), Some("text/html; charset=utf-8"));
        assert_eq!(response.body, b"<title>Pinned</title>");
        let request = server.join().unwrap();
        assert!(request.starts_with("GET /page?x=1 HTTP/1.1"), "{request}");
        assert!(request.to_ascii_lowercase().contains(&format!("host: pinned.example.com:{port}")), "{request}");
        assert!(request.contains("User-Agent: Peacock/1.0"), "{request}");
    }

    #[tokio::test]
    async fn curl_fetch_does_not_expand_brackets_in_the_url_into_several_requests() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = serve_once(listener, http_response("200 OK", &["Content-Type: text/html"], b"once"));
        let target = parse_link_url(&format!("http://pinned.example.com:{port}/a[1-2]?b={{x}}")).unwrap();
        let response = fetch_link_once(target, vec![IpAddr::V4(Ipv4Addr::LOCALHOST)]).await.unwrap();
        assert_eq!(response.body, b"once");
        let request = server.join().unwrap();
        assert!(request.starts_with("GET /a[1-2]?b=%7Bx%7D HTTP/1.1"), "{request}");
    }

    #[tokio::test]
    async fn curl_fetch_pins_ipv6_addresses_in_brackets() {
        let Ok(listener) = std::net::TcpListener::bind("[::1]:0") else {
            return;
        };
        let port = listener.local_addr().unwrap().port();
        let server = serve_once(listener, http_response("200 OK", &["Content-Type: text/html"], b"v6"));
        let target = parse_link_url(&format!("http://pinned6.example.com:{port}/")).unwrap();
        let response = fetch_link_once(target, vec![IpAddr::V6(Ipv6Addr::LOCALHOST)]).await.unwrap();
        assert_eq!(response.body, b"v6");
        server.join().unwrap();
    }

    #[tokio::test]
    async fn curl_fetch_hands_redirects_back_instead_of_following_them() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = serve_once(
            listener,
            http_response("302 Found", &["Location: http://127.0.0.1:1/admin"], b""),
        );
        let target = parse_link_url(&format!("http://pinned.example.com:{port}/")).unwrap();
        let response = fetch_link_once(target, vec![IpAddr::V4(Ipv4Addr::LOCALHOST)]).await.unwrap();
        assert_eq!(response.status, 302);
        assert_eq!(response.header("location"), Some("http://127.0.0.1:1/admin"));
        server.join().unwrap();
    }

    #[tokio::test]
    async fn curl_fetch_refuses_bodies_over_the_limit() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let body = vec![b'a'; LINK_MAX_BODY + 4096];
        let server = serve_once(listener, http_response("200 OK", &["Content-Type: text/html"], &body));
        let target = parse_link_url(&format!("http://pinned.example.com:{port}/")).unwrap();
        let result = fetch_link_once(target, vec![IpAddr::V4(Ipv4Addr::LOCALHOST)]).await;
        assert_eq!(result.err().as_deref(), Some("Response too large"));
        let _ = server.join();
    }

    #[test]
    fn html_entities_decode_exactly_once() {
        assert_eq!(decode_html_entities("&amp;lt;b&amp;gt;"), "&lt;b&gt;");
        assert_eq!(decode_html_entities("a &amp; b &quot;c&quot; &apos;d&apos; &lt;e&gt;"), "a & b \"c\" 'd' <e>");
        assert_eq!(decode_html_entities("&#39;x&#x27; &#X41; &#65;"), "'x' A A");
        assert_eq!(decode_html_entities("&#xD800; &#1114112;"), "\u{FFFD} \u{FFFD}");
        assert_eq!(decode_html_entities("fish &chips; & more &amp"), "fish &chips; & more &amp");
        assert_eq!(decode_html_entities("한글 &amp; 日本"), "한글 & 日本");
    }

    #[test]
    fn parses_link_preview_metadata() {
        let html = concat!(
            "<html><head><meta property=\"og:title\" content=\"Hello &amp; World\">",
            "<meta name=\"description\" content=\"A test page\">",
            "<meta property=\"og:image\" content=\"https://example.com/a.png\">",
            "</head></html>"
        );
        let preview = parse_link_preview_html("https://example.com/page", "example.com", html);
        assert_eq!(preview["title"], "Hello & World");
        assert_eq!(preview["description"], "A test page");
        assert_eq!(preview["siteName"], "example.com");
        assert_eq!(preview["image"], "https://example.com/a.png");
    }

    #[test]
    fn link_preview_falls_back_like_the_electron_parser() {
        let html = "<title>\n  Plain\n  title </title><meta property=\"og:description\" content=\"\"><meta name=\"twitter:description\" content=\"Second\">";
        let preview = parse_link_preview_html("https://example.com:8443/", "example.com", html);
        assert_eq!(preview["title"], "Plain title");
        assert_eq!(preview["description"], "Second");
        assert_eq!(preview["siteName"], "example.com");
        assert!(preview.get("image").is_none());
        let bare = parse_link_preview_html("https://example.com/", "example.com", "<html></html>");
        assert_eq!(bare["title"], "example.com");
        assert_eq!(bare["description"], "");
    }

    #[test]
    fn redacts_every_github_token_flavor_and_jwts() {
        for token in ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"] {
            let text = format!("bad {token}abcdefghij0123 end");
            assert_eq!(redact_detail(&text), "bad [redacted] end", "{token}");
        }
        assert_eq!(redact_detail("ghp_short"), "ghp_short");
        assert_eq!(
            redact_detail("token github_pat_11ABCDEFG0abcdefghijklmnop_xyz failed"),
            "token [redacted] failed"
        );
        let jwt = format!("{}.{}.{}", "a".repeat(30), "b".repeat(20), "c".repeat(25));
        assert_eq!(redact_detail(&format!("auth {jwt} rejected")), "auth [redacted] rejected");
        assert_eq!(redact_detail("one.two.three"), "one.two.three");
        assert_eq!(redact_detail("  several\n\tlines   here "), "several lines here");
        let long = redact_detail(&"y".repeat(500));
        assert_eq!(long.chars().count(), DETAIL_LIMIT);
        assert!(long.ends_with('…'));
    }

    #[test]
    fn github_failures_are_classified_like_the_shared_core() {
        let state = |message: &str| classify_github_failure(message)["state"].as_str().unwrap().to_string();
        assert_eq!(state("gh: command not found (ENOENT)"), "no-cli");
        assert_eq!(state("spawn gh ENOENT"), "no-cli");
        assert_eq!(state("failed to start gh: No such file or directory (os error 2)"), "no-cli");
        assert_eq!(state("'gh' is not recognized as an internal or external command"), "no-cli");
        assert_eq!(state("HTTP 404: Not Found (https://api.github.com/repos/acme/missing)"), "error");
        assert_eq!(state("GraphQL: Could not resolve to a Repository with the name 'acme/x'. not found"), "error");
        assert_eq!(state("no such file or directory: body.md"), "error");
        assert_eq!(state("To get started with GitHub CLI, please run: gh auth login"), "unauthenticated");
        assert_eq!(state("HTTP 401: Bad credentials"), "unauthenticated");
        assert_eq!(state("dial tcp: lookup api.github.com: no such host"), "unreachable");
        assert_eq!(state("HTTP 502 Bad Gateway"), "unreachable");
        assert_eq!(state("something odd"), "error");
        assert_eq!(
            classify_github_failure("gh: command not found (ENOENT)")["detail"],
            "GitHub CLI(gh)를 찾을 수 없습니다."
        );
    }

    #[test]
    fn push_follows_an_upstream_whose_branch_name_contains_slashes() {
        assert!(pushes_to_upstream("peacock/abc", Some("origin/peacock/abc")));
        assert!(pushes_to_upstream("main", Some("origin/main")));
        assert!(!pushes_to_upstream("peacock/abc", Some("origin/other")));
        assert!(!pushes_to_upstream("peacock/abc", Some("origin/abc")));
        assert!(!pushes_to_upstream("peacock/abc", None));
        assert!(!pushes_to_upstream("", Some("origin/")));
    }

    #[test]
    fn pull_request_targets_must_match_the_confirmed_one() {
        let target = json!({"repo": "a/b", "base": "main", "branch": "x", "head": "x", "fork": false});
        assert!(same_pull_request_target(&target, &target.clone()));
        assert!(same_pull_request_target(&json!({"repo": "a/b", "base": "main", "branch": "x", "head": "x"}), &target));
        assert!(!same_pull_request_target(&json!({"repo": "a/c", "base": "main", "branch": "x", "head": "x", "fork": false}), &target));
        assert!(!same_pull_request_target(&json!({"repo": "a/b", "base": "main", "branch": "x", "head": "u:x", "fork": true}), &target));
    }

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(label: &str) -> Self {
            let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let dir = std::env::temp_dir().join(format!("peacock-w4-{label}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            Scratch(fs::canonicalize(dir).unwrap())
        }

        fn path(&self) -> &Path {
            &self.0
        }

        fn text(&self, relative: &str) -> String {
            self.0.join(relative).to_string_lossy().into_owned()
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn git_ok(directory: &Path, args: &[&str]) -> String {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(directory)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .expect("git is required for these tests");
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    fn init_repo(scratch: &Scratch, name: &str) -> PathBuf {
        let repo = scratch.path().join(name);
        fs::create_dir_all(&repo).unwrap();
        git_ok(&repo, &["init", "-q", "-b", "main"]);
        for (key, value) in [
            ("user.email", "w4@example.com"),
            ("user.name", "W4"),
            ("commit.gpgsign", "false"),
        ] {
            git_ok(&repo, &["config", key, value]);
        }
        git_ok(&repo, &["config", "core.hooksPath", &repo.join(".githooks").to_string_lossy()]);
        fs::write(repo.join("README.md"), "hello\n").unwrap();
        git_ok(&repo, &["add", "README.md"]);
        git_ok(&repo, &["commit", "-q", "-m", "init"]);
        repo
    }

    fn add_peacock_worktree(repo: &Path, suffix: &str, branch: &str) -> PathBuf {
        let name = repo.file_name().unwrap().to_string_lossy().into_owned();
        let home = repo.parent().unwrap().join(format!("{name}.gajae-worktrees"));
        fs::create_dir_all(&home).unwrap();
        let path = home.join(suffix);
        git_ok(repo, &["worktree", "add", "-q", "-b", branch, &path.to_string_lossy()]);
        fs::canonicalize(path).unwrap()
    }

    #[tokio::test]
    async fn managed_worktree_guard_accepts_only_peacock_worktrees() {
        let scratch = Scratch::new("guard");
        let repo = init_repo(&scratch, "repo");
        let managed = add_peacock_worktree(&repo, "s1", "peacock/s1");
        let (root, source) = managed_worktree(&managed.to_string_lossy(), MANAGED_WORKTREE_REQUIRED)
            .await
            .unwrap();
        assert_eq!(root, managed);
        assert_eq!(source, repo);

        let denied = |result: Result<(PathBuf, PathBuf), String>| result.unwrap_err();
        assert_eq!(
            denied(managed_worktree(&repo.to_string_lossy(), MANAGED_WORKTREE_REQUIRED).await),
            MANAGED_WORKTREE_REQUIRED
        );
        fs::create_dir_all(managed.join("src")).unwrap();
        assert_eq!(
            denied(managed_worktree(&managed.join("src").to_string_lossy(), MANAGED_WORKTREE_REQUIRED).await),
            "Managed worktree path verification failed"
        );
        let elsewhere = scratch.path().join("elsewhere");
        git_ok(&repo, &["worktree", "add", "-q", "-b", "other", &elsewhere.to_string_lossy()]);
        assert_eq!(
            denied(managed_worktree(&elsewhere.to_string_lossy(), MANAGED_WORKTREE_REQUIRED).await),
            MANAGED_WORKTREE_REQUIRED
        );
        let plain = scratch.path().join("plain");
        fs::create_dir_all(&plain).unwrap();
        assert_eq!(
            denied(managed_worktree(&plain.to_string_lossy(), MANAGED_WORKTREE_REQUIRED).await),
            MANAGED_WORKTREE_REQUIRED
        );
        assert_eq!(
            denied(managed_worktree("relative/path", MANAGED_WORKTREE_REQUIRED).await),
            MANAGED_WORKTREE_REQUIRED
        );
        assert_eq!(
            denied(managed_worktree(&scratch.text("missing"), MANAGED_PULL_REQUEST_REQUIRED).await),
            MANAGED_PULL_REQUEST_REQUIRED
        );
    }

    #[tokio::test]
    async fn git_mutations_are_refused_outside_a_managed_worktree() {
        let scratch = Scratch::new("mutate-guard");
        let repo = init_repo(&scratch, "repo");
        fs::write(repo.join("a.txt"), "a\n").unwrap();
        let repo_text = repo.to_string_lossy().into_owned();
        assert_eq!(
            native_git_stage_impl(repo_text.clone(), vec!["a.txt".into()]).await.unwrap_err(),
            MANAGED_WORKTREE_REQUIRED
        );
        assert_eq!(
            native_git_unstage_impl(repo_text.clone(), vec!["a.txt".into()]).await.unwrap_err(),
            MANAGED_WORKTREE_REQUIRED
        );
        assert_eq!(
            native_git_commit_impl(repo_text.clone(), "msg".into()).await.unwrap_err(),
            MANAGED_WORKTREE_REQUIRED
        );
        assert_eq!(native_git_push_impl(repo_text.clone()).await.unwrap_err(), MANAGED_WORKTREE_REQUIRED);
        assert_eq!(native_pr_find_impl(repo_text.clone()).await.unwrap_err(), MANAGED_PULL_REQUEST_REQUIRED);
        assert_eq!(
            native_pr_create_impl(repo_text, "title".into(), "body".into(), None).await.unwrap_err(),
            MANAGED_PULL_REQUEST_REQUIRED
        );
        assert!(git_ok(&repo, &["status", "--porcelain"]).contains("?? a.txt"));
    }

    #[tokio::test]
    async fn stages_unstages_and_commits_inside_a_managed_worktree_despite_a_slow_hook() {
        let scratch = Scratch::new("mutate");
        let repo = init_repo(&scratch, "repo");
        let managed = add_peacock_worktree(&repo, "s1", "peacock/s1");
        let managed_text = managed.to_string_lossy().into_owned();
        let hooks = repo.join(".githooks");
        fs::create_dir_all(&hooks).unwrap();
        let hook = hooks.join("pre-commit");
        fs::write(&hook, "#!/bin/sh\nsleep 1\necho hook-ran >> \"$(git rev-parse --show-toplevel)/hook.log\"\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        }
        fs::write(managed.join("a.txt"), "a\n").unwrap();
        fs::write(managed.join("b.txt"), "b\n").unwrap();
        let staged = native_git_stage_impl(managed_text.clone(), vec!["a.txt".into()]).await.unwrap();
        let entry = |status: &Value, path: &str| {
            status["files"]
                .as_array()
                .unwrap()
                .iter()
                .find(|file| file["path"] == path)
                .cloned()
        };
        assert_eq!(entry(&staged, "a.txt").unwrap()["index"], "A");
        assert_eq!(entry(&staged, "b.txt").unwrap()["index"], "?");
        let unstaged = native_git_unstage_impl(managed_text.clone(), vec!["a.txt".into()]).await.unwrap();
        assert_eq!(entry(&unstaged, "a.txt").unwrap()["index"], "?");
        assert!(native_git_stage_impl(managed_text.clone(), vec!["../escape".into()]).await.is_err());
        native_git_stage_impl(managed_text.clone(), vec!["a.txt".into()]).await.unwrap();
        let committed = native_git_commit_impl(managed_text.clone(), "add a".into()).await.unwrap();
        assert!(entry(&committed, "a.txt").is_none());
        assert!(entry(&committed, "b.txt").is_some());
        assert_eq!(fs::read_to_string(managed.join("hook.log")).unwrap().trim(), "hook-ran");
        assert_eq!(git_ok(&managed, &["log", "-1", "--format=%s"]).trim(), "add a");
    }

    #[tokio::test]
    async fn limited_commands_time_out_and_unlimited_ones_do_not() {
        let slow = run_command_limited("sh", &["-c", "sleep 5"], None, Some(Duration::from_millis(100))).await;
        assert_eq!(slow.unwrap_err(), "sh timed out");
        let patient = run_command_limited("sh", &["-c", "sleep 0.4; echo done"], None, None).await.unwrap();
        assert_eq!(patient.0.trim(), "done");
        assert_eq!(patient.2, 0);
    }

    #[tokio::test]
    async fn workspace_file_listing_is_not_cut_at_four_mebibytes() {
        let scratch = Scratch::new("listing");
        let repo = init_repo(&scratch, "repo");
        let hash = {
            let mut child = std::process::Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(["hash-object", "-w", "--stdin"])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            use std::io::Write;
            child.stdin.take().unwrap().write_all(b"x").unwrap();
            String::from_utf8(child.wait_with_output().unwrap().stdout).unwrap().trim().to_string()
        };
        let mut index = String::new();
        let total = 70_000usize;
        for number in 0..total {
            index.push_str(&format!(
                "100644 {hash}\tgenerated/{}/file-{number:06}.txt\n",
                "d".repeat(60)
            ));
        }
        {
            use std::io::Write;
            let mut child = std::process::Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(["update-index", "--add", "--index-info"])
                .stdin(Stdio::piped())
                .spawn()
                .unwrap();
            child.stdin.take().unwrap().write_all(index.as_bytes()).unwrap();
            assert!(child.wait().unwrap().success());
        }
        let (files, truncated) = git_workspace_files(&repo.to_string_lossy(), 100_000).await.unwrap();
        assert!(!truncated);
        assert_eq!(files.len(), total + 1);
        assert!(files.iter().map(|name| name.len() + 1).sum::<usize>() > DIFF_MAX_BYTES);
        assert!(files.contains(&"README.md".to_string()));
        assert!(files.iter().any(|name| name.ends_with("file-069999.txt")));
        let (limited, was_cut) = git_workspace_files(&repo.to_string_lossy(), 10).await.unwrap();
        assert!(was_cut);
        assert_eq!(limited.len(), 10);
        assert!(git_workspace_files(&scratch.text("missing"), 10).await.is_none());
    }

    #[test]
    fn the_workspace_listing_cache_expires_after_ten_seconds() {
        let started = std::time::Instant::now();
        let key = ("/work".to_string(), 100usize);
        let mut cache = WorkspaceListCache::default();
        assert!(cache.get(&key, started).is_none());
        cache.put(key.clone(), started, json!({"files": ["a"]}));
        assert_eq!(cache.get(&key, started + Duration::from_secs(9)).unwrap()["files"][0], "a");
        assert!(cache.get(&key, started + Duration::from_secs(10)).is_none());
        assert!(cache.get(&("/work".to_string(), 5), started).is_none());
        assert!(cache.get(&("/other".to_string(), 100), started).is_none());
        cache.put(("/other".to_string(), 100), started + Duration::from_secs(11), json!({}));
        assert_eq!(cache.entries.len(), 1);
    }

    #[tokio::test]
    async fn workspace_listings_are_served_from_the_cache_within_the_window() {
        let scratch = Scratch::new("list-cache");
        let repo = init_repo(&scratch, "repo");
        let repo_text = repo.to_string_lossy().into_owned();
        let first = native_workspace_files_impl(repo_text.clone(), Some(1234)).await.unwrap();
        assert!(first["files"].as_array().unwrap().iter().any(|file| file == "README.md"));
        fs::write(repo.join("later.txt"), "x").unwrap();
        let second = native_workspace_files_impl(repo_text.clone(), Some(1234)).await.unwrap();
        assert_eq!(first, second);
        let other_limit = native_workspace_files_impl(repo_text, Some(1235)).await.unwrap();
        assert!(other_limit["files"].as_array().unwrap().iter().any(|file| file == "later.txt"));
    }

    #[tokio::test]
    async fn text_previews_tolerate_invalid_utf8_and_refuse_huge_files_like_electron() {
        let scratch = Scratch::new("preview");
        let workspace = scratch.path().join("ws");
        fs::create_dir_all(&workspace).unwrap();
        fs::write(workspace.join("legacy.txt"), [b'h', b'i', 0xff, b'!']).unwrap();
        fs::File::create(workspace.join("huge.json")).unwrap().set_len(PREVIEW_TEXT_LIMIT as u64 + 1).unwrap();
        fs::write(workspace.join("data.bin"), [1u8, 2]).unwrap();
        let workspace_text = workspace.to_string_lossy().into_owned();
        let legacy = native_preview_file_impl(workspace_text.clone(), "legacy.txt".into()).await.unwrap();
        assert_eq!(legacy["kind"], "text");
        assert_eq!(legacy["content"], "hi\u{FFFD}!");
        assert_eq!(
            native_preview_file_impl(workspace_text.clone(), "huge.json".into()).await.unwrap_err(),
            "Text preview exceeds 2 MiB"
        );
        assert_eq!(native_preview_file_impl(workspace_text, "data.bin".into()).await.unwrap()["kind"], "unsupported");
    }

    #[test]
    fn attachment_mime_follows_the_electron_table() {
        assert_eq!(attachment_mime(Path::new("a.scss")), "text/x-scss");
        assert_eq!(attachment_mime(Path::new("a.TS")), "text/typescript");
        assert_eq!(attachment_mime(Path::new("a.md")), "text/markdown");
        assert_eq!(attachment_mime(Path::new("a.conf")), "text/plain");
        assert_eq!(attachment_mime(Path::new("a.bin")), "application/octet-stream");
        assert_eq!(attachment_mime(Path::new("noextension")), "application/octet-stream");
    }

    #[tokio::test]
    async fn workspace_file_info_reports_the_real_size_and_type() {
        let scratch = Scratch::new("info");
        let workspace = scratch.path().join("ws");
        fs::create_dir_all(workspace.join("src")).unwrap();
        fs::write(workspace.join("src/app.ts"), "export const a = 1;\n").unwrap();
        let outside = scratch.path().join("secret.txt");
        fs::write(&outside, "secret").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, workspace.join("link.txt")).unwrap();
        let big = workspace.join("big.bin");
        fs::File::create(&big).unwrap().set_len(ATTACHMENT_MAX_BYTES + 1).unwrap();
        let workspace_text = workspace.to_string_lossy().into_owned();
        let info = native_workspace_file_info_impl(workspace_text.clone(), "src/app.ts".into()).await.unwrap();
        assert_eq!(info["size"], 20);
        assert_eq!(info["mimeType"], "text/typescript");
        assert_eq!(info["name"], "app.ts");
        assert!(info["path"].as_str().unwrap().ends_with("src/app.ts"));
        assert!(native_workspace_file_info_impl(workspace_text.clone(), "../secret.txt".into()).await.is_err());
        #[cfg(unix)]
        assert!(native_workspace_file_info_impl(workspace_text.clone(), "link.txt".into()).await.is_err());
        assert!(native_workspace_file_info_impl(workspace_text.clone(), "src".into()).await.is_err());
        assert!(native_workspace_file_info_impl(workspace_text.clone(), "missing.txt".into()).await.is_err());
        assert!(native_workspace_file_info_impl(workspace_text.clone(), "/etc/passwd".into()).await.is_err());
        assert_eq!(
            native_workspace_file_info_impl(workspace_text, "big.bin".into()).await.unwrap_err(),
            "big.bin exceeds the 25 MiB limit"
        );
    }

    #[tokio::test]
    async fn pasted_images_go_to_a_private_temporary_file() {
        let saved = native_save_pasted_image_impl("image/png".into(), STANDARD.encode([137u8, 80, 78, 71])).await.unwrap();
        let path = PathBuf::from(&saved);
        assert!(path.starts_with(std::env::temp_dir().join("peacock-paste")));
        assert_eq!(path.extension().and_then(|value| value.to_str()), Some("png"));
        assert_eq!(fs::read(&path).unwrap(), vec![137u8, 80, 78, 71]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o077, 0);
        }
        let jpeg = native_save_pasted_image_impl("image/jpeg".into(), STANDARD.encode([1u8])).await.unwrap();
        assert!(jpeg.ends_with(".jpg"));
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(&jpeg);
        assert_eq!(
            native_save_pasted_image_impl("image/svg+xml".into(), STANDARD.encode([1u8])).await.unwrap_err(),
            "Pasted image type is not supported"
        );
        assert_eq!(
            native_save_pasted_image_impl("image/png".into(), "not base64!".into()).await.unwrap_err(),
            "Pasted image data is invalid"
        );
        assert_eq!(
            native_save_pasted_image_impl("image/png".into(), String::new()).await.unwrap_err(),
            "Pasted image is empty"
        );
    }

    #[tokio::test]
    async fn gjc_state_is_excluded_once_for_every_worktree() {
        let scratch = Scratch::new("exclude");
        let repo = init_repo(&scratch, "repo");
        let managed = add_peacock_worktree(&repo, "s1", "peacock/s1");
        let exclude = repo.join(".git/info/exclude");
        let before = fs::read_to_string(&exclude).unwrap_or_default();
        assert!(!gjc_state_ignored(&before));
        assert!(native_exclude_gjc_state_impl(managed.to_string_lossy().into_owned()).await.unwrap());
        assert!(native_exclude_gjc_state_impl(repo.to_string_lossy().into_owned()).await.unwrap());
        let after = fs::read_to_string(&exclude).unwrap();
        assert_eq!(after.lines().filter(|line| *line == ".gjc/").count(), 1);
        fs::create_dir_all(managed.join(".gjc")).unwrap();
        fs::write(managed.join(".gjc/state.json"), "{}").unwrap();
        assert!(!git_ok(&managed, &["status", "--porcelain", "-uall"]).contains(".gjc"));
        assert!(native_exclude_gjc_state_impl("relative".into()).await.is_err());
    }

    #[test]
    fn gjc_state_ignore_detection_accepts_the_usual_spellings() {
        for line in [".gjc", ".gjc/", "/.gjc", "/.gjc/", "  .gjc/  "] {
            assert!(gjc_state_ignored(&format!("# c\n{line}\n")), "{line}");
        }
        assert!(!gjc_state_ignored("# .gjc/\nnode_modules\n.gjc-other/\n"));
    }

    #[tokio::test]
    async fn gjc_state_exclusion_keeps_an_exclude_file_without_a_trailing_newline() {
        let scratch = Scratch::new("exclude-nl");
        let repo = init_repo(&scratch, "repo");
        let exclude = repo.join(".git/info/exclude");
        fs::create_dir_all(exclude.parent().unwrap()).unwrap();
        fs::write(&exclude, "target").unwrap();
        assert!(exclude_gjc_state(&repo.to_string_lossy()).await.unwrap());
        assert_eq!(fs::read_to_string(&exclude).unwrap(), "target\n.gjc/\n");
        let plain = scratch.path().join("plain");
        fs::create_dir_all(&plain).unwrap();
        assert!(!exclude_gjc_state(&plain.to_string_lossy()).await.unwrap());
    }

    #[test]
    fn copy_paths_are_normalized_like_the_project_settings() {
        assert_eq!(normalize_copy_path(" ./config//local.json ").as_deref(), Some("config/local.json"));
        assert_eq!(normalize_copy_path(".env").as_deref(), Some(".env"));
        for bad in ["", "   ", "/etc/passwd", "~/x", "dir/", "../x", "a/../b", ".git/config", "a/.GIT/x", "a\\b", "a\u{7}b", "."] {
            assert_eq!(normalize_copy_path(bad), None, "{bad:?}");
        }
        assert_eq!(normalize_copy_path(&"a".repeat(COPY_PATH_LIMIT + 1)), None);
    }

    fn reasons(report: &Value) -> Vec<(String, String)> {
        report["skipped"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| {
                (
                    entry["path"].as_str().unwrap().to_string(),
                    entry["reason"].as_str().unwrap().to_string(),
                )
            })
            .collect()
    }

    #[tokio::test]
    async fn project_files_are_copied_with_every_safety_check() {
        let scratch = Scratch::new("copy");
        let repo = init_repo(&scratch, "repo");
        let managed = add_peacock_worktree(&repo, "s1", "peacock/s1");
        fs::write(repo.join(".env"), "SECRET=1\n").unwrap();
        fs::create_dir_all(repo.join("config/nested")).unwrap();
        fs::write(repo.join("config/nested/local.json"), "{}").unwrap();
        fs::write(repo.join("exists.txt"), "source").unwrap();
        fs::write(managed.join("exists.txt"), "kept").unwrap();
        fs::write(repo.join("big.bin"), "x").unwrap();
        fs::File::create(repo.join("big.bin")).unwrap().set_len(COPY_FILE_MAX_BYTES + 1).unwrap();
        fs::create_dir_all(repo.join("dir")).unwrap();
        let outside = scratch.path().join("outside.txt");
        fs::write(&outside, "outside").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, repo.join("link.txt")).unwrap();
            std::os::unix::fs::symlink(&outside, repo.join("config/escape")).unwrap();
        }
        let requested: Vec<String> = [
            ".env",
            "config/nested/local.json",
            "README.md",
            "exists.txt",
            "missing.txt",
            "big.bin",
            "dir",
            "link.txt",
            "../outside.txt",
            "/abs",
            ".env",
            "config/./nested/local.json",
        ]
        .iter()
        .map(|entry| entry.to_string())
        .collect();
        let report = copy_project_files(&repo, &managed, &requested).await;
        let copied: Vec<&str> = report["copied"].as_array().unwrap().iter().map(|entry| entry.as_str().unwrap()).collect();
        assert_eq!(copied, vec![".env", "config/nested/local.json"]);
        let skipped = reasons(&report);
        for expected in [
            ("README.md", "tracked"),
            ("exists.txt", "exists"),
            ("missing.txt", "missing"),
            ("big.bin", "too-large"),
            ("dir", "not-a-file"),
            ("../outside.txt", "invalid"),
            ("/abs", "invalid"),
        ] {
            assert!(skipped.contains(&(expected.0.to_string(), expected.1.to_string())), "{expected:?} in {skipped:?}");
        }
        #[cfg(unix)]
        assert!(skipped.contains(&("link.txt".to_string(), "symlink".to_string())));
        assert_eq!(fs::read_to_string(managed.join(".env")).unwrap(), "SECRET=1\n");
        assert_eq!(fs::read_to_string(managed.join("config/nested/local.json")).unwrap(), "{}");
        assert_eq!(fs::read_to_string(managed.join("exists.txt")).unwrap(), "kept");
        assert!(!managed.join("big.bin").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn project_files_never_follow_a_symlinked_directory_out_of_the_worktree() {
        let scratch = Scratch::new("copy-escape");
        let repo = init_repo(&scratch, "repo");
        let managed = add_peacock_worktree(&repo, "s1", "peacock/s1");
        fs::write(repo.join(".env"), "x").unwrap();
        let outside = scratch.path().join("outside-dir");
        fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, managed.join("nested")).unwrap();
        fs::create_dir_all(repo.join("nested")).unwrap();
        fs::write(repo.join("nested/.env"), "y").unwrap();
        let report = copy_project_files(&repo, &managed, &["nested/.env".to_string()]).await;
        assert_eq!(reasons(&report), vec![("nested/.env".to_string(), "outside".to_string())]);
        assert!(!outside.join(".env").exists());
        fs::remove_file(managed.join("nested")).unwrap();
        std::os::unix::fs::symlink(&outside, managed.join("deep")).unwrap();
        fs::create_dir_all(repo.join("deep/sub")).unwrap();
        fs::write(repo.join("deep/sub/.env"), "z").unwrap();
        let second = copy_project_files(&repo, &managed, &["deep/sub/.env".to_string()]).await;
        assert_eq!(reasons(&second), vec![("deep/sub/.env".to_string(), "outside".to_string())]);
        assert!(!outside.join("sub").exists());
    }

    #[tokio::test]
    async fn setup_scripts_report_success_failure_timeout_and_a_bounded_tail() {
        let scratch = Scratch::new("setup");
        let dir = scratch.path().to_path_buf();
        let ok = run_setup_script("echo ready; echo $PEACOCK_WORKTREE_BRANCH", &dir, &[("PEACOCK_WORKTREE_BRANCH", "peacock/s1")], Duration::from_secs(20), 1024).await;
        assert_eq!((ok.status, ok.exit_code), ("ok", Some(0)));
        assert_eq!(ok.output.trim(), "ready\npeacock/s1");

        let failed = run_setup_script("echo oops >&2; exit 3", &dir, &[], Duration::from_secs(20), 1024).await;
        assert_eq!((failed.status, failed.exit_code), ("failed", Some(3)));
        assert_eq!(failed.output.trim(), "oops");

        let tail = run_setup_script("i=0; while [ $i -lt 500 ]; do echo line-$i; i=$((i+1)); done", &dir, &[], Duration::from_secs(20), 64).await;
        assert_eq!(tail.status, "ok");
        assert!(tail.output.len() <= 64);
        assert!(tail.output.trim_end().ends_with("line-499"));

        let started = std::time::Instant::now();
        let slow = run_setup_script("echo started; sleep 30", &dir, &[], Duration::from_millis(300), 1024).await;
        assert_eq!(slow.status, "timeout");
        assert_eq!(slow.exit_code, None);
        assert!(slow.output.contains("started"));
        assert!(started.elapsed() < Duration::from_secs(10));

        let missing = run_setup_script("true", &dir.join("not-a-directory"), &[], Duration::from_secs(5), 64).await;
        assert_eq!(missing.status, "error");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_timed_out_setup_script_takes_its_children_down_with_it() {
        let scratch = Scratch::new("setup-group");
        let dir = scratch.path().to_path_buf();
        let marker = dir.join("child-survived");
        let script = format!("(sleep 2; touch '{}') & sleep 30", marker.display());
        let run = run_setup_script(&script, &dir, &[], Duration::from_millis(300), 1024).await;
        assert_eq!(run.status, "timeout");
        tokio::time::sleep(Duration::from_millis(2600)).await;
        assert!(!marker.exists(), "the background child was not stopped");
    }

    #[tokio::test]
    async fn worktree_preparation_copies_files_and_runs_the_project_script() {
        let scratch = Scratch::new("prepare");
        let repo = init_repo(&scratch, "repo");
        let managed = add_peacock_worktree(&repo, "s1", "peacock/s1");
        fs::write(repo.join(".env"), "TOKEN=1\n").unwrap();
        let report = native_worktree_prepare_impl(
            repo.to_string_lossy().into_owned(),
            managed.to_string_lossy().into_owned(),
            "peacock/s1".into(),
            vec![".env".into(), "missing.cfg".into()],
            "pwd > where.txt; echo $PEACOCK_ROOT_PATH > root.txt; echo $PEACOCK_WORKTREE_PATH > wt.txt; echo $PEACOCK_WORKTREE_BRANCH > br.txt".into(),
        )
        .await
        .unwrap();
        assert_eq!(report["copy"]["copied"], json!([".env"]));
        assert_eq!(reasons(&report["copy"]), vec![("missing.cfg".to_string(), "missing".to_string())]);
        assert_eq!(report["setup"]["status"], "ok");
        assert_eq!(report["setup"]["exitCode"], 0);
        assert_eq!(fs::read_to_string(managed.join(".env")).unwrap(), "TOKEN=1\n");
        let at = |name: &str| fs::read_to_string(managed.join(name)).unwrap().trim().to_string();
        assert_eq!(fs::canonicalize(at("where.txt")).unwrap(), managed);
        assert_eq!(at("root.txt"), repo.to_string_lossy());
        assert_eq!(at("wt.txt"), managed.to_string_lossy());
        assert_eq!(at("br.txt"), "peacock/s1");

        let nothing = native_worktree_prepare_impl(
            repo.to_string_lossy().into_owned(),
            managed.to_string_lossy().into_owned(),
            "peacock/s1".into(),
            Vec::new(),
            "   ".into(),
        )
        .await
        .unwrap();
        assert_eq!(nothing, json!({}));
    }

    #[tokio::test]
    async fn worktree_preparation_only_runs_inside_the_source_repositorys_peacock_worktrees() {
        let scratch = Scratch::new("prepare-guard");
        let repo = init_repo(&scratch, "repo");
        let other = init_repo(&scratch, "other");
        let managed = add_peacock_worktree(&repo, "s1", "peacock/s1");
        let prepare = |source: &Path, target: &Path, script: &str, files: Vec<String>| {
            native_worktree_prepare_impl(
                source.to_string_lossy().into_owned(),
                target.to_string_lossy().into_owned(),
                "b".into(),
                files,
                script.into(),
            )
        };
        assert!(prepare(&repo, &repo, "touch ran", vec![]).await.is_err());
        assert!(!repo.join("ran").exists());
        assert!(prepare(&other, &managed, "touch ran", vec![]).await.is_err());
        assert!(!managed.join("ran").exists());
        assert!(prepare(&repo, &managed, &"x".repeat(SETUP_SCRIPT_LIMIT + 1), vec![]).await.is_err());
        assert!(prepare(&repo, &managed, "true", vec!["a".into(); COPY_FILES_LIMIT + 1]).await.is_err());
        assert!(native_worktree_prepare_impl(
            repo.to_string_lossy().into_owned(),
            managed.to_string_lossy().into_owned(),
            String::new(),
            vec![],
            "true".into()
        )
        .await
        .is_err());
    }

    #[cfg(unix)]
    fn make_executable(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(not(unix))]
    fn make_executable(_path: &Path) {}

    #[test]
    fn executables_are_also_found_in_the_bun_and_local_bin_directories() {
        let scratch = Scratch::new("home");
        let name = format!("peacock-w4-tool-{}", std::process::id());
        let home = scratch.path().to_path_buf();
        assert_eq!(find_executable_for(&name, Some(home.clone())), None);
        fs::create_dir_all(home.join(".bun/bin")).unwrap();
        let bun = home.join(".bun/bin").join(&name);
        fs::write(&bun, "#!/bin/sh\n").unwrap();
        assert_eq!(find_executable_for(&name, Some(home.clone())), None);
        make_executable(&bun);
        assert_eq!(find_executable_for(&name, Some(home.clone())), Some(bun));
        fs::create_dir_all(home.join(".local/bin")).unwrap();
        let local = home.join(".local/bin").join(&name);
        fs::write(&local, "#!/bin/sh\n").unwrap();
        make_executable(&local);
        assert_eq!(find_executable_for(&name, Some(home.clone())), Some(local));
        assert_eq!(find_executable_for(&name, None), None);
    }

    #[test]
    fn executables_are_also_found_in_nvm_and_volta_directories() {
        let scratch = Scratch::new("home-interpreters");
        let name = format!("peacock-w4-nvm-tool-{}", std::process::id());
        let home = scratch.path().to_path_buf();
        fs::create_dir_all(home.join(".volta/bin")).unwrap();
        let volta = home.join(".volta/bin").join(&name);
        fs::write(&volta, "#!/bin/sh\n").unwrap();
        make_executable(&volta);
        assert_eq!(find_executable_for(&name, Some(home.clone())), Some(volta));
        fs::create_dir_all(home.join(".nvm/current/bin")).unwrap();
        let nvm = home.join(".nvm/current/bin").join(&name);
        fs::write(&nvm, "#!/bin/sh\n").unwrap();
        make_executable(&nvm);
        assert_eq!(
            find_executable_for(&name, Some(home.clone())),
            Some(nvm)
        );
    }

    #[test]
    fn interpreter_path_keeps_the_order_and_appends_missing_directories_once() {
        let joined = interpreter_path("/usr/bin:/bin:/opt/homebrew/bin");
        let parts: Vec<&str> = joined.split(':').collect();
        assert_eq!(&parts[..3], ["/usr/bin", "/bin", "/opt/homebrew/bin"]);
        assert_eq!(parts.iter().filter(|part| **part == "/opt/homebrew/bin").count(), 1);
        assert!(parts.contains(&"/usr/local/bin"));
    }

    #[test]
    fn usage_sql_only_allows_readonly_select_and_schema_queries() {
        assert_eq!(validate_usage_sql(" SELECT 1 ").unwrap(), "SELECT 1");
        assert!(validate_usage_sql("select 1;").is_ok());
        assert!(validate_usage_sql("PRAGMA table_info(messages)").is_ok());
        assert!(validate_usage_sql("SELECT 1; DROP TABLE messages").is_err());
        assert!(validate_usage_sql("SELECT 1\n.shell echo PWNED").is_err());
        assert!(validate_usage_sql(".shell echo PWNED").is_err());
        assert!(validate_usage_sql("PRAGMA writable_schema = ON").is_err());
        assert!(validate_usage_sql("DELETE FROM messages").is_err());
        assert!(validate_usage_sql("SELECT 1 -- comment").is_err());
        assert!(validate_usage_sql("").is_err());
    }

    #[test]
    fn repo_run_rejects_dangerous_git_and_gh_arguments() {
        let strings = |values: &[&str]| values.iter().map(|value| value.to_string()).collect::<Vec<_>>();
        assert!(validate_repo_run_args("git", &strings(&["worktree", "list", "--porcelain"])).is_ok());
        assert!(validate_repo_run_args("git", &strings(&["-C", "/tmp/repo", "rev-parse", "--show-toplevel"])).is_ok());
        assert!(validate_repo_run_args("git", &strings(&["config", "core.sshCommand", "id"])).is_err());
        assert!(validate_repo_run_args("git", &strings(&["-c", "core.sshCommand=id", "fetch"])).is_err());
        assert!(validate_repo_run_args("git", &strings(&["fetch", "--upload-pack=evil"])).is_err());
        assert!(validate_repo_run_args("git", &strings(&["worktree", "repair"])).is_err());
        assert!(validate_repo_run_args("gh", &strings(&["pr", "view", "1", "--json", "title"])).is_ok());
        assert!(validate_repo_run_args("gh", &strings(&["api", "repos/a/b"])).is_ok());
        assert!(validate_repo_run_args("gh", &strings(&["api", "-X", "POST", "repos/a/b"])).is_err());
        assert!(validate_repo_run_args("gh", &strings(&["pr", "create", "--title", "x"])).is_err());
        assert!(validate_repo_run_args("sh", &strings(&["-c", "id"])).is_err());
    }

    #[test]
    fn stored_project_settings_are_looked_up_by_root() {
        let document = r#"{"projects":{"/repo":{"newSessionWorktree":true,"setupScript":" make ","copyFiles":[".env"]}}}"#;
        let entry = stored_project_settings(document, "/repo").unwrap();
        assert_eq!(entry["setupScript"], " make ");
        assert_eq!(entry["copyFiles"], json!([".env"]));
        assert!(stored_project_settings(document, "/other").is_none());
        let flat = r#"{"/repo":{"setupScript":"make","copyFiles":[]}}"#;
        assert_eq!(stored_project_settings(flat, "/repo").unwrap()["setupScript"], "make");
        assert_eq!(stored_setup_scripts(document), vec![" make ".to_string()]);
        assert!(stored_setup_scripts(r#"{"projects":{"/a":{"setupScript":"  "}}}"#).is_empty());
        assert!(stored_setup_scripts("broken").is_empty());
    }

    #[test]
    fn decode_utf8_chunk_preserves_split_multibyte_characters() {
        let text = "하";
        let bytes = text.as_bytes();
        let mut carry = Vec::new();
        assert_eq!(decode_utf8_chunk(&mut carry, &bytes[..1], false), "");
        assert_eq!(decode_utf8_chunk(&mut carry, &bytes[1..2], false), "");
        assert_eq!(decode_utf8_chunk(&mut carry, &bytes[2..], false), "하");
        assert!(carry.is_empty());
        assert_eq!(decode_utf8_chunk(&mut carry, &[0xFF, b'A'], false), "\u{FFFD}A");
        assert_eq!(decode_utf8_chunk(&mut carry, &bytes[..1], true), "\u{FFFD}");
    }

    #[test]
    fn single_flight_rejects_concurrent_runs_and_releases_on_drop() {
        static FLAG: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        let first = SingleFlight::acquire(&FLAG, "busy").unwrap();
        assert_eq!(SingleFlight::acquire(&FLAG, "busy").unwrap_err(), "busy");
        drop(first);
        assert!(SingleFlight::acquire(&FLAG, "busy").is_ok());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dropped_image_rejects_symlinks() {
        use std::os::unix::fs::symlink;
        let dir = std::env::temp_dir().join(format!("peacock-dropped-symlink-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("real.png");
        fs::write(&target, [137, 80, 78, 71]).unwrap();
        let link = dir.join("link.png");
        symlink(&target, &link).unwrap();
        assert!(native_read_dropped_image_impl(link.to_string_lossy().into_owned()).await.is_err());
        assert!(native_read_dropped_image_impl("relative.png".into()).await.is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
