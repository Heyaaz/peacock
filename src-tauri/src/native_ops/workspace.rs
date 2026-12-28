use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tauri::WebviewWindow;
use tokio::process::Command;

use super::{
    ensure_main, run_command, GIT_TIMEOUT, PREVIEW_TEXT_LIMIT, SCAN_MAX_DEPTH,
    WORKSPACE_FILE_LIMIT, WORKSPACE_LIST_TIMEOUT,
};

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
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let covers = covers_home(&resolved, home.as_deref());
    let mut broad_paths = Vec::new();
    if let Some(home) = home {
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
    Ok(json!({"broad": broad, "git": git, "coversHome": covers}))
}

pub(super) fn covers_home(resolved: &Path, home: Option<&Path>) -> Option<bool> {
    let home = fs::canonicalize(home.filter(|path| path.is_absolute())?).ok()?;
    let target = fs::metadata(resolved).ok()?;
    let same = |path: &Path| {
        fs::metadata(path).map(|found| found.dev() == target.dev() && found.ino() == target.ino())
    };
    for ancestor in home.ancestors() {
        if same(ancestor).ok()? {
            return Some(true);
        }
    }
    let data_volume = Path::new("/System/Volumes/Data").join(home.strip_prefix("/").ok()?);
    Some(data_volume.ancestors().any(|ancestor| same(ancestor).unwrap_or(false)))
}


pub(super) fn scan_workspace(workspace: &Path, limit: usize) -> Value {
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

pub(super) async fn git_workspace_files(root: &str, limit: usize) -> Option<(Vec<String>, bool)> {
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

pub(super) async fn native_workspace_files_impl(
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

pub(super) const WORKSPACE_LIST_CACHE_TTL: Duration = Duration::from_secs(10);

#[derive(Default)]
pub(super) struct WorkspaceListCache {
    pub(super) entries: std::collections::HashMap<(String, usize), (std::time::Instant, Value)>,
}

impl WorkspaceListCache {
    pub(super) fn get(&self, key: &(String, usize), now: std::time::Instant) -> Option<Value> {
        self.entries.get(key).and_then(|(stored, value)| {
            (now.saturating_duration_since(*stored) < WORKSPACE_LIST_CACHE_TTL).then(|| value.clone())
        })
    }

    pub(super) fn put(&mut self, key: (String, usize), now: std::time::Instant, value: Value) {
        self.entries
            .retain(|_, (stored, _)| now.saturating_duration_since(*stored) < WORKSPACE_LIST_CACHE_TTL);
        self.entries.insert(key, (now, value));
    }
}

pub(super) fn workspace_list_cache() -> &'static std::sync::Mutex<WorkspaceListCache> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<WorkspaceListCache>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(WorkspaceListCache::default()))
}

pub(super) fn mime_for_path(path: &Path) -> Option<&'static str> {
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

pub(super) fn image_mime(path: &Path) -> Option<&'static str> {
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

pub(super) async fn native_preview_file_impl(workspace: String, file_path: String) -> Result<Value, String> {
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


pub(super) fn resolve_workspace_file_path(workspace: &str, relative_path: &str) -> Result<PathBuf, String> {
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

pub(super) const ATTACHMENT_MAX_BYTES: u64 = 25 * 1024 * 1024;

pub(super) fn attachment_mime(path: &Path) -> &'static str {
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

pub(super) async fn native_workspace_file_info_impl(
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

