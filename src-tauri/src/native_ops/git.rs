use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tauri::{AppHandle, WebviewWindow};
use tokio::process::Command;

use super::{
    app_data, ensure_main, find_executable, require_destructive_approval, run_command,
    run_command_limited, stored_project_settings, SingleFlight, DIFF_MAX_BYTES, GH_READ_TIMEOUT,
    GIT_READ_TIMEOUT, GIT_STATUS_TIMEOUT, GIT_TIMEOUT, GIT_WRITE_TIMEOUT,
    MANAGED_WORKTREE_REQUIRED, PUSH_TIMEOUT, UNTRACKED_LIMIT,
};

pub(super) fn parse_status_header(header: &str) -> (String, Option<String>, i32, i32) {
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

pub(super) fn status_snapshot(workspace: &str, stdout: &str) -> Value {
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

pub(super) async fn git_status_value(workspace: &str) -> Result<Value, String> {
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

pub(super) fn changed_files_from_diff(diff: &str) -> Vec<Value> {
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

pub(super) fn safe_git_path(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with('/')
        && !path.contains('\0')
        && !path.contains('\r')
        && !path.contains('\n')
        && !path.split('/').any(|segment| segment == "..")
}

const UNTRACKED_BINARY_SNIFF_BYTES: usize = 8 * 1024;
const UNTRACKED_FILE_MAX_BYTES: usize = 1024 * 1024;

fn read_bounded_bytes(path: &Path, max_bytes: usize) -> Option<(Vec<u8>, bool, bool)> {
    use std::io::Read;
    let mut file = fs::File::open(path).ok()?;
    let sniff_limit = UNTRACKED_BINARY_SNIFF_BYTES.min(max_bytes);
    let mut head = Vec::with_capacity(sniff_limit);
    file.by_ref()
        .take(sniff_limit as u64)
        .read_to_end(&mut head)
        .ok()?;
    if head.contains(&0) {
        return Some((head, true, false));
    }
    if head.len() < sniff_limit {
        return Some((head, false, false));
    }
    let remaining = max_bytes.saturating_sub(head.len());
    if remaining == 0 {
        let mut probe = [0u8; 1];
        let truncated = file.read(&mut probe).ok().unwrap_or(0) > 0;
        return Some((head, false, truncated));
    }
    let mut extra = Vec::new();
    file.by_ref()
        .take(remaining as u64 + 1)
        .read_to_end(&mut extra)
        .ok()?;
    let truncated = extra.len() > remaining;
    if truncated {
        extra.truncate(remaining);
    }
    head.extend_from_slice(&extra);
    Some((head, false, truncated))
}

fn format_untracked_binary_diff(path: &str, mode: &str) -> String {
    format!(
        "diff --git a/{path} b/{path}\nnew file mode {mode}\nBinary files /dev/null and b/{path} differ\n"
    )
}

fn format_untracked_text_diff(path: &str, mode: &str, bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return format!("diff --git a/{path} b/{path}\nnew file mode {mode}\n");
    }
    let text = String::from_utf8_lossy(bytes);
    let has_trailing_newline = text.ends_with('\n');
    let body = text.strip_suffix('\n').unwrap_or(&text);
    let line_count = body.bytes().filter(|byte| *byte == b'\n').count() + 1;
    let mut patch = String::with_capacity(bytes.len() + line_count + path.len() * 3 + 96);
    use std::fmt::Write;
    let _ = writeln!(patch, "diff --git a/{path} b/{path}");
    let _ = writeln!(patch, "new file mode {mode}");
    patch.push_str("--- /dev/null\n");
    let _ = writeln!(patch, "+++ b/{path}");
    if line_count == 1 {
        patch.push_str("@@ -0,0 +1 @@\n");
    } else {
        let _ = writeln!(patch, "@@ -0,0 +1,{line_count} @@");
    }
    for line in body.split('\n') {
        patch.push('+');
        patch.push_str(line);
        patch.push('\n');
    }
    if !has_trailing_newline {
        patch.push_str("\\ No newline at end of file\n");
    }
    if patch.len() > DIFF_MAX_BYTES {
        let mut end = DIFF_MAX_BYTES;
        while end > 0 && !patch.is_char_boundary(end) {
            end -= 1;
        }
        patch.truncate(end);
    }
    patch
}

fn untracked_file_diff_entry(
    workspace: &Path,
    workspace_real: &Path,
    file: &str,
    max_bytes: usize,
) -> Option<Value> {
    let normalized = file.replace('\\', "/");
    if !safe_git_path(&normalized) {
        return None;
    }
    let full_path = workspace.join(file);
    let meta = fs::symlink_metadata(&full_path).ok()?;
    if meta.file_type().is_symlink() {
        let parent = full_path.parent()?;
        let parent_real = fs::canonicalize(parent).ok()?;
        if parent_real != workspace_real && !strictly_inside(workspace_real, &parent_real) {
            return None;
        }
        let target = fs::read_link(&full_path).ok()?;
        let target_text = target.to_string_lossy();
        let patch = format_untracked_text_diff(&normalized, "120000", target_text.as_bytes());
        return Some(json!({
            "id": file,
            "path": normalized,
            "patch": patch,
        }));
    }
    if !meta.is_file() {
        return None;
    }
    let real = fs::canonicalize(&full_path).ok()?;
    if !strictly_inside(workspace_real, &real) {
        return None;
    }
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 != 0 {
            "100755"
        } else {
            "100644"
        }
    };
    #[cfg(not(unix))]
    let mode = "100644";
    let (mut bytes, is_binary, truncated) = read_bounded_bytes(&full_path, max_bytes)?;
    if is_binary {
        return Some(json!({
            "id": file,
            "path": normalized,
            "patch": format_untracked_binary_diff(&normalized, mode),
        }));
    }
    if truncated {
        if let Err(err) = std::str::from_utf8(&bytes) {
            if err.error_len().is_none() {
                bytes.truncate(err.valid_up_to());
            }
        }
    }
    let patch = format_untracked_text_diff(&normalized, mode, &bytes);
    Some(json!({
        "id": file,
        "path": normalized,
        "patch": patch,
    }))
}

fn untracked_diff_entries(workspace: &Path, untracked: &[String], max_bytes: usize) -> Vec<Value> {
    let Ok(workspace_real) = fs::canonicalize(workspace) else {
        return Vec::new();
    };
    let mut entries = Vec::with_capacity(untracked.len());
    for file in untracked {
        if let Some(entry) = untracked_file_diff_entry(workspace, &workspace_real, file, max_bytes) {
            entries.push(entry);
        }
    }
    entries
}

#[tauri::command]
pub async fn native_git_diff(
    window: WebviewWindow,
    session_id: String,
    workspace: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    native_git_diff_impl(session_id, workspace).await
}

pub(super) async fn native_git_diff_impl(
    session_id: String,
    workspace: String,
) -> Result<Value, String> {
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
    let diff_args = ["-C", workspace.as_str(), "diff", "--no-ext-diff", "HEAD"];
    let untracked_args = [
        "-C",
        workspace.as_str(),
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
    ];
    let (tracked, untracked_list) = tokio::join!(
        run_command("git", &diff_args, None, GIT_TIMEOUT),
        run_command("git", &untracked_args, None, GIT_TIMEOUT)
    );
    let mut files = match tracked {
        Ok((stdout, _, code)) if code == 0 => changed_files_from_diff(&stdout),
        Ok((stdout, _, _)) if !stdout.is_empty() => changed_files_from_diff(&stdout),
        Ok(_) => {
            run_command(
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
            .unwrap_or_default()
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
    if let Ok((stdout, _, code)) = untracked_list {
        if code == 0 {
            let untracked: Vec<String> = stdout
                .split('\0')
                .filter(|entry| !entry.is_empty())
                .take(UNTRACKED_LIMIT)
                .map(str::to_string)
                .collect();
            if !untracked.is_empty() {
                let workspace_path = PathBuf::from(&workspace);
                if let Ok(untracked_entries) = tauri::async_runtime::spawn_blocking(move || {
                    untracked_diff_entries(&workspace_path, &untracked, UNTRACKED_FILE_MAX_BYTES)
                })
                .await
                {
                    files.extend(untracked_entries);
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

pub(super) async fn validate_paths(workspace: &str, paths: &[String]) -> Result<(), String> {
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

pub(super) async fn managed_worktree_root(workspace: &str, requirement: &str) -> Result<PathBuf, String> {
    managed_worktree(workspace, requirement)
        .await
        .map(|(root, _)| root)
}

pub(super) async fn managed_worktree(workspace: &str, requirement: &str) -> Result<(PathBuf, PathBuf), String> {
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

pub(super) async fn native_git_stage_impl(workspace: String, paths: Vec<String>) -> Result<Value, String> {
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

pub(super) async fn native_git_unstage_impl(workspace: String, paths: Vec<String>) -> Result<Value, String> {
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

pub(super) async fn native_git_commit_impl(workspace: String, message: String) -> Result<Value, String> {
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

pub(super) async fn current_branch(workspace: &str) -> Result<String, String> {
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

pub(super) async fn default_branch(workspace: &str) -> Option<String> {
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

pub(super) async fn upstream_branch(workspace: &str) -> Option<String> {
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


pub(super) fn pushes_to_upstream(branch: &str, upstream: Option<&str>) -> bool {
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

pub(super) static GIT_PUSH_RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
pub async fn native_git_push(window: WebviewWindow, workspace: String) -> Result<Value, String> {
    ensure_main(&window)?;
    require_destructive_approval()?;
    let _flight = SingleFlight::acquire(&GIT_PUSH_RUNNING, "A git push is already in progress")?;
    native_git_push_impl(workspace).await
}

pub(super) async fn native_git_push_impl(workspace: String) -> Result<Value, String> {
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


pub(super) fn validate_repo_run_args(program: &str, args: &[String]) -> Result<(), String> {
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

pub(super) fn adds_worktree(args: &[String]) -> bool {
    std::env::var_os("GIT_CONFIG_COUNT").is_none()
        && args.windows(2).any(|pair| pair[0] == "worktree" && pair[1] == "add")
}

const WORKTREE_CHECKOUT_WORKERS: &str = "2";

pub(super) async fn checkout_workers_chosen(git: &Path, cwd: Option<&Path>) -> bool {
    let mut command = Command::new(git);
    command
        .args(["config", "--get", "checkout.workers"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if let Some(directory) = cwd {
        command.current_dir(directory);
    }
    match tokio::time::timeout(GIT_READ_TIMEOUT, command.status()).await {
        Ok(Ok(status)) => status.code() != Some(1),
        _ => true,
    }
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
        if adds_worktree(&args) && !checkout_workers_chosen(&resolved, cwd_path.as_deref()).await {
            command
                .env("GIT_CONFIG_COUNT", "1")
                .env("GIT_CONFIG_KEY_0", "checkout.workers")
                .env("GIT_CONFIG_VALUE_0", WORKTREE_CHECKOUT_WORKERS);
        }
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


pub(super) const GJC_STATE_PATTERN: &str = ".gjc/";

pub(super) fn gjc_state_ignored(current: &str) -> bool {
    current
        .lines()
        .any(|line| matches!(line.trim(), ".gjc" | ".gjc/" | "/.gjc" | "/.gjc/"))
}

pub(super) async fn exclude_gjc_state(workspace: &str) -> Result<bool, String> {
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

pub(super) async fn native_exclude_gjc_state_impl(workspace: String) -> Result<bool, String> {
    let path = PathBuf::from(&workspace);
    if !path.is_absolute() || !path.is_dir() {
        return Err("Workspace must be an absolute directory".into());
    }
    Ok(exclude_gjc_state(&workspace).await.unwrap_or(false))
}

pub(super) const COPY_FILE_MAX_BYTES: u64 = 10 * 1024 * 1024;
pub(super) const COPY_FILES_LIMIT: usize = 50;
pub(super) const COPY_PATH_LIMIT: usize = 512;
pub(super) const SETUP_SCRIPT_LIMIT: usize = 8000;
pub(super) const SETUP_TIMEOUT: Duration = Duration::from_secs(10 * 60);
pub(super) const SETUP_OUTPUT_LIMIT: usize = 32 * 1024;
pub(super) const SETUP_KILL_GRACE: Duration = Duration::from_secs(2);

pub(super) fn normalize_copy_path(value: &str) -> Option<String> {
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

pub(super) fn strictly_inside(parent: &Path, child: &Path) -> bool {
    child != parent && child.starts_with(parent)
}

pub(super) fn nearest_existing(path: &Path) -> PathBuf {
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

pub(super) fn copy_one_project_file(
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

pub(super) async fn tracked_among(directory: &Path, files: &[String]) -> Result<HashSet<String>, String> {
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

pub(super) async fn copy_project_files(source_root: &Path, target_root: &Path, requested: &[String]) -> Value {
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

pub(super) fn interpreter_path(base: &str) -> String {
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

pub(super) struct SetupRun {
    pub(super) status: &'static str,
    pub(super) exit_code: Option<i32>,
    pub(super) output: String,
    pub(super) duration_ms: u128,
}

#[cfg(unix)]
pub(super) fn signal_process_group(pid: u32, signal: i32) {
    unsafe {
        libc::kill(-(pid as i32), signal);
    }
}

#[cfg(not(unix))]
pub(super) fn signal_process_group(_pid: u32, _signal: i32) {}

pub(super) async fn run_setup_script(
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

pub(super) fn append_tail(tail: &std::sync::Mutex<Vec<u8>>, chunk: &[u8], limit: usize) {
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

pub(super) async fn native_worktree_prepare_impl(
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
    let (worktree, source) = managed_worktree(&worktree_path, "Worktree preparation requires a managed Themis worktree").await?;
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
                ("THEMIS_ROOT_PATH", source_text.as_str()),
                ("THEMIS_WORKTREE_PATH", worktree_text.as_str()),
                ("THEMIS_WORKTREE_BRANCH", branch.as_str()),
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
mod untracked_diff_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "themis-git-diff-{label}-{}-{}",
                std::process::id(),
                TEST_COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn git(dir: &Path, args: &[&str]) {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn formats_untracked_text_empty_missing_newline_and_binary_files() {
        let temp = TempDir::new("formats");
        fs::write(temp.0.join("empty.txt"), b"").unwrap();
        fs::write(temp.0.join("one.txt"), b"hello\n").unwrap();
        fs::write(temp.0.join("no_nl.txt"), b"alpha\nbeta").unwrap();
        fs::write(temp.0.join("multi.txt"), b"first\nsecond\n").unwrap();
        fs::write(temp.0.join("bin.dat"), b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(temp.0.join("one.txt"), fs::Permissions::from_mode(0o755)).unwrap();
        }

        let files: Vec<String> = [
            "empty.txt",
            "one.txt",
            "no_nl.txt",
            "multi.txt",
            "bin.dat",
            "../outside.txt",
            "missing.txt",
        ]
        .into_iter()
        .map(str::to_string)
        .collect();

        let entries = untracked_diff_entries(&temp.0, &files, UNTRACKED_FILE_MAX_BYTES);
        assert_eq!(entries.len(), 5);

        assert_eq!(
            entries[0]["patch"],
            "diff --git a/empty.txt b/empty.txt\nnew file mode 100644\n"
        );
        #[cfg(unix)]
        assert_eq!(
            entries[1]["patch"],
            "diff --git a/one.txt b/one.txt\nnew file mode 100755\n--- /dev/null\n+++ b/one.txt\n@@ -0,0 +1 @@\n+hello\n"
        );
        assert_eq!(
            entries[2]["patch"],
            "diff --git a/no_nl.txt b/no_nl.txt\nnew file mode 100644\n--- /dev/null\n+++ b/no_nl.txt\n@@ -0,0 +1,2 @@\n+alpha\n+beta\n\\ No newline at end of file\n"
        );
        assert_eq!(
            entries[3]["patch"],
            "diff --git a/multi.txt b/multi.txt\nnew file mode 100644\n--- /dev/null\n+++ b/multi.txt\n@@ -0,0 +1,2 @@\n+first\n+second\n"
        );
        assert_eq!(
            entries[4]["patch"],
            "diff --git a/bin.dat b/bin.dat\nnew file mode 100644\nBinary files /dev/null and b/bin.dat differ\n"
        );
    }

    #[test]
    fn rejects_symlink_escape_and_bounds_large_untracked_files() {
        let temp = TempDir::new("bounds");
        let outside = TempDir::new("outside");
        let secret = outside.0.join("secret.txt");
        fs::write(&secret, b"secret\n").unwrap();

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside.0, temp.0.join("linked_dir")).unwrap();
            std::os::unix::fs::symlink("target.txt", temp.0.join("rel_link")).unwrap();
        }

        fs::write(temp.0.join("big.txt"), "abcdef\n".repeat(100)).unwrap();

        let requested = vec![
            "linked_dir/secret.txt".to_string(),
            "rel_link".to_string(),
            "big.txt".to_string(),
        ];
        let entries = untracked_diff_entries(&temp.0, &requested, 16);

        #[cfg(unix)]
        {
            assert_eq!(entries.len(), 2);
            assert_eq!(entries[0]["path"], "rel_link");
            assert!(entries[0]["patch"]
                .as_str()
                .unwrap()
                .contains("new file mode 120000\n"));
            assert!(entries[0]["patch"]
                .as_str()
                .unwrap()
                .contains("+target.txt\n\\ No newline at end of file\n"));
            assert_eq!(entries[1]["path"], "big.txt");
            assert!(entries[1]["patch"].as_str().unwrap().len() < 256);
        }
    }

    #[tokio::test]
    async fn native_git_diff_handles_large_untracked_batch_in_rust() {
        let temp = TempDir::new("batch");
        git(&temp.0, &["init", "-q", "-b", "main"]);
        git(&temp.0, &["config", "user.email", "test@example.com"]);
        git(&temp.0, &["config", "user.name", "Test"]);
        git(&temp.0, &["config", "commit.gpgsign", "false"]);
        fs::write(temp.0.join("tracked.txt"), "base\n").unwrap();
        git(&temp.0, &["add", "tracked.txt"]);
        git(&temp.0, &["commit", "-qm", "init"]);
        fs::write(temp.0.join("tracked.txt"), "changed\n").unwrap();

        let nested = temp.0.join("many");
        fs::create_dir_all(&nested).unwrap();
        for index in 0..220 {
            fs::write(
                nested.join(format!("file-{index:03}.txt")),
                format!("line-{index}\n"),
            )
            .unwrap();
        }

        let snapshot = native_git_diff_impl(
            "s1".into(),
            temp.0.to_string_lossy().into_owned(),
        )
        .await
        .unwrap();
        let files = snapshot["files"].as_array().unwrap();
        assert_eq!(files.len(), 1 + UNTRACKED_LIMIT);
        assert_eq!(files[0]["path"], "tracked.txt");
        assert_eq!(files[1]["path"], "many/file-000.txt");
        assert!(files[1]["patch"]
            .as_str()
            .unwrap()
            .contains("@@ -0,0 +1 @@\n+line-0\n"));
    }
}

