use serde_json::{json, Value};
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant, SystemTime};
use tauri::AppHandle;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

const TURN_GIT_TIMEOUT: Duration = Duration::from_secs(60);
const TURN_INDEX_LIMIT_BYTES: u64 = 16 * 1024 * 1024;
const TURN_UNTRACKED_LIMIT: usize = 5000;
const TURN_LIST_MAX_BYTES: usize = 2 * 1024 * 1024;
const TURN_SWEEP_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
const GIT_LINK_MODE: &[u8] = b"160000 ";
const TRANSCRIPT_MAX_BYTES: u64 = 64 * 1024 * 1024;
const DISCARD_MAX_PATHS: usize = 200;

struct GitOutput {
    stdout: Vec<u8>,
    stderr: String,
    code: i32,
}

async fn git(workspace: &Path, args: &[&str], index_file: Option<&Path>) -> Result<GitOutput, String> {
    let program = crate::native_ops::find_executable("git").ok_or_else(|| "git executable not found".to_string())?;
    let mut command = Command::new(program);
    command
        .args(["-c", "core.hooksPath=/dev/null"])
        .arg("-C")
        .arg(workspace)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(index) = index_file {
        command.env("GIT_INDEX_FILE", index);
    }
    let child = command.spawn().map_err(|error| format!("failed to start git: {error}"))?;
    let output = tokio::time::timeout(TURN_GIT_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| "git timed out".to_string())?
        .map_err(|error| format!("git failed: {error}"))?;
    Ok(GitOutput {
        stdout: output.stdout,
        stderr: String::from_utf8_lossy(&output.stderr).chars().take(4000).collect(),
        code: output.status.code().unwrap_or(-1),
    })
}

fn git_error(output: &GitOutput) -> String {
    let detail = output.stderr.trim();
    if detail.is_empty() {
        format!("git exited with code {}", output.code)
    } else {
        detail.to_string()
    }
}

fn count_nul(bytes: &[u8]) -> usize {
    bytes.iter().filter(|byte| **byte == 0).count()
}

enum UntrackedCheck {
    WithinLimit,
    TooLarge,
}

async fn check_untracked_limit(workspace: &Path) -> Result<UntrackedCheck, String> {
    let program = crate::native_ops::find_executable("git").ok_or_else(|| "git executable not found".to_string())?;
    let mut command = Command::new(program);
    command
        .args(["-c", "core.hooksPath=/dev/null"])
        .arg("-C")
        .arg(workspace)
        .args(["ls-files", "--others", "--exclude-standard", "-z"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = command.spawn().map_err(|error| format!("failed to start git: {error}"))?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "git stdout unavailable".to_string())?;
    let mut stderr = child.stderr.take();
    let deadline = tokio::time::Instant::now() + TURN_GIT_TIMEOUT;
    let mut buffer = [0u8; 16 * 1024];
    let mut total_bytes = 0usize;
    let mut total_nuls = 0usize;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            let _ = child.start_kill();
            let _ = child.wait().await;
            return Err("git timed out".into());
        }
        let read = tokio::time::timeout(remaining, stdout.read(&mut buffer))
            .await
            .map_err(|_| "git timed out".to_string())?
            .map_err(|error| format!("git failed: {error}"))?;
        if read == 0 {
            break;
        }
        total_bytes += read;
        total_nuls += count_nul(&buffer[..read]);
        if total_bytes > TURN_LIST_MAX_BYTES || total_nuls > TURN_UNTRACKED_LIMIT {
            let _ = child.start_kill();
            let _ = child.wait().await;
            return Ok(UntrackedCheck::TooLarge);
        }
    }
    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    let status = tokio::time::timeout(remaining, child.wait())
        .await
        .map_err(|_| "git timed out".to_string())?
        .map_err(|error| format!("git failed: {error}"))?;
    if !status.success() {
        let mut err_buf = Vec::new();
        if let Some(ref mut err) = stderr {
            let _ = err.take(4096).read_to_end(&mut err_buf).await;
        }
        let detail = String::from_utf8_lossy(&err_buf).trim().to_string();
        return Err(if detail.is_empty() {
            format!("git exited with code {}", status.code().unwrap_or(-1))
        } else {
            detail
        });
    }
    Ok(UntrackedCheck::WithinLimit)
}

fn valid_tree(value: &str) -> bool {
    (40..=64).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn inside(root: &Path, candidate: &Path) -> bool {
    candidate != root && candidate.starts_with(root)
}

fn unavailable(reason: &str, detail: Option<String>) -> Value {
    match detail {
        Some(detail) => json!({"kind": "unavailable", "reason": reason, "detail": detail}),
        None => json!({"kind": "unavailable", "reason": reason}),
    }
}

struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn cleanup_stale_turn_dirs() {
    let Ok(entries) = fs::read_dir(std::env::temp_dir()) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !name.to_string_lossy().starts_with("themis-turn-") {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if !metadata.is_dir() {
            continue;
        }
        let stale = metadata
            .modified()
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .map(|age| age > Duration::from_secs(24 * 60 * 60))
            .unwrap_or(false);
        if stale {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

fn sweep_due(last: &mut Option<Instant>, now: Instant) -> bool {
    if last.is_some_and(|at| now.duration_since(at) < TURN_SWEEP_INTERVAL) {
        return false;
    }
    *last = Some(now);
    true
}

fn sweep_stale_turn_dirs() {
    static LAST: std::sync::Mutex<Option<Instant>> = std::sync::Mutex::new(None);
    let due = LAST.lock().map(|mut last| sweep_due(&mut last, Instant::now())).unwrap_or(false);
    if due {
        std::thread::spawn(cleanup_stale_turn_dirs);
    }
}

fn linked_repositories(listing: &[u8]) -> Vec<String> {
    listing
        .split(|byte| *byte == 0)
        .filter(|entry| entry.starts_with(GIT_LINK_MODE))
        .filter_map(|entry| entry.iter().position(|byte| *byte == b'\t').map(|at| &entry[at + 1..]))
        .map(|path| String::from_utf8_lossy(path).into_owned())
        .collect()
}

fn repository_inside(workspace: &Path, listing: &[u8]) -> Option<String> {
    if let Some(path) = linked_repositories(listing).into_iter().find(|path| holds_files(&workspace.join(path))) {
        return Some(path);
    }
    let mut seen = std::collections::HashSet::new();
    for entry in listing.split(|byte| *byte == 0) {
        let Some(at) = entry.iter().position(|byte| *byte == b'\t') else {
            continue;
        };
        let mut folder = &entry[at + 1..];
        while let Some(end) = folder.iter().rposition(|byte| *byte == b'/') {
            folder = &folder[..end];
            if !seen.insert(folder) {
                break;
            }
            let path = Path::new(std::ffi::OsStr::from_bytes(folder));
            if fs::symlink_metadata(workspace.join(path).join(".git")).is_ok() {
                return Some(path.to_string_lossy().into_owned());
            }
        }
    }
    None
}

fn holds_files(folder: &Path) -> bool {
    match fs::read_dir(folder) {
        Ok(mut entries) => entries.next().is_some(),
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    }
}

fn turn_temp_dir() -> Result<TempDir, String> {
    sweep_stale_turn_dirs();
    let mut random = [0u8; 16];
    getrandom::getrandom(&mut random).map_err(|error| format!("create snapshot nonce: {error}"))?;
    let nonce = random.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    let path = std::env::temp_dir().join(format!("themis-turn-{}-{nonce}", std::process::id()));
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&path).map_err(|error| format!("create snapshot folder: {error}"))?;
    Ok(TempDir(path))
}

pub(crate) async fn turn_snapshot(workspace: &Path) -> Result<Value, String> {
    take_snapshot(workspace, false).await
}

async fn take_snapshot(workspace: &Path, whole: bool) -> Result<Value, String> {
    if !workspace.is_absolute() || !workspace.is_dir() {
        return Err("Turn snapshot workspace must be an existing absolute folder".into());
    }
    let located = git(workspace, &["rev-parse", "--is-inside-work-tree", "--git-path", "index"], None)
        .await
        .ok()
        .filter(|output| output.code == 0)
        .map(|output| String::from_utf8_lossy(&output.stdout).into_owned())
        .unwrap_or_default();
    let Some(index_text) = located.strip_prefix("true\n").map(|path| path.trim().to_string()) else {
        return Ok(unavailable("not-git", None));
    };
    let index_path = if Path::new(&index_text).is_absolute() {
        PathBuf::from(&index_text)
    } else {
        workspace.join(&index_text)
    };
    let index_size = fs::metadata(&index_path).map(|info| info.len()).unwrap_or(0);
    if index_size > TURN_INDEX_LIMIT_BYTES {
        return Ok(unavailable(
            "too-large",
            Some(format!("{}MB", (index_size as f64 / (1024.0 * 1024.0)).round() as u64)),
        ));
    }
    if matches!(check_untracked_limit(workspace).await?, UntrackedCheck::TooLarge) {
        return Ok(unavailable("too-large", Some(format!("untracked > {TURN_UNTRACKED_LIMIT}"))));
    }
    let directory = turn_temp_dir()?;
    let temporary = directory.0.join("index");
    if index_size > 0 {
        fs::copy(&index_path, &temporary).map_err(|error| format!("copy git index: {error}"))?;
    }
    let added = git(workspace, &["add", "-A"], Some(&temporary)).await?;
    if added.code != 0 {
        return Err(git_error(&added));
    }
    if whole {
        let listed = git(workspace, &["ls-files", "--stage", "-z"], Some(&temporary)).await?;
        if listed.code != 0 {
            return Err(git_error(&listed));
        }
        if let Some(path) = repository_inside(workspace, &listed.stdout) {
            return Ok(unavailable("nested-repository", Some(path)));
        }
        if index_path.parent().is_some_and(|folder| holds_files(&folder.join("modules"))) {
            return Ok(unavailable("nested-repository", Some("submodules".into())));
        }
    }
    let written = git(workspace, &["write-tree"], Some(&temporary)).await?;
    if written.code != 0 {
        return Err(git_error(&written));
    }
    let tree = String::from_utf8_lossy(&written.stdout).trim().to_string();
    if !valid_tree(&tree) {
        return Err("git write-tree did not answer with a tree id".into());
    }
    Ok(json!({"kind": "tree", "tree": tree}))
}

#[tauri::command]
pub async fn native_turn_snapshot(workspace: String, whole: Option<bool>) -> Result<Value, String> {
    take_snapshot(Path::new(&workspace), whole.unwrap_or(false)).await
}

pub(crate) fn discard_attachments(root: &Path, paths: &[String]) -> Result<usize, String> {
    if paths.len() > DISCARD_MAX_PATHS {
        return Err("Too many attachments to discard".into());
    }
    let root = match fs::canonicalize(root) {
        Ok(value) => value,
        Err(_) => return Ok(0),
    };
    let mut removed = 0;
    for raw in paths {
        let candidate = Path::new(raw);
        if !candidate.is_absolute() {
            return Err("Attachment path must be absolute".into());
        }
        let resolved = match fs::canonicalize(candidate) {
            Ok(value) => value,
            Err(_) => continue,
        };
        if !inside(&root, &resolved) || resolved.parent() != Some(root.as_path()) {
            return Err("Attachment is outside the attachment folder".into());
        }
        if resolved.is_file() && fs::remove_file(&resolved).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

const ATTACHMENT_RETENTION: std::time::Duration = std::time::Duration::from_secs(30 * 24 * 60 * 60);

fn stored_attachment_name(name: &str) -> bool {
    let mut parts = name.splitn(3, '-');
    let (Some(stamp), Some(nonce), Some(rest)) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    stamp.len() >= 16
        && stamp.bytes().all(|byte| byte.is_ascii_digit())
        && nonce.len() == 24
        && nonce.bytes().all(|byte| byte.is_ascii_hexdigit())
        && !rest.is_empty()
}

pub(crate) fn prune_attachments(root: &Path, now: std::time::SystemTime) -> usize {
    let Ok(entries) = fs::read_dir(root) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|entry| entry.file_name().to_str().is_some_and(stored_attachment_name))
        .filter(|entry| {
            entry.metadata().is_ok_and(|meta| {
                meta.is_file()
                    && meta
                        .modified()
                        .ok()
                        .and_then(|modified| now.duration_since(modified).ok())
                        .is_some_and(|age| age > ATTACHMENT_RETENTION)
            })
        })
        .filter(|entry| fs::remove_file(entry.path()).is_ok())
        .count()
}

#[tauri::command]
pub async fn native_discard_attachments(app: AppHandle, paths: Vec<String>) -> Result<usize, String> {
    let root = crate::native_app_data(&app)?.join("attachments");
    discard_attachments(&root, &paths)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TranscriptFilterFormat {
    Claude,
    Omp,
}

fn skip_json_string(bytes: &[u8], start: usize) -> Option<usize> {
    let mut index = start + 1;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => index += 2,
            b'"' => return Some(index + 1),
            _ => index += 1,
        }
    }
    None
}

pub(crate) fn top_level_json_type(trimmed: &str) -> Option<&str> {
    if let Some(rest) = trimmed.strip_prefix("{\"type\":\"") {
        let end = rest.find('"')?;
        return Some(&rest[..end]);
    }
    let bytes = trimmed.as_bytes();
    if bytes.first().copied() != Some(b'{') {
        return None;
    }
    let mut depth = 0usize;
    let mut index = 0usize;
    let mut expect_key = false;
    while index < bytes.len() {
        match bytes[index] {
            b' ' | b'\t' | b'\r' | b'\n' => index += 1,
            b'{' => {
                depth += 1;
                if depth == 1 {
                    expect_key = true;
                }
                index += 1;
            }
            b'}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    break;
                }
                index += 1;
            }
            b'[' => {
                depth += 1;
                index += 1;
            }
            b']' => {
                depth = depth.saturating_sub(1);
                index += 1;
            }
            b',' => {
                if depth == 1 {
                    expect_key = true;
                }
                index += 1;
            }
            b':' => {
                if depth == 1 {
                    expect_key = false;
                }
                index += 1;
            }
            b'"' => {
                let end = skip_json_string(bytes, index)?;
                if depth == 1 && expect_key {
                    let key = &trimmed[index + 1..end - 1];
                    expect_key = false;
                    index = end;
                    if key == "type" {
                        while index < bytes.len() && matches!(bytes[index], b' ' | b'\t' | b'\r' | b'\n') {
                            index += 1;
                        }
                        if bytes.get(index).copied() != Some(b':') {
                            return None;
                        }
                        index += 1;
                        while index < bytes.len() && matches!(bytes[index], b' ' | b'\t' | b'\r' | b'\n') {
                            index += 1;
                        }
                        if bytes.get(index).copied() != Some(b'"') {
                            return None;
                        }
                        let val_end = skip_json_string(bytes, index)?;
                        return Some(&trimmed[index + 1..val_end - 1]);
                    }
                } else {
                    index = end;
                }
            }
            _ => index += 1,
        }
    }
    None
}

fn scrub_image_payloads(value: &mut Value) -> bool {
    let mut changed = false;
    match value {
        Value::Array(items) => {
            for item in items {
                if scrub_image_payloads(item) {
                    changed = true;
                }
            }
        }
        Value::Object(map) => {
            let is_image = map.get("type").and_then(Value::as_str) == Some("image");
            if is_image {
                if let Some(Value::String(data)) = map.get_mut("data") {
                    if data.len() > 64 {
                        data.clear();
                        changed = true;
                    }
                }
                if let Some(Value::Object(source)) = map.get_mut("source") {
                    if let Some(Value::String(data)) = source.get_mut("data") {
                        if data.len() > 64 {
                            data.clear();
                            changed = true;
                        }
                    }
                }
            }
            for child in map.values_mut() {
                if scrub_image_payloads(child) {
                    changed = true;
                }
            }
        }
        _ => {}
    }
    changed
}

fn compact_omp_non_row_line(trimmed: &str) -> Option<String> {
    if !trimmed.contains("\"id\":\"") {
        return None;
    }
    if trimmed.len() <= 512 {
        return Some(trimmed.to_string());
    }
    let parsed: Value = serde_json::from_str(trimmed).ok()?;
    let object = parsed.as_object()?;
    let id = object.get("id")?.as_str()?;
    let parent_id = object.get("parentId").cloned().unwrap_or(Value::Null);
    let mut stub = serde_json::Map::new();
    stub.insert("type".into(), Value::String("_link".into()));
    stub.insert("id".into(), Value::String(id.to_string()));
    stub.insert("parentId".into(), parent_id);
    if let Some(leaf) = object.get("activeLeafId") {
        stub.insert("activeLeafId".into(), leaf.clone());
    }
    serde_json::to_string(&Value::Object(stub)).ok()
}

pub(crate) fn compact_transcript_jsonl(raw: &str, format: TranscriptFilterFormat) -> String {
    let mut output = String::with_capacity(raw.len().min(64 * 1024));
    for (line_index, line) in raw.split_inclusive('\n').enumerate() {
        let has_newline = line.ends_with('\n');
        let trimmed = line.trim();
        if trimmed.is_empty() {
            if line_index == 0 && has_newline {
                output.push('\n');
            }
            continue;
        }
        if let Some(kind) = top_level_json_type(trimmed) {
            match format {
                TranscriptFilterFormat::Claude => {
                    if matches!(
                        kind,
                        "progress"
                            | "file-history-snapshot"
                            | "queue-operation"
                            | "last-prompt"
                            | "pr-link"
                            | "custom-title"
                            | "agent-name"
                            | "summary"
                    ) {
                        continue;
                    }
                    if kind == "attachment" && !trimmed.contains("\"queued_command\"") {
                        continue;
                    }
                }
                TranscriptFilterFormat::Omp => {
                    if !matches!(kind, "message" | "compaction" | "custom" | "custom_message" | "session") {
                        if let Some(stub) = compact_omp_non_row_line(trimmed) {
                            output.push_str(&stub);
                            if has_newline {
                                output.push('\n');
                            }
                        }
                        continue;
                    }
                }
            }
        }
        if trimmed.len() > 2048
            && trimmed.contains("\"image\"")
            && (trimmed.contains("\"data\"") || trimmed.contains("\"base64\""))
        {
            if let Ok(mut parsed) = serde_json::from_str::<Value>(trimmed) {
                if scrub_image_payloads(&mut parsed) {
                    if let Ok(serialized) = serde_json::to_string(&parsed) {
                        output.push_str(&serialized);
                        if has_newline {
                            output.push('\n');
                        }
                        continue;
                    }
                }
            }
        }
        output.push_str(line);
    }
    output
}

fn read_jsonl_inside(root: &Path, path: &Path, what: &str, folder: &str) -> Result<String, String> {
    let root = fs::canonicalize(root).map_err(|error| format!("{folder} unavailable: {error}"))?;
    let resolved = fs::canonicalize(path).map_err(|error| format!("{what} unavailable: {error}"))?;
    if !inside(&root, &resolved) || resolved.extension().and_then(|value| value.to_str()) != Some("jsonl") {
        return Err(format!("{what} is outside the {folder}"));
    }
    let info = fs::metadata(&resolved).map_err(|error| format!("read {what} metadata: {error}"))?;
    if !info.is_file() || info.len() > TRANSCRIPT_MAX_BYTES {
        return Err(format!("{what} is too large to read"));
    }
    let bytes = fs::read(&resolved).map_err(|error| format!("read {what}: {error}"))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

pub(crate) fn read_claude_transcript(projects: &Path, path: &Path) -> Result<String, String> {
    let raw = read_jsonl_inside(projects, path, "Claude transcript", "Claude projects folder")?;
    Ok(compact_transcript_jsonl(&raw, TranscriptFilterFormat::Claude))
}

pub(crate) fn read_omp_session(agent_dir: &Path, path: &Path) -> Result<String, String> {
    let raw = read_jsonl_inside(agent_dir, path, "omp session file", "omp agent folder")?;
    Ok(compact_transcript_jsonl(&raw, TranscriptFilterFormat::Omp))
}

fn home_directory() -> Result<PathBuf, String> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "home directory unavailable".to_string())
}

#[tauri::command]
pub async fn native_claude_transcript_read(path: String) -> Result<String, String> {
    let home = home_directory()?;
    tokio::task::spawn_blocking(move || read_claude_transcript(&home.join(".claude").join("projects"), Path::new(&path)))
        .await
        .map_err(|error| format!("Claude transcript read failed: {error}"))?
}

#[tauri::command]
pub async fn native_omp_session_read(path: String) -> Result<String, String> {
    let home = home_directory()?;
    tokio::task::spawn_blocking(move || read_omp_session(&home.join(".omp").join("agent"), Path::new(&path)))
        .await
        .map_err(|error| format!("omp session file read failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::UNIX_EPOCH;

    fn scratch(name: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!("themis-agent-core-{name}-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&path).unwrap();
        fs::canonicalize(path).unwrap()
    }

    #[test]
    fn recognizes_tree_ids_and_counts_entries() {
        assert!(valid_tree(&"a".repeat(40)));
        assert!(!valid_tree("xyz"));
        assert!(!valid_tree(&"A".repeat(40)));
        assert_eq!(count_nul(b"a\0b\0"), 2);
    }

    #[test]
    fn discards_only_files_directly_in_the_attachment_folder() {
        let base = scratch("discard");
        let root = base.join("attachments");
        fs::create_dir_all(&root).unwrap();
        let kept = base.join("secret.txt");
        fs::write(&kept, "x").unwrap();
        let file = root.join("1-a.txt");
        fs::write(&file, "x").unwrap();
        assert_eq!(discard_attachments(&root, &[file.to_string_lossy().into_owned()]).unwrap(), 1);
        assert!(!file.exists());
        assert_eq!(discard_attachments(&root, &[file.to_string_lossy().into_owned()]).unwrap(), 0);
        assert!(discard_attachments(&root, &[kept.to_string_lossy().into_owned()]).is_err());
        assert!(kept.exists());
        assert!(discard_attachments(&root, &["relative".into()]).is_err());
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn prunes_only_stored_attachments_past_the_retention_period() {
        let root = scratch("prune").join("attachments");
        fs::create_dir_all(&root).unwrap();
        let stored = root.join("1798672690383002000-0a6af97a1ca42102631505df-notes.md");
        let foreign = root.join("notes.md");
        fs::write(&stored, "x").unwrap();
        fs::write(&foreign, "x").unwrap();
        let now = std::time::SystemTime::now();
        assert_eq!(prune_attachments(&root, now), 0);
        assert!(stored.exists());
        assert_eq!(prune_attachments(&root, now + ATTACHMENT_RETENTION + std::time::Duration::from_secs(60)), 1);
        assert!(!stored.exists());
        assert!(foreign.exists());
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn reads_claude_transcripts_only_inside_the_projects_folder() {
        let base = scratch("claude");
        let projects = base.join("projects");
        fs::create_dir_all(projects.join("p")).unwrap();
        let transcript = projects.join("p").join("s.jsonl");
        fs::write(&transcript, "{}\n").unwrap();
        let outside = base.join("s.jsonl");
        fs::write(&outside, "{}\n").unwrap();
        assert_eq!(read_claude_transcript(&projects, &transcript).unwrap(), "{}\n");
        assert!(read_claude_transcript(&projects, &outside).is_err());
        let text = projects.join("p").join("notes.txt");
        fs::write(&text, "x").unwrap();
        assert!(read_claude_transcript(&projects, &text).is_err());
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn reads_omp_session_files_only_inside_the_agent_folder() {
        let base = scratch("omp");
        let agent = base.join("agent");
        fs::create_dir_all(agent.join("sessions").join("w")).unwrap();
        let session = agent.join("sessions").join("w").join("t_1.jsonl");
        fs::write(&session, "{\"type\":\"session\"}\n").unwrap();
        assert_eq!(read_omp_session(&agent, &session).unwrap(), "{\"type\":\"session\"}\n");
        let outside = base.join("t_1.jsonl");
        fs::write(&outside, "{}\n").unwrap();
        assert!(read_omp_session(&agent, &outside).is_err());
        let escape = agent.join("sessions").join("w").join("..").join("..").join("..").join("t_1.jsonl");
        assert!(read_omp_session(&agent, &escape).is_err());
        assert!(read_omp_session(&agent, &agent.join("missing.jsonl")).is_err());
        let _ = fs::remove_dir_all(base);
    }

    #[tokio::test]
    async fn snapshots_the_working_tree_without_touching_the_real_index() {
        let repo = scratch("turn");
        let run = |args: &[&str]| {
            std::process::Command::new("git").arg("-C").arg(&repo).args(args).output().unwrap()
        };
        run(&["init", "-q"]);
        run(&["config", "user.email", "t@example.com"]);
        run(&["config", "user.name", "t"]);
        fs::write(repo.join("a.txt"), "one\n").unwrap();
        run(&["add", "a.txt"]);
        run(&["commit", "-qm", "init"]);
        let first = turn_snapshot(&repo).await.unwrap();
        fs::write(repo.join("a.txt"), "two\n").unwrap();
        fs::write(repo.join("b.txt"), "new\n").unwrap();
        let second = turn_snapshot(&repo).await.unwrap();
        assert_eq!(first["kind"], "tree");
        assert_eq!(second["kind"], "tree");
        assert_ne!(first["tree"], second["tree"]);
        let status = String::from_utf8(run(&["status", "--porcelain"]).stdout).unwrap();
        assert!(status.contains("?? b.txt"));
        let diff = String::from_utf8(
            run(&["diff", "--name-only", first["tree"].as_str().unwrap(), second["tree"].as_str().unwrap()]).stdout,
        )
        .unwrap();
        assert_eq!(diff.lines().collect::<Vec<_>>(), vec!["a.txt", "b.txt"]);
        let plain = scratch("plain");
        assert_eq!(turn_snapshot(&plain).await.unwrap()["reason"], "not-git");
        let _ = fs::remove_dir_all(repo);
        let _ = fs::remove_dir_all(plain);
    }

    #[tokio::test]
    async fn a_whole_snapshot_refuses_folders_that_are_repositories_of_their_own() {
        let repo = scratch("turn-nested");
        let run = |folder: &Path, args: &[&str]| {
            let output = std::process::Command::new("git")
                .args(["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "protocol.file.allow=always"])
                .arg("-C")
                .arg(folder)
                .args(args)
                .output()
                .unwrap();
            assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
        };
        run(&repo, &["init", "-q"]);
        fs::write(repo.join("a.txt"), "one\n").unwrap();
        run(&repo, &["add", "a.txt"]);
        run(&repo, &["commit", "-qm", "init"]);
        assert_eq!(take_snapshot(&repo, true).await.unwrap()["kind"], "tree");

        let library = scratch("turn-library");
        run(&library, &["init", "-q"]);
        fs::write(library.join("l.txt"), "l\n").unwrap();
        run(&library, &["add", "l.txt"]);
        run(&library, &["commit", "-qm", "library"]);
        run(&repo, &["submodule", "--quiet", "add", library.to_str().unwrap(), "libs/한 글"]);
        run(&repo, &["commit", "-qm", "submodule"]);
        let refused = take_snapshot(&repo, true).await.unwrap();
        assert_eq!(refused["reason"], "nested-repository");
        assert_eq!(refused["detail"], "libs/한 글");
        assert_eq!(take_snapshot(&repo, false).await.unwrap()["kind"], "tree");

        run(&repo, &["submodule", "--quiet", "deinit", "-f", "libs/한 글"]);
        let modules = repo.join(".git/modules");
        assert_eq!(take_snapshot(&repo, true).await.unwrap()["detail"], "submodules");
        fs::remove_dir_all(&modules).unwrap();
        assert_eq!(take_snapshot(&repo, true).await.unwrap()["kind"], "tree");

        fs::create_dir_all(repo.join("packages/한 글/src")).unwrap();
        fs::write(repo.join("packages/한 글/src/m.txt"), "m\n").unwrap();
        run(&repo, &["add", "-A"]);
        run(&repo, &["commit", "-qm", "package"]);
        assert_eq!(take_snapshot(&repo, true).await.unwrap()["kind"], "tree");
        run(&repo, &["init", "-q", "packages/한 글"]);
        assert_eq!(take_snapshot(&repo, true).await.unwrap()["detail"], "packages/한 글");
        fs::remove_dir_all(repo.join("packages/한 글/.git")).unwrap();

        run(&repo, &["init", "-q", "made-here"]);
        fs::write(repo.join("made-here/work.txt"), "work\n").unwrap();
        run(&repo.join("made-here"), &["add", "work.txt"]);
        run(&repo.join("made-here"), &["commit", "-qm", "work"]);
        assert_eq!(take_snapshot(&repo, true).await.unwrap()["reason"], "nested-repository");
        let _ = fs::remove_dir_all(repo);
        let _ = fs::remove_dir_all(library);
    }

    #[test]
    fn stale_snapshot_folders_are_looked_for_once_a_day() {
        let start = Instant::now();
        let mut last = None;
        assert!(sweep_due(&mut last, start));
        assert!(!sweep_due(&mut last, start + Duration::from_secs(60)));
        assert!(sweep_due(&mut last, start + TURN_SWEEP_INTERVAL));
        assert!(!sweep_due(&mut last, start + TURN_SWEEP_INTERVAL + Duration::from_secs(1)));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn snapshot_git_runs_no_repository_hooks() {
        use std::os::unix::fs::PermissionsExt;
        let repo = scratch("turn-hooks");
        let run = |args: &[&str]| {
            std::process::Command::new("git").arg("-C").arg(&repo).args(args).output().unwrap()
        };
        run(&["init", "-q"]);
        run(&["config", "user.email", "t@example.com"]);
        run(&["config", "user.name", "t"]);
        let hooks = repo.join(".git").join("hooks");
        fs::create_dir_all(&hooks).unwrap();
        run(&["config", "core.hooksPath", hooks.to_str().unwrap()]);
        fs::write(repo.join("a.txt"), "one\n").unwrap();
        run(&["add", "a.txt"]);
        run(&["commit", "-qm", "init"]);
        let marker = repo.join(".git").join("hook-ran");
        let hook = hooks.join("post-index-change");
        fs::write(&hook, format!("#!/bin/sh\ntouch '{}'\n", marker.display())).unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(repo.join("b.txt"), "new\n").unwrap();
        assert_eq!(turn_snapshot(&repo).await.unwrap()["kind"], "tree");
        assert!(!marker.exists());
        let _ = fs::remove_dir_all(repo);
    }

    #[test]
    fn compacts_claude_and_omp_transcript_jsonl_and_scrubs_image_blobs() {
        let blob = "A".repeat(4096);
        let claude_raw = format!(
            "{}\n{}\n{}\n{}\n",
            json!({"type": "progress", "data": {"pct": 50}}),
            json!({"type": "file-history-snapshot", "files": []}),
            json!({"type": "attachment", "attachment": {"type": "other"}}),
            json!({
                "type": "user",
                "uuid": "u1",
                "message": {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "look"},
                        {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": blob}}
                    ]
                }
            }),
        );
        let claude_out = compact_transcript_jsonl(&claude_raw, TranscriptFilterFormat::Claude);
        assert!(!claude_out.contains("\"progress\""));
        assert!(!claude_out.contains("file-history-snapshot"));
        assert!(!claude_out.contains(&blob));
        assert!(claude_out.contains("\"type\":\"image\""));
        assert!(claude_out.contains("\"text\":\"look\""));

        let huge_pad = "x".repeat(1024);
        let omp_raw = format!(
            "{}\n{}\n{}\n",
            json!({"type": "title", "title": "ignored", "pad": huge_pad}),
            json!({"type": "model_change", "id": "n2", "parentId": "n1", "activeLeafId": "n2", "pad": huge_pad}),
            json!({
                "type": "message",
                "id": "n3",
                "parentId": "n2",
                "message": {
                    "role": "user",
                    "content": [
                        {"type": "image", "mimeType": "image/png", "data": blob}
                    ]
                }
            }),
        );
        let omp_out = compact_transcript_jsonl(&omp_raw, TranscriptFilterFormat::Omp);
        assert!(!omp_out.contains("\"title\""));
        assert!(!omp_out.contains(&huge_pad));
        assert!(!omp_out.contains(&blob));
        assert!(omp_out.contains("\"id\":\"n2\""));
        assert!(omp_out.contains("\"parentId\":\"n1\""));
        assert!(omp_out.contains("\"activeLeafId\":\"n2\""));
        assert!(omp_out.contains("\"type\":\"image\""));
    }
}
