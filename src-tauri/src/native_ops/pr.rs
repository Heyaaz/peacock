use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::WebviewWindow;

use super::git::managed_worktree_root;
use super::{
    create_private_directory, ensure_main, find_executable, random_hex,
    require_destructive_approval, run_command, write_private_file, SingleFlight,
    GH_CREATE_TIMEOUT, GH_READ_TIMEOUT, GIT_READ_TIMEOUT, MANAGED_PULL_REQUEST_REQUIRED,
};

pub(super) const PULL_FIELDS: &str = "number,title,state,isDraft,url,author,headRefName,baseRefName,reviewDecision,updatedAt,statusCheckRollup";

pub(super) const DETAIL_LIMIT: usize = 200;
pub(super) const DETAIL_SCAN_LIMIT: usize = 1_000;

pub(super) fn credential_run_end(chars: &[char], start: usize, accept: impl Fn(char) -> bool) -> usize {
    let mut end = start;
    while end < chars.len() && accept(chars[end]) {
        end += 1;
    }
    end
}

pub(super) fn credential_end(chars: &[char], index: usize) -> Option<usize> {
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

pub(super) fn redact_credentials(text: &str) -> String {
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

pub(super) fn redact_detail(text: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let scanned: String = collapsed.chars().take(DETAIL_SCAN_LIMIT).collect();
    let redacted = redact_credentials(&scanned);
    if redacted.chars().count() > DETAIL_LIMIT {
        format!("{}…", redacted.chars().take(DETAIL_LIMIT - 1).collect::<String>())
    } else {
        redacted
    }
}

pub(super) fn github_cli_missing(lower: &str) -> bool {
    lower.contains("enoent")
        || lower.contains("command not found")
        || lower.contains("not recognized as an internal or external command")
        || (lower.contains("failed to start")
            && (lower.contains("no such file") || lower.contains("not found")))
}

pub(super) fn classify_github_failure(message: &str) -> Value {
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

pub(super) fn parse_github_remote(url: &str) -> Option<(String, String)> {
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

pub(super) fn parse_pull(value: &Value) -> Value {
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

pub(super) fn parse_pr_url(stdout: &str) -> Option<(String, u64)> {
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

pub(super) async fn git_read(workspace: &str, args: &[&str]) -> Result<String, String> {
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

pub(super) async fn gh_json(workspace: &str, args: &[&str]) -> Result<Value, String> {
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

pub(super) async fn pr_open_pull(workspace: &str, repo: &str, branch: &str, fork: bool, owner: &str) -> Result<Option<Value>, String> {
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

pub(super) async fn pr_locate(workspace: &str, branch: &str, owner: &str, name: &str) -> Result<Option<Value>, String> {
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

pub(super) async fn pr_is_pushed(workspace: &str, remote: &str, branch: &str) -> bool {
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

pub(super) async fn pr_latest_commit(workspace: &str) -> Value {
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

pub(super) async fn pr_find_inner(workspace: &str) -> Value {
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

pub(super) struct PullRequestBodyFile {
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

pub(super) fn same_pull_request_target(expected: &Value, actual: &Value) -> bool {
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

pub(super) async fn native_pr_find_impl(workspace: String) -> Result<Value, String> {
    let root = managed_worktree_root(&workspace, MANAGED_PULL_REQUEST_REQUIRED).await?;
    Ok(pr_find_inner(&root.to_string_lossy()).await)
}

pub(super) static PR_CREATE_RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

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

pub(super) async fn native_pr_create_impl(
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

