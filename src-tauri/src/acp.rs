use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex as StdMutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Webview};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{watch, Mutex as AsyncMutex};

pub(crate) const ACP_EVENT: &str = "native:acp";
const ACP_STOP_GRACE: Duration = Duration::from_secs(2);
const ACP_BATCH_LIMIT: usize = 64;
const ACP_COALESCE_WINDOW: Duration = Duration::from_millis(16);
const ACP_MAX_LINE_BYTES: usize = 80 * 1024 * 1024;
const ACP_MAX_WRITE_BYTES: usize = 80 * 1024 * 1024;
const ACP_FS_MAX_BYTES: u64 = 20 * 1024 * 1024;
const ACP_TERMINAL_MAX_OUTPUT: usize = 16 * 1024 * 1024;

struct AcpProcess {
    stdin: Arc<AsyncMutex<Option<ChildStdin>>>,
    stop: watch::Sender<bool>,
    pid: Option<u32>,
}

pub(crate) fn process_pids() -> Vec<(String, u32)> {
    PROCESSES
        .lock()
        .map(|map| {
            map.iter()
                .filter_map(|(id, process)| process.pid.map(|pid| (id.clone(), pid)))
                .collect()
        })
        .unwrap_or_default()
}

static PROCESSES: LazyLock<StdMutex<HashMap<String, AcpProcess>>> = LazyLock::new(|| StdMutex::new(HashMap::new()));
static CLOSING: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Copy)]
struct AcpTerminalExit {
    exit_code: Option<i32>,
    signal: Option<i32>,
}

struct AcpTerminalEntry {
    output: StdMutex<VecDeque<u8>>,
    truncated: AtomicBool,
    limit: usize,
    exit: watch::Sender<Option<AcpTerminalExit>>,
    stop: watch::Sender<bool>,
}

static ACP_TERMINALS: LazyLock<StdMutex<HashMap<String, Arc<AcpTerminalEntry>>>> =
    LazyLock::new(|| StdMutex::new(HashMap::new()));

fn terminal_signal_name(signal: Option<i32>) -> Option<String> {
    signal.map(|value| match value {
        1 => "SIGHUP".to_string(),
        2 => "SIGINT".to_string(),
        3 => "SIGQUIT".to_string(),
        6 => "SIGABRT".to_string(),
        9 => "SIGKILL".to_string(),
        11 => "SIGSEGV".to_string(),
        13 => "SIGPIPE".to_string(),
        14 => "SIGALRM".to_string(),
        15 => "SIGTERM".to_string(),
        other => format!("SIG{other}"),
    })
}

fn append_terminal_output(entry: &AcpTerminalEntry, chunk: &[u8]) {
    let Ok(mut output) = entry.output.lock() else {
        return;
    };
    output.extend(chunk.iter().copied());
    if output.len() <= entry.limit {
        return;
    }
    entry.truncated.store(true, Ordering::Relaxed);
    let excess = output.len() - entry.limit;
    output.drain(..excess);
    while output.front().is_some_and(|byte| byte & 0xc0 == 0x80) {
        output.pop_front();
    }
}

fn terminal_entry(id: &str) -> Result<Arc<AcpTerminalEntry>, String> {
    if !valid_process_id(id) {
        return Err("Invalid terminal id".into());
    }
    ACP_TERMINALS
        .lock()
        .map_err(|_| "Antigravity terminal table is unavailable".to_string())?
        .get(id)
        .cloned()
        .ok_or_else(|| "Terminal not found".to_string())
}

fn terminal_id() -> String {
    let mut bytes = [0u8; 16];
    let _ = getrandom::getrandom(&mut bytes);
    format!(
        "acp-term-{}",
        bytes.iter().map(|byte| format!("{byte:02x}")).collect::<String>()
    )
}

fn terminate_terminal_child(child: &mut tokio::process::Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id().and_then(crate::read_only::signal_target) {
        unsafe {
            libc::kill(pid, libc::SIGTERM);
        }
    }
    #[cfg(not(unix))]
    let _ = child.start_kill();
}

fn valid_absolute_file_path(path: &str) -> Result<(), String> {
    if path.is_empty() || path.len() > 4096 || !path.starts_with('/') || path.contains('\0') {
        return Err("File path must be absolute".into());
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum AcpEvent {
    Line { id: String, line: String },
    Lines { id: String, lines: Vec<String> },
    Stderr { id: String, text: String },
    Exit { id: String, code: Option<i32>, signal: Option<i32> },
}

fn is_coalesceable_acp_line(line: &str) -> bool {
    line.contains("\"method\":\"session/update\"") && !line.contains("\"id\":")
}

fn flush_acp_lines(app: &AppHandle, id: &str, pending: &mut Vec<String>) {
    if pending.is_empty() {
        return;
    }
    let batch = std::mem::take(pending);
    if let Some(event) = lines_event(id, batch) {
        emit(app, event);
    }
}

fn lines_event(id: &str, mut lines: Vec<String>) -> Option<AcpEvent> {
    match lines.len() {
        0 => None,
        1 => Some(AcpEvent::Line { id: id.to_string(), line: lines.pop().unwrap() }),
        _ => Some(AcpEvent::Lines { id: id.to_string(), lines }),
    }
}

pub(crate) fn valid_process_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 160 && id.chars().all(|character| character.is_ascii_alphanumeric() || character == '-' || character == '_')
}

pub(crate) struct LineSplitter {
    buffer: Vec<u8>,
    dropping: bool,
}

impl LineSplitter {
    pub(crate) fn new() -> Self {
        Self { buffer: Vec::new(), dropping: false }
    }

    pub(crate) fn feed(&mut self, chunk: &[u8]) -> Vec<String> {
        let mut lines = Vec::new();
        for byte in chunk {
            if *byte == b'\n' {
                if !self.dropping {
                    let line = String::from_utf8_lossy(&self.buffer).trim().to_string();
                    if !line.is_empty() {
                        lines.push(line);
                    }
                }
                self.buffer.clear();
                self.dropping = false;
                continue;
            }
            if self.dropping {
                continue;
            }
            self.buffer.push(*byte);
            if self.buffer.len() > ACP_MAX_LINE_BYTES {
                self.buffer.clear();
                self.dropping = true;
            }
        }
        lines
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AcpAgent {
    Antigravity,
    Gjc,
}

impl AcpAgent {
    fn parse(raw: Option<&str>) -> Result<Self, String> {
        match raw.map(str::trim).filter(|value| !value.is_empty()) {
            None | Some("antigravity") => Ok(Self::Antigravity),
            Some("gjc") => Ok(Self::Gjc),
            Some(other) => Err(format!("Unsupported ACP agent: {other}")),
        }
    }

    fn resolve_program(self, app: &AppHandle) -> Result<std::path::PathBuf, String> {
        match self {
            Self::Antigravity => crate::host_exec::resolve_agy_for(app),
            Self::Gjc => crate::host_exec::resolve_gjc_for(app),
        }
    }

    fn args(self, preset: Option<&str>) -> Result<Vec<String>, String> {
        let preset = preset.map(str::trim).filter(|value| !value.is_empty());
        match (self, preset) {
            (Self::Antigravity, None) => Ok(vec!["acp".into()]),
            (Self::Antigravity, Some(_)) => Err("Antigravity does not take a model preset".into()),
            (Self::Gjc, None) => Ok(vec!["--mode".into(), "acp".into()]),
            (Self::Gjc, Some(preset)) if preset.len() <= 512 && !preset.chars().any(char::is_control) => {
                Ok(vec!["--mode".into(), "acp".into(), format!("--mpreset={preset}")])
            }
            (Self::Gjc, Some(_)) => Err("Invalid model preset".into()),
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Antigravity => "Antigravity",
            Self::Gjc => "GJC",
        }
    }

    fn binary_label(self) -> &'static str {
        match self {
            Self::Antigravity => "agy",
            Self::Gjc => "gjc",
        }
    }
}

fn emit(app: &AppHandle, event: AcpEvent) {
    let _ = app.emit_to("main", ACP_EVENT, event);
}

#[tauri::command]
pub async fn native_acp_available(
    webview: Webview,
    app: AppHandle,
    agent: Option<String>,
) -> Result<Value, String> {
    crate::native_ops::ensure_main(&webview)?;
    let kind = AcpAgent::parse(agent.as_deref())?;
    Ok(match kind.resolve_program(&app) {
        Ok(path) => json!({"installed": true, "binary": path.to_string_lossy()}),
        Err(reason) => json!({"installed": false, "reason": reason}),
    })
}

async fn drain(mut task: tokio::task::JoinHandle<()>) {
    if tokio::time::timeout(ACP_STOP_GRACE, &mut task).await.is_err() {
        task.abort();
    }
}

async fn wait_for_end(
    mut child: tokio::process::Child,
    stdin: Arc<AsyncMutex<Option<tokio::process::ChildStdin>>>,
    mut stop_rx: watch::Receiver<bool>,
    sandbox: Option<Arc<crate::read_only::Sandbox>>,
    reaped: impl FnOnce(),
    stdout_task: tokio::task::JoinHandle<()>,
    stderr_task: tokio::task::JoinHandle<()>,
) -> Option<std::process::ExitStatus> {
    let stop = async {
        let _ = stop_rx.wait_for(|stop| *stop).await;
        if let Ok(mut writer) = stdin.try_lock() {
            writer.take();
        }
    };
    let status = if sandbox.is_some() {
        crate::read_only::wait_and_end_group(&mut child, stop, ACP_STOP_GRACE).await.ok()
    } else {
        let finished = tokio::select! {
            result = child.wait() => Some(result.ok()),
            () = stop => None,
        };
        match finished {
            Some(status) => status,
            None => {
                if let Some(pid) = child.id().and_then(crate::read_only::signal_target) {
                    unsafe {
                        libc::kill(pid, libc::SIGTERM);
                    }
                }
                match tokio::time::timeout(ACP_STOP_GRACE, child.wait()).await {
                    Ok(result) => result.ok(),
                    Err(_) => {
                        let _ = child.start_kill();
                        child.wait().await.ok()
                    }
                }
            }
        }
    };
    reaped();
    drop(sandbox);
    drain(stdout_task).await;
    drain(stderr_task).await;
    status
}

#[tauri::command]
pub async fn native_acp_start(
    webview: Webview,
    app: AppHandle,
    id: String,
    cwd: String,
    agent: Option<String>,
    read_only: Option<String>,
    preset: Option<String>,
) -> Result<Value, String> {
    crate::native_ops::ensure_main(&webview)?;
    let kind = AcpAgent::parse(agent.as_deref())?;
    let label = kind.label();
    if !valid_process_id(&id) {
        return Err(format!("{label} process id is invalid"));
    }
    let directory = Path::new(&cwd);
    if !directory.is_absolute() || !directory.is_dir() {
        return Err(format!("{label} workspace must be an existing absolute folder"));
    }
    if PROCESSES.lock().map(|map| map.contains_key(&id)).unwrap_or(true) {
        return Err(format!("{label} process id is already running"));
    }
    let args = kind.args(preset.as_deref())?;
    let program = kind.resolve_program(&app)?;
    let launch = crate::read_only::launch(&program, &args, read_only.as_deref(), || crate::native_app_data(&app))?;
    let sandbox = launch.sandbox.clone();
    let mut command = Command::new(&launch.program);
    if let Some(sandbox) = &launch.sandbox {
        sandbox.prepare(command.as_std_mut());
    }
    let mut child = command
        .args(&launch.args)
        .current_dir(directory)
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
        .map_err(|error| format!("failed to start {}: {error}", program.display()))?;
    let pid = child.id();
    let stdin = Arc::new(AsyncMutex::new(child.stdin.take()));
    let bin = kind.binary_label();
    let mut stdout = child.stdout.take().ok_or_else(|| format!("{bin} stdout unavailable"))?;
    let mut stderr = child.stderr.take().ok_or_else(|| format!("{bin} stderr unavailable"))?;
    let (stop, stop_rx) = watch::channel(false);
    if let Ok(mut map) = PROCESSES.lock() {
        if CLOSING.load(Ordering::SeqCst) {
            return Err(format!("{label} cannot start while Themis is closing"));
        }
        map.insert(id.clone(), AcpProcess { stdin: stdin.clone(), stop, pid });
    }
    let out_app = app.clone();
    let out_id = id.clone();
    let stdout_task = tokio::spawn(async move {
        let mut splitter = LineSplitter::new();
        let mut buffer = [0u8; 64 * 1024];
        let mut pending: Vec<String> = Vec::new();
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
                    flush_acp_lines(&out_app, &out_id, &mut pending);
                    flush_deadline = None;
                }
                Some(Ok(0)) | Some(Err(_)) => {
                    flush_acp_lines(&out_app, &out_id, &mut pending);
                    break;
                }
                Some(Ok(read)) => {
                    let mut flush_now = false;
                    for line in splitter.feed(&buffer[..read]) {
                        let coalesceable = is_coalesceable_acp_line(&line);
                        pending.push(line);
                        if !coalesceable || pending.len() >= ACP_BATCH_LIMIT {
                            flush_now = true;
                        }
                    }
                    if flush_now {
                        flush_acp_lines(&out_app, &out_id, &mut pending);
                        flush_deadline = None;
                    } else if !pending.is_empty() && flush_deadline.is_none() {
                        flush_deadline = Some(tokio::time::Instant::now() + ACP_COALESCE_WINDOW);
                    }
                }
            }
        }
    });
    let err_app = app.clone();
    let err_id = id.clone();
    let stderr_task = tokio::spawn(async move {
        let mut buffer = [0u8; 4096];
        loop {
            match stderr.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(read) => emit(
                    &err_app,
                    AcpEvent::Stderr { id: err_id.clone(), text: String::from_utf8_lossy(&buffer[..read]).into_owned() },
                ),
            }
        }
    });
    let wait_app = app.clone();
    let wait_id = id.clone();
    tokio::spawn(async move {
        let reaped = || {
            if let Some(process) = PROCESSES.lock().ok().as_mut().and_then(|map| map.get_mut(&wait_id)) {
                process.pid = None;
            }
        };
        let status = wait_for_end(child, stdin, stop_rx, sandbox, reaped, stdout_task, stderr_task).await;
        if let Ok(mut map) = PROCESSES.lock() {
            map.remove(&wait_id);
        }
        #[cfg(unix)]
        let signal = status.and_then(|value| std::os::unix::process::ExitStatusExt::signal(&value));
        #[cfg(not(unix))]
        let signal: Option<i32> = None;
        emit(&wait_app, AcpEvent::Exit { id: wait_id, code: status.and_then(|value| value.code()), signal });
    });
    Ok(json!({"id": id, "pid": pid}))
}

#[tauri::command]
pub async fn native_acp_write(
    webview: Webview,
    id: String,
    data: String,
) -> Result<(), String> {
    crate::native_ops::ensure_main(&webview)?;
    if data.len() > ACP_MAX_WRITE_BYTES {
        return Err("Antigravity message is too large".into());
    }
    let stdin = PROCESSES
        .lock()
        .map_err(|_| "Antigravity process table is unavailable".to_string())?
        .get(&id)
        .map(|process| process.stdin.clone())
        .ok_or_else(|| "Antigravity process is not running".to_string())?;
    let mut guard = stdin.lock().await;
    let writer = guard.as_mut().ok_or_else(|| "Antigravity input is closed".to_string())?;
    writer.write_all(data.as_bytes()).await.map_err(|error| format!("write to agy: {error}"))?;
    writer.flush().await.map_err(|error| format!("write to agy: {error}"))
}

#[tauri::command]
pub async fn native_acp_stop(webview: Webview, id: String) -> Result<(), String> {
    crate::native_ops::ensure_main(&webview)?;
    if let Ok(map) = PROCESSES.lock() {
        if let Some(process) = map.get(&id) {
            let _ = process.stop.send(true);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn native_acp_fs_read(webview: Webview, path: String) -> Result<String, String> {
    crate::native_ops::ensure_main(&webview)?;
    valid_absolute_file_path(&path)?;
    tokio::task::spawn_blocking(move || -> Result<String, String> {
        use std::io::Read;
        let file = std::fs::File::open(&path).map_err(|error| format!("could not read {path}: {error}"))?;
        let mut bytes = Vec::new();
        file.take(ACP_FS_MAX_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| format!("could not read {path}: {error}"))?;
        if bytes.len() as u64 > ACP_FS_MAX_BYTES {
            return Err("File is too large".into());
        }
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    })
    .await
    .map_err(|error| format!("file read task failed: {error}"))?
}

#[tauri::command]
pub async fn native_acp_fs_write(
    webview: Webview,
    path: String,
    content: String,
) -> Result<(), String> {
    crate::native_ops::ensure_main(&webview)?;
    valid_absolute_file_path(&path)?;
    if content.len() > ACP_MAX_WRITE_BYTES {
        return Err("File content is too large".into());
    }
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        std::fs::write(&path, content.as_bytes()).map_err(|error| format!("could not write {path}: {error}"))
    })
    .await
    .map_err(|error| format!("file write task failed: {error}"))?
}

#[tauri::command]
pub async fn native_acp_terminal_create(
    webview: Webview,
    request: Value,
) -> Result<Value, String> {
    crate::native_ops::ensure_main(&webview)?;
    let command = request.get("command").and_then(Value::as_str).unwrap_or("");
    if command.is_empty() || command.len() > 4096 {
        return Err("Terminal command is required".into());
    }
    let args: Vec<String> = request
        .get("args")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    let cwd = request.get("cwd").and_then(Value::as_str).unwrap_or("");
    if cwd.is_empty() || cwd.len() > 4096 || !cwd.starts_with('/') || cwd.contains('\0') {
        return Err("Terminal cwd must be absolute".into());
    }
    let limit = request
        .get("outputByteLimit")
        .and_then(Value::as_u64)
        .unwrap_or(1024 * 1024)
        .clamp(1, ACP_TERMINAL_MAX_OUTPUT as u64) as usize;
    let env: Vec<(String, String)> = request
        .get("env")
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .filter_map(|(key, value)| value.as_str().map(|text| (key.clone(), text.to_string())))
                .filter(|(key, _)| !key.contains('\0') && !key.contains('='))
                .collect()
        })
        .unwrap_or_default();
    let mut builder = Command::new(command);
    builder
        .args(&args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in env {
        if value.contains('\0') {
            return Err("Terminal environment is invalid".into());
        }
        builder.env(key, value);
    }
    let mut child = builder
        .spawn()
        .map_err(|error| format!("failed to start {command}: {error}"))?;
    let pid = child.id();
    let mut stdout = child.stdout.take().ok_or_else(|| "terminal stdout unavailable".to_string())?;
    let mut stderr = child.stderr.take().ok_or_else(|| "terminal stderr unavailable".to_string())?;
    let (exit, _) = watch::channel(None);
    let (stop, mut stop_rx) = watch::channel(false);
    let entry = Arc::new(AcpTerminalEntry {
        output: StdMutex::new(VecDeque::new()),
        truncated: AtomicBool::new(false),
        limit,
        exit,
        stop,
    });
    let id = terminal_id();
    if let Ok(mut map) = ACP_TERMINALS.lock() {
        map.insert(id.clone(), entry.clone());
    }
    let out_entry = entry.clone();
    let out_task = tokio::spawn(async move {
        let mut buffer = [0u8; 8192];
        loop {
            match stdout.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(read) => append_terminal_output(&out_entry, &buffer[..read]),
            }
        }
    });
    let err_entry = entry.clone();
    let err_task = tokio::spawn(async move {
        let mut buffer = [0u8; 8192];
        loop {
            match stderr.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(read) => append_terminal_output(&err_entry, &buffer[..read]),
            }
        }
    });
    let wait_entry = entry.clone();
    tokio::spawn(async move {
        let stopped = async {
            let _ = stop_rx.changed().await;
        };
        tokio::pin!(stopped);
        let status = tokio::select! {
            result = child.wait() => result.ok(),
            _ = &mut stopped => {
                terminate_terminal_child(&mut child);
                match tokio::time::timeout(ACP_STOP_GRACE, child.wait()).await {
                    Ok(result) => result.ok(),
                    Err(_) => {
                        let _ = child.start_kill();
                        child.wait().await.ok()
                    }
                }
            }
        };
        let _ = out_task.await;
        let _ = err_task.await;
        #[cfg(unix)]
        let signal = status.as_ref().and_then(|value| std::os::unix::process::ExitStatusExt::signal(value));
        #[cfg(not(unix))]
        let signal: Option<i32> = None;
        let exit = AcpTerminalExit {
            exit_code: status.as_ref().and_then(|value| value.code()),
            signal,
        };
        let _ = wait_entry.exit.send(Some(exit));
    });
    Ok(json!({ "id": id, "pid": pid }))
}

#[tauri::command]
pub async fn native_acp_terminal_output(webview: Webview, id: String) -> Result<Value, String> {
    crate::native_ops::ensure_main(&webview)?;
    let entry = terminal_entry(&id)?;
    let bytes: Vec<u8> = {
        let output = entry.output.lock().map_err(|_| "Terminal output is unavailable".to_string())?;
        output.iter().copied().collect()
    };
    let output = String::from_utf8_lossy(&bytes).into_owned();
    let exit = *entry.exit.borrow();
    let mut value = json!({
        "output": output,
        "truncated": entry.truncated.load(Ordering::Relaxed),
    });
    if let Some(exit) = exit {
        value["exitStatus"] = json!({
            "exitCode": exit.exit_code,
            "signal": terminal_signal_name(exit.signal),
        });
    }
    Ok(value)
}

#[tauri::command]
pub async fn native_acp_terminal_wait(webview: Webview, id: String) -> Result<Value, String> {
    crate::native_ops::ensure_main(&webview)?;
    let entry = terminal_entry(&id)?;
    let mut exit = entry.exit.subscribe();
    loop {
        let current = *exit.borrow_and_update();
        if let Some(current) = current {
            return Ok(json!({
                "exitCode": current.exit_code,
                "signal": terminal_signal_name(current.signal),
            }));
        }
        if exit.changed().await.is_err() {
            let current = *exit.borrow();
            if let Some(current) = current {
                return Ok(json!({
                    "exitCode": current.exit_code,
                    "signal": terminal_signal_name(current.signal),
                }));
            }
            return Err("Terminal exit state is unavailable".into());
        }
    }
}

#[tauri::command]
pub async fn native_acp_terminal_kill(webview: Webview, id: String) -> Result<(), String> {
    crate::native_ops::ensure_main(&webview)?;
    let entry = terminal_entry(&id)?;
    let _ = entry.stop.send(true);
    Ok(())
}

#[tauri::command]
pub async fn native_acp_terminal_release(webview: Webview, id: String) -> Result<(), String> {
    crate::native_ops::ensure_main(&webview)?;
    if !valid_process_id(&id) {
        return Ok(());
    }
    let entry = ACP_TERMINALS
        .lock()
        .map_err(|_| "Antigravity terminal table is unavailable".to_string())?
        .remove(&id);
    if let Some(entry) = entry {
        let _ = entry.stop.send(true);
    }
    Ok(())
}

pub(crate) fn stop_all_terminals() {
    if let Ok(mut map) = ACP_TERMINALS.lock() {
        for entry in map.values() {
            let _ = entry.stop.send(true);
        }
        map.clear();
    }
}

pub(crate) fn stop_all() {
    if let Ok(map) = PROCESSES.lock() {
        CLOSING.store(true, Ordering::SeqCst);
        for process in map.values() {
            let _ = process.stop.send(true);
        }
    }
    stop_all_terminals();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reports_the_end_although_a_grandchild_still_holds_the_output() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "sleep 8 & exit 0"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stdin = Arc::new(AsyncMutex::new(child.stdin.take()));
        let mut stdout = child.stdout.take().unwrap();
        let mut stderr = child.stderr.take().unwrap();
        let drain_stdout = tokio::spawn(async move {
            let _ = stdout.read_to_end(&mut Vec::new()).await;
        });
        let drain_stderr = tokio::spawn(async move {
            let _ = stderr.read_to_end(&mut Vec::new()).await;
        });
        let (_stop, stop_rx) = watch::channel(false);
        let ended = tokio::time::timeout(
            Duration::from_secs(6),
            wait_for_end(child, stdin, stop_rx, None, || (), drain_stdout, drain_stderr),
        )
        .await;
        assert_eq!(ended.map(|status| status.and_then(|status| status.code())), Ok(Some(0)));
    }

    #[tokio::test]
    async fn stops_a_process_that_no_longer_reads_what_is_written_to_it() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "exec sleep 20"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let stdin = Arc::new(AsyncMutex::new(child.stdin.take()));
        let writer = stdin.clone();
        let writing = tokio::spawn(async move {
            if let Some(pipe) = writer.lock().await.as_mut() {
                let _ = pipe.write_all(&vec![b'x'; 8 * 1024 * 1024]).await;
            }
        });
        tokio::time::sleep(Duration::from_millis(200)).await;
        let (stop, stop_rx) = watch::channel(false);
        stop.send(true).unwrap();
        let ended = tokio::time::timeout(
            Duration::from_secs(6),
            wait_for_end(child, stdin, stop_rx, None, || (), tokio::spawn(async {}), tokio::spawn(async {})),
        )
        .await;
        assert!(ended.is_ok());
        let _ = writing.await;
    }

    #[test]
    fn batches_multiple_lines_into_one_event() {
        assert_eq!(lines_event("agy-1", vec![]), None);
        assert_eq!(
            lines_event("agy-1", vec!["{\"a\":1}".to_string()]),
            Some(AcpEvent::Line { id: "agy-1".to_string(), line: "{\"a\":1}".to_string() })
        );
        assert_eq!(
            lines_event("agy-1", vec!["{\"a\":1}".to_string(), "{\"b\":2}".to_string()]),
            Some(AcpEvent::Lines {
                id: "agy-1".to_string(),
                lines: vec!["{\"a\":1}".to_string(), "{\"b\":2}".to_string()],
            })
        );
    }

    #[test]
    fn splits_lines_across_chunks_and_skips_blank_ones() {
        let mut splitter = LineSplitter::new();
        assert!(splitter.feed(b"{\"a\":").is_empty());
        assert_eq!(splitter.feed(b"1}\n\n{\"b\":2}\n{\"c\""), vec!["{\"a\":1}".to_string(), "{\"b\":2}".to_string()]);
        assert_eq!(splitter.feed(b":3}\n"), vec!["{\"c\":3}".to_string()]);
    }

    #[test]
    fn keeps_multibyte_text_whole_when_a_chunk_splits_it() {
        let mut splitter = LineSplitter::new();
        let text = "{\"t\":\"한글\"}\n".as_bytes();
        assert!(splitter.feed(&text[..9]).is_empty());
        assert_eq!(splitter.feed(&text[9..]), vec!["{\"t\":\"한글\"}".to_string()]);
    }

    #[test]
    fn accepts_only_simple_process_ids() {
        assert!(valid_process_id("agy-1234-1"));
        assert!(!valid_process_id(""));
        assert!(!valid_process_id("../x"));
        assert!(!valid_process_id(&"a".repeat(161)));
    }

    #[test]
    fn coalesces_only_session_update_notifications() {
        assert!(is_coalesceable_acp_line("{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{}}"));
        assert!(!is_coalesceable_acp_line("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}"));
        assert!(!is_coalesceable_acp_line("{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"session/request_permission\",\"params\":{}}"));
    }

    #[test]
    fn parses_acp_agent_variants_and_args() {
        assert_eq!(AcpAgent::parse(None), Ok(AcpAgent::Antigravity));
        assert_eq!(AcpAgent::parse(Some("")), Ok(AcpAgent::Antigravity));
        assert_eq!(AcpAgent::parse(Some("antigravity")), Ok(AcpAgent::Antigravity));
        assert_eq!(AcpAgent::parse(Some("gjc")), Ok(AcpAgent::Gjc));
        assert!(AcpAgent::parse(Some("omp")).is_err());
        assert_eq!(AcpAgent::Antigravity.args(None).unwrap(), ["acp"]);
        assert_eq!(AcpAgent::Gjc.args(None).unwrap(), ["--mode", "acp"]);
        assert_eq!(AcpAgent::Gjc.args(Some(" ")).unwrap(), ["--mode", "acp"]);
        assert_eq!(AcpAgent::Gjc.args(Some("my astra")).unwrap(), ["--mode", "acp", "--mpreset=my astra"]);
        assert!(AcpAgent::Gjc.args(Some("a\nb")).is_err());
        assert!(AcpAgent::Antigravity.args(Some("astra")).is_err());
    }
}
