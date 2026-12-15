use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
use tokio::process::{ChildStdin, Command};

const GIT_TIMEOUT: Duration = Duration::from_secs(15);
const PUSH_TIMEOUT: Duration = Duration::from_secs(120);
const DIFF_MAX_BYTES: usize = 4 * 1024 * 1024;
const UNTRACKED_LIMIT: usize = 200;
const WORKSPACE_FILE_LIMIT: usize = 100_000;
const SCAN_MAX_DEPTH: usize = 12;
const PREVIEW_TEXT_LIMIT: usize = 2 * 1024 * 1024;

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
pub async fn native_store_read(app: AppHandle, name: String) -> Result<Option<String>, String> {
    safe_store_name(&name)?;
    let path = app_data(&app)?.join(&name);
    match fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("read {}: {error}", path.display())),
    }
}

#[tauri::command]
pub async fn native_store_write(
    app: AppHandle,
    name: String,
    content: String,
) -> Result<(), String> {
    safe_store_name(&name)?;
    let dir = app_data(&app)?;
    let path = dir.join(&name);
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
pub async fn native_data_dir(app: AppHandle) -> Result<String, String> {
    Ok(app_data(&app)?.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn native_reveal_data_folder(app: AppHandle) -> Result<(), String> {
    let dir = app_data(&app)?;
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&dir)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await
            .map_err(|error| format!("open data folder: {error}"))?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = dir;
    }
    Ok(())
}

#[tauri::command]
pub fn native_smoke_mode() -> bool {
    std::env::var("PEACOCK_NATIVE_SMOKE_URL").is_ok()
}

#[tauri::command]
pub async fn native_notify(title: String, body: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let script = "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run";
        let status = Command::new("osascript")
            .arg("-e")
            .arg(script)
            .arg(title)
            .arg(body)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await
            .map_err(|error| format!("notify: {error}"))?;
        if !status.success() {
            return Err("notify failed".into());
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (title, body);
    }
    Ok(())
}

#[tauri::command]
pub async fn native_save_attachment(
    app: AppHandle,
    name: String,
    extension: Option<String>,
    data: String,
) -> Result<String, String> {
    let dir = app_data(&app)?.join("attachments");
    fs::create_dir_all(&dir).map_err(|error| format!("create attachments: {error}"))?;
    let base = Path::new(&name)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("attachment");
    let safe_base: String = base
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let safe_base = if safe_base.trim_matches('.').is_empty() {
        "attachment".to_string()
    } else {
        safe_base
    };
    let ext = extension
        .unwrap_or_default()
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .take(16)
        .collect::<String>();
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let file_name = if ext.is_empty() {
        format!("{stamp}-{safe_base}")
    } else {
        format!("{stamp}-{safe_base}.{ext}")
    };
    let path = dir.join(file_name);
    let bytes = STANDARD
        .decode(data.as_bytes())
        .map_err(|error| format!("invalid attachment data: {error}"))?;
    fs::write(&path, bytes).map_err(|error| format!("write attachment: {error}"))?;
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn native_inspect_workspace(workspace: String) -> Result<Value, String> {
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
    let mut command = Command::new(program);
    command
        .args(args)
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
    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| format!("{program} timed out"))?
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

#[tauri::command]
pub async fn native_workspace_files(
    workspace: String,
    limit: Option<usize>,
) -> Result<Value, String> {
    let root = PathBuf::from(&workspace);
    let limit = limit.unwrap_or(WORKSPACE_FILE_LIMIT).max(1);
    if !root.is_dir() {
        return Err("Workspace must be an existing directory".into());
    }
    let root_text = root.to_string_lossy().into_owned();
    if let Ok((stdout, _, code)) = run_command(
        "git",
        &[
            "-C",
            &root_text,
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
        ],
        None,
        GIT_TIMEOUT,
    )
    .await
    {
        if code == 0 {
            let mut seen = HashSet::new();
            let mut files = Vec::new();
            let mut truncated = false;
            for part in stdout.split('\0') {
                if part.is_empty() {
                    continue;
                }
                if seen.insert(part.to_string()) {
                    if files.len() == limit {
                        truncated = true;
                        break;
                    }
                    files.push(part.to_string());
                }
            }
            return Ok(json!({"files": files, "truncated": truncated, "source": "git"}));
        }
    }
    let workspace_owned = root.clone();
    tauri::async_runtime::spawn_blocking(move || scan_workspace(&workspace_owned, limit))
        .await
        .map_err(|error| format!("workspace scan failed: {error}"))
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
pub async fn native_preview_file(workspace: String, file_path: String) -> Result<Value, String> {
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
            let mut value = base("unsupported", mime);
            value["content"] = Value::String(String::new());
            return Ok(value);
        }
        let content = fs::read_to_string(&resolved).map_err(|error| format!("read file: {error}"))?;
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
        GIT_TIMEOUT,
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
pub async fn native_git_status(workspace: String) -> Result<Value, String> {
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
pub async fn native_git_diff(session_id: String, workspace: String) -> Result<Value, String> {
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

#[tauri::command]
pub async fn native_git_stage(workspace: String, paths: Vec<String>) -> Result<Value, String> {
    validate_paths(&workspace, &paths).await?;
    let mut args = vec!["-C", &workspace, "add", "--"];
    args.extend(paths.iter().map(String::as_str));
    let (_, stderr, code) = run_command("git", &args, None, GIT_TIMEOUT).await?;
    if code != 0 {
        return Err(format!("git add failed: {}", stderr.trim()));
    }
    git_status_value(&workspace).await
}

#[tauri::command]
pub async fn native_git_unstage(workspace: String, paths: Vec<String>) -> Result<Value, String> {
    validate_paths(&workspace, &paths).await?;
    let mut args = vec!["-C", &workspace, "restore", "--staged", "--"];
    args.extend(paths.iter().map(String::as_str));
    let (_, stderr, code) = run_command("git", &args, None, GIT_TIMEOUT).await?;
    if code != 0 {
        return Err(format!("git restore --staged failed: {}", stderr.trim()));
    }
    git_status_value(&workspace).await
}

#[tauri::command]
pub async fn native_git_commit(workspace: String, message: String) -> Result<Value, String> {
    let text = message.trim();
    if text.is_empty() || text.chars().count() > 512 {
        return Err("Commit message is required and bounded".into());
    }
    let (_, stderr, code) = run_command(
        "git",
        &["-C", &workspace, "commit", "-m", text],
        None,
        GIT_TIMEOUT,
    )
    .await?;
    if code != 0 {
        return Err(format!("git commit failed: {}", stderr.trim()));
    }
    git_status_value(&workspace).await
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
    let file_name = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    };
    if let Some(path_var) = std::env::var_os("PATH") {
        for directory in std::env::split_paths(&path_var) {
            let candidate = directory.join(&file_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    if let Some(login_path) = crate::login_shell_path() {
        for directory in std::env::split_paths(std::ffi::OsStr::new(&login_path)) {
            let candidate = directory.join(&file_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        let candidate = home.join(".local").join("bin").join(&file_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    for directory in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
        let candidate = PathBuf::from(directory).join(&file_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn resolve_omp_executable() -> Result<PathBuf, String> {
    if let Some(raw) = std::env::var_os("OMP_PATH") {
        let candidate = PathBuf::from(raw);
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    find_executable("omp").ok_or_else(|| "OMP executable not found".into())
}

#[tauri::command]
pub async fn native_omp_config(args: Vec<String>, cwd: Option<String>) -> Result<String, String> {
    let program = resolve_omp_executable()?;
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
pub async fn native_omp_version() -> Result<String, String> {
    let program = resolve_omp_executable()?;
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

#[tauri::command]
pub async fn native_resolve_workspace_file(
    workspace: String,
    relative_path: String,
) -> Result<String, String> {
    if relative_path.is_empty()
        || Path::new(&relative_path).is_absolute()
        || relative_path.contains('\0')
        || relative_path.contains('\r')
        || relative_path.contains('\n')
    {
        return Err("Mentioned file must be a workspace-relative path".into());
    }
    let root = fs::canonicalize(&workspace).map_err(|error| format!("workspace unavailable: {error}"))?;
    let resolved = fs::canonicalize(root.join(&relative_path))
        .map_err(|error| format!("mentioned file unavailable: {error}"))?;
    if resolved == root || !resolved.starts_with(&root) {
        return Err("Mentioned file must be inside the session workspace".into());
    }
    let info = fs::metadata(&resolved).map_err(|error| format!("mentioned file unavailable: {error}"))?;
    if !info.is_file() {
        return Err("Mentioned path is not a file".into());
    }
    Ok(resolved.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn native_git_push(workspace: String) -> Result<Value, String> {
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
    let matches_upstream = upstream
        .as_deref()
        .and_then(|value| value.rsplit_once('/'))
        .map(|(_, tail)| tail == branch)
        .unwrap_or(false);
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

fn redact_detail(text: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let redacted = if collapsed.contains("ghp_")
        || collapsed.contains("gho_")
        || collapsed.contains("github_pat_")
    {
        "[redacted]".to_string()
    } else {
        collapsed
    };
    if redacted.chars().count() > 300 {
        format!("{}…", redacted.chars().take(299).collect::<String>())
    } else {
        redacted
    }
}

fn classify_github_failure(message: &str) -> Value {
    let lower = message.to_lowercase();
    if lower.contains("no such file")
        || lower.contains("not found")
        || lower.contains("failed to start")
        || lower.contains("command not found")
    {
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
    let (stdout, stderr, code) = run_command("git", &full, None, GIT_TIMEOUT).await?;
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
    let (stdout, stderr, code) = run_command(&program, args, Some(Path::new(workspace)), Duration::from_secs(30)).await?;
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

#[tauri::command]
pub async fn native_pr_find(workspace: String) -> Result<Value, String> {
    Ok(pr_find_inner(&workspace).await)
}

#[tauri::command]
pub async fn native_pr_create(workspace: String, title: String, body: String) -> Result<Value, String> {
    let title = title.trim().to_string();
    if title.is_empty() || title.contains('\n') || title.contains('\r') || title.chars().count() > 256 {
        return Err("Pull request title must be one line of at most 256 characters".into());
    }
    let body = body.replace("\r\n", "\n").trim_end().to_string();
    if body.chars().count() > 60_000 || body.contains('\0') {
        return Err("Pull request body must be at most 60000 characters".into());
    }
    let found = pr_find_inner(&workspace).await;
    if found.get("state").and_then(Value::as_str) != Some("ok") {
        return Ok(found);
    }
    let value = found.get("value").cloned().unwrap_or_else(|| json!({}));
    let target = value.get("target").cloned().unwrap_or_else(|| json!({}));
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
    let result = run_command(
        &program,
        &[
            "pr", "create", "--repo", repo, "--head", head, "--base", base, "--title", &title, "--body",
            &body,
        ],
        Some(Path::new(&workspace)),
        Duration::from_secs(90),
    )
    .await;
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
pub async fn native_find_executable(name: String) -> Result<Option<String>, String> {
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
        .env_clear()
        .envs(crate::omp_child_environment())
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
    program: String,
    args: Vec<String>,
) -> Result<String, String> {
    let resolved = if program.contains('/') {
        let path = PathBuf::from(&program);
        if path.is_file() {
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

pub(crate) fn resolve_gjc_executable() -> Result<PathBuf, String> {
    if let Some(raw) = std::env::var_os("GJC_BIN") {
        let candidate = PathBuf::from(raw);
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    find_executable("gjc").ok_or_else(|| "GJC executable not found".into())
}

#[tauri::command]
pub async fn native_gjc_json(args: Vec<String>, cwd: Option<String>) -> Result<String, String> {
    let program = resolve_gjc_executable()?;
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
pub fn native_gjc_stats_db_path() -> Option<String> {
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    let agent_dir = std::env::var_os("GJC_CODING_AGENT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".gjc").join("agent"));
    let beside = agent_dir
        .parent()
        .map(|parent| parent.join("stats.db"))
        .unwrap_or_else(|| home.join(".gjc").join("stats.db"));
    if beside.is_file() {
        return Some(beside.to_string_lossy().into_owned());
    }
    let legacy = home.join(".gjc").join("stats.db");
    if legacy.is_file() {
        return Some(legacy.to_string_lossy().into_owned());
    }
    None
}

#[tauri::command]
pub async fn native_sqlite_json(db_path: String, sql: String) -> Result<Value, String> {
    if sql.is_empty() || sql.len() > 20_000 {
        return Err("invalid sql".into());
    }
    let path = fs::canonicalize(&db_path).map_err(|error| format!("database unavailable: {error}"))?;
    if !path.is_file() {
        return Err("database is not a file".into());
    }
    let path_text = path.to_string_lossy().into_owned();
    let sqlite = find_executable("sqlite3")
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "/usr/bin/sqlite3".to_string());
    let args = vec![
        "-readonly".to_string(),
        "-json".to_string(),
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
pub async fn native_session_text(path: String) -> Result<Value, String> {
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

fn valid_public_url(input: &str) -> Result<String, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("Invalid URL".into());
    }
    let rest = if let Some(value) = trimmed.strip_prefix("https://") {
        value
    } else if let Some(value) = trimmed.strip_prefix("http://") {
        value
    } else {
        return Err("URL must use http or https".into());
    };
    if rest.contains('@') && rest.split('/').next().unwrap_or_default().contains('@') {
        return Err("URL credentials are not allowed".into());
    }
    let host_port = rest.split('/').next().unwrap_or_default();
    let host = host_port
        .strip_prefix('[')
        .and_then(|value| value.split(']').next())
        .unwrap_or_else(|| host_port.split(':').next().unwrap_or_default())
        .to_ascii_lowercase();
    if host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host.ends_with(".home.arpa")
        || host == "::1"
        || host.starts_with("fc")
        || host.starts_with("fd")
        || host.starts_with("fe80")
    {
        return Err("URL is not public".into());
    }
    let is_ipv4 = || -> Option<[u8; 4]> {
        let parts: Vec<&str> = host.split('.').collect();
        if parts.len() != 4 {
            return None;
        }
        let mut octets = [0u8; 4];
        for (index, part) in parts.iter().enumerate() {
            octets[index] = part.parse::<u8>().ok()?;
        }
        Some(octets)
    };
    if let Some(octets) = is_ipv4() {
        let private = octets[0] == 0
            || octets[0] == 10
            || octets[0] == 127
            || (octets[0] == 169 && octets[1] == 254)
            || (octets[0] == 172 && (16..=31).contains(&octets[1]))
            || (octets[0] == 192 && octets[1] == 168)
            || octets[0] >= 224;
        if private {
            return Err("URL resolves to a private address".into());
        }
    } else if !host.contains('.') {
        return Err("URL is not public".into());
    }
    Ok(trimmed.to_string())
}

fn decode_html_entities(text: &str) -> String {
    text.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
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
                return Some(decode_html_entities(content.trim()));
            }
        }
        search_from = end;
        if search_from >= html.len() {
            break;
        }
    }
    None
}

fn parse_link_preview_html(url: &str, html: &str) -> Value {
    let host = url
        .split("://")
        .nth(1)
        .and_then(|rest| rest.split('/').next())
        .unwrap_or_default();
    let lower = html.to_ascii_lowercase();
    let title_tag = lower.find("<title").and_then(|start| {
        let content_start = lower[start..].find('>').map(|value| start + value + 1)?;
        let end = lower[content_start..].find("</title").map(|value| content_start + value)?;
        Some(decode_html_entities(html[content_start..end].trim()))
    });
    let title = html_meta(html, "og:title")
        .or_else(|| html_meta(html, "twitter:title"))
        .or(title_tag)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| host.to_string());
    let description = html_meta(html, "og:description")
        .or_else(|| html_meta(html, "twitter:description"))
        .or_else(|| html_meta(html, "description"))
        .unwrap_or_default();
    let site_name = html_meta(html, "og:site_name")
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| host.to_string());
    let mut value = json!({
        "url": url,
        "title": title,
        "description": description,
        "siteName": site_name,
    });
    if let Some(image) = html_meta(html, "og:image").or_else(|| html_meta(html, "twitter:image")) {
        if !image.is_empty() {
            value["image"] = Value::String(image);
        }
    }
    value
}

#[tauri::command]
pub async fn native_repo_run(
    program: String,
    args: Vec<String>,
    cwd: Option<String>,
    timeout_ms: Option<u64>,
    keep_tail: Option<usize>,
) -> Result<Value, String> {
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
    let resolved = find_executable(&program).ok_or_else(|| format!("{program} executable not found"))?;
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
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(25_000).clamp(1_000, 120_000));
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
pub async fn native_open_external(url: String) -> Result<(), String> {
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
pub async fn native_create_dir(path: String) -> Result<(), String> {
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
pub async fn native_reveal_folder(path: String) -> Result<(), String> {
    let resolved = fs::canonicalize(&path).map_err(|error| format!("Folder unavailable: {error}"))?;
    if !resolved.is_dir() {
        return Err("Folder is not a directory".into());
    }
    let target = resolved.to_string_lossy().into_owned();
    let (_, stderr, code) = run_command(
        "/usr/bin/open",
        &[&target],
        None,
        Duration::from_secs(10),
    )
    .await?;
    if code != 0 {
        return Err(if stderr.trim().is_empty() {
            "Could not reveal folder".into()
        } else {
            stderr.trim().to_string()
        });
    }
    Ok(())
}

fn external_http_url(input: &str) -> Result<String, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("Invalid URL".into());
    }
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .ok_or_else(|| "URL must use http or https".to_string())?;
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

#[tauri::command]
pub async fn native_model_usage_inputs(
    claude_months: Vec<String>,
    now_ms: Option<u64>,
) -> Result<Value, String> {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "home directory unavailable".to_string())?;
    let now_value = now_ms.unwrap_or_else(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_millis() as u64)
            .unwrap_or(0)
    });
    let codex_root = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".codex"));
    let codex_tails: Vec<String> = newest_codex_rollouts(&codex_root, 6)
        .into_iter()
        .filter_map(|file| read_tail_text(&file, 512 * 1024))
        .collect();
    let claude_config = std::env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".claude"));
    let settings_file = if std::env::var_os("CLAUDE_CONFIG_DIR").is_some() {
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

    static ANTIGRAVITY_CACHE: std::sync::OnceLock<
        std::sync::Mutex<Option<(std::time::Instant, Value)>>,
    > = std::sync::OnceLock::new();
    let cached = ANTIGRAVITY_CACHE
        .get_or_init(|| std::sync::Mutex::new(None))
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().cloned());
    let antigravity = match cached {
        Some((at, value)) if at.elapsed() < Duration::from_secs(600) => value,
        _ => {
            let value = match find_executable("agy") {
                None => json!({"installed": false, "ok": false, "stdout": "", "recordedAtMs": now_value}),
                Some(program) => {
                    let program_text = program.to_string_lossy().into_owned();
                    let args = vec!["-p".to_string(), "/usage".to_string()];
                    let cwd = std::env::temp_dir();
                    let result = run_isolated_command(
                        &program_text,
                        &args,
                        Some(&cwd),
                        Duration::from_secs(25),
                    )
                    .await;
                    match result {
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
                    }
                }
            };
            if let Ok(mut guard) = ANTIGRAVITY_CACHE
                .get_or_init(|| std::sync::Mutex::new(None))
                .lock()
            {
                *guard = Some((std::time::Instant::now(), value.clone()));
            }
            value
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
}

static ONBOARDING_SIGNIN: std::sync::LazyLock<
    tokio::sync::Mutex<Option<SignInProcess>>,
> = std::sync::LazyLock::new(|| tokio::sync::Mutex::new(None));
static SIGNIN_SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[tauri::command]
pub async fn native_onboarding_signin_start(
    app: AppHandle,
    executable: String,
    provider: String,
) -> Result<(), String> {
    if provider.is_empty()
        || provider.len() > 64
        || !provider
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
    {
        return Err("Unknown sign-in provider".into());
    }
    let path = PathBuf::from(&executable);
    if !path.is_file() {
        return Err("GJC is not installed".into());
    }
    let mut slot = ONBOARDING_SIGNIN.lock().await;
    if slot.is_some() {
        return Err("A sign-in is already in progress".into());
    }
    let mut child = Command::new(&path)
        .args(["auth-broker", "login", &provider])
        .env_clear()
        .envs(crate::omp_child_environment())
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
    *slot = Some(SignInProcess {
        id,
        writer: std::sync::Arc::new(tokio::sync::Mutex::new(Some(stdin))),
        kill: kill_tx,
    });
    drop(slot);
    let stdout_app = app.clone();
    let stdout_task = tokio::spawn(async move {
        let mut buffer = [0u8; 4096];
        loop {
            match tokio::io::AsyncReadExt::read(&mut stdout, &mut buffer).await {
                Ok(0) => break,
                Ok(read) => {
                    let text = String::from_utf8_lossy(&buffer[..read]).into_owned();
                    let _ = stdout_app.emit_to("main",
                        "native:onboarding",
                        json!({"kind": "stdout", "text": text}),
                    );
                }
                Err(_) => break,
            }
        }
    });
    let diagnostics = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    let diagnostics_task = diagnostics.clone();
    let stderr_task = tokio::spawn(async move {
        let mut buffer = [0u8; 4096];
        loop {
            match tokio::io::AsyncReadExt::read(&mut stderr, &mut buffer).await {
                Ok(0) => break,
                Ok(read) => {
                    let text = String::from_utf8_lossy(&buffer[..read]).into_owned();
                    if let Ok(mut guard) = diagnostics_task.lock() {
                        guard.push_str(&text);
                        let length = guard.len();
                        if length > 4000 {
                            let cut = guard.len() - 4000;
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
                Err(_) => break,
            }
        }
    });
    let wait_app = app.clone();
    tokio::spawn(async move {
        let exit_result = loop {
            if *kill_rx.borrow() {
                let _ = child.start_kill();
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
        let code = match &exit_result {
            Some(Ok(status)) => status.code(),
            _ => None,
        };
        if exit_result.is_none() {
            drop(child);
        }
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
        let _ = wait_app.emit_to("main",
            "native:onboarding",
            json!({"kind": "exit", "code": code, "stderr": stderr_tail}),
        );
    });
    Ok(())
}

#[tauri::command]
pub async fn native_onboarding_signin_write(text: String) -> Result<(), String> {
    if text.len() > 8192 {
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
pub async fn native_onboarding_signin_cancel() -> Result<(), String> {
    let slot = ONBOARDING_SIGNIN.lock().await;
    if let Some(process) = slot.as_ref() {
        let _ = process.kill.send(true);
    }
    Ok(())
}

#[tauri::command]
pub async fn native_open_screen_recording_settings() -> Result<(), String> {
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

pub(crate) async fn native_quick_capture(app: AppHandle, now_ms: Option<u64>) -> Result<Value, String> {
    let directory = app_data(&app)?.join("quick-captures");
    fs::create_dir_all(&directory).map_err(|error| format!("create capture directory: {error}"))?;
    let now_value = now_ms.unwrap_or_else(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_millis() as u64)
            .unwrap_or(0)
    });
    if let Ok(entries) = fs::read_dir(&directory) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with("capture-") || !name.ends_with(".png") {
                continue;
            }
            let stale = entry
                .metadata()
                .ok()
                .and_then(|meta| meta.modified().ok())
                .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
                .map(|value| now_value.saturating_sub(value.as_millis() as u64) > 24 * 60 * 60 * 1000)
                .unwrap_or(false);
            if stale {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    let id = format!("capture-{now_value}-{}", SIGNIN_SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::SeqCst));
    let name = format!("capture-{id}.png");
    let file = directory.join(&name);
    let args = vec![
        "-i".to_string(),
        "-x".to_string(),
        "-t".to_string(),
        "png".to_string(),
        file.to_string_lossy().into_owned(),
    ];
    let result = run_isolated_command(
        "/usr/sbin/screencapture",
        &args,
        None,
        Duration::from_secs(90),
    )
    .await;
    let code = match result {
        Ok((_, stderr, code)) => {
            if code != 0 {
                let _ = fs::remove_file(&file);
                return Ok(json!({
                    "outcome": "failed",
                    "message": if stderr.trim().is_empty() {
                        format!("screen capture exited with code {code}")
                    } else {
                        stderr.trim().to_string()
                    }
                }));
            }
            code
        }
        Err(error) => {
            let _ = fs::remove_file(&file);
            return Ok(match error {
                ref message if message.contains("timed out") => {
                    json!({"outcome": "failed", "message": "화면 캡처가 시간 초과되었습니다."})
                }
                message => json!({"outcome": "failed", "message": message}),
            });
        }
    };
    let _ = code;
    let meta = match fs::metadata(&file) {
        Ok(meta) if meta.len() > 0 => meta,
        _ => {
            let _ = fs::remove_file(&file);
            return Ok(json!({"outcome": "cancelled"}));
        }
    };
    if meta.len() > 10 * 1024 * 1024 {
        let _ = fs::remove_file(&file);
        return Ok(json!({
            "outcome": "failed",
            "message": "캡처가 10 MiB 제한을 초과합니다. 더 작은 영역을 선택해 주세요."
        }));
    }
    let bytes = fs::read(&file).map_err(|error| format!("read capture: {error}"))?;
    Ok(json!({
        "outcome": "captured",
        "capture": {
            "id": id,
            "name": name,
            "data": STANDARD.encode(bytes),
        },
        "file": file.to_string_lossy(),
    }))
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

#[tauri::command]
pub async fn native_install_gjc(app: AppHandle) -> Result<Value, String> {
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
        return Err(if stderr.trim().is_empty() {
            format!("Release lookup download failed: HTTP {code}")
        } else {
            stderr.trim().to_string()
        });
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
    let (checksums, _, checksum_code) = run_isolated_command(
        &curl,
        &["-fsSL".to_string(), "--max-time".to_string(), "30".to_string(), checksum_url],
        None,
        Duration::from_secs(35),
    )
    .await?;
    if checksum_code != 0 {
        return Err(format!("Checksum download failed: HTTP {checksum_code}"));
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
    let sequence = SIGNIN_SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let temporary = directory.join(format!(".gjc-download-{sequence}"));
    let asset_url = format!("{download_origin}/{tag}/{asset}");
    let download_result = run_isolated_command(
        &curl,
        &[
            "-fsSL".to_string(),
            "--max-time".to_string(),
            "180".to_string(),
            "-o".to_string(),
            temporary.to_string_lossy().into_owned(),
            asset_url,
        ],
        None,
        Duration::from_secs(190),
    )
    .await;
    let cleanup = |path: &Path| {
        let _ = fs::remove_file(path);
    };
    let (_, download_stderr, download_code) = match download_result {
        Ok(value) => value,
        Err(error) => {
            cleanup(&temporary);
            return Err(format!("GJC download failed: {error}"));
        }
    };
    if download_code != 0 {
        cleanup(&temporary);
        return Err(if download_stderr.trim().is_empty() {
            format!("GJC download failed: HTTP {download_code}")
        } else {
            download_stderr.trim().to_string()
        });
    }
    let size = fs::metadata(&temporary)
        .map_err(|error| {
            cleanup(&temporary);
            format!("GJC download unavailable: {error}")
        })?
        .len();
    let _ = app.emit_to("main",
        "native:onboarding",
        json!({"type": "install-progress", "receivedBytes": size}),
    );
    let shasum = find_executable("shasum")
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "/usr/bin/shasum".to_string());
    let (hash_output, hash_stderr, hash_code) = run_isolated_command(
        &shasum,
        &[
            "-a".to_string(),
            "256".to_string(),
            temporary.to_string_lossy().into_owned(),
        ],
        None,
        Duration::from_secs(30),
    )
    .await
    .map_err(|error| {
        cleanup(&temporary);
        format!("checksum failed: {error}")
    })?;
    if hash_code != 0 {
        cleanup(&temporary);
        return Err(format!("checksum failed: {}", hash_stderr.trim()));
    }
    let actual = hash_output
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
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
    fs::rename(&temporary, &target).map_err(|error| {
        cleanup(&temporary);
        format!("install GJC failed: {error}")
    })?;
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
pub async fn native_link_preview(url: String) -> Result<Value, String> {
    let url = valid_public_url(&url)?;
    let output = run_command(
        "/usr/bin/curl",
        &[
            "-fsSL",
            "--max-time",
            "8",
            "--max-filesize",
            "524288",
            "--max-redirs",
            "5",
            "-A",
            "Peacock/1.0",
            &url,
        ],
        None,
        Duration::from_secs(10),
    )
    .await?;
    let (stdout, stderr, code) = output;
    if code != 0 {
        return Err(if stderr.trim().is_empty() {
            format!("link preview failed with exit {code}")
        } else {
            redact_detail(&stderr)
        });
    }
    if stdout.len() > 512 * 1024 {
        return Err("Response too large".into());
    }
    Ok(parse_link_preview_html(&url, &stdout))
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn validates_public_link_urls() {
        assert!(valid_public_url("https://example.com/page").is_ok());
        assert!(valid_public_url("http://127.0.0.1:3000/").is_err());
        assert!(valid_public_url("https://localhost/").is_err());
        assert!(valid_public_url("https://10.0.0.1/").is_err());
        assert!(valid_public_url("file:///etc/passwd").is_err());
        assert!(valid_public_url("https://user:pass@example.com/").is_err());
    }

    #[test]
    fn parses_link_preview_metadata() {
        let html = concat!(
            "<html><head><meta property=\"og:title\" content=\"Hello &amp; World\">",
            "<meta name=\"description\" content=\"A test page\">",
            "<meta property=\"og:image\" content=\"https://example.com/a.png\">",
            "</head></html>"
        );
        let preview = parse_link_preview_html("https://example.com/page", html);
        assert_eq!(preview["title"], "Hello & World");
        assert_eq!(preview["description"], "A test page");
        assert_eq!(preview["siteName"], "example.com");
        assert_eq!(preview["image"], "https://example.com/a.png");
    }
}
