#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod acp;
mod agent_core;
mod automation;
mod host_exec;
mod legacy;
mod lifecycle;
mod native_ops;
mod notify;
mod protocol;
mod browser;
mod browser_cdp;
mod codex_hooks;
mod confirm_dialog;
mod delegate;
mod terminal;
mod mesh;
mod onboarding;
mod quick;
mod read_only;
mod remote;
mod renamed;
mod resources;
mod transcript_engine;
mod updates;

use protocol::{build_abort, build_extension_ui_response, build_prompt, error_json, FrameDecoder};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, RunEvent};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{oneshot, watch, Mutex as AsyncMutex, Notify};

const STDERR_TAIL_LIMIT: usize = 4000;
const READY_TIMEOUT: Duration = Duration::from_secs(30);
const STOP_GRACE: Duration = Duration::from_secs(3);
const STATE_TIMEOUT: Duration = Duration::from_secs(5);
const READER_DRAIN_GRACE: Duration = Duration::from_millis(300);
const SHUTDOWN_WAIT_GRACE: Duration = Duration::from_secs(4);
const FRAME_BATCH_LIMIT: usize = 64;
const FRAME_COALESCE_WINDOW: Duration = Duration::from_millis(16);

#[derive(Serialize)]
struct NativeSession {
    id: String,
    cwd: String,
    model: String,
}

#[derive(Serialize, Clone)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum NativeEvent {
    Frame {
        #[serde(rename = "sessionId")]
        session_id: String,
        frame: Value,
    },
    Frames {
        #[serde(rename = "sessionId")]
        session_id: String,
        frames: Vec<Value>,
    },
    Stderr {
        #[serde(rename = "sessionId")]
        session_id: String,
        text: String,
    },
    Exited {
        #[serde(rename = "sessionId")]
        session_id: String,
        code: Option<i32>,
    },
}

fn is_coalesceable_frame(frame: &Value) -> bool {
    matches!(
        frame.get("type").and_then(Value::as_str),
        Some("message_update" | "tool_execution_update" | "thinking_update")
    )
}

fn frame_batch_event(session_id: &str, mut frames: Vec<Value>) -> Option<NativeEvent> {
    match frames.len() {
        0 => None,
        1 => Some(NativeEvent::Frame {
            session_id: session_id.to_string(),
            frame: frames.pop().unwrap(),
        }),
        _ => Some(NativeEvent::Frames {
            session_id: session_id.to_string(),
            frames,
        }),
    }
}

fn flush_frame_batch(app: &AppHandle, session_id: &str, pending: &mut Vec<Value>) {
    if pending.is_empty() {
        return;
    }
    let batch = std::mem::take(pending);
    if let Some(event) = frame_batch_event(session_id, batch) {
        let _ = app.emit_to("main", "native:event", event);
    }
}

struct ExitInfo {
    code: Option<i32>,
}

#[derive(Default)]
struct Handshake {
    ready: StdMutex<Option<oneshot::Sender<()>>>,
    responses: StdMutex<HashMap<String, oneshot::Sender<Value>>>,
}

impl Handshake {
    fn dispatch(&self, frame: &Value) {
        let frame_type = frame.get("type").and_then(Value::as_str);
        if frame_type == Some("ready") {
            if let Some(sender) = self.ready.lock().ok().and_then(|mut slot| slot.take()) {
                let _ = sender.send(());
            }
        }
        if frame_type == Some("response") {
            if let Some(id) = frame.get("id").and_then(Value::as_str) {
                let waiter = self
                    .responses
                    .lock()
                    .ok()
                    .and_then(|mut map| map.remove(id));
                if let Some(sender) = waiter {
                    let _ = sender.send(frame.clone());
                }
            }
        }
    }
}

struct Session {
    pid: Option<u32>,
    writer: Arc<AsyncMutex<Option<ChildStdin>>>,
    stderr_tail: StdMutex<String>,
    exit: StdMutex<Option<ExitInfo>>,
    kill_tx: watch::Sender<bool>,
    exit_notify: Notify,
    handshake: Arc<Handshake>,
}

impl Session {
    fn tail(&self) -> String {
        self.stderr_tail
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    fn exited_code(&self) -> Option<Option<i32>> {
        self.exit
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|info| info.code))
    }

    fn append_stderr(&self, text: &str) {
        let Ok(mut tail) = self.stderr_tail.lock() else {
            return;
        };
        tail.push_str(text);
        if tail.len() > STDERR_TAIL_LIMIT {
            let mut cut = tail.len() - STDERR_TAIL_LIMIT;
            while cut < tail.len() && !tail.is_char_boundary(cut) {
                cut += 1;
            }
            tail.drain(..cut);
        }
    }

    fn error(&self, code: &'static str, message: impl Into<String>) -> String {
        error_json(code, message, &self.tail())
    }
}

async fn wait_for_exit(session: &Session) {
    loop {
        let notified = session.exit_notify.notified();
        tokio::pin!(notified);
        let _ = notified.as_mut().enable();
        if session.exited_code().is_some() {
            return;
        }
        notified.await;
    }
}

async fn drain_reader(mut handle: tokio::task::JoinHandle<()>) {
    if tokio::time::timeout(READER_DRAIN_GRACE, &mut handle)
        .await
        .is_err()
    {
        handle.abort();
    }
}

struct AppState {
    sessions: StdMutex<HashMap<String, Arc<Session>>>,
    next_session: AtomicU64,
    next_request: AtomicU64,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            sessions: StdMutex::new(HashMap::new()),
            next_session: AtomicU64::new(0),
            next_request: AtomicU64::new(0),
        }
    }
}

impl AppState {
    fn next_session_id(&self) -> String {
        let number = self.next_session.fetch_add(1, Ordering::SeqCst) + 1;
        let mut bytes = [0u8; 8];
        if getrandom::getrandom(&mut bytes).is_err() {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|elapsed| elapsed.as_nanos())
                .unwrap_or_default();
            bytes = (nanos as u64).to_le_bytes();
        }
        let suffix: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        format!("n{suffix}{number}")
    }

    fn next_request_id(&self) -> String {
        let number = self.next_request.fetch_add(1, Ordering::SeqCst) + 1;
        format!("g{number}")
    }

    fn get_session(&self, id: &str) -> Option<Arc<Session>> {
        self.sessions
            .lock()
            .ok()
            .and_then(|map| map.get(id).cloned())
    }

    fn session_pids(&self) -> Vec<(String, u32)> {
        self.sessions
            .lock()
            .map(|map| {
                map.iter()
                    .filter(|(_, session)| session.exited_code().is_none())
                    .filter_map(|(id, session)| session.pid.map(|pid| (id.clone(), pid)))
                    .collect()
            })
            .unwrap_or_default()
    }

    fn remove_session(&self, id: &str) -> Option<Arc<Session>> {
        self.sessions.lock().ok().and_then(|mut map| map.remove(id))
    }

    fn shutdown_and_wait(&self, grace: Duration) {
        let sessions: Vec<Arc<Session>> = match self.sessions.lock() {
            Ok(mut map) => map.drain().map(|(_, session)| session).collect(),
            Err(_) => return,
        };
        if sessions.is_empty() {
            return;
        }
        for session in &sessions {
            let _ = session.kill_tx.send(true);
        }
        let deadline = Instant::now() + grace;
        while Instant::now() < deadline {
            if sessions
                .iter()
                .all(|session| session.exited_code().is_some())
            {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for AppState {
    fn drop(&mut self) {
        if let Ok(map) = self.sessions.get_mut() {
            for (_, session) in map.drain() {
                let _ = session.kill_tx.send(true);
            }
        }
    }
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    match std::fs::metadata(path) {
        Ok(metadata) => metadata.is_file() && metadata.permissions().mode() & 0o111 != 0,
        Err(_) => false,
    }
}

#[cfg(not(unix))]
fn is_executable_file(path: &Path) -> bool {
    std::fs::metadata(path)
        .map(|metadata| metadata.is_file())
        .unwrap_or(false)
}

fn executable_name() -> &'static str {
    if cfg!(windows) {
        "omp.exe"
    } else {
        "omp"
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
}

const LOGIN_PATH_START: &str = "__THEMIS_PATH_START__";
const LOGIN_PATH_END: &str = "__THEMIS_PATH_END__";
const LOGIN_PATH_TIMEOUT: Duration = Duration::from_secs(3);
const FALLBACK_UTF8_LOCALE: &str = "en_US.UTF-8";

static LOGIN_SHELL_PATH: LazyLock<Option<String>> = LazyLock::new(resolve_login_shell_path);

pub(crate) fn login_shell_path() -> Option<String> {
    LOGIN_SHELL_PATH.clone()
}

fn terminate_child(child: &mut std::process::Child) {
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL);
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn resolve_login_shell_path() -> Option<String> {
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|value| value.starts_with('/') && is_executable_file(Path::new(value)))
        .unwrap_or_else(|| "/bin/zsh".to_string());
    if !is_executable_file(Path::new(&shell)) {
        return None;
    }
    let script = format!(
        "printf '\\n{LOGIN_PATH_START}\\n%s\\n{LOGIN_PATH_END}\\n' \"$PATH\""
    );
    let mut command = std::process::Command::new(&shell);
    if let Some(home) = home_dir() {
        command.current_dir(home);
    }
    command
        .args(["-l", "-i", "-c", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env_clear()
        .envs(login_shell_probe_environment());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().ok()?;
    let Some(mut stdout) = child.stdout.take() else {
        terminate_child(&mut child);
        return None;
    };
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        use std::io::Read;
        let mut buffer = Vec::new();
        let _ = stdout.by_ref().take(256 * 1024).read_to_end(&mut buffer);
        let _ = sender.send(buffer);
    });
    let deadline = Instant::now() + LOGIN_PATH_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() >= deadline => {
                terminate_child(&mut child);
                break;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(_) => {
                terminate_child(&mut child);
                break;
            }
        }
    }
    let output = receiver
        .recv_timeout(Duration::from_millis(500))
        .ok()?;
    let text = String::from_utf8_lossy(&output);
    let lines: Vec<&str> = text.split(['\r', '\n']).collect();
    let start = lines.iter().position(|line| *line == LOGIN_PATH_START)?;
    let value = lines.get(start + 1)?.trim();
    if lines.get(start + 2) != Some(&LOGIN_PATH_END) || value.is_empty() {
        return None;
    }
    Some(value.to_string())
}

fn is_core_env_name(name: &str) -> bool {
    matches!(
        name,
        "HOME"
            | "USER"
            | "LOGNAME"
            | "SHELL"
            | "LANG"
            | "TZ"
            | "TMPDIR"
            | "SSH_AUTH_SOCK"
            | "__CF_USER_TEXT_ENCODING"
    ) || name
        .strip_prefix("LC_")
        .is_some_and(|suffix| suffix.chars().all(|character| character == '_' || character.is_ascii_uppercase()))
}

pub(crate) fn runtime_directories(home: Option<&Path>) -> Vec<PathBuf> {
    let mut directories = Vec::new();
    if let Some(home) = home {
        for relative in [".local/bin", ".bun/bin", ".nvm/current/bin", ".volta/bin"] {
            directories.push(home.join(relative));
        }
    }
    directories.push(PathBuf::from("/opt/homebrew/bin"));
    directories.push(PathBuf::from("/usr/local/bin"));
    directories
}

pub(crate) fn runtime_path(base: &str, home: Option<&Path>) -> String {
    let mut entries: Vec<String> = base
        .split(':')
        .filter(|entry| !entry.is_empty())
        .map(str::to_string)
        .collect();
    for directory in runtime_directories(home) {
        let directory = directory.to_string_lossy().into_owned();
        if !entries.contains(&directory) {
            entries.push(directory);
        }
    }
    entries.join(":")
}

fn login_shell_probe_environment_from(
    source: impl IntoIterator<Item = (OsString, OsString)>,
    base_path: &str,
    home: Option<&Path>,
) -> Vec<(OsString, OsString)> {
    let mut env: Vec<(OsString, OsString)> = source
        .into_iter()
        .filter(|(key, _)| key.to_str().is_some_and(is_core_env_name))
        .collect();
    env.push((
        OsString::from("PATH"),
        OsString::from(runtime_path(base_path, home)),
    ));
    env.push((OsString::from("GAJAE_PATH_PROBE"), OsString::from("1")));
    env
}

fn login_shell_probe_environment() -> Vec<(OsString, OsString)> {
    login_shell_probe_environment_from(
        std::env::vars_os(),
        &std::env::var("PATH").unwrap_or_default(),
        home_dir().as_deref(),
    )
}

fn child_environment_from(
    source: impl IntoIterator<Item = (OsString, OsString)>,
    base_path: &str,
    home: Option<&Path>,
) -> Vec<(OsString, OsString)> {
    let mut env: Vec<(OsString, OsString)> = source
        .into_iter()
        .filter(|(key, _)| {
            !key.to_str()
                .is_some_and(|name| name.eq_ignore_ascii_case("PATH"))
        })
        .collect();
    let has_locale = env.iter().any(|(key, value)| {
        matches!(key.to_str(), Some("LANG" | "LC_ALL" | "LC_CTYPE")) && !value.is_empty()
    });
    if !has_locale {
        env.push((
            OsString::from("LANG"),
            OsString::from(FALLBACK_UTF8_LOCALE),
        ));
    }
    env.push((
        OsString::from("PATH"),
        OsString::from(runtime_path(base_path, home)),
    ));
    env
}

pub(crate) fn omp_child_environment() -> Vec<(OsString, OsString)> {
    let base = login_shell_path()
        .or_else(|| std::env::var("PATH").ok())
        .unwrap_or_default();
    child_environment_from(std::env::vars_os(), &base, home_dir().as_deref())
}

fn find_in_path_list(path_var: &std::ffi::OsStr) -> Option<PathBuf> {
    for directory in std::env::split_paths(path_var) {
        let candidate = directory.join(executable_name());
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn resolve_omp_program() -> Result<PathBuf, String> {
    if let Some(raw) = std::env::var_os("OMP_PATH") {
        if !raw.is_empty() {
            let candidate = PathBuf::from(raw);
            if is_executable_file(&candidate) {
                return Ok(candidate);
            }
            return Err(error_json(
                "omp_not_found",
                format!(
                    "OMP_PATH is not an executable file: {}",
                    candidate.display()
                ),
                "",
            ));
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        if let Some(found) = find_in_path_list(&path_var) {
            return Ok(found);
        }
    }
    if let Some(login_path) = login_shell_path() {
        if let Some(found) = find_in_path_list(std::ffi::OsStr::new(&login_path)) {
            return Ok(found);
        }
    }
    if let Some(home) = home_dir() {
        for relative in [
            [".local", "bin"].as_slice(),
            [".npm-global", "bin"].as_slice(),
            [".volta", "bin"].as_slice(),
            [".bun", "bin"].as_slice(),
        ] {
            let mut candidate = home.clone();
            for segment in relative {
                candidate.push(segment);
            }
            candidate.push(executable_name());
            if is_executable_file(&candidate) {
                return Ok(candidate);
            }
        }
    }
    for directory in ["/opt/homebrew/bin", "/usr/local/bin"] {
        let candidate = PathBuf::from(directory).join(executable_name());
        if is_executable_file(&candidate) {
            return Ok(candidate);
        }
    }
    Err(error_json(
        "omp_not_found",
        "OMP executable not found. Set OMP_PATH or install omp in PATH (also checked ~/.local/bin/omp, ~/.npm-global/bin/omp, /opt/homebrew/bin/omp and /usr/local/bin/omp).",
        "",
    ))
}

pub(crate) fn native_app_data(app: &AppHandle) -> Result<PathBuf, String> {
    #[cfg(debug_assertions)]
    if std::env::var_os("THEMIS_NATIVE_SMOKE_URL").is_some() {
        let path = std::env::var_os("THEMIS_NATIVE_SMOKE_DATA")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute() && path.is_dir())
            .ok_or_else(|| "Smoke mode requires an isolated data directory".to_string())?;
        return Ok(path);
    }
    let dir = app.path().app_data_dir()
        .map_err(|error| format!("app data directory unavailable: {error}"))?;
    std::fs::create_dir_all(&dir).map_err(|error| format!("create app data directory: {error}"))?;
    Ok(dir)
}

fn resolve_cwd(input: Option<String>) -> Result<String, String> {
    if let Some(cwd) = input {
        if !cwd.trim().is_empty() {
            return Ok(cwd);
        }
    }
    if let Ok(current) = std::env::current_dir() {
        if current.is_dir() && current.parent().is_some() {
            return Ok(current.to_string_lossy().into_owned());
        }
    }
    if let Some(home) = home_dir() {
        if home.is_dir() {
            return Ok(home.to_string_lossy().into_owned());
        }
    }
    Err(error_json(
        "cwd_unavailable",
        "Could not determine a usable working directory",
        "",
    ))
}

async fn write_frame(session: &Session, frame: &Value) -> Result<(), String> {
    if let Some(code) = session.exited_code() {
        return Err(session.error(
            "session_exited",
            format!(
                "omp process has exited ({})",
                code.map(|value| value.to_string())
                    .unwrap_or_else(|| "terminated by signal".into())
            ),
        ));
    }
    let mut line = serde_json::to_string(frame)
        .map_err(|error| session.error("encode_failed", error.to_string()))?;
    line.push('\n');
    let mut guard = session.writer.lock().await;
    let stdin = guard
        .as_mut()
        .ok_or_else(|| session.error("session_closed", "omp stdin is closed"))?;
    stdin.write_all(line.as_bytes()).await.map_err(|error| {
        session.error("write_failed", format!("omp stdin write failed: {error}"))
    })?;
    stdin.flush().await.map_err(|error| {
        session.error("write_failed", format!("omp stdin flush failed: {error}"))
    })?;
    Ok(())
}

fn extract_model(frame: &Value) -> Option<String> {
    let model = frame.get("data")?.get("model")?;
    model
        .get("name")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .or_else(|| model.get("id").and_then(Value::as_str))
        .map(ToOwned::to_owned)
}

fn session_or_error(app: &AppHandle, session_id: &str) -> Result<Arc<Session>, String> {
    app.state::<AppState>()
        .get_session(session_id)
        .ok_or_else(|| {
            error_json(
                "session_not_found",
                format!("unknown session: {session_id}"),
                "",
            )
        })
}

const OMP_APPROVAL_MODES: [&str; 4] = ["always-ask", "always-ask-cached", "write", "yolo"];

fn omp_start_args(
    cwd: &str,
    resume_file: Option<&str>,
    approval_mode: Option<&str>,
    model: Option<&str>,
    no_session: bool,
) -> Vec<String> {
    let mut args = vec![
        "--mode".to_string(),
        "rpc-ui".to_string(),
        "--cwd".to_string(),
        cwd.to_string(),
    ];
    if no_session {
        args.push("--no-session".to_string());
    }
    if let Some(file) = resume_file.filter(|value| !value.trim().is_empty() && Path::new(value).exists()) {
        args.push("--resume".to_string());
        args.push(file.to_string());
    }
    let approval = approval_mode
        .filter(|value| OMP_APPROVAL_MODES.contains(value))
        .unwrap_or("always-ask");
    args.push(format!("--approval-mode={approval}"));
    if let Some(model) = model.filter(|value| {
        !value.is_empty() && !value.chars().any(|character| character.is_whitespace() || character.is_control())
    }) {
        args.push(format!("--model={model}"));
    }
    args
}

#[tauri::command]
async fn native_start(
    app: AppHandle,
    cwd: Option<String>,
    resume_file: Option<String>,
    session_id: Option<String>,
    approval_mode: Option<String>,
    model: Option<String>,
    model_preset: Option<String>,
    no_session: Option<bool>,
    executable: Option<String>,
    read_only: Option<String>,
) -> Result<NativeSession, String> {
    let program = match executable.map(|value| value.trim().to_string()).filter(|value| !value.is_empty()) {
        Some(configured) => {
            let candidate = PathBuf::from(&configured);
            if !candidate.is_absolute() || !is_executable_file(&candidate) {
                return Err(error_json(
                    "omp_not_found",
                    format!("configured OMP executable is not an executable file: {configured}"),
                    "",
                ));
            }
            candidate
        }
        None => resolve_omp_program()?,
    };
    let cwd = resolve_cwd(cwd)?;
    let mut args = omp_start_args(
        &cwd,
        resume_file.as_deref(),
        approval_mode.as_deref(),
        model.as_deref(),
        no_session.unwrap_or(false),
    );
    if let Some(preset) = model_preset.filter(|_| model.is_none()) {
        if preset.trim().is_empty() || preset.chars().any(char::is_control) {
            return Err(error_json("invalid_preset", "Invalid model preset", ""));
        }
        args.push(format!("--preset={preset}"));
    }
    let (id, request_id) = {
        let state = app.state::<AppState>();
        let id = session_id
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| state.next_session_id());
        (id, state.next_request_id())
    };
    let launch = read_only::launch(&program, &args, read_only.as_deref(), || native_app_data(&app))
        .map_err(|error| error_json("sandbox_unavailable", error, ""))?;
    let mut command = Command::new(&launch.program);
    command
        .args(&launch.args)
        .env_clear()
        .envs(omp_child_environment())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(sandbox) = &launch.sandbox {
        sandbox.prepare(command.as_std_mut());
    }
    let mut child = command
        .spawn()
        .map_err(|error| {
            error_json(
                "spawn_failed",
                format!("failed to start {}: {error}", program.display()),
                "",
            )
        })?;
    let pid = child.id();
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| error_json("spawn_failed", "omp stdin unavailable", ""))?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| error_json("spawn_failed", "omp stdout unavailable", ""))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| error_json("spawn_failed", "omp stderr unavailable", ""))?;
    let sandbox = launch.sandbox.clone();
    let (kill_tx, mut kill_rx) = watch::channel(false);
    let (ready_tx, ready_rx) = oneshot::channel();
    let handshake = Arc::new(Handshake::default());
    if let Ok(mut slot) = handshake.ready.lock() {
        *slot = Some(ready_tx);
    }
    let session = Arc::new(Session {
        pid,
        writer: Arc::new(AsyncMutex::new(Some(stdin))),
        stderr_tail: StdMutex::new(String::new()),
        exit: StdMutex::new(None),
        kill_tx,
        exit_notify: Notify::new(),
        handshake: handshake.clone(),
    });
    if let Some(previous) = app.state::<AppState>().remove_session(&id) {
        let _ = previous.kill_tx.send(true);
        let _ = tokio::time::timeout(SHUTDOWN_WAIT_GRACE, wait_for_exit(previous.as_ref())).await;
    }
    let replaced = {
        let state = app.state::<AppState>();
        let previous = if let Ok(mut map) = state.sessions.lock() {
            map.insert(id.clone(), session.clone())
        } else {
            None
        };
        previous
    };
    if let Some(previous) = replaced {
        let _ = previous.kill_tx.send(true);
        let _ = tokio::time::timeout(SHUTDOWN_WAIT_GRACE, wait_for_exit(previous.as_ref())).await;
    }
    let stdout_session = session.clone();
    let stdout_app = app.clone();
    let stdout_id = id.clone();
    let stdout_handle = tokio::spawn(async move {
        let mut decoder = FrameDecoder::new();
        let mut buffer = [0u8; 64 * 1024];
        let mut pending: Vec<Value> = Vec::new();
        let mut flush_deadline: Option<tokio::time::Instant> = None;
        loop {
            let read_result = match flush_deadline {
                Some(deadline) => {
                    tokio::select! {
                        biased;
                        res = stdout.read(&mut buffer) => Some(res),
                        _ = tokio::time::sleep_until(deadline) => None,
                    }
                }
                None => Some(stdout.read(&mut buffer).await),
            };
            match read_result {
                None => {
                    flush_frame_batch(&stdout_app, &stdout_id, &mut pending);
                    flush_deadline = None;
                }
                Some(Ok(0)) | Some(Err(_)) => {
                    flush_frame_batch(&stdout_app, &stdout_id, &mut pending);
                    break;
                }
                Some(Ok(read)) => {
                    let mut flush_now = false;
                    for frame in decoder.feed(&buffer[..read]) {
                        stdout_session.handshake.dispatch(&frame);
                        let coalesceable = is_coalesceable_frame(&frame);
                        pending.push(frame);
                        if !coalesceable || pending.len() >= FRAME_BATCH_LIMIT {
                            flush_now = true;
                        }
                    }
                    if flush_now {
                        flush_frame_batch(&stdout_app, &stdout_id, &mut pending);
                        flush_deadline = None;
                    } else if !pending.is_empty() && flush_deadline.is_none() {
                        flush_deadline = Some(tokio::time::Instant::now() + FRAME_COALESCE_WINDOW);
                    }
                }
            }
        }
    });
    let stderr_session = session.clone();
    let stderr_app = app.clone();
    let stderr_id = id.clone();
    let stderr_handle = tokio::spawn(async move {
        let mut buffer = [0u8; 4096];
        loop {
            match stderr.read(&mut buffer).await {
                Ok(0) => break,
                Ok(read) => {
                    let text = String::from_utf8_lossy(&buffer[..read]).into_owned();
                    stderr_session.append_stderr(&text);
                    let _ = stderr_app.emit_to("main",
                        "native:event",
                        NativeEvent::Stderr {
                            session_id: stderr_id.clone(),
                            text,
                        },
                    );
                }
                Err(_) => break,
            }
        }
    });
    let wait_session = session.clone();
    let wait_app = app.clone();
    let wait_id = id.clone();
    tokio::spawn(async move {
        let exited = loop {
            if sandbox.is_some() {
                let stop = async {
                    let _ = kill_rx.wait_for(|kill| *kill).await;
                    if let Ok(mut writer) = wait_session.writer.try_lock() {
                        writer.take();
                    }
                };
                break Some(read_only::wait_and_end_group(&mut child, stop, STOP_GRACE).await);
            }
            if *kill_rx.borrow() {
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
        let exit_result = match exited {
            Some(result) => Some(result),
            None => {
                #[cfg(unix)]
                if let Some(pid) = child.id().and_then(read_only::signal_target) {
                    unsafe {
                        libc::kill(pid, libc::SIGTERM);
                    }
                }
                if let Ok(mut writer) = wait_session.writer.try_lock() {
                    writer.take();
                }
                match tokio::time::timeout(STOP_GRACE, child.wait()).await {
                    Ok(result) => Some(result),
                    Err(_) => {
                        let _ = child.start_kill();
                        Some(child.wait().await)
                    }
                }
            }
        };
        let code = match &exit_result {
            Some(Ok(status)) => status.code(),
            _ => None,
        };
        drop(sandbox);
        drain_reader(stdout_handle).await;
        drain_reader(stderr_handle).await;
        let _ = wait_app.emit_to("main",
            "native:event",
            NativeEvent::Exited {
                session_id: wait_id,
                code,
            },
        );
        if let Ok(mut slot) = wait_session.exit.lock() {
            *slot = Some(ExitInfo { code });
        }
        wait_session.exit_notify.notify_waiters();
    });

    let failed_early = session.exited_code().is_some();
    let ready_ok = if failed_early {
        false
    } else {
        tokio::select! {
            _ = ready_rx => true,
            _ = tokio::time::sleep(READY_TIMEOUT) => false,
            _ = wait_for_exit(session.as_ref()) => false,
        }
    };
    if !ready_ok {
        let exited = session.exited_code();
        let _ = session.kill_tx.send(true);
        app.state::<AppState>().remove_session(&id);
        return Err(match exited {
            Some(code) => session.error(
                "omp_exited",
                format!(
                    "omp exited before it was ready ({})",
                    code.map(|value| value.to_string())
                        .unwrap_or_else(|| "terminated by signal".into())
                ),
            ),
            None => session.error(
                "omp_ready_timeout",
                format!(
                    "omp did not report ready within {}s",
                    READY_TIMEOUT.as_secs()
                ),
            ),
        });
    }

    let mut model = "default".to_string();
    if session.exited_code().is_none() {
        let (state_tx, state_rx) = oneshot::channel();
        if let Ok(mut waiters) = handshake.responses.lock() {
            waiters.insert(request_id.clone(), state_tx);
        }
        let request = json!({"type": "get_state", "id": request_id});
        if write_frame(&session, &request).await.is_ok() {
            let response = tokio::select! {
                result = state_rx => result.ok(),
                _ = tokio::time::sleep(STATE_TIMEOUT) => None,
                _ = wait_for_exit(session.as_ref()) => None,
            };
            if let Ok(mut waiters) = handshake.responses.lock() {
                waiters.remove(&request_id);
            }
            if let Some(frame) = response.and_then(|frame| extract_model(&frame)) {
                model = frame;
            }
        }
    }
    Ok(NativeSession { id, cwd, model })
}

#[tauri::command]
fn native_workspace() -> Result<String, String> {
    resolve_cwd(None)
}

#[tauri::command]
async fn native_send(
    app: AppHandle,
    session_id: String,
    message: String,
    streaming_behavior: Option<String>,
    images: Option<Vec<Value>>,
) -> Result<(), String> {
    let session = session_or_error(&app, &session_id)?;
    let id = app.state::<AppState>().next_request_id();
    let mut frame = build_prompt(&id, &message, streaming_behavior.as_deref());
    if let Some(images) = images.filter(|value| !value.is_empty()) {
        if let Some(object) = frame.as_object_mut() {
            object.insert("images".into(), Value::Array(images));
        }
    }
    write_frame(&session, &frame).await
}

#[tauri::command]
async fn native_rpc(
    app: AppHandle,
    session_id: String,
    mut frame: Value,
    timeout_ms: Option<u64>,
) -> Result<Value, String> {
    let session = session_or_error(&app, &session_id)?;
    let id = app.state::<AppState>().next_request_id();
    let object = frame
        .as_object_mut()
        .ok_or_else(|| session.error("encode_failed", "RPC frame must be a JSON object"))?;
    object.insert("id".into(), Value::String(id.clone()));
    let frame = Value::Object(std::mem::take(object));
    let (sender, receiver) = oneshot::channel();
    {
        let mut waiters = session
            .handshake
            .responses
            .lock()
            .map_err(|_| session.error("rpc_channel_closed", "RPC waiters unavailable"))?;
        waiters.insert(id.clone(), sender);
    }
    if let Err(error) = write_frame(&session, &frame).await {
        if let Ok(mut waiters) = session.handshake.responses.lock() {
            waiters.remove(&id);
        }
        return Err(error);
    }
    let timeout = timeout_ms.unwrap_or(30_000);
    let result = tokio::select! {
        response = receiver => response.map_err(|_| session.error("rpc_channel_closed", "RPC response channel closed")),
        _ = async move {
            if timeout == 0 {
                std::future::pending::<()>().await
            } else {
                tokio::time::sleep(Duration::from_millis(timeout)).await
            }
        } => Err(session.error("rpc_timeout", format!("RPC request timed out after {timeout} ms"))),
        _ = wait_for_exit(session.as_ref()) => {
            let code = session.exited_code().flatten();
            Err(session.error(
                "session_exited",
                format!(
                    "omp process has exited ({})",
                    code.map(|value| value.to_string())
                        .unwrap_or_else(|| "terminated by signal".into())
                ),
            ))
        }
    };
    if let Ok(mut waiters) = session.handshake.responses.lock() {
        waiters.remove(&id);
    }
    result
}

#[tauri::command]
async fn native_write_frame(
    app: AppHandle,
    session_id: String,
    mut frame: Value,
) -> Result<(), String> {
    let session = session_or_error(&app, &session_id)?;
    let id = app.state::<AppState>().next_request_id();
    let object = frame
        .as_object_mut()
        .ok_or_else(|| session.error("encode_failed", "RPC frame must be a JSON object"))?;
    object.insert("id".into(), Value::String(id));
    write_frame(&session, &frame).await
}

#[tauri::command]
async fn native_abort(app: AppHandle, session_id: String) -> Result<(), String> {
    let session = session_or_error(&app, &session_id)?;
    let id = app.state::<AppState>().next_request_id();
    let frame = build_abort(&id);
    write_frame(&session, &frame).await
}

#[tauri::command]
async fn native_extension_response(
    app: AppHandle,
    session_id: String,
    id: String,
    value: Option<String>,
    confirmed: Option<bool>,
    cancelled: bool,
    payload: Option<Value>,
) -> Result<(), String> {
    let session = session_or_error(&app, &session_id)?;
    let mut frame = build_extension_ui_response(&id, value.as_deref(), confirmed, cancelled);
    if let (Some(target), Some(Value::Object(extra))) = (frame.as_object_mut(), payload) {
        for (key, value) in extra {
            if key != "type" && key != "id" {
                target.insert(key, value);
            }
        }
    }
    write_frame(&session, &frame).await
}

#[tauri::command]
async fn native_stop(app: AppHandle, session_id: String) -> Result<(), String> {
    if let Some(session) = app.state::<AppState>().remove_session(&session_id) {
        let _ = session.kill_tx.send(true);
    }
    Ok(())
}

#[cfg(debug_assertions)]
fn install_smoke_driver(app: &tauri::App) {
    let Ok(report_url) = std::env::var("THEMIS_NATIVE_SMOKE_URL") else {
        return;
    };
    let Some(webview) = app.get_webview("main") else {
        return;
    };
    let mode = std::env::var("THEMIS_NATIVE_SMOKE_MODE").unwrap_or_else(|_| "chat".to_string());
    let script = include_str!("../smoke-driver.js")
        .replace(
            "__REPORT_URL__",
            &serde_json::to_string(&report_url).unwrap_or_default(),
        )
        .replace(
            "__SMOKE_MODE__",
            &serde_json::to_string(&mode).unwrap_or_default(),
        );
    let _ = webview.eval(&script);
}

#[tauri::command]
fn native_focus_main(app: AppHandle) -> Result<(), String> {
    let window = app
        .get_window("main")
        .ok_or_else(|| "main window unavailable".to_string())?;
    let _ = window.show();
    window.set_focus().map_err(|error| error.to_string())
}

fn runtime_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "ios") {
        "ios"
    } else if cfg!(target_os = "android") {
        "android"
    } else {
        "linux"
    }
}

#[tauri::command]
fn native_platform() -> String {
    runtime_platform().to_string()
}

fn is_guarded_webview(label: &str) -> bool {
    label == lifecycle::MAIN_WINDOW || label == "quick-input" || label == confirm_dialog::CONFIRM_WEBVIEW
}

fn app_navigation_allowed(raw_url: &str, dev_server: bool) -> bool {
    let Ok(url) = tauri::Url::parse(raw_url) else {
        return false;
    };
    if url.scheme() == "tauri" {
        return url.host_str() == Some("localhost");
    }
    if url.host_str() == Some("tauri.localhost") {
        return matches!(url.scheme(), "http" | "https");
    }
    if url.scheme() == "about" && url.path() == "blank" {
        return true;
    }
    if dev_server && url.scheme() == "http" {
        let host = url.host_str().unwrap_or_default();
        return (host == "127.0.0.1" || host == "localhost") && url.port() == Some(5173);
    }
    false
}

fn cleanup_background(app: &AppHandle) {
    legacy::wait_for_startup_timeout(Duration::from_secs(5));
    quick::cleanup_captures(app);
    remote::stop(app);
    let _ = tauri::async_runtime::block_on(native_ops::shutdown_onboarding_signin());
    acp::stop_all();
    app.state::<AppState>().shutdown_and_wait(SHUTDOWN_WAIT_GRACE);
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline && !acp::process_pids().is_empty() {
        std::thread::sleep(Duration::from_millis(25));
    }
    read_only::remove_all_scratch();
}

fn main() {
    if terminal::run_host_if_requested() {
        return;
    }
    if delegate::run_mcp_if_requested() {
        return;
    }
    let args: Vec<String> = std::env::args().collect();
    if let Some(position) = args.iter().position(|value| value == "--run-automation") {
        let Some(config) = args.get(position + 1) else {
            eprintln!("missing automation config path");
            std::process::exit(2);
        };
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap_or_else(|error| {
                eprintln!("failed to build runtime: {error}");
                std::process::exit(1);
            });
        if let Err(error) = runtime.block_on(automation::run_automation_config(config)) {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    let smoke = cfg!(debug_assertions) && std::env::var_os("THEMIS_NATIVE_SMOKE_URL").is_some();
    let mut builder = tauri::Builder::default();
    if !smoke {
        renamed::take_over();
        builder = builder.plugin(tauri_plugin_single_instance::init(lifecycle::on_second_instance));
    }
    let app = builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("navigation-guard")
                .on_navigation(|webview, url| {
                    if !is_guarded_webview(webview.label()) {
                        return true;
                    }
                    app_navigation_allowed(url.as_str(), cfg!(debug_assertions))
                })
                .build(),
        )
        .plugin(quick::plugin())
        .menu(lifecycle::build_menu)
        .on_menu_event(lifecycle::handle_menu_event)
        .on_window_event(lifecycle::handle_window_event)
        .on_webview_event(native_ops::record_dropped_paths)
        .on_page_load(|webview, payload| {
            if webview.label() == lifecycle::MAIN_WINDOW
                && matches!(payload.event(), tauri::webview::PageLoadEvent::Started)
            {
                lifecycle::reset_renderer_ready(webview.app_handle());
            }
        })
        .manage(lifecycle::LifecycleState::default())
        .manage(AppState::default())
        .manage(browser::BrowserState::default())
        .manage(confirm_dialog::ConfirmDialogState::default())
        .manage(browser_cdp::CdpState::default())
        .manage(quick::QuickState::default())
        .manage(remote::RemoteState::default())
        .manage(native_ops::DroppedPaths::default())
        .setup(move |app| {
            #[cfg(debug_assertions)]
            install_smoke_driver(app);
            if !native_ops::native_smoke_mode() {
                legacy::run_on_startup(app.handle());
                let handle = app.handle().clone();
                renamed::keep_old_app_closed(move |args| {
                    let target = handle.clone();
                    let _ = handle.run_on_main_thread(move || lifecycle::on_second_instance(&target, args, String::new()));
                });
            }
            notify::install(app.handle());
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    for url in event.urls() {
                        lifecycle::deliver_deep_link(&handle, url.as_str());
                    }
                });
                let mut startup_links: Vec<String> = app
                    .deep_link()
                    .get_current()
                    .ok()
                    .flatten()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|url| url.to_string())
                    .collect();
                let args: Vec<String> = std::env::args().collect();
                for url in lifecycle::deep_links_in_args(&args) {
                    if !startup_links.contains(&url) {
                        startup_links.push(url);
                    }
                }
                for url in startup_links {
                    lifecycle::deliver_deep_link(app.handle(), &url);
                }
            }
            if !smoke {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = automation::resync_all(&handle).await {
                        eprintln!("automation startup sync failed: {error}");
                    }
                });
            }
            if !native_ops::native_smoke_mode() {
                remote::start_if_enabled(app.handle());
            }
            #[cfg(unix)]
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    use tokio::signal::unix::{signal, SignalKind};
                    let Ok(mut terminate) = signal(SignalKind::terminate()) else {
                        return;
                    };
                    let Ok(mut interrupt) = signal(SignalKind::interrupt()) else {
                        return;
                    };
                    tokio::select! {
                        _ = terminate.recv() => {}
                        _ = interrupt.recv() => {}
                    }
                    let cleanup = handle.clone();
                    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
                    std::thread::spawn(move || {
                        cleanup_background(&cleanup);
                        let _ = done_tx.send(());
                    });
                    let _ = done_rx.await;
                    std::process::exit(0);
                });
            }
            Ok(())
        })
        .invoke_handler({
            let dispatch: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
            native_start,
            native_workspace,
            native_send,
            native_rpc,
            native_write_frame,
            native_abort,
            native_extension_response,
            native_stop,
            native_ops::native_store_read,
            native_ops::native_store_write,
            native_ops::native_data_dir,
            native_ops::native_reveal_data_folder,
            native_ops::native_smoke_mode,
            native_ops::native_save_attachment,
            native_ops::native_read_dropped_file,
            native_ops::native_pick_files,
            native_ops::native_save_csv,
            native_ops::native_clipboard_write,
            native_ops::native_clipboard_read,
            native_ops::native_inspect_workspace,
            native_ops::native_workspace_files,
            native_ops::native_preview_file,
            native_ops::native_git_status,
            native_ops::native_git_diff,
            native_ops::native_git_stage,
            native_ops::native_git_unstage,
            native_ops::native_git_commit,
            native_ops::native_git_push,
            native_ops::native_omp_config,
            native_ops::native_omp_version,
            native_ops::native_resolve_workspace_file,
            native_ops::native_pr_find,
            native_ops::native_pr_create,
            native_ops::native_find_executable,
            native_ops::native_program_version,
            native_ops::native_gjc_json,
            native_ops::native_gjc_stats_db_path,
            native_ops::native_sqlite_json,
            native_ops::native_session_text,
            native_ops::native_link_preview,
            native_ops::native_repo_run,
            native_ops::native_open_external,
            native_ops::native_reveal_folder,
            native_ops::native_create_dir,
            native_ops::native_model_usage_inputs,
            native_ops::native_onboarding_signin_start,
            native_ops::native_onboarding_signin_write,
            native_ops::native_onboarding_signin_cancel,
            native_ops::native_open_screen_recording_settings,
            native_ops::native_install_gjc,
            native_ops::native_workspace_file_info,
            native_ops::native_save_pasted_image,
            native_ops::native_exclude_gjc_state,
            native_ops::native_worktree_prepare,
            native_ops::native_confirm_destructive,
            confirm_dialog::native_confirm_dialog_state,
            confirm_dialog::native_confirm_dialog_answer,
            native_platform,
            acp::native_acp_available,
            acp::native_acp_start,
            acp::native_acp_write,
            acp::native_acp_stop,
            acp::native_acp_fs_read,
            acp::native_acp_fs_write,
            acp::native_acp_terminal_create,
            acp::native_acp_terminal_output,
            acp::native_acp_terminal_wait,
            acp::native_acp_terminal_kill,
            acp::native_acp_terminal_release,
            resources::native_resource_snapshot,
            agent_core::native_turn_snapshot,
            agent_core::native_discard_attachments,
            agent_core::native_claude_transcript_read,
            agent_core::native_omp_session_read,
            transcript_engine::native_omp_session_items,
            transcript_engine::native_omp_session_page,
            transcript_engine::native_claude_transcript_items,
            transcript_engine::native_terminal_transcript_sync,
            transcript_engine::native_terminal_transcript_forget,
            automation::native_automation_list,
            automation::native_automation_create,
            automation::native_automation_update,
            automation::native_automation_delete,
            automation::native_automation_runs,
            automation::native_automation_run_now,
            automation::native_automation_set_enabled,
            automation::native_automation_resync,
            lifecycle::native_app_packaged,
            lifecycle::native_desktop_ready,
            lifecycle::native_desktop_set_tray,
            lifecycle::native_desktop_set_badge,
            lifecycle::native_desktop_prevent_sleep,
            lifecycle::native_desktop_presence,
            notify::native_notify_send,
            notify::native_notify_withdraw,
            host_exec::native_gjc_run,
            host_exec::native_gjc_resolve,
            host_exec::native_locate_tool,
            host_exec::native_run_probe,
            host_exec::native_path_info,
            host_exec::native_gjc_models_file,
            legacy::native_legacy_info,
            updates::native_app_update_check,
            updates::native_app_update_install,
            updates::native_gjc_update_check,
            updates::native_gjc_update_install,
            remote::native_remote_state,
            remote::native_remote_configure,
            remote::native_remote_set_enabled,
            remote::native_remote_set_port,
            remote::native_remote_issue_pairing_code,
            remote::native_remote_clear_pairing_code,
            remote::native_remote_set_device_permission,
            remote::native_remote_revoke_device,
            remote::native_remote_forget_device,
            remote::native_remote_refresh,
            remote::native_remote_set_device_terminal,
            remote::native_remote_set_terminal_machine,
            remote::native_remote_publish_event,
            remote::native_remote_operation_result,
            remote::native_remote_session_listing,
            remote::native_remote_session_file,
            remote::native_remote_session_root,
            remote::native_remote_terminals_sync,
            remote::native_remote_terminal_output,
            remote::native_remote_terminal_exit,
            remote::push::native_remote_push_post,
            remote::native_remote_host_state,
            remote::native_remote_operation_ack,
            quick::native_quick_state,
            quick::native_quick_capture,
            quick::native_quick_submit,
            quick::native_quick_dismiss,
            quick::native_quick_shortcut_apply,
            quick::native_quick_shortcut_status,
            quick::native_quick_set_projects,
            onboarding::native_onboarding_gjc_models,
            mesh::native_mesh_host_info,
            mesh::native_mesh_ws_open,
            mesh::native_mesh_ws_send,
            mesh::native_mesh_ws_close,
            mesh::native_mesh_http_get,
            mesh::native_mesh_list_files,
            mesh::native_mesh_read_file,
            mesh::native_mesh_forward_start,
            mesh::native_mesh_forward_reply,
            mesh::native_mesh_forward_stop,
            mesh::native_mesh_exec,
            terminal::terminal_start,
            terminal::terminal_write,
            terminal::terminal_send,
            terminal::terminal_keys,
            terminal::terminal_resubmit,
            terminal::terminal_resize,
            terminal::terminal_pause,
            terminal::terminal_kill,
            terminal::terminal_label,
            terminal::terminal_kill_all,
            terminal::terminal_list,
            terminal::terminal_hooks_start,
            codex_hooks::terminal_codex_hooks,
            terminal::terminal_hook_reply,
            terminal::terminal_transcript_read,
            terminal::terminal_omp_locate,
            terminal::terminal_claude_session,
            terminal::terminal_delegation_config,
            browser::native_browser_show,
            browser::native_browser_hide,
            browser::native_browser_close,
            browser::native_browser_command,
            browser::native_browser_snapshot,
            browser::native_browser_watch_input,
            browser_cdp::native_browser_cdp_grant,
            browser_cdp::native_browser_cdp_revoke,
            browser_cdp::native_browser_cdp_write,
            browser_cdp::native_browser_cdp_command,
            delegate::delegate_start,
            delegate::delegate_issue,
            delegate::delegate_revoke,
            delegate::delegate_antigravity_tool_permission,
            delegate::delegate_reply,
            delegate::delegate_snapshot,
            delegate::delegate_snapshot_delete,
            delegate::delegate_worktree_discard,
            delegate::delegate_worktree_trash_empty,
            delegate::delegate_discard_answer,
            native_focus_main
            ];
            move |invoke: tauri::ipc::Invoke<tauri::Wry>| {
                let label = invoke.message.webview_ref().label();
                let quick_command = label == "quick-input" && matches!(invoke.message.command(),
                    "native_quick_state" | "native_quick_capture" | "native_quick_submit" | "native_quick_dismiss" | "native_open_screen_recording_settings"
                );
                let confirm_command = confirm_dialog::is_dialog_command(
                    label,
                    invoke.message.webview_ref().window_ref().label(),
                    invoke.message.command(),
                );
                if quick_command || confirm_command {
                    return dispatch(invoke);
                }
                browser::guard_ipc(invoke, dispatch)
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");
    app.run(|app_handle, event| {
        lifecycle::handle_run_event(app_handle, &event);
        if let RunEvent::Exit = event {
            cleanup_background(app_handle);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_model_name_or_id() {
        let frame = json!({
            "type": "response",
            "id": "g1",
            "success": true,
            "data": {"model": {"id": "provider/model", "name": "Friendly Name"}}
        });
        assert_eq!(extract_model(&frame).as_deref(), Some("Friendly Name"));
        let frame = json!({"data": {"model": {"id": "provider/model"}}});
        assert_eq!(extract_model(&frame).as_deref(), Some("provider/model"));
        assert_eq!(extract_model(&json!({"data": {}})), None);
    }

    #[test]
    fn request_ids_are_unique() {
        let state = AppState::default();
        assert_eq!(state.next_request_id(), "g1");
        assert_eq!(state.next_request_id(), "g2");
        let first = state.next_session_id();
        let second = state.next_session_id();
        assert!(first.starts_with('n') && first.ends_with('1') && first.len() == 18);
        assert!(second.ends_with('2'));
        assert_ne!(first, second);
        let restarted = AppState::default();
        assert_ne!(restarted.next_session_id(), first);
    }

    #[test]
    fn explicit_cwd_wins() {
        assert_eq!(resolve_cwd(Some("/tmp".into())).unwrap(), "/tmp");
        let fallback = resolve_cwd(None).unwrap();
        assert!(!fallback.is_empty());
    }

    #[test]
    fn omp_start_args_use_rpc_ui_and_launch_options() {
        assert_eq!(
            omp_start_args("/tmp/work", None, None, None, false),
            vec![
                "--mode",
                "rpc-ui",
                "--cwd",
                "/tmp/work",
                "--approval-mode=always-ask",
            ]
        );
        assert_eq!(
            omp_start_args(
                "/tmp/work",
                Some("/definitely/missing/session.jsonl"),
                Some("yolo"),
                Some("provider/model"),
                false,
            ),
            vec![
                "--mode",
                "rpc-ui",
                "--cwd",
                "/tmp/work",
                "--approval-mode=yolo",
                "--model=provider/model",
            ]
        );
        assert_eq!(
            omp_start_args("/tmp/work", Some("."), Some("invalid"), Some("has space"), false),
            vec![
                "--mode",
                "rpc-ui",
                "--cwd",
                "/tmp/work",
                "--resume",
                ".",
                "--approval-mode=always-ask",
            ]
        );
        assert_eq!(
            omp_start_args("/tmp/work", None, None, None, true),
            vec![
                "--mode",
                "rpc-ui",
                "--cwd",
                "/tmp/work",
                "--no-session",
                "--approval-mode=always-ask",
            ]
        );
    }

    #[test]
    fn runtime_path_appends_interpreter_directories_once() {
        let home = Path::new("/Users/me");
        let path = runtime_path("/usr/bin:/opt/homebrew/bin", Some(home));
        assert_eq!(
            path,
            "/usr/bin:/opt/homebrew/bin:/Users/me/.local/bin:/Users/me/.bun/bin:/Users/me/.nvm/current/bin:/Users/me/.volta/bin:/usr/local/bin"
        );
        assert_eq!(runtime_path("", None), "/opt/homebrew/bin:/usr/local/bin");
    }

    fn env_value<'a>(env: &'a [(OsString, OsString)], name: &str) -> Option<&'a str> {
        env.iter()
            .find(|(key, _)| key.to_str() == Some(name))
            .and_then(|(_, value)| value.to_str())
    }

    #[test]
    fn omp_child_environment_keeps_core_variables_only() {
        assert!(is_core_env_name("HOME"));
        assert!(is_core_env_name("LC_ALL"));
        assert!(is_core_env_name("SSH_AUTH_SOCK"));
        assert!(!is_core_env_name("LC_all"));
        assert!(!is_core_env_name("OPENAI_API_KEY"));
        assert!(!is_core_env_name("NODE_OPTIONS"));
    }

    #[test]
    fn omp_child_environment_preserves_runtime_credentials() {
        let source = vec![
            (OsString::from("HOME"), OsString::from("/Users/me")),
            (OsString::from("PATH"), OsString::from("/usr/bin")),
            (OsString::from("LC_ALL"), OsString::from("ko_KR.UTF-8")),
            (OsString::from("ANTHROPIC_API_KEY"), OsString::from("anthropic-secret")),
            (OsString::from("OPENAI_API_KEY"), OsString::from("openai-secret")),
            (OsString::from("GEMINI_API_KEY"), OsString::from("gemini-secret")),
            (OsString::from("GJC_CODING_AGENT_DIR"), OsString::from("/Users/me/.gjc")),
            (OsString::from("GH_TOKEN"), OsString::from("gh-secret")),
            (OsString::from("GITHUB_TOKEN"), OsString::from("github-secret")),
            (OsString::from("HTTP_PROXY"), OsString::from("http://127.0.0.1:8080")),
            (OsString::from("HTTPS_PROXY"), OsString::from("http://127.0.0.1:8080")),
            (OsString::from("SSL_CERT_FILE"), OsString::from("/tmp/ca.pem")),
        ];
        let env = child_environment_from(source, "/usr/bin", Some(Path::new("/Users/me")));
        for (name, value) in [
            ("HOME", "/Users/me"),
            ("LC_ALL", "ko_KR.UTF-8"),
            ("ANTHROPIC_API_KEY", "anthropic-secret"),
            ("OPENAI_API_KEY", "openai-secret"),
            ("GEMINI_API_KEY", "gemini-secret"),
            ("GJC_CODING_AGENT_DIR", "/Users/me/.gjc"),
            ("GH_TOKEN", "gh-secret"),
            ("GITHUB_TOKEN", "github-secret"),
            ("HTTP_PROXY", "http://127.0.0.1:8080"),
            ("HTTPS_PROXY", "http://127.0.0.1:8080"),
            ("SSL_CERT_FILE", "/tmp/ca.pem"),
        ] {
            assert_eq!(env_value(&env, name), Some(value), "{name}");
        }
        assert_eq!(env_value(&env, "LANG"), None);
        assert_eq!(
            env_value(&env, "PATH"),
            Some("/usr/bin:/Users/me/.local/bin:/Users/me/.bun/bin:/Users/me/.nvm/current/bin:/Users/me/.volta/bin:/opt/homebrew/bin:/usr/local/bin")
        );
        assert_eq!(
            env.iter()
                .filter(|(key, _)| key.to_str().is_some_and(|name| name.eq_ignore_ascii_case("PATH")))
                .count(),
            1
        );
    }

    #[test]
    fn omp_child_environment_adds_utf8_locale_when_missing() {
        let source = vec![
            (OsString::from("LC_ALL"), OsString::from("")),
            (OsString::from("PATH"), OsString::from("/usr/bin")),
        ];
        let env = child_environment_from(source, "/usr/bin", None);
        assert_eq!(env_value(&env, "LANG"), Some(FALLBACK_UTF8_LOCALE));
        assert_eq!(
            env_value(&env, "PATH"),
            Some("/usr/bin:/opt/homebrew/bin:/usr/local/bin")
        );
    }

    #[test]
    fn login_shell_probe_environment_is_minimal_and_marked() {
        let source = vec![
            (OsString::from("HOME"), OsString::from("/Users/me")),
            (OsString::from("LANG"), OsString::from("en_US.UTF-8")),
            (OsString::from("SSH_AUTH_SOCK"), OsString::from("/tmp/agent.sock")),
            (OsString::from("OPENAI_API_KEY"), OsString::from("secret")),
            (OsString::from("NODE_OPTIONS"), OsString::from("--require ./hook.js")),
            (OsString::from("PATH"), OsString::from("/usr/bin")),
        ];
        let env =
            login_shell_probe_environment_from(source, "/usr/bin", Some(Path::new("/Users/me")));
        assert_eq!(env_value(&env, "GAJAE_PATH_PROBE"), Some("1"));
        assert_eq!(env_value(&env, "HOME"), Some("/Users/me"));
        assert_eq!(env_value(&env, "LANG"), Some("en_US.UTF-8"));
        assert_eq!(env_value(&env, "SSH_AUTH_SOCK"), Some("/tmp/agent.sock"));
        assert_eq!(env_value(&env, "OPENAI_API_KEY"), None);
        assert_eq!(env_value(&env, "NODE_OPTIONS"), None);
    }

    #[tokio::test]
    async fn exit_notification_wakes_every_waiter() {
        let (kill_tx, _rx) = watch::channel(false);
        let session = Arc::new(Session {
            pid: None,
            writer: Arc::new(AsyncMutex::new(None)),
            stderr_tail: StdMutex::new(String::new()),
            exit: StdMutex::new(None),
            kill_tx,
            exit_notify: Notify::new(),
            handshake: Arc::new(Handshake::default()),
        });
        let (started_tx, mut started_rx) = tokio::sync::mpsc::unbounded_channel();
        let waiters: Vec<_> = (0..3)
            .map(|_| {
                let session = session.clone();
                let started_tx = started_tx.clone();
                tokio::spawn(async move {
                    let _ = started_tx.send(());
                    wait_for_exit(&session).await;
                })
            })
            .collect();
        drop(started_tx);
        for _ in 0..3 {
            assert!(started_rx.recv().await.is_some());
        }
        if let Ok(mut slot) = session.exit.lock() {
            *slot = Some(ExitInfo { code: Some(0) });
        }
        session.exit_notify.notify_waiters();
        for waiter in waiters {
            tokio::time::timeout(Duration::from_secs(1), waiter)
                .await
                .expect("waiter should wake")
                .expect("waiter task should finish");
        }
        tokio::time::timeout(Duration::from_secs(1), wait_for_exit(&session))
            .await
            .expect("late waiter should return immediately");
    }

    fn rust_sources(directory: &Path, found: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(directory).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                rust_sources(&path, found);
            } else if path.extension().is_some_and(|extension| extension == "rs") {
                found.push(path);
            }
        }
    }

    #[test]
    fn main_window_commands_survive_child_webviews() {
        const OWN_WINDOW_COMMANDS: [&str; 4] =
            ["native_quick_state", "native_quick_capture", "native_quick_submit", "native_quick_dismiss"];
        let command_marker = concat!("#[tauri::", "command");
        let lookup_marker = concat!("get_webview_", "window(");
        let mut files = Vec::new();
        rust_sources(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut files);
        let mut commands = 0;
        let mut offenders = Vec::new();
        for file in files {
            let source = std::fs::read_to_string(&file).unwrap();
            for block in source.split(command_marker).skip(1) {
                let signature = block.split_once('{').map_or(block, |(signature, _)| signature);
                let name = signature
                    .split_once("fn ")
                    .and_then(|(_, rest)| rest.split(['(', '<']).next())
                    .unwrap_or_else(|| panic!("command without a name in {}", file.display()));
                commands += 1;
                let takes_window = signature
                    .split(|character: char| !character.is_alphanumeric() && character != '_')
                    .any(|word| word == "WebviewWindow" || word == "Window");
                if takes_window && !OWN_WINDOW_COMMANDS.contains(&name) {
                    offenders.push(format!("{}: {name}", file.display()));
                }
            }
            for lookup in source.split(lookup_marker).skip(1) {
                if !lookup.starts_with("QUICK_WINDOW_LABEL)") {
                    let argument = lookup.split(')').next().unwrap_or_default();
                    offenders.push(format!("{}: {lookup_marker}{argument})", file.display()));
                }
            }
        }
        assert!(commands > 150, "only {commands} commands were found");
        assert!(offenders.is_empty(), "rejected once a child webview is attached:\n{}", offenders.join("\n"));
    }

    #[test]
    fn navigation_guard_allows_only_app_and_dev_origins() {
        assert!(app_navigation_allowed("tauri://localhost/native.html", false));
        assert!(app_navigation_allowed("http://tauri.localhost/native.html", false));
        assert!(app_navigation_allowed("https://tauri.localhost/native.html", false));
        assert!(app_navigation_allowed("about:blank", false));
        assert!(app_navigation_allowed("http://127.0.0.1:5173/native.html", true));
        assert!(app_navigation_allowed("http://localhost:5173/", true));
        assert!(!app_navigation_allowed("http://127.0.0.1:5173/native.html", false));
        assert!(!app_navigation_allowed("https://example.com/", true));
        assert!(!app_navigation_allowed("http://example.com/", true));
        assert!(!app_navigation_allowed("javascript:alert(1)", true));
        assert!(!app_navigation_allowed("file:///etc/passwd", true));
        assert!(!app_navigation_allowed("tauri://evil.example/", false));
    }

    #[test]
    fn navigation_and_platform_guards_match_targets() {
        assert!(is_guarded_webview(lifecycle::MAIN_WINDOW));
        assert!(is_guarded_webview("quick-input"));
        assert!(is_guarded_webview(confirm_dialog::CONFIRM_WEBVIEW));
        assert!(!is_guarded_webview("browser-pane-themis-side-browser"));
        let platform = runtime_platform();
        assert!(matches!(
            platform,
            "darwin" | "win32" | "linux" | "ios" | "android"
        ));
        #[cfg(target_os = "macos")]
        assert_eq!(platform, "darwin");
        #[cfg(target_os = "windows")]
        assert_eq!(platform, "win32");
        #[cfg(target_os = "linux")]
        assert_eq!(platform, "linux");
    }

    #[test]
    fn stderr_tail_is_bounded() {
        let (kill_tx, _rx) = watch::channel(false);
        let session = Session {
            pid: None,
            writer: Arc::new(AsyncMutex::new(None)),
            stderr_tail: StdMutex::new(String::new()),
            exit: StdMutex::new(None),
            kill_tx,
            exit_notify: Notify::new(),
            handshake: Arc::new(Handshake::default()),
        };
        for index in 0..2000 {
            session.append_stderr(&format!("line-{index}\n"));
        }
        let tail = session.tail();
        assert!(tail.len() <= STDERR_TAIL_LIMIT);
        assert!(tail.ends_with("line-1999\n"));
        assert!(!tail.contains("line-0\n"));
    }

    #[test]
    fn session_pids_lists_only_live_sessions_with_a_pid() {
        let session = |pid: Option<u32>, exited: bool| {
            let (kill_tx, _rx) = watch::channel(false);
            Arc::new(Session {
                pid,
                writer: Arc::new(AsyncMutex::new(None)),
                stderr_tail: StdMutex::new(String::new()),
                exit: StdMutex::new(exited.then_some(ExitInfo { code: Some(0) })),
                kill_tx,
                exit_notify: Notify::new(),
                handshake: Arc::new(Handshake::default()),
            })
        };
        let state = AppState::default();
        if let Ok(mut map) = state.sessions.lock() {
            map.insert("live".into(), session(Some(42), false));
            map.insert("done".into(), session(Some(43), true));
            map.insert("unknown".into(), session(None, false));
        }
        assert_eq!(state.session_pids(), vec![("live".to_string(), 42)]);
    }

    #[test]
    fn frame_batching_coalesces_only_streaming_updates() {
        assert!(is_coalesceable_frame(&json!({"type": "message_update"})));
        assert!(is_coalesceable_frame(&json!({"type": "tool_execution_update"})));
        assert!(is_coalesceable_frame(&json!({"type": "thinking_update"})));
        assert!(!is_coalesceable_frame(&json!({"type": "extension_ui_request"})));
        assert!(!is_coalesceable_frame(&json!({"type": "response"})));
        assert!(!is_coalesceable_frame(&json!({"type": "agent_end"})));

        assert!(frame_batch_event("s1", Vec::new()).is_none());
        let single = serde_json::to_value(
            frame_batch_event("s1", vec![json!({"type": "ready"})]).unwrap(),
        )
        .unwrap();
        assert_eq!(single, json!({"kind": "frame", "sessionId": "s1", "frame": {"type": "ready"}}));
        let batch = serde_json::to_value(
            frame_batch_event(
                "s1",
                vec![json!({"type": "message_update", "n": 1}), json!({"type": "message_update", "n": 2})],
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            batch,
            json!({
                "kind": "frames",
                "sessionId": "s1",
                "frames": [{"type": "message_update", "n": 1}, {"type": "message_update", "n": 2}]
            })
        );
    }
}
