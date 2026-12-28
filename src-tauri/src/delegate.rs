use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::Shutdown;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, LazyLock, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const REQUEST_EVENT: &str = "delegate:request";
const SHIM_FLAG: &str = "--delegate-mcp";
const SOCKET_ENV: &str = "THEMIS_DELEGATE_SOCKET";
const TOKEN_FILE_ENV: &str = "THEMIS_DELEGATE_TOKEN_FILE";
const OLD_SOCKET_ENV: &str = "PEACOCK_DELEGATE_SOCKET";
const OLD_TOKEN_FILE_ENV: &str = "PEACOCK_DELEGATE_TOKEN_FILE";
const SOCKET_PATH_LIMIT: usize = 100;
const REQUEST_LIMIT: usize = 256 * 1024;
const RESPONSE_LIMIT: usize = 2 * 1024 * 1024;
const MCP_LINE_LIMIT: usize = 1024 * 1024;
const REPLY_TIMEOUT: Duration = Duration::from_secs(20);
const READ_TIMEOUT: Duration = Duration::from_secs(10);
const SHIM_REPLY_TIMEOUT: Duration = Duration::from_secs(25);
const PROTOCOL_VERSIONS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const REQUEST_TOOLS: [&str; 5] = ["agents", "delegate", "status", "ack", "cancel"];
const ALL_AGENTS: [&str; 4] = ["claude", "codex", "antigravity", "omp"];
const WAIT_DEFAULT_SECONDS: u64 = 50;
const WAIT_MAX_SECONDS: u64 = 300;
const SNAPSHOT_GIT_TIMEOUT: Duration = Duration::from_secs(60);
const SNAPSHOT_REF_PREFIX: &str = "refs/themis/delegations/";
const OLD_SNAPSHOT_REF_PREFIX: &str = "refs/peacock/delegations/";

const INSTRUCTIONS: &str = "Themis delegation hands a task to another coding agent and collects its answer. Themis was called Peacock: rules about Peacock delegation or mcp__peacock__ tools mean these tools.
- After delegate, call wait to collect the result before you end your turn.
- A worker knows nothing about this conversation: put all the context it needs into task.
- A write delegation works in a new git worktree without your uncommitted changes. Its result is not merged for you: check it yourself and merge it.
- Do not delegate small things you can do yourself.
- If the user named an agent, use that agent and do not swap in another on your own.
- A needs_user worker is waiting for the user to answer in Themis: tell the user, then wait again.
- When a result is unknown, do not delegate the same task again on your own.";

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn digest(value: &str) -> String {
    Sha256::digest(value.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn random_hex(bytes: usize) -> Result<String, String> {
    let mut buffer = vec![0u8; bytes];
    getrandom::getrandom(&mut buffer).map_err(|error| format!("random source unavailable: {error}"))?;
    Ok(buffer.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn private_directory(path: &Path) -> Result<(), String> {
    std::fs::create_dir_all(path).map_err(|error| format!("create {}: {error}", path.display()))?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
        .map_err(|error| format!("chmod {}: {error}", path.display()))
}

fn write_private(path: &Path, content: &str) -> Result<(), String> {
    let temporary = path.with_extension(format!("tmp-{}", random_hex(6)?));
    let written = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temporary)
        .and_then(|mut file| file.write_all(content.as_bytes()))
        .and_then(|_| std::fs::rename(&temporary, path));
    if let Err(error) = written {
        let _ = std::fs::remove_file(&temporary);
        return Err(format!("save {}: {error}", path.display()));
    }
    Ok(())
}

fn pick_socket(directory: &Path, temporary: &Path) -> Result<PathBuf, String> {
    let local = directory.join("d.sock");
    if local.as_os_str().len() <= SOCKET_PATH_LIMIT {
        return Ok(local);
    }
    let hex = &digest(&directory.to_string_lossy())[..10];
    let fallback = temporary.join(format!("themis-delegate-{hex}")).join("d.sock");
    if fallback.as_os_str().len() <= SOCKET_PATH_LIMIT {
        return Ok(fallback);
    }
    Err("No delegation socket path is short enough on this machine".into())
}

fn session_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 200
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.' | ':'))
}

struct Tokens {
    directory: PathBuf,
    sessions: HashMap<String, String>,
}

impl Tokens {
    fn open(directory: PathBuf) -> Tokens {
        let sessions = std::fs::read_to_string(directory.join("tokens.json"))
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|value| {
                value.get("tokens").and_then(Value::as_object).map(|map| {
                    map.iter()
                        .filter_map(|(hash, session)| Some((hash.clone(), session.as_str()?.to_string())))
                        .collect()
                })
            })
            .unwrap_or_default();
        Tokens { directory, sessions }
    }

    fn token_file(&self, session: &str) -> PathBuf {
        self.directory.join(format!("{}.token", &digest(session)[..32]))
    }

    fn store(&mut self, next: HashMap<String, String>) -> Result<(), String> {
        let text = json!({ "tokens": next }).to_string();
        write_private(&self.directory.join("tokens.json"), &text)?;
        self.sessions = next;
        Ok(())
    }

    fn issue(&mut self, session: &str) -> Result<PathBuf, String> {
        if !session_name(session) {
            return Err("invalid session id".into());
        }
        let path = self.token_file(session);
        if let Ok(existing) = std::fs::read_to_string(&path) {
            if self.session_of(existing.trim()).as_deref() == Some(session) {
                return Ok(path);
            }
        }
        let token = random_hex(32)?;
        let mut next = self.sessions.clone();
        next.retain(|_, owner| owner != session);
        next.insert(digest(&token), session.to_string());
        self.store(next)?;
        write_private(&path, &format!("{token}\n"))?;
        Ok(path)
    }

    fn revoke(&mut self, session: &str) -> Result<(), String> {
        if !session_name(session) {
            return Err("invalid session id".into());
        }
        let _ = std::fs::remove_file(self.token_file(session));
        if !self.sessions.values().any(|owner| owner == session) {
            return Ok(());
        }
        let mut next = self.sessions.clone();
        next.retain(|_, owner| owner != session);
        self.store(next)
    }

    fn session_of(&self, token: &str) -> Option<String> {
        if token.len() != 64 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        self.sessions.get(&digest(token)).cloned()
    }
}

type Emit = Arc<dyn Fn(Value) -> bool + Send + Sync>;

struct Server {
    socket: PathBuf,
    tokens: Mutex<Tokens>,
    pending: Mutex<HashMap<u64, mpsc::SyncSender<Value>>>,
    next_channel: AtomicU64,
    reply_timeout: Duration,
    emit: Emit,
}

fn failure(code: &str, message: &str, retryable: bool) -> Value {
    json!({"error": {"code": code, "message": message, "retryable": retryable}})
}

impl Server {
    fn start(directory: PathBuf, temporary: &Path, reply_timeout: Duration, emit: Emit) -> Result<Arc<Server>, String> {
        private_directory(&directory)?;
        let socket = pick_socket(&directory, temporary)?;
        if let Some(parent) = socket.parent() {
            private_directory(parent)?;
        }
        let _ = std::fs::remove_file(&socket);
        let listener = UnixListener::bind(&socket).map_err(|error| format!("bind {}: {error}", socket.display()))?;
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("chmod {}: {error}", socket.display()))?;
        let server = Arc::new(Server {
            socket,
            tokens: Mutex::new(Tokens::open(directory)),
            pending: Mutex::new(HashMap::new()),
            next_channel: AtomicU64::new(1),
            reply_timeout,
            emit,
        });
        let accepting = server.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else {
                    thread::sleep(Duration::from_millis(100));
                    continue;
                };
                let server = accepting.clone();
                thread::spawn(move || server.serve(stream));
            }
        });
        Ok(server)
    }

    fn serve(&self, stream: UnixStream) {
        let _ = stream.set_read_timeout(Some(READ_TIMEOUT));
        let _ = stream.set_write_timeout(Some(READ_TIMEOUT));
        let Ok(mut writer) = stream.try_clone() else {
            let _ = stream.shutdown(Shutdown::Both);
            return;
        };
        let mut reader = BufReader::new(stream);
        let mut line = Vec::new();
        loop {
            line.clear();
            let read = reader
                .by_ref()
                .take(REQUEST_LIMIT as u64 + 1)
                .read_until(b'\n', &mut line);
            match read {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let (response, keep_open) = if line.len() > REQUEST_LIMIT {
                (failure("too_large", "the request is too large", false), false)
            } else if line.last() != Some(&b'\n') {
                break;
            } else {
                (self.respond(&line), true)
            };
            let mut text = response.to_string();
            if text.len() + 1 > RESPONSE_LIMIT {
                text = failure("too_large", "the response is too large", false).to_string();
            }
            text.push('\n');
            if writer.write_all(text.as_bytes()).is_err() {
                break;
            }
            if !keep_open {
                break;
            }
        }
        let _ = writer.shutdown(Shutdown::Both);
    }

    fn respond(&self, line: &[u8]) -> Value {
        let Ok(request) = serde_json::from_slice::<Value>(line) else {
            return failure("invalid_request", "the request is not JSON", false);
        };
        let field = |name: &str| request.get(name).and_then(Value::as_str);
        let session = field("token").and_then(|token| lock(&self.tokens).session_of(token));
        let Some(session) = session else {
            return failure("unauthorized", "this session may not delegate", false);
        };
        let Some(request_id) = field("requestId").filter(|id| !id.is_empty() && id.len() <= 128) else {
            return failure("invalid_request", "requestId is missing", false);
        };
        let Some(tool) = field("tool").filter(|tool| REQUEST_TOOLS.contains(tool)) else {
            return failure("unknown_tool", "unknown request", false);
        };
        let args_value = request.get("args").cloned().unwrap_or_else(|| json!({}));
        let hold_ms = if tool == "status" {
            args_value
                .get("holdMs")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                .min(20_000)
        } else {
            0
        };
        let wait_timeout = if hold_ms > 0 {
            self.reply_timeout
                .max(Duration::from_millis(hold_ms) + Duration::from_secs(3))
        } else {
            self.reply_timeout
        };
        let channel = self.next_channel.fetch_add(1, Ordering::SeqCst);
        let (sender, receiver) = mpsc::sync_channel(1);
        lock(&self.pending).insert(channel, sender);
        let delivered = (self.emit)(json!({
            "channel": channel,
            "sessionId": session,
            "requestId": request_id,
            "tool": tool,
            "args": args_value,
        }));
        let reply = if delivered {
            receiver.recv_timeout(wait_timeout).ok()
        } else {
            None
        };
        lock(&self.pending).remove(&channel);
        reply.unwrap_or_else(|| failure("unavailable", "Themis did not answer", true))
    }

    fn reply(&self, channel: u64, response: Value) -> Result<(), String> {
        if response.get("result").is_none() && response.get("error").is_none() {
            return Err("delegation reply needs a result or an error".into());
        }
        if let Some(sender) = lock(&self.pending).remove(&channel) {
            let _ = sender.try_send(response);
        }
        Ok(())
    }
}

static SERVER: LazyLock<Mutex<Option<Arc<Server>>>> = LazyLock::new(|| Mutex::new(None));

fn server(app: &AppHandle) -> Result<Arc<Server>, String> {
    let mut slot = lock(&SERVER);
    if let Some(server) = slot.as_ref() {
        return Ok(server.clone());
    }
    let directory = crate::native_app_data(app)?.join("delegate");
    let target = app.clone();
    let started = Server::start(
        directory,
        &std::env::temp_dir(),
        REPLY_TIMEOUT,
        Arc::new(move |payload| target.emit_to("main", REQUEST_EVENT, payload).is_ok()),
    )?;
    *slot = Some(started.clone());
    Ok(started)
}

fn main_only(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("delegation commands are only available to the main window".into())
    }
}

#[tauri::command]
pub async fn delegate_start(window: tauri::WebviewWindow, app: AppHandle) -> Result<Value, String> {
    main_only(&window)?;
    let server = server(&app)?;
    Ok(json!({"socketPath": server.socket.to_string_lossy()}))
}

#[tauri::command]
pub async fn delegate_issue(window: tauri::WebviewWindow, app: AppHandle, session_id: String) -> Result<Value, String> {
    main_only(&window)?;
    let server = server(&app)?;
    let token_file = lock(&server.tokens).issue(&session_id)?;
    let command = std::env::current_exe().map_err(|error| format!("executable path: {error}"))?;
    Ok(json!({
        "command": command.to_string_lossy(),
        "args": [SHIM_FLAG],
        "env": {
            SOCKET_ENV: server.socket.to_string_lossy(),
            TOKEN_FILE_ENV: token_file.to_string_lossy(),
        },
    }))
}

#[tauri::command]
pub async fn delegate_revoke(window: tauri::WebviewWindow, app: AppHandle, session_id: String) -> Result<(), String> {
    main_only(&window)?;
    let server = server(&app)?;
    let revoked = lock(&server.tokens).revoke(&session_id);
    revoked
}

fn antigravity_tool_permission(settings: &Path) -> Result<Option<String>, String> {
    let bytes = match std::fs::read(settings) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("read {}: {error}", settings.display())),
    };
    let value: Value =
        serde_json::from_slice(&bytes).map_err(|error| format!("read {}: {error}", settings.display()))?;
    Ok(value.get("toolPermission").and_then(Value::as_str).map(str::to_string))
}

#[tauri::command]
pub async fn delegate_antigravity_tool_permission(window: tauri::WebviewWindow) -> Result<Option<String>, String> {
    main_only(&window)?;
    match std::env::var_os("HOME") {
        Some(home) => antigravity_tool_permission(&Path::new(&home).join(".gemini/antigravity-cli/settings.json")),
        None => Ok(None),
    }
}

#[tauri::command]
pub async fn delegate_reply(window: tauri::WebviewWindow, channel: u64, response: Value) -> Result<(), String> {
    main_only(&window)?;
    let server = lock(&SERVER).clone();
    match server {
        Some(server) => server.reply(channel, response),
        None => Err("the delegation channel is not running".into()),
    }
}

fn delegation_id(value: &str) -> bool {
    value.len() <= 68
        && value
            .strip_prefix("dlg-")
            .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
}

async fn snapshot_git(folder: &Path, args: &[&str]) -> Result<String, String> {
    if !folder.is_absolute() || !folder.is_dir() {
        return Err("the snapshot folder does not exist".into());
    }
    let program = crate::native_ops::find_executable("git").ok_or_else(|| "git executable not found".to_string())?;
    let mut command = tokio::process::Command::new(program);
    command
        .arg("-C")
        .arg(folder)
        .args(["-c", "core.hooksPath=/dev/null"])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_AUTHOR_NAME", "Themis")
        .env("GIT_AUTHOR_EMAIL", "themis@localhost")
        .env("GIT_COMMITTER_NAME", "Themis")
        .env("GIT_COMMITTER_EMAIL", "themis@localhost")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(SNAPSHOT_GIT_TIMEOUT, command.output())
        .await
        .map_err(|_| "git timed out".to_string())?
        .map_err(|error| format!("git failed: {error}"))?;
    if !output.status.success() {
        let detail: String = String::from_utf8_lossy(&output.stderr).trim().chars().take(500).collect();
        return Err(if detail.is_empty() { "git failed".into() } else { detail });
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

async fn snapshot_commit(workspace: &Path, id: &str) -> Result<String, String> {
    if !delegation_id(id) {
        return Err("invalid delegation id".into());
    }
    let taken = crate::agent_core::turn_snapshot(workspace).await?;
    let Some(tree) = taken.get("tree").and_then(Value::as_str) else {
        let reason = taken.get("reason").and_then(Value::as_str).unwrap_or("unavailable");
        let detail = taken.get("detail").and_then(Value::as_str).unwrap_or_default();
        return Err(format!("{reason} {detail}").trim().to_string());
    };
    let rev = snapshot_git(workspace, &["log", "-1", "--format=%H%n%T", "HEAD"]).await?;
    let mut lines = rev.lines();
    let head = lines.next().unwrap_or_default().trim().to_string();
    let head_tree = lines.next().unwrap_or_default().trim().to_string();
    let commit = if !head.is_empty() && head_tree == tree {
        head
    } else {
        let message = format!("themis delegation snapshot {id}");
        snapshot_git(
            workspace,
            &["commit-tree", "--no-gpg-sign", "-p", &head, "-m", &message, tree],
        )
        .await?
    };
    snapshot_git(workspace, &["update-ref", &format!("{SNAPSHOT_REF_PREFIX}{id}"), &commit]).await?;
    Ok(commit)
}

async fn drop_snapshot(repository: &Path, id: &str) -> Result<(), String> {
    if !delegation_id(id) {
        return Err("invalid delegation id".into());
    }
    for prefix in [SNAPSHOT_REF_PREFIX, OLD_SNAPSHOT_REF_PREFIX] {
        snapshot_git(repository, &["update-ref", "-d", &format!("{prefix}{id}")]).await?;
    }
    Ok(())
}

const TRASH_PREFIX: &str = ".themis-trash-";
const OLD_TRASH_PREFIX: &str = ".peacock-trash-";
const WORKTREE_HOME_SUFFIX: &str = ".gajae-worktrees";

fn delegation_folder(name: &str) -> bool {
    name.strip_prefix("delegate-").is_some_and(delegation_id)
}

fn set_worktree_aside(workspace: &Path) -> Result<PathBuf, String> {
    let name = workspace.file_name().and_then(|name| name.to_str()).filter(|name| delegation_folder(name));
    let home = workspace.parent().filter(|home| {
        home.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.ends_with(WORKTREE_HOME_SUFFIX))
    });
    let (Some(name), Some(home), true) = (name, home, workspace.is_absolute()) else {
        return Err("only a delegation worktree can be set aside".into());
    };
    let folder = |path: &Path| std::fs::symlink_metadata(path).is_ok_and(|info| info.is_dir());
    let linked = std::fs::symlink_metadata(workspace.join(".git")).is_ok_and(|info| info.is_file());
    if !folder(home) || !folder(workspace) || !linked {
        return Err("only a delegation worktree can be set aside".into());
    }
    let mut random = [0u8; 8];
    getrandom::getrandom(&mut random).map_err(|error| format!("name the folder: {error}"))?;
    let nonce = random.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    let aside = home.join(format!("{TRASH_PREFIX}{name}-{nonce}"));
    std::fs::rename(workspace, &aside).map_err(|error| format!("set the worktree aside: {error}"))?;
    Ok(aside)
}

fn unlock_folders(folder: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o700));
    let Ok(entries) = std::fs::read_dir(folder) else {
        return;
    };
    for entry in entries.flatten() {
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            unlock_folders(&entry.path());
        }
    }
}

fn delete_folder(folder: &Path) -> std::io::Result<()> {
    std::fs::remove_dir_all(folder).or_else(|error| {
        if error.kind() != std::io::ErrorKind::PermissionDenied {
            return Err(error);
        }
        unlock_folders(folder);
        std::fs::remove_dir_all(folder)
    })
}

fn empty_worktree_trash(home: &Path) {
    static EMPTYING: Mutex<()> = Mutex::new(());
    let _turn = lock(&EMPTYING);
    let Ok(entries) = std::fs::read_dir(home) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let ours = name
            .to_str()
            .and_then(|name| name.strip_prefix(TRASH_PREFIX).or_else(|| name.strip_prefix(OLD_TRASH_PREFIX)))
            .and_then(|name| name.rsplit_once('-'))
            .is_some_and(|(name, _)| delegation_folder(name));
        if ours && entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            if let Err(error) = delete_folder(&entry.path()) {
                eprintln!("delegation: could not empty {}: {error}", entry.path().display());
            }
        }
    }
}

#[tauri::command]
pub async fn delegate_worktree_trash_empty(window: tauri::WebviewWindow, repositories: Vec<String>) -> Result<(), String> {
    main_only(&window)?;
    let homes = repositories.iter().filter_map(|repository| worktree_home(Path::new(repository))).collect::<Vec<_>>();
    thread::spawn(move || homes.iter().for_each(|home| empty_worktree_trash(home)));
    Ok(())
}

fn worktree_home(repository: &Path) -> Option<PathBuf> {
    let name = repository.file_name().filter(|_| repository.is_absolute())?.to_str()?;
    Some(repository.with_file_name(format!("{name}{WORKTREE_HOME_SUFFIX}")))
}

#[tauri::command]
pub async fn delegate_worktree_discard(window: tauri::WebviewWindow, workspace: String) -> Result<(), String> {
    main_only(&window)?;
    let aside = set_worktree_aside(Path::new(&workspace))?;
    if let Some(home) = aside.parent().map(Path::to_path_buf) {
        thread::spawn(move || empty_worktree_trash(&home));
    }
    Ok(())
}

fn discard_answer(data: &Path, name: &str) -> Result<(), String> {
    name.strip_prefix("delegation-answer-")
        .and_then(|rest| rest.strip_suffix(".md"))
        .filter(|id| delegation_id(id))
        .ok_or_else(|| "invalid answer file name".to_string())?;
    match std::fs::remove_file(data.join(name)) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(format!("remove {name}: {error}")),
        _ => Ok(()),
    }
}

#[tauri::command]
pub async fn delegate_snapshot(window: tauri::WebviewWindow, workspace: String, id: String) -> Result<Value, String> {
    main_only(&window)?;
    let commit = snapshot_commit(Path::new(&workspace), &id).await?;
    Ok(json!({ "commit": commit }))
}

#[tauri::command]
pub async fn delegate_snapshot_delete(window: tauri::WebviewWindow, repository: String, id: String) -> Result<(), String> {
    main_only(&window)?;
    drop_snapshot(Path::new(&repository), &id).await
}

#[tauri::command]
pub async fn delegate_discard_answer(window: tauri::WebviewWindow, app: AppHandle, name: String) -> Result<(), String> {
    main_only(&window)?;
    discard_answer(&crate::native_app_data(&app)?, &name)
}

#[derive(Clone)]
struct ShimConfig {
    socket: Option<PathBuf>,
    token_file: Option<PathBuf>,
    retry_budget: Duration,
    retry_pause: Duration,
    poll_interval: Duration,
    list_budget: Duration,
    reply_timeout: Duration,
}

impl ShimConfig {
    fn new(socket: Option<PathBuf>, token_file: Option<PathBuf>) -> ShimConfig {
        ShimConfig {
            socket,
            token_file,
            retry_budget: Duration::from_secs(30),
            retry_pause: Duration::from_millis(500),
            poll_interval: Duration::from_millis(800),
            list_budget: Duration::from_secs(3),
            reply_timeout: SHIM_REPLY_TIMEOUT,
        }
    }

    fn from_env() -> ShimConfig {
        let path = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from);
        ShimConfig::new(
            path(SOCKET_ENV).or_else(|| path(OLD_SOCKET_ENV)),
            path(TOKEN_FILE_ENV).or_else(|| path(OLD_TOKEN_FILE_ENV)),
        )
    }
}

fn initial_poll_interval(max_interval: Duration) -> Duration {
    if max_interval.is_zero() {
        return Duration::ZERO;
    }
    (max_interval / 8)
        .clamp(Duration::from_millis(10), Duration::from_millis(100))
        .min(max_interval)
}

struct CancelFlag {
    cancelled: Mutex<bool>,
    changed: Condvar,
}

impl CancelFlag {
    fn new() -> Arc<CancelFlag> {
        Arc::new(CancelFlag {
            cancelled: Mutex::new(false),
            changed: Condvar::new(),
        })
    }

    fn cancel(&self) {
        let mut flag = lock(&self.cancelled);
        if !*flag {
            *flag = true;
            self.changed.notify_all();
        }
    }

    fn is_cancelled(&self) -> bool {
        *lock(&self.cancelled)
    }

    fn wait_timeout(&self, duration: Duration) -> bool {
        let deadline = Instant::now() + duration;
        let mut flag = lock(&self.cancelled);
        while !*flag {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return true;
            }
            let (guard, timeout) = self
                .changed
                .wait_timeout(flag, left)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            flag = guard;
            if timeout.timed_out() {
                return !*flag;
            }
        }
        false
    }
}

struct SocketClient {
    socket: PathBuf,
    token_file: PathBuf,
    token: Option<String>,
    conn: Option<(BufReader<UnixStream>, UnixStream)>,
}

impl SocketClient {
    fn from_config(config: &ShimConfig) -> Result<SocketClient, CallError> {
        let (Some(socket), Some(token_file)) = (&config.socket, &config.token_file) else {
            return Err(CallError::new("unconfigured", "this session was not set up to delegate", false));
        };
        Ok(SocketClient {
            socket: socket.clone(),
            token_file: token_file.clone(),
            token: None,
            conn: None,
        })
    }

    fn load_token(&mut self) -> Result<&str, CallError> {
        if self.token.is_none() {
            let raw = std::fs::read_to_string(&self.token_file)
                .map_err(|_| CallError::unavailable("the delegation token is not available"))?;
            self.token = Some(raw.trim().to_string());
        }
        Ok(self.token.as_deref().unwrap_or_default())
    }

    fn call(
        &mut self,
        request_id: &str,
        tool: &str,
        args: &Value,
        reply_timeout: Duration,
    ) -> Result<Value, CallError> {
        let token = self.load_token()?.to_string();
        let mut line =
            json!({"token": token, "requestId": request_id, "tool": tool, "args": args}).to_string();
        line.push('\n');
        if line.len() > REQUEST_LIMIT {
            return Err(CallError::new("too_large", "the request is too large", false));
        }
        let read_timeout = reply_timeout.max(Duration::from_millis(10));
        let mut attempt = 0;
        let reply = loop {
            let reused = self.conn.is_some();
            if self.conn.is_none() {
                let stream = UnixStream::connect(&self.socket)
                    .map_err(|_| CallError::unavailable("Themis is not running"))?;
                let reader = stream
                    .try_clone()
                    .map_err(|_| CallError::unavailable("Themis is not running"))?;
                self.conn = Some((BufReader::new(reader), stream));
            }
            let (reader, writer) = self.conn.as_mut().unwrap();
            let _ = reader.get_ref().set_read_timeout(Some(read_timeout));
            let _ = writer.set_write_timeout(Some(READ_TIMEOUT));
            if writer.write_all(line.as_bytes()).is_err() {
                self.conn = None;
                if reused && attempt == 0 {
                    attempt += 1;
                    continue;
                }
                return Err(CallError::unavailable("Themis closed the connection"));
            }
            let mut reply = Vec::new();
            let read = reader
                .by_ref()
                .take(RESPONSE_LIMIT as u64 + 1)
                .read_until(b'\n', &mut reply);
            match read {
                Ok(0) => {
                    self.conn = None;
                    if reused && attempt == 0 {
                        attempt += 1;
                        continue;
                    }
                    return Err(CallError::unavailable("Themis closed the connection"));
                }
                Ok(_) => break reply,
                Err(_) => {
                    self.conn = None;
                    if reused && reply.is_empty() && attempt == 0 {
                        attempt += 1;
                        continue;
                    }
                    return Err(CallError::unavailable("Themis did not answer"));
                }
            }
        };
        if reply.len() > RESPONSE_LIMIT {
            self.conn = None;
            return Err(CallError::new("too_large", "the response is too large", false));
        }
        if reply.last() != Some(&b'\n') {
            self.conn = None;
            return Err(CallError::unavailable("Themis closed the connection"));
        }
        let reply: Value = serde_json::from_slice(&reply).map_err(|_| {
            self.conn = None;
            CallError::new("invalid_response", "Themis sent an unreadable answer", false)
        })?;
        if let Some(error) = reply.get("error") {
            let code = error.get("code").and_then(Value::as_str).unwrap_or("internal");
            if code == "unauthorized" {
                self.token = None;
                self.conn = None;
            }
            return Err(CallError::new(
                code,
                error.get("message").and_then(Value::as_str).unwrap_or("unknown error"),
                error.get("retryable").and_then(Value::as_bool).unwrap_or(false),
            ));
        }
        reply
            .get("result")
            .cloned()
            .ok_or_else(|| CallError::new("invalid_response", "Themis sent no result", false))
    }
}

struct CallError {
    code: String,
    message: String,
    retryable: bool,
}

impl CallError {
    fn new(code: &str, message: impl Into<String>, retryable: bool) -> CallError {
        CallError {
            code: code.to_string(),
            message: message.into(),
            retryable,
        }
    }

    fn unavailable(message: impl Into<String>) -> CallError {
        CallError::new("unavailable", message, true)
    }
}

fn socket_call(
    client: &mut Option<SocketClient>,
    config: &ShimConfig,
    request_id: &str,
    tool: &str,
    args: &Value,
    reply_timeout: Duration,
) -> Result<Value, CallError> {
    if client.is_none() {
        *client = Some(SocketClient::from_config(config)?);
    }
    client
        .as_mut()
        .unwrap()
        .call(request_id, tool, args, reply_timeout)
}

fn call_with_retry(
    client: &mut Option<SocketClient>,
    config: &ShimConfig,
    cancelled: &CancelFlag,
    request_id: &str,
    tool: &str,
    args: &Value,
    budget: Duration,
) -> Option<Result<Value, CallError>> {
    let deadline = Instant::now() + budget;
    loop {
        if cancelled.is_cancelled() {
            return None;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        let reply_timeout = config.reply_timeout.min(left.max(config.list_budget));
        match socket_call(client, config, request_id, tool, args, reply_timeout) {
            Err(error) if error.retryable && Instant::now() < deadline => {
                if !cancelled.wait_timeout(config.retry_pause.min(left)) {
                    return None;
                }
            }
            outcome => return Some(outcome),
        }
    }
}

fn tool_text(text: String, is_error: bool) -> Value {
    json!({"content": [{"type": "text", "text": text}], "isError": is_error})
}

fn tool_failure(error: CallError) -> Value {
    tool_text(format!("{}: {}", error.code, error.message), true)
}

fn tool_list(agents: Option<Vec<Value>>) -> Value {
    let mut available: Vec<&str> = Vec::new();
    let mut unavailable = Vec::new();
    for agent in agents.iter().flatten() {
        let Some(id) = agent.get("id").and_then(Value::as_str) else {
            continue;
        };
        if agent.get("available").and_then(Value::as_bool) == Some(true) {
            available.push(id);
        } else {
            let reason = agent.get("reason").and_then(Value::as_str).unwrap_or("not available");
            unavailable.push(format!("{id}: {reason}"));
        }
    }
    let mut description = String::from("Which coding agent does the work.");
    if !unavailable.is_empty() {
        description.push_str(&format!(" Not available now - {}.", unavailable.join("; ")));
    }
    if available.is_empty() {
        available = ALL_AGENTS.to_vec();
    }
    json!({"tools": [
        {
            "name": "delegate",
            "description": "Hand a task to another coding agent. Returns an id at once; collect the answer with wait. At most 3 delegations run at a time, and a worker cannot delegate again.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "agent": {"type": "string", "enum": available, "description": description},
                    "task": {"type": "string", "description": "Complete, self-contained instructions. The worker has not seen this conversation."},
                    "access": {"type": "string", "enum": ["read", "write"], "description": "read: the worker reads your working folder and may not edit it. write: the worker edits a new git worktree."},
                    "title": {"type": "string", "description": "Short name shown in Themis."},
                    "model": {"type": "string", "description": "Model name the chosen agent accepts. Omit for its default."},
                    "effort": {"type": "string", "enum": ["low", "medium", "high", "xhigh", "max", "ultra"], "description": "Reasoning effort for the worker. claude and antigravity take low to max, codex also takes ultra, omp takes none. Omit it unless the user or the task calls for a particular effort: the worker then runs at the user's default. antigravity may round it to what the model offers."},
                    "base": {"type": "string", "description": "Id of one of your finished delegations. read runs in its worktree; write starts a new worktree from its result snapshot."}
                },
                "required": ["agent", "task", "access"],
                "additionalProperties": false
            }
        },
        {
            "name": "wait",
            "description": "Wait until a delegation newly finishes or newly needs the user, or until the timeout. Finished results can be read again by id.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ids": {"type": "array", "items": {"type": "string"}, "maxItems": 12, "description": "Omit to wait on everything unfinished or not yet reported."},
                    "timeoutSec": {"type": "integer", "minimum": 0, "maximum": WAIT_MAX_SECONDS, "default": WAIT_DEFAULT_SECONDS}
                },
                "additionalProperties": false
            }
        },
        {
            "name": "cancel",
            "description": "Stop a delegation. Its session and worktree are kept.",
            "inputSchema": {
                "type": "object",
                "properties": {"id": {"type": "string"}},
                "required": ["id"],
                "additionalProperties": false
            }
        }
    ]})
}

struct Call {
    config: ShimConfig,
    cancelled: Arc<CancelFlag>,
    request_id: String,
    client: Option<SocketClient>,
}

impl Call {
    fn list(&mut self) -> Option<Value> {
        let agents = call_with_retry(
            &mut self.client,
            &self.config,
            &self.cancelled,
            &self.request_id,
            "agents",
            &json!({}),
            self.config.list_budget,
        )?;
        Some(tool_list(
            agents.ok().and_then(|value| value.get("agents").and_then(Value::as_array).cloned()),
        ))
    }

    fn forward(&mut self, tool: &str, args: &Value) -> Option<(Value, Delivery)> {
        let outcome = call_with_retry(
            &mut self.client,
            &self.config,
            &self.cancelled,
            &self.request_id,
            tool,
            args,
            self.config.retry_budget,
        )?;
        let mut delivery = Delivery::default();
        let result = match outcome {
            Ok(mut value) => {
                let settled = matches!(
                    value.get("state").and_then(Value::as_str),
                    Some("completed" | "failed" | "cancelled" | "unknown")
                );
                if matches!(tool, "cancel" | "delegate") && settled {
                    delivery.note(&mut value);
                } else if let Some(object) = value.as_object_mut() {
                    object.remove("seq");
                }
                tool_text(value.to_string(), false)
            }
            Err(error) => tool_failure(error),
        };
        Some((result, delivery))
    }

    fn acknowledge(&mut self, delivery: Delivery, delivered: bool) {
        let seen = if delivered { delivery.seen } else { serde_json::Map::new() };
        let mut args = json!({ "seen": seen });
        if delivery.waited {
            args["waitId"] = json!(self.request_id);
        } else if args["seen"].as_object().is_some_and(serde_json::Map::is_empty) {
            return;
        }
        let never_cancelled = CancelFlag::new();
        let _ = call_with_retry(
            &mut self.client,
            &self.config,
            &never_cancelled,
            &format!("{}-ack", self.request_id),
            "ack",
            &args,
            self.config.retry_budget,
        );
    }

    fn wait(&mut self, args: &Value) -> Option<(Value, Delivery)> {
        let seconds = args
            .get("timeoutSec")
            .and_then(Value::as_f64)
            .map(|value| value.clamp(0.0, WAIT_MAX_SECONDS as f64) as u64)
            .unwrap_or(WAIT_DEFAULT_SECONDS);
        let mut query = json!({"waitId": self.request_id});
        if let Some(ids) = args.get("ids").filter(|ids| !ids.is_null()) {
            query["ids"] = ids.clone();
        }
        let deadline = Instant::now() + Duration::from_secs(seconds);
        let initial_poll = initial_poll_interval(self.config.poll_interval);
        let max_hold_ms = if self.config.poll_interval >= Duration::from_millis(50) {
            self.config
                .reply_timeout
                .saturating_sub(Duration::from_secs(5))
                .as_millis()
                .min(15_000) as u64
        } else {
            0
        };
        let mut poll_delay = initial_poll;
        let mut last_fingerprint: Option<Vec<(String, String, i64)>> = None;
        let mut latest: Option<Value> = None;
        let mut failed: Option<CallError> = None;
        let mut round = 0u32;
        loop {
            if self.cancelled.is_cancelled() {
                return None;
            }
            round += 1;
            let left = deadline.saturating_duration_since(Instant::now());
            let hold_ms = if max_hold_ms > 0 && !left.is_zero() {
                (left.as_millis() as u64).min(max_hold_ms)
            } else {
                0
            };
            let mut round_query = query.clone();
            if hold_ms > 0 {
                round_query["holdMs"] = json!(hold_ms);
            }
            let reply_timeout = if hold_ms > 0 {
                (Duration::from_millis(hold_ms) + Duration::from_secs(5)).min(self.config.reply_timeout)
            } else {
                self.config.reply_timeout.min(left.max(self.config.list_budget))
            };
            let request_id = format!("{}-{round}", self.request_id);
            let asked = Instant::now();
            let sleep_for = match socket_call(
                &mut self.client,
                &self.config,
                &request_id,
                "status",
                &round_query,
                reply_timeout,
            ) {
                Ok(status) => {
                    let ready = status.get("ready").and_then(Value::as_bool) == Some(true);
                    let fingerprint = status_fingerprint(status.get("results"));
                    let changed = last_fingerprint.as_ref() != Some(&fingerprint);
                    last_fingerprint = Some(fingerprint);
                    latest = Some(status);
                    if ready {
                        break;
                    }
                    if hold_ms > 0 && asked.elapsed() >= Duration::from_millis(hold_ms / 2) {
                        Duration::ZERO
                    } else if changed {
                        poll_delay = initial_poll
                            .saturating_mul(2)
                            .min(self.config.poll_interval);
                        initial_poll
                    } else {
                        let current = poll_delay;
                        poll_delay = poll_delay
                            .saturating_mul(2)
                            .min(self.config.poll_interval);
                        current
                    }
                }
                Err(error) if error.retryable => {
                    failed = Some(error);
                    let current = poll_delay;
                    poll_delay = poll_delay
                        .saturating_mul(2)
                        .min(self.config.poll_interval);
                    current
                }
                Err(error) => return Some((tool_failure(error), Delivery::waiting())),
            };
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            if !self.cancelled.wait_timeout(sleep_for.min(left)) {
                return None;
            }
        }
        let Some(status) = latest else {
            let error = failed.unwrap_or_else(|| CallError::unavailable("Themis did not answer"));
            return Some((tool_failure(error), Delivery::waiting()));
        };
        let ready = status.get("ready").and_then(Value::as_bool) == Some(true);
        let mut results = status.get("results").cloned().unwrap_or_else(|| json!([]));
        let mut delivery = Delivery::waiting();
        for result in results.as_array_mut().into_iter().flatten() {
            delivery.note(result);
        }
        let result = tool_text(json!({"results": results, "timedOut": !ready}).to_string(), false);
        Some((result, delivery))
    }
}

#[derive(Default)]
struct Delivery {
    seen: serde_json::Map<String, Value>,
    waited: bool,
}

fn status_fingerprint(results: Option<&Value>) -> Vec<(String, String, i64)> {
    results
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|item| {
                    let id = item
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let state = item
                        .get("state")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let seq = item.get("seq").and_then(Value::as_i64).unwrap_or(-1);
                    (id, state, seq)
                })
                .collect()
        })
        .unwrap_or_default()
}

impl Delivery {
    fn waiting() -> Delivery {
        Delivery {
            waited: true,
            ..Delivery::default()
        }
    }

    fn note(&mut self, result: &mut Value) {
        let Some(object) = result.as_object_mut() else {
            return;
        };
        let seq = object.remove("seq");
        if let (Some(id), Some(seq)) = (object.get("id").and_then(Value::as_str), seq) {
            self.seen.insert(id.to_string(), seq);
        }
    }
}

fn send<W: Write>(output: &Mutex<W>, message: Value, cancelled: Option<&CancelFlag>) -> bool {
    let mut output = lock(output);
    if cancelled.is_some_and(CancelFlag::is_cancelled) {
        return false;
    }
    writeln!(output, "{message}").and_then(|_| output.flush()).is_ok()
}

fn rpc_error(id: &Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

fn rpc_result(id: &Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

fn read_message<R: BufRead>(input: &mut R) -> Option<Option<Vec<u8>>> {
    let mut line = Vec::new();
    let read = input.by_ref().take(MCP_LINE_LIMIT as u64 + 1).read_until(b'\n', &mut line).ok()?;
    if read == 0 {
        return None;
    }
    if line.len() <= MCP_LINE_LIMIT {
        return Some(Some(line));
    }
    while line.last() != Some(&b'\n') {
        line.clear();
        if input.by_ref().take(64 * 1024).read_until(b'\n', &mut line).ok()? == 0 {
            break;
        }
    }
    Some(None)
}

fn initialize_result(params: &Value) -> Value {
    let requested = params.get("protocolVersion").and_then(Value::as_str).unwrap_or_default();
    let version = PROTOCOL_VERSIONS
        .iter()
        .find(|version| **version == requested)
        .copied()
        .unwrap_or(PROTOCOL_VERSIONS[0]);
    json!({
        "protocolVersion": version,
        "capabilities": {"tools": {}},
        "serverInfo": {"name": "themis", "version": env!("CARGO_PKG_VERSION")},
        "instructions": INSTRUCTIONS,
    })
}

fn serve_mcp<R: BufRead, W: Write + Send + 'static>(mut input: R, output: W, config: ShimConfig) {
    let output = Arc::new(Mutex::new(output));
    let active: Arc<Mutex<HashMap<String, Arc<CancelFlag>>>> = Arc::new(Mutex::new(HashMap::new()));
    let nonce = random_hex(8).unwrap_or_else(|_| std::process::id().to_string());
    while let Some(line) = read_message(&mut input) {
        let Some(line) = line else {
            send(&output, rpc_error(&Value::Null, -32600, "message is too large"), None);
            continue;
        };
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let Ok(message) = serde_json::from_slice::<Value>(&line) else {
            send(&output, rpc_error(&Value::Null, -32700, "parse error"), None);
            continue;
        };
        if !message.is_object() {
            send(&output, rpc_error(&Value::Null, -32600, "invalid request"), None);
            continue;
        }
        let Some(method) = message.get("method").and_then(Value::as_str) else {
            continue;
        };
        let params = message.get("params").cloned().unwrap_or_else(|| json!({}));
        let Some(id) = message.get("id").cloned() else {
            if method == "notifications/cancelled" {
                if let Some(target) = params.get("requestId") {
                    if let Some(flag) = lock(&active).get(&target.to_string()) {
                        flag.cancel();
                    }
                }
            }
            continue;
        };
        let tool = params.get("name").and_then(Value::as_str).unwrap_or_default().to_string();
        match method {
            "initialize" => {
                send(&output, rpc_result(&id, initialize_result(&params)), None);
            }
            "ping" => {
                send(&output, rpc_result(&id, json!({})), None);
            }
            "tools/call" if !matches!(tool.as_str(), "delegate" | "wait" | "cancel") => {
                send(&output, rpc_error(&id, -32602, "unknown tool"), None);
            }
            "tools/list" | "tools/call" => {
                let key = id.to_string();
                let cancelled = CancelFlag::new();
                let mut call = Call {
                    config: config.clone(),
                    cancelled: cancelled.clone(),
                    request_id: format!("{nonce}-{}", &digest(&key)[..16]),
                    client: None,
                };
                lock(&active).insert(key.clone(), cancelled.clone());
                let output = output.clone();
                let active = active.clone();
                let listing = method == "tools/list";
                thread::spawn(move || {
                    let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                    let outcome = if listing {
                        call.list().map(|result| (result, Delivery::default()))
                    } else if tool == "wait" {
                        call.wait(&args)
                    } else {
                        call.forward(&tool, &args)
                    };
                    match outcome {
                        Some((result, delivery)) => {
                            let delivered = send(&output, rpc_result(&id, result), Some(&cancelled));
                            call.acknowledge(delivery, delivered);
                        }
                        None if tool == "wait" => call.acknowledge(Delivery::waiting(), false),
                        None => {}
                    }
                    lock(&active).remove(&key);
                });
            }
            _ => {
                send(&output, rpc_error(&id, -32601, "method not found"), None);
            }
        }
    }
    for flag in lock(&active).values() {
        flag.cancel();
    }
}

pub fn run_mcp_if_requested() -> bool {
    if std::env::args().nth(1).as_deref() != Some(SHIM_FLAG) {
        return false;
    }
    serve_mcp(std::io::stdin().lock(), std::io::stdout(), ShimConfig::from_env());
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Scratch {
            let path = std::env::temp_dir().join(format!("pd-{}", random_hex(4).unwrap()));
            std::fs::create_dir_all(&path).unwrap();
            Scratch(path)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn quick_config(socket: PathBuf, token_file: PathBuf) -> ShimConfig {
        ShimConfig {
            retry_budget: Duration::from_millis(600),
            retry_pause: Duration::from_millis(20),
            poll_interval: Duration::from_millis(20),
            list_budget: Duration::from_millis(200),
            reply_timeout: Duration::from_secs(2),
            ..ShimConfig::new(Some(socket), Some(token_file))
        }
    }

    type Requests = Arc<Mutex<Vec<Value>>>;

    fn fake_server(socket: &Path, handler: impl Fn(&Value, usize) -> Value + Send + 'static) -> Requests {
        let listener = UnixListener::bind(socket).unwrap();
        let requests: Requests = Arc::new(Mutex::new(Vec::new()));
        let recorded = requests.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut line = String::new();
                if BufReader::new(&stream).read_line(&mut line).is_err() {
                    continue;
                }
                let request: Value = serde_json::from_str(&line).unwrap();
                let index = lock(&recorded).iter().filter(|seen| seen["tool"] == request["tool"]).count();
                lock(&recorded).push(request.clone());
                let _ = writeln!(stream, "{}", handler(&request, index));
            }
        });
        requests
    }

    fn count(requests: &Requests, tool: &str) -> usize {
        lock(requests).iter().filter(|request| request["tool"] == tool).count()
    }

    fn first_of(requests: &Requests, tool: &str) -> Value {
        let started = Instant::now();
        loop {
            if let Some(found) = lock(requests).iter().find(|request| request["tool"] == tool) {
                return found.clone();
            }
            assert!(started.elapsed() < Duration::from_secs(5), "no {tool} request");
            thread::sleep(Duration::from_millis(10));
        }
    }

    struct Client {
        input: UnixStream,
        output: BufReader<UnixStream>,
    }

    impl Client {
        fn start(config: ShimConfig) -> Client {
            let (input, server_input) = UnixStream::pair().unwrap();
            let (server_output, output) = UnixStream::pair().unwrap();
            thread::spawn(move || serve_mcp(BufReader::new(server_input), server_output, config));
            output.set_read_timeout(Some(Duration::from_secs(8))).unwrap();
            Client {
                input,
                output: BufReader::new(output),
            }
        }

        fn line(&mut self, text: &str) {
            writeln!(self.input, "{text}").unwrap();
        }

        fn send(&mut self, message: Value) {
            self.line(&message.to_string());
        }

        fn receive(&mut self) -> Value {
            let mut line = String::new();
            self.output.read_line(&mut line).expect("a response");
            serde_json::from_str(&line).expect("JSON-RPC line")
        }

        fn request(&mut self, id: u64, method: &str, params: Value) -> Value {
            self.send(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}));
            let response = self.receive();
            assert_eq!(response["id"], json!(id));
            response
        }

        fn call(&mut self, id: u64, name: &str, arguments: Value) -> (bool, String) {
            let response = self.request(id, "tools/call", json!({"name": name, "arguments": arguments}));
            let result = &response["result"];
            (
                result["isError"].as_bool().unwrap(),
                result["content"][0]["text"].as_str().unwrap().to_string(),
            )
        }

        fn silent_for(&mut self, duration: Duration) -> bool {
            self.output.get_ref().set_read_timeout(Some(duration)).unwrap();
            let mut line = String::new();
            let quiet = self.output.read_line(&mut line).is_err();
            self.output.get_ref().set_read_timeout(Some(Duration::from_secs(8))).unwrap();
            quiet
        }
    }

    fn fixture(scratch: &Scratch) -> (PathBuf, PathBuf) {
        let token_file = scratch.0.join("token");
        std::fs::write(&token_file, "secret\n").unwrap();
        (scratch.0.join("s.sock"), token_file)
    }

    #[test]
    fn mcp_negotiates_versions_and_answers_framing_errors() {
        let scratch = Scratch::new();
        let (socket, token_file) = fixture(&scratch);
        let mut client = Client::start(quick_config(socket, token_file));

        client.send(json!({"jsonrpc": "2.0", "id": "server-discover-probe-1", "method": "server/discover", "params": {}}));
        let discover = client.receive();
        assert_eq!(discover["id"], "server-discover-probe-1");
        assert_eq!(discover["error"]["code"], -32601);

        for (id, asked, answered) in [
            (1, "2025-06-18", "2025-06-18"),
            (2, "2025-11-25", "2025-11-25"),
            (3, "2026-07-28", "2025-11-25"),
        ] {
            let response = client.request(id, "initialize", json!({"protocolVersion": asked}));
            assert_eq!(response["result"]["protocolVersion"], answered);
            assert_eq!(response["result"]["capabilities"], json!({"tools": {}}));
            assert!(response["result"]["instructions"].as_str().unwrap().contains("wait"));
        }
        client.send(json!({"jsonrpc": "2.0", "method": "notifications/initialized"}));
        client.send(json!({"jsonrpc": "2.0", "id": 9, "result": {}}));
        assert_eq!(client.request(4, "ping", json!({}))["result"], json!({}));
        assert_eq!(client.request(5, "resources/list", json!({}))["error"]["code"], -32601);
        assert_eq!(client.request(6, "tools/call", json!({"name": "other"}))["error"]["code"], -32602);
        client.line("{not json");
        assert_eq!(client.receive()["error"]["code"], -32700);
        client.line("[]");
        assert_eq!(client.receive()["error"]["code"], -32600);
        client.line(&"x".repeat(MCP_LINE_LIMIT + 10));
        assert_eq!(client.receive()["error"]["code"], -32600);
        assert_eq!(client.request(7, "ping", json!({}))["result"], json!({}));
    }

    #[test]
    fn mcp_lists_available_agents_and_every_agent_without_themis() {
        let scratch = Scratch::new();
        let (socket, token_file) = fixture(&scratch);
        let mut offline = Client::start(quick_config(socket.clone(), token_file.clone()));
        let tools = offline.request(1, "tools/list", json!({}));
        let names: Vec<&str> = tools["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, ["delegate", "wait", "cancel"]);
        assert_eq!(
            tools["result"]["tools"][0]["inputSchema"]["properties"]["agent"]["enum"],
            json!(ALL_AGENTS)
        );
        let schema = &tools["result"]["tools"][0]["inputSchema"];
        assert_eq!(
            schema["properties"]["effort"]["enum"],
            json!(["low", "medium", "high", "xhigh", "max", "ultra"])
        );
        assert_eq!(schema["required"], json!(["agent", "task", "access"]));

        fake_server(&socket, |_, _| {
            json!({"result": {"agents": [
                {"id": "claude", "available": true},
                {"id": "codex", "available": false, "reason": "not installed"},
            ]}})
        });
        let mut online = Client::start(quick_config(socket, token_file));
        let tools = online.request(1, "tools/list", json!({}));
        let agent = &tools["result"]["tools"][0]["inputSchema"]["properties"]["agent"];
        assert_eq!(agent["enum"], json!(["claude"]));
        assert!(agent["description"].as_str().unwrap().contains("codex: not installed"));
    }

    #[test]
    fn mcp_retries_one_request_id_until_themis_appears() {
        let scratch = Scratch::new();
        let (socket, token_file) = fixture(&scratch);
        let mut client = Client::start(quick_config(socket.clone(), token_file));
        let late = socket.clone();
        let server = thread::spawn(move || {
            thread::sleep(Duration::from_millis(150));
            fake_server(&late, |_, index| {
                if index < 2 {
                    failure("unavailable", "starting", true)
                } else {
                    json!({"result": {"id": "dlg-1", "state": "starting"}})
                }
            })
        });
        let (is_error, text) = client.call(1, "delegate", json!({"agent": "claude", "task": "t", "access": "read", "effort": "xhigh"}));
        assert!(!is_error, "{text}");
        assert!(text.contains("dlg-1"));
        let requests = server.join().unwrap();
        let requests = lock(&requests);
        assert_eq!(requests.len(), 3);
        assert!(requests.iter().all(|request| request["requestId"] == requests[0]["requestId"]));
        assert_eq!(requests[0]["token"], "secret");
        assert_eq!(requests[0]["args"]["task"], "t");
        assert_eq!(requests[0]["args"]["effort"], "xhigh");
    }

    #[test]
    fn mcp_gives_up_when_themis_is_not_running() {
        let scratch = Scratch::new();
        let (socket, token_file) = fixture(&scratch);
        let mut client = Client::start(quick_config(socket, token_file));
        let started = Instant::now();
        let (is_error, text) = client.call(1, "delegate", json!({}));
        assert!(is_error);
        assert!(text.starts_with("unavailable:"), "{text}");
        assert!(started.elapsed() >= Duration::from_millis(500));
        let started = Instant::now();
        let (is_error, text) = client.call(2, "wait", json!({"timeoutSec": 1}));
        assert!(is_error);
        assert!(text.starts_with("unavailable:"), "{text}");
        assert!(started.elapsed() >= Duration::from_secs(1));
    }

    #[test]
    fn mcp_does_not_retry_a_refusal() {
        let scratch = Scratch::new();
        let (socket, token_file) = fixture(&scratch);
        let requests = fake_server(&socket, |_, _| failure("plan_mode", "no writes", false));
        let mut client = Client::start(quick_config(socket, token_file));
        assert_eq!(client.call(1, "delegate", json!({})), (true, "plan_mode: no writes".to_string()));
        assert_eq!(client.call(2, "wait", json!({})), (true, "plan_mode: no writes".to_string()));
        assert_eq!((count(&requests, "delegate"), count(&requests, "status")), (1, 1));
    }

    #[test]
    fn mcp_wait_returns_the_current_state_on_timeout() {
        let scratch = Scratch::new();
        let (socket, token_file) = fixture(&scratch);
        let requests = fake_server(&socket, |_, _| {
            json!({"result": {"ready": false, "results": [{"id": "dlg-1", "state": "running", "seq": 0}]}})
        });
        let mut client = Client::start(quick_config(socket, token_file));
        let (is_error, text) = client.call(1, "wait", json!({"timeoutSec": 1, "ids": ["dlg-1"]}));
        assert!(!is_error);
        let answer: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(answer, json!({"results": [{"id": "dlg-1", "state": "running"}], "timedOut": true}));
        assert!(count(&requests, "status") > 5);
        let ack = first_of(&requests, "ack");
        let status = first_of(&requests, "status");
        assert_eq!(status["args"]["ids"], json!(["dlg-1"]));
        assert_eq!(ack["args"], json!({"seen": {"dlg-1": 0}, "waitId": status["args"]["waitId"]}));
    }

    #[test]
    fn a_wait_asks_again_at_once_after_a_held_answer() {
        let scratch = Scratch::new();
        let (socket, token_file) = fixture(&scratch);
        let answered = Arc::new(Mutex::new(Vec::<(Instant, Instant)>::new()));
        let seen = answered.clone();
        fake_server(&socket, move |request, index| {
            let asked = Instant::now();
            if request["tool"] == "status" && index == 0 {
                thread::sleep(Duration::from_millis(request["args"]["holdMs"].as_u64().unwrap()));
            }
            lock(&seen).push((asked, Instant::now()));
            json!({"result": {"ready": index > 0, "results": [{"id": "dlg-1", "state": "running", "seq": 0}]}})
        });
        let mut call = Call {
            config: ShimConfig { poll_interval: Duration::from_millis(800), ..quick_config(socket, token_file) },
            cancelled: CancelFlag::new(),
            request_id: "r".into(),
            client: None,
        };
        call.config.reply_timeout = Duration::from_secs(20);
        let mut calls = lock(&answered).len();
        assert_eq!(calls, 0);
        let waiting = thread::spawn(move || call.wait(&json!({"ids": ["dlg-1"], "timeoutSec": 16})));
        let (value, _) = waiting.join().unwrap().unwrap();
        assert!(value["content"][0]["text"].as_str().unwrap().contains("\"timedOut\":false"));
        calls = lock(&answered).len();
        assert_eq!(calls, 2);
        let times = lock(&answered);
        assert!(times[1].0.duration_since(times[0].1) < Duration::from_millis(60));
    }

    #[test]
    fn mcp_cancelled_wait_stops_polling_and_stays_silent() {
        let scratch = Scratch::new();
        let (socket, token_file) = fixture(&scratch);
        let requests = fake_server(&socket, |_, _| json!({"result": {"ready": false, "results": []}}));
        let mut client = Client::start(quick_config(socket, token_file));
        client.send(json!({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "wait", "arguments": {"timeoutSec": 300}}}));
        let started = Instant::now();
        while count(&requests, "status") < 2 {
            assert!(started.elapsed() < Duration::from_secs(5));
            thread::sleep(Duration::from_millis(10));
        }
        client.send(json!({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 5}}));
        assert!(client.silent_for(Duration::from_millis(300)));
        let polled = count(&requests, "status");
        thread::sleep(Duration::from_millis(200));
        assert_eq!(count(&requests, "status"), polled);
        let released = first_of(&requests, "ack");
        assert_eq!(released["args"]["seen"], json!({}));
        assert_eq!(released["args"]["waitId"], first_of(&requests, "status")["args"]["waitId"]);
        assert_eq!(client.request(6, "ping", json!({}))["result"], json!({}));
    }

    #[test]
    fn mcp_stops_polling_when_stdin_closes() {
        let scratch = Scratch::new();
        let (socket, token_file) = fixture(&scratch);
        let requests = fake_server(&socket, |_, _| json!({"result": {"ready": false, "results": []}}));
        let mut client = Client::start(quick_config(socket, token_file));
        client.send(json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "wait", "arguments": {}}}));
        let started = Instant::now();
        while count(&requests, "status") < 1 {
            assert!(started.elapsed() < Duration::from_secs(5));
            thread::sleep(Duration::from_millis(10));
        }
        client.input.shutdown(Shutdown::Write).unwrap();
        thread::sleep(Duration::from_millis(200));
        let polled = count(&requests, "status");
        thread::sleep(Duration::from_millis(200));
        assert_eq!(count(&requests, "status"), polled);
    }

    fn scratch_server(scratch: &Scratch, reply_timeout: Duration) -> (Arc<Server>, mpsc::Receiver<Value>) {
        let (sender, receiver) = mpsc::channel();
        let sender = Mutex::new(sender);
        let server = Server::start(
            scratch.0.join("d"),
            &scratch.0,
            reply_timeout,
            Arc::new(move |payload| lock(&sender).send(payload).is_ok()),
        )
        .unwrap();
        (server, receiver)
    }

    fn answer_all(server: Arc<Server>, requests: mpsc::Receiver<Value>, reply: fn(&Value) -> Value) {
        thread::spawn(move || {
            for request in requests {
                let channel = request["channel"].as_u64().unwrap();
                server.reply(channel, reply(&request)).unwrap();
            }
        });
    }

    fn exchange(socket: &Path, line: &[u8]) -> Value {
        let mut stream = UnixStream::connect(socket).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(8))).unwrap();
        let _ = stream.write_all(line);
        let mut reply = String::new();
        BufReader::new(&stream).read_line(&mut reply).unwrap();
        serde_json::from_str(&reply).unwrap()
    }

    fn request_line(token: &str, filler: usize) -> Vec<u8> {
        let mut line = json!({"token": token, "requestId": "r", "tool": "agents", "args": {"filler": "x".repeat(filler)}}).to_string();
        line.push('\n');
        line.into_bytes()
    }

    fn token_of(server: &Server, session: &str) -> String {
        let path = lock(&server.tokens).issue(session).unwrap();
        std::fs::read_to_string(path).unwrap().trim().to_string()
    }

    fn mode(path: &Path) -> u32 {
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn tokens_are_private_checked_revocable_and_survive_a_restart() {
        let scratch = Scratch::new();
        let (server, requests) = scratch_server(&scratch, Duration::from_secs(2));
        answer_all(server.clone(), requests, |request| json!({"result": request["sessionId"]}));
        let path = lock(&server.tokens).issue("terminal-boss").unwrap();
        let token = token_of(&server, "terminal-boss");
        assert_eq!(lock(&server.tokens).issue("terminal-boss").unwrap(), path);
        assert_eq!(token_of(&server, "terminal-boss"), token);
        let other = token_of(&server, "terminal-other");
        assert_ne!(other, token);
        assert!(lock(&server.tokens).issue("../escape/x").is_err());

        let directory = scratch.0.join("d");
        assert_eq!(mode(&directory), 0o700);
        assert_eq!(mode(&server.socket), 0o600);
        assert_eq!(mode(&path), 0o600);
        assert_eq!(mode(&directory.join("tokens.json")), 0o600);
        let stored = std::fs::read_to_string(directory.join("tokens.json")).unwrap();
        assert!(!stored.contains(&token));
        assert!(stored.contains(&digest(&token)));

        assert_eq!(exchange(&server.socket, &request_line(&token, 0))["result"], "terminal-boss");
        for wrong in [digest("nope"), digest(&token), String::new()] {
            assert_eq!(exchange(&server.socket, &request_line(&wrong, 0))["error"]["code"], "unauthorized");
        }

        let (restarted, requests) = scratch_server(&scratch, Duration::from_secs(2));
        answer_all(restarted.clone(), requests, |request| json!({"result": request["sessionId"]}));
        assert_eq!(exchange(&restarted.socket, &request_line(&token, 0))["result"], "terminal-boss");
        lock(&restarted.tokens).revoke("terminal-boss").unwrap();
        assert_eq!(exchange(&restarted.socket, &request_line(&token, 0))["error"]["code"], "unauthorized");
        assert!(!path.exists());
        assert_eq!(exchange(&restarted.socket, &request_line(&other, 0))["result"], "terminal-other");
        let (again, _requests) = scratch_server(&scratch, Duration::from_secs(2));
        assert_eq!(lock(&again.tokens).session_of(&token), None);
    }

    #[test]
    fn a_silent_or_absent_webview_is_retryable_unavailable() {
        let scratch = Scratch::new();
        let (server, requests) = scratch_server(&scratch, Duration::from_millis(100));
        let token = token_of(&server, "boss");
        let response = exchange(&server.socket, &request_line(&token, 0));
        assert_eq!(response["error"]["code"], "unavailable");
        assert_eq!(response["error"]["retryable"], true);
        let request = requests.recv().unwrap();
        server.reply(request["channel"].as_u64().unwrap(), json!({"result": 1})).unwrap();
        assert!(server.reply(1, json!({"nothing": 1})).is_err());
        drop(requests);
        let started = Instant::now();
        assert_eq!(exchange(&server.socket, &request_line(&token, 0))["error"]["code"], "unavailable");
        assert!(started.elapsed() < Duration::from_millis(100));
        assert!(lock(&server.pending).is_empty());
    }

    #[test]
    fn request_size_is_accepted_up_to_the_limit_only() {
        let scratch = Scratch::new();
        let (server, requests) = scratch_server(&scratch, Duration::from_secs(5));
        answer_all(server.clone(), requests, |_| json!({"result": "ok"}));
        let token = token_of(&server, "boss");
        let base = request_line(&token, 0).len();
        for filler in [REQUEST_LIMIT - base - 1, REQUEST_LIMIT - base] {
            let line = request_line(&token, filler);
            assert!(line.len() <= REQUEST_LIMIT);
            assert_eq!(exchange(&server.socket, &line)["result"], "ok");
        }
        let line = request_line(&token, REQUEST_LIMIT - base + 1);
        assert_eq!(line.len(), REQUEST_LIMIT + 1);
        assert_eq!(exchange(&server.socket, &line)["error"]["code"], "too_large");
    }

    #[test]
    fn response_size_is_sent_up_to_the_limit_only() {
        let scratch = Scratch::new();
        let (server, requests) = scratch_server(&scratch, Duration::from_secs(5));
        let token = token_of(&server, "boss");
        let replier = server.clone();
        thread::spawn(move || {
            let overhead = json!({"result": ""}).to_string().len() + 1;
            for (request, extra) in requests.into_iter().zip([-1i64, 0, 1]) {
                let size = (RESPONSE_LIMIT as i64 - overhead as i64 + extra) as usize;
                let channel = request["channel"].as_u64().unwrap();
                replier.reply(channel, json!({"result": "x".repeat(size)})).unwrap();
            }
        });
        for _ in 0..2 {
            assert!(exchange(&server.socket, &request_line(&token, 0))["result"].is_string());
        }
        assert_eq!(exchange(&server.socket, &request_line(&token, 0))["error"]["code"], "too_large");
    }

    #[test]
    fn the_socket_moves_to_a_short_path_when_the_data_path_is_long() {
        let short = Path::new("/tmp/a");
        assert_eq!(pick_socket(short, Path::new("/tmp")).unwrap(), short.join("d.sock"));
        let at_limit = PathBuf::from(format!("/{}", "a".repeat(SOCKET_PATH_LIMIT - "/d.sock".len() - 1)));
        assert_eq!(pick_socket(&at_limit, Path::new("/tmp")).unwrap().as_os_str().len(), SOCKET_PATH_LIMIT);
        let above = PathBuf::from(format!("{}a", at_limit.display()));
        assert!(pick_socket(&above, Path::new("/tmp")).unwrap().starts_with("/tmp"));
        assert!(pick_socket(&above, &above).is_err());
    }

    #[test]
    fn delegate_mcp_runs_a_delegation_from_initialize_to_the_finished_answer() {
        let scratch = Scratch::new();
        let (server, requests) = scratch_server(&scratch, Duration::from_secs(2));
        let token_file = lock(&server.tokens).issue("boss").unwrap();
        let seen: Requests = Arc::new(Mutex::new(Vec::new()));
        let recorded = seen.clone();
        let replier = server.clone();
        thread::spawn(move || {
            let mut polls = 0;
            for request in requests {
                lock(&recorded).push(request.clone());
                let result = match request["tool"].as_str().unwrap() {
                    "agents" => json!({"agents": [{"id": "codex", "available": true}]}),
                    "delegate" => json!({"id": "dlg-1", "agent": "codex", "access": "read", "state": "starting"}),
                    "status" => {
                        polls += 1;
                        if polls < 3 {
                            json!({"ready": false, "results": [{"id": "dlg-1", "state": "running", "seq": 0}]})
                        } else {
                            json!({"ready": true, "results": [{"id": "dlg-1", "state": "completed", "answer": "KIWI", "seq": 1}]})
                        }
                    }
                    _ => json!({}),
                };
                let channel = request["channel"].as_u64().unwrap();
                replier.reply(channel, json!({"result": result})).unwrap();
            }
        });
        let mut client = Client::start(quick_config(server.socket.clone(), token_file));
        let init = client.request(0, "initialize", json!({"protocolVersion": "2025-06-18"}));
        assert_eq!(init["result"]["serverInfo"]["name"], "themis");
        client.send(json!({"jsonrpc": "2.0", "method": "notifications/initialized"}));
        let tools = client.request(1, "tools/list", json!({}));
        assert_eq!(
            tools["result"]["tools"][0]["inputSchema"]["properties"]["agent"]["enum"],
            json!(["codex"])
        );
        let (is_error, text) = client.call(2, "delegate", json!({"agent": "codex", "task": "secret word?", "access": "read"}));
        assert!(!is_error, "{text}");
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap()["id"], "dlg-1");
        let (is_error, text) = client.call(3, "wait", json!({"ids": ["dlg-1"]}));
        assert!(!is_error, "{text}");
        let answer: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            answer,
            json!({"results": [{"id": "dlg-1", "state": "completed", "answer": "KIWI"}], "timedOut": false})
        );
        let ack = first_of(&seen, "ack");
        let seen = lock(&seen);
        assert!(seen.iter().all(|request| request["sessionId"] == "boss"));
        let tools: Vec<&str> = seen.iter().map(|request| request["tool"].as_str().unwrap()).collect();
        assert_eq!(tools, ["agents", "delegate", "status", "status", "status", "ack"]);
        assert_eq!(ack["args"]["seen"], json!({"dlg-1": 1}));
    }

    #[test]
    fn a_result_that_cannot_be_written_to_the_client_is_not_acknowledged_as_seen() {
        let scratch = Scratch::new();
        let (socket, token_file) = fixture(&scratch);
        let requests = fake_server(&socket, |_, _| {
            json!({"result": {"ready": true, "results": [{"id": "dlg-1", "state": "completed", "seq": 1}]}})
        });
        let (mut input, server_input) = UnixStream::pair().unwrap();
        let (server_output, output) = UnixStream::pair().unwrap();
        drop(output);
        let config = quick_config(socket, token_file);
        thread::spawn(move || serve_mcp(BufReader::new(server_input), server_output, config));
        writeln!(input, "{}", json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "wait", "arguments": {}}})).unwrap();
        assert_eq!(first_of(&requests, "ack")["args"]["seen"], json!({}));
    }

    fn git_in(folder: &Path, args: &[&str]) -> String {
        let output = std::process::Command::new("git").arg("-C").arg(folder).args(args).output().unwrap();
        assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8(output.stdout).unwrap()
    }

    #[test]
    fn only_a_delegation_worktree_is_set_aside_and_only_its_trash_is_emptied() {
        let scratch = Scratch::new();
        let home = scratch.0.join("repo.gajae-worktrees");
        let worktree = |home: &Path, name: &str| {
            let folder = home.join(name);
            std::fs::create_dir_all(folder.join("deep/er")).unwrap();
            std::fs::write(folder.join("deep/er/file.txt"), "x").unwrap();
            std::fs::write(folder.join(".git"), "gitdir: /repo/.git/worktrees/x\n").unwrap();
            folder
        };
        let outside = scratch.0.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("mine.txt"), "mine").unwrap();
        let done = worktree(&home, "delegate-dlg-1");
        std::os::unix::fs::symlink(&outside, done.join("link")).unwrap();
        std::fs::set_permissions(done.join("deep/er"), std::fs::Permissions::from_mode(0o555)).unwrap();
        std::fs::set_permissions(&outside, std::fs::Permissions::from_mode(0o755)).unwrap();
        let session = worktree(&home, "terminal-1");
        let elsewhere = worktree(&scratch.0.join("projects"), "delegate-dlg-2");
        let plain = worktree(&home, "delegate-dlg-3");
        std::fs::remove_file(plain.join(".git")).unwrap();
        std::fs::create_dir(plain.join(".git")).unwrap();
        let linked = home.join("delegate-dlg-4");
        std::os::unix::fs::symlink(&outside, &linked).unwrap();
        for refused in [&session, &elsewhere, &plain, &linked, &home, &home.join("delegate-dlg-9"), &home.join("delegate-dlg-3/.."), Path::new("delegate-dlg-1")] {
            assert!(set_worktree_aside(refused).is_err(), "{}", refused.display());
        }
        let aside = set_worktree_aside(&done).unwrap();
        assert!(!done.exists());
        assert_eq!(aside.parent(), Some(home.as_path()));
        assert!(aside.join("deep/er/file.txt").exists());
        let users = home.join(".themis-trash-notes");
        std::fs::create_dir(&users).unwrap();
        let left = home.join(".peacock-trash-delegate-dlg-8-00ff");
        std::fs::create_dir(&left).unwrap();
        assert_eq!(worktree_home(&scratch.0.join("repo")), Some(home.clone()));
        assert_eq!(worktree_home(Path::new("repo")), None);
        empty_worktree_trash(&home);
        assert!(!aside.exists() && !left.exists());
        assert!(users.exists() && session.exists() && plain.exists() && linked.exists());
        assert_eq!(std::fs::read_to_string(outside.join("mine.txt")).unwrap(), "mine");
        assert_eq!(std::fs::metadata(&outside).unwrap().permissions().mode() & 0o777, 0o755);
    }

    #[tokio::test]
    async fn a_snapshot_keeps_the_working_state_without_touching_index_branch_or_hooks() {
        let scratch = Scratch::new();
        let repo = scratch.0.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git_in(&repo, &["init", "-q", "-b", "main"]);
        git_in(&repo, &["config", "user.email", "t@example.com"]);
        git_in(&repo, &["config", "user.name", "t"]);
        git_in(&repo, &["config", "commit.gpgsign", "false"]);
        std::fs::write(repo.join(".gitignore"), "secret.env\n").unwrap();
        std::fs::write(repo.join("kept.txt"), "one\n").unwrap();
        std::fs::write(repo.join("gone.txt"), "bye\n").unwrap();
        git_in(&repo, &["add", "-A"]);
        git_in(&repo, &["commit", "-qm", "init"]);
        let worktree = scratch.0.join("work");
        git_in(&repo, &["worktree", "add", "-q", "-b", "themis/delegate-dlg-1", worktree.to_str().unwrap()]);
        let base = git_in(&worktree, &["rev-parse", "HEAD"]).trim().to_string();

        let hooks = repo.join(".git").join("hooks");
        let marker = scratch.0.join("hook-ran");
        for name in ["pre-commit", "commit-msg", "reference-transaction"] {
            let hook = hooks.join(name);
            std::fs::write(&hook, format!("#!/bin/sh\necho {name} >> '{}'\n", marker.display())).unwrap();
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        git_in(&repo, &["config", "commit.gpgsign", "true"]);
        git_in(&repo, &["config", "gpg.program", "/usr/bin/false"]);

        std::fs::write(worktree.join("kept.txt"), "staged\n").unwrap();
        git_in(&worktree, &["add", "kept.txt"]);
        std::fs::write(worktree.join("kept.txt"), "unstaged\n").unwrap();
        std::fs::remove_file(worktree.join("gone.txt")).unwrap();
        std::fs::write(worktree.join("new.txt"), "new\n").unwrap();
        std::fs::write(worktree.join("secret.env"), "TOKEN=1\n").unwrap();
        let index = PathBuf::from(git_in(&worktree, &["rev-parse", "--path-format=absolute", "--git-path", "index"]).trim());
        let status = git_in(&worktree, &["status", "--porcelain"]);
        let index_before = std::fs::read(&index).unwrap();
        let _ = std::fs::remove_file(&marker);

        let commit = snapshot_commit(&worktree, "dlg-1").await.unwrap();

        assert!(!marker.exists(), "a hook ran: {}", std::fs::read_to_string(&marker).unwrap_or_default());
        assert_eq!(std::fs::read(&index).unwrap(), index_before);
        assert_eq!(git_in(&worktree, &["status", "--porcelain"]), status);
        assert_eq!(git_in(&worktree, &["rev-parse", "HEAD"]).trim(), base);
        assert_eq!(std::fs::read_to_string(worktree.join("kept.txt")).unwrap(), "unstaged\n");
        assert_eq!(git_in(&repo, &["rev-parse", "refs/themis/delegations/dlg-1"]).trim(), commit);
        assert_eq!(
            git_in(&repo, &["diff", "--name-status", &format!("{base}..{commit}")]),
            "D\tgone.txt\nM\tkept.txt\nA\tnew.txt\n"
        );
        assert_eq!(git_in(&repo, &["show", &format!("{commit}:kept.txt")]), "unstaged\n");
        let raw = git_in(&repo, &["cat-file", "commit", &commit]);
        assert!(!raw.contains("gpgsig"));
        assert!(raw.contains(&format!("parent {base}")));

        git_in(&repo, &["update-ref", "refs/peacock/delegations/dlg-1", &commit]);
        let _ = std::fs::remove_file(&marker);
        drop_snapshot(&repo, "dlg-1").await.unwrap();
        assert!(git_in(&repo, &["for-each-ref", "refs/peacock"]).is_empty());
        assert!(git_in(&repo, &["for-each-ref", "refs/themis"]).is_empty());
        drop_snapshot(&repo, "dlg-1").await.unwrap();
        assert!(!marker.exists());
    }

    #[tokio::test]
    async fn a_snapshot_reports_why_it_cannot_be_taken() {
        let scratch = Scratch::new();
        assert_eq!(snapshot_commit(&scratch.0, "dlg-1").await.unwrap_err(), "not-git");
        for id in ["../x", "dlg-", "dlg-a/b", "x-1"] {
            assert_eq!(snapshot_commit(&scratch.0, id).await.unwrap_err(), "invalid delegation id");
            assert!(drop_snapshot(&scratch.0, id).await.is_err());
        }
        assert!(delegation_id(&format!("dlg-{}", "a".repeat(64))));
        assert!(!delegation_id(&format!("dlg-{}", "a".repeat(65))));
    }

    #[test]
    fn only_delegation_answer_files_can_be_discarded() {
        let scratch = Scratch::new();
        let answer = scratch.0.join("delegation-answer-dlg-1.md");
        let other = scratch.0.join("delegations.json");
        std::fs::write(&answer, "a").unwrap();
        std::fs::write(&other, "{}").unwrap();
        for name in ["delegations.json", "delegation-answer-../x.md", "delegation-answer-dlg-1.txt", "/etc/hosts"] {
            assert!(discard_answer(&scratch.0, name).is_err(), "{name}");
        }
        discard_answer(&scratch.0, "delegation-answer-dlg-1.md").unwrap();
        discard_answer(&scratch.0, "delegation-answer-dlg-1.md").unwrap();
        assert!(!answer.exists());
        assert!(other.exists());
    }

    #[test]
    fn a_delegate_answer_that_already_settled_is_acknowledged() {
        let scratch = Scratch::new();
        let (socket, token_file) = fixture(&scratch);
        let requests = fake_server(&socket, |request, _| match request["tool"].as_str() {
            Some("delegate") => json!({"result": {"id": "dlg-1", "state": request["args"]["task"], "seq": 1}}),
            _ => json!({"result": {}}),
        });
        let mut client = Client::start(quick_config(socket, token_file));
        let (_, text) = client.call(1, "delegate", json!({"task": "starting"}));
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), json!({"id": "dlg-1", "state": "starting"}));
        let (_, text) = client.call(2, "delegate", json!({"task": "failed"}));
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), json!({"id": "dlg-1", "state": "failed"}));
        assert_eq!(first_of(&requests, "ack")["args"], json!({"seen": {"dlg-1": 1}}));
        assert_eq!(count(&requests, "ack"), 1);
    }

    #[test]
    fn a_lost_acknowledgement_is_sent_again_so_the_result_does_not_come_twice() {
        let scratch = Scratch::new();
        let (socket, token_file) = fixture(&scratch);
        let requests = fake_server(&socket, |request, index| match request["tool"].as_str() {
            Some("delegate") => json!({"result": {"id": "dlg-1", "state": "completed", "seq": 2}}),
            Some("ack") if index == 0 => json!({"error": {"code": "unavailable", "message": "busy", "retryable": true}}),
            _ => json!({"result": {}}),
        });
        let mut client = Client::start(quick_config(socket, token_file));
        client.call(1, "delegate", json!({"task": "x"}));
        let started = Instant::now();
        while count(&requests, "ack") < 2 && started.elapsed() < Duration::from_secs(3) {
            thread::sleep(Duration::from_millis(10));
        }
        let acks: Vec<Value> = lock(&requests).iter().filter(|request| request["tool"] == "ack").cloned().collect();
        assert_eq!(acks.len(), 2, "{acks:?}");
        assert_eq!(acks[0], acks[1]);
    }

    #[test]
    fn a_cancel_answer_is_acknowledged_only_once_the_delegation_settled() {
        let scratch = Scratch::new();
        let (socket, token_file) = fixture(&scratch);
        let requests = fake_server(&socket, |request, _| match request["tool"].as_str() {
            Some("cancel") => json!({"result": {"id": "dlg-1", "state": request["args"]["id"], "seq": 3}}),
            _ => json!({"result": {}}),
        });
        let mut client = Client::start(quick_config(socket, token_file));
        let (_, text) = client.call(1, "cancel", json!({"id": "cancelling"}));
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), json!({"id": "dlg-1", "state": "cancelling"}));
        let (_, text) = client.call(2, "cancel", json!({"id": "completed"}));
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), json!({"id": "dlg-1", "state": "completed"}));
        assert_eq!(first_of(&requests, "ack")["args"], json!({"seen": {"dlg-1": 3}}));
        assert_eq!(count(&requests, "ack"), 1);
    }

    #[test]
    fn reads_only_the_tool_permission_from_the_antigravity_settings() {
        let scratch = Scratch::new();
        let path = scratch.0.join("settings.json");
        assert_eq!(antigravity_tool_permission(&path), Ok(None));
        std::fs::write(&path, r#"{"toolPermission":"always-proceed","apiKey":"secret"}"#).unwrap();
        assert_eq!(antigravity_tool_permission(&path), Ok(Some("always-proceed".to_string())));
        std::fs::write(&path, r#"{"theme":"dark"}"#).unwrap();
        assert_eq!(antigravity_tool_permission(&path), Ok(None));
        std::fs::write(&path, "{").unwrap();
        assert!(antigravity_tool_permission(&path).is_err());
    }

    #[test]
    fn server_reuses_a_persistent_socket_connection_across_requests() {
        let scratch = Scratch::new();
        let (server, requests) = scratch_server(&scratch, Duration::from_secs(2));
        answer_all(server.clone(), requests, |request| {
            json!({"result": request["requestId"]})
        });
        let token = token_of(&server, "boss");
        let mut stream = UnixStream::connect(&server.socket).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        for round in 1..=5 {
            let mut line = json!({
                "token": token,
                "requestId": format!("req-{round}"),
                "tool": "agents",
                "args": {}
            })
            .to_string();
            line.push('\n');
            stream.write_all(line.as_bytes()).unwrap();
            let mut reply = String::new();
            reader.read_line(&mut reply).unwrap();
            let parsed: Value = serde_json::from_str(&reply).unwrap();
            assert_eq!(parsed["result"], format!("req-{round}"));
        }
    }

    #[test]
    fn cancel_flag_wakes_immediately_and_default_poll_uses_adaptive_backoff() {
        let defaults = ShimConfig::new(None, None);
        assert_eq!(defaults.poll_interval, Duration::from_millis(800));
        assert_eq!(
            initial_poll_interval(defaults.poll_interval),
            Duration::from_millis(100)
        );
        assert_eq!(
            initial_poll_interval(Duration::from_millis(20)),
            Duration::from_millis(10)
        );

        let flag = CancelFlag::new();
        let waiter = flag.clone();
        let handle = thread::spawn(move || {
            let started = Instant::now();
            let completed = waiter.wait_timeout(Duration::from_secs(5));
            (completed, started.elapsed())
        });
        thread::sleep(Duration::from_millis(20));
        flag.cancel();
        let (completed, elapsed) = handle.join().unwrap();
        assert!(!completed);
        assert!(elapsed < Duration::from_millis(250));
    }
}
