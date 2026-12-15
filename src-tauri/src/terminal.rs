use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::ffi::CString;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::raw::{c_char, c_int, c_short, c_uint, c_ulong, c_ushort, c_void};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::io::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command as ProcessCommand, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

const EVENT_NAME: &str = "terminal:event";
const REPLAY_LIMIT: usize = 512 * 1024;
const MAX_DIMENSION: u32 = 1000;
const MAX_INPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_ARGV: usize = 256;

const TIOCSWINSZ: c_ulong = 0x80087467;
const POLLIN: c_short = 0x0001;
const POLLERR: c_short = 0x0008;
const POLLHUP: c_short = 0x0010;
const SIGHUP: c_int = 1;
const SIGKILL: c_int = 9;
const SIGTERM: c_int = 15;

#[repr(C)]
struct Winsize {
    ws_row: c_ushort,
    ws_col: c_ushort,
    ws_xpixel: c_ushort,
    ws_ypixel: c_ushort,
}

#[repr(C)]
struct PollFd {
    fd: c_int,
    events: c_short,
    revents: c_short,
}

extern "C" {
    fn forkpty(
        amaster: *mut c_int,
        name: *mut c_char,
        termp: *const c_void,
        winp: *const Winsize,
    ) -> c_int;
    fn execve(path: *const c_char, argv: *const *const c_char, envp: *const *const c_char) -> c_int;
    fn ioctl(fd: c_int, request: c_ulong, ...) -> c_int;
    fn waitpid(pid: c_int, status: *mut c_int, options: c_int) -> c_int;
    fn kill(pid: c_int, sig: c_int) -> c_int;
    fn poll(fds: *mut PollFd, nfds: c_uint, timeout: c_int) -> c_int;
    fn read(fd: c_int, buf: *mut c_void, count: usize) -> isize;
    fn chdir(path: *const c_char) -> c_int;
    fn _exit(code: c_int) -> !;
    fn setsid() -> c_int;
    fn umask(mask: c_int) -> c_int;
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

fn clamp_dimension(value: u64) -> u32 {
    value.clamp(1, MAX_DIMENSION as u64) as u32
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
}

fn is_executable(path: &Path) -> bool {
    match std::fs::metadata(path) {
        Ok(metadata) => metadata.is_file() && metadata.permissions().mode() & 0o111 != 0,
        Err(_) => false,
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_dir())
}

fn default_shell() -> (String, Vec<String>) {
    let requested = std::env::var("SHELL")
        .ok()
        .filter(|value| value.starts_with('/') && is_executable(Path::new(value)));
    let candidates = requested
        .into_iter()
        .chain(["/bin/zsh".to_string(), "/bin/bash".to_string(), "/bin/sh".to_string()]);
    for candidate in candidates {
        if is_executable(Path::new(&candidate)) {
            return (candidate, vec!["-l".to_string()]);
        }
    }
    ("/bin/sh".to_string(), vec!["-l".to_string()])
}

fn resolve_program(program: &str) -> Result<String, String> {
    if program.is_empty() || program.len() > 4096 || program.contains('\0') {
        return Err("invalid terminal program".into());
    }
    if program.contains('/') {
        if is_executable(Path::new(program)) {
            return Ok(program.to_string());
        }
        return Err(format!("not an executable file: {program}"));
    }
    let path_var = crate::login_shell_path()
        .or_else(|| std::env::var("PATH").ok())
        .unwrap_or_default();
    for directory in path_var.split(':') {
        if directory.is_empty() {
            continue;
        }
        let candidate = Path::new(directory).join(program);
        if is_executable(&candidate) {
            return Ok(candidate.to_string_lossy().into_owned());
        }
    }
    Err(format!("terminal program not found: {program}"))
}

fn allowed_env_name(name: &str) -> bool {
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
        .is_some_and(|suffix| suffix.chars().all(|ch| ch == '_' || ch.is_ascii_uppercase()))
}

fn valid_env_entry(key: &str, value: &str) -> bool {
    !key.is_empty()
        && key.len() <= 128
        && !key.contains('=')
        && !key.contains('\0')
        && !value.contains('\0')
        && value.len() <= 32768
}

fn build_environment(
    extra: Option<&Value>,
    cwd: &str,
    color_scheme: Option<&str>,
    shell: &str,
) -> Result<Vec<(String, String)>, String> {
    let mut env: BTreeMap<String, String> = BTreeMap::new();
    let host_path = std::env::var("PATH").ok();
    for (key, value) in std::env::vars_os() {
        let (Some(key), Some(value)) = (key.to_str(), value.to_str()) else {
            continue;
        };
        if allowed_env_name(key) {
            env.insert(key.to_string(), value.to_string());
        }
    }
    if let Some(path) = crate::login_shell_path()
        .or(host_path)
        .filter(|value| !value.is_empty())
    {
        env.insert("PATH".into(), path);
    }
    env.entry("SHELL".into()).or_insert_with(|| shell.to_string());
    env.insert("TERM".into(), "xterm-256color".into());
    env.insert("COLORTERM".into(), "truecolor".into());
    env.insert("PWD".into(), cwd.to_string());
    if let Some(scheme) = color_scheme {
        env.insert(
            "COLORFGBG".into(),
            if scheme == "light" { "0;15" } else { "15;0" }.into(),
        );
    }
    if !env.keys().any(|key| {
        key == "LANG" || key == "LC_ALL" || key == "LC_CTYPE" || key.starts_with("LC_")
    }) {
        env.insert("LANG".into(), "en_US.UTF-8".into());
    }
    if let Some(extra) = extra {
        let object = extra
            .as_object()
            .ok_or_else(|| "terminal env must be an object".to_string())?;
        for (key, value) in object {
            let text = value
                .as_str()
                .ok_or_else(|| "terminal env values must be strings".to_string())?;
            if !valid_env_entry(key, text) {
                return Err("invalid terminal env entry".into());
            }
            env.insert(key.clone(), text.to_string());
        }
    }
    Ok(env.into_iter().collect())
}

fn resolve_cwd(candidate: Option<&str>) -> String {
    if let Some(cwd) = candidate.filter(|value| !value.trim().is_empty()) {
        let path = Path::new(cwd);
        if path.is_absolute() && path.is_dir() {
            return cwd.to_string();
        }
    }
    if let Some(home) = home_dir() {
        return home.to_string_lossy().into_owned();
    }
    "/".into()
}

fn parse_argv(value: Option<&Value>) -> Result<Option<Vec<String>>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let array = value
        .as_array()
        .ok_or_else(|| "terminal argv must be an array".to_string())?;
    if array.is_empty() {
        return Ok(None);
    }
    if array.len() > MAX_ARGV {
        return Err("terminal argv is too long".into());
    }
    let mut argv = Vec::with_capacity(array.len());
    for entry in array {
        let text = entry
            .as_str()
            .ok_or_else(|| "terminal argv entries must be strings".to_string())?;
        if text.is_empty() || text.len() > 8192 || text.contains('\0') {
            return Err("invalid terminal argv entry".into());
        }
        argv.push(text.to_string());
    }
    Ok(Some(argv))
}

fn spawn_pty(
    program: &str,
    args: &[String],
    env: &[(String, String)],
    cwd: &str,
    cols: u32,
    rows: u32,
) -> Result<(File, i32), String> {
    let program_c = CString::new(program).map_err(|_| "invalid terminal program".to_string())?;
    let mut argv_c = Vec::with_capacity(args.len() + 1);
    argv_c.push(program_c.clone());
    for arg in args {
        argv_c.push(CString::new(arg.as_str()).map_err(|_| "invalid terminal argument".to_string())?);
    }
    let env_c: Vec<CString> = env
        .iter()
        .map(|(key, value)| CString::new(format!("{key}={value}")))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "invalid terminal environment".to_string())?;
    let cwd_c = CString::new(cwd).map_err(|_| "invalid terminal cwd".to_string())?;
    let mut arg_ptrs: Vec<*const c_char> = argv_c.iter().map(|value| value.as_ptr()).collect();
    arg_ptrs.push(std::ptr::null());
    let mut env_ptrs: Vec<*const c_char> = env_c.iter().map(|value| value.as_ptr()).collect();
    env_ptrs.push(std::ptr::null());
    let winsize = Winsize {
        ws_row: rows as c_ushort,
        ws_col: cols as c_ushort,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    let mut master: c_int = -1;
    let pid = unsafe {
        forkpty(
            &mut master,
            std::ptr::null_mut(),
            std::ptr::null(),
            &winsize,
        )
    };
    if pid < 0 {
        return Err(format!(
            "forkpty failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    if pid == 0 {
        unsafe {
            chdir(cwd_c.as_ptr());
            execve(program_c.as_ptr(), arg_ptrs.as_ptr(), env_ptrs.as_ptr());
            _exit(127);
        }
    }
    let file = unsafe { File::from_raw_fd(master as RawFd) };
    Ok((file, pid))
}

struct ReplayBuffer {
    text: String,
}

impl ReplayBuffer {
    fn new() -> Self {
        Self { text: String::new() }
    }

    fn push(&mut self, chunk: &str) {
        self.text.push_str(chunk);
        if self.text.len() > REPLAY_LIMIT {
            let mut cut = self.text.len() - REPLAY_LIMIT;
            while cut < self.text.len() && !self.text.is_char_boundary(cut) {
                cut += 1;
            }
            if let Some(offset) = self.text[cut..].find('\n') {
                if offset < 4096 {
                    cut += offset + 1;
                }
            }
            self.text.drain(..cut);
        }
    }

    fn read(&self) -> String {
        self.text.clone()
    }
}

#[derive(Clone, Copy)]
struct ExitInfo {
    code: i32,
    signal: Option<u32>,
}

struct SessionState {
    cols: u32,
    rows: u32,
    paused: bool,
    exit: Option<ExitInfo>,
    replay: ReplayBuffer,
    seq: u64,
}

struct HostSession {
    id: String,
    cwd: String,
    argv: Vec<String>,
    title: String,
    labels: Mutex<Value>,
    created_ms: u64,
    persistent: bool,
    generation: u64,
    pid: i32,
    writer: Mutex<Option<File>>,
    state: Mutex<SessionState>,
    pause_cv: Condvar,
    stop: AtomicBool,
}

struct HostState {
    sessions: Mutex<HashMap<String, Arc<HostSession>>>,
    subscribers: Mutex<HashMap<u64, Arc<Mutex<UnixStream>>>>,
    next_subscriber: AtomicU64,
    next_generation: AtomicU64,
    open_lock: Mutex<()>,
    active_commands: AtomicU64,
    pending_terminations: AtomicU64,
    seen_session: AtomicBool,
    created_at: Instant,
}

impl HostState {
    fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            subscribers: Mutex::new(HashMap::new()),
            next_subscriber: AtomicU64::new(1),
            next_generation: AtomicU64::new(1),
            open_lock: Mutex::new(()),
            active_commands: AtomicU64::new(0),
            pending_terminations: AtomicU64::new(0),
            seen_session: AtomicBool::new(false),
            created_at: Instant::now(),
        }
    }

    fn idle(&self) -> bool {
        let empty = lock(&self.sessions).is_empty();
        let grace = self.seen_session.load(Ordering::SeqCst)
            || self.created_at.elapsed() >= Duration::from_secs(5);
        empty
            && grace
            && self.active_commands.load(Ordering::SeqCst) == 0
            && self.pending_terminations.load(Ordering::SeqCst) == 0
    }

    fn broadcast(&self, event: Value) {
        let Ok(mut line) = serde_json::to_string(&event) else {
            return;
        };
        line.push('\n');
        let subscribers: Vec<(u64, Arc<Mutex<UnixStream>>)> = {
            let map = lock(&self.subscribers);
            map.iter().map(|(id, stream)| (*id, stream.clone())).collect()
        };
        let mut dead = Vec::new();
        for (id, stream) in subscribers {
            let result = stream
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .write_all(line.as_bytes());
            if result.is_err() {
                dead.push(id);
            }
        }
        if !dead.is_empty() {
            let mut map = lock(&self.subscribers);
            for id in dead {
                map.remove(&id);
            }
        }
    }

    fn remove_session(&self, session: &Arc<HostSession>) {
        let mut map = lock(&self.sessions);
        if map
            .get(&session.id)
            .is_some_and(|current| Arc::ptr_eq(current, session))
        {
            map.remove(&session.id);
        }
    }
}

fn emit_output(state: &Arc<HostState>, session: &Arc<HostSession>, text: String) {
    if text.is_empty() {
        return;
    }
    let seq = {
        let mut session_state = lock(&session.state);
        session_state.replay.push(&text);
        session_state.seq += text.len() as u64;
        session_state.seq
    };
    state.broadcast(json!({
        "kind": "output",
        "id": session.id,
        "generation": session.generation,
        "data": text,
        "seq": seq,
    }));
}

fn flush_utf8<F: FnMut(String)>(pending: &mut Vec<u8>, mut emit: F) {
    loop {
        if pending.is_empty() {
            break;
        }
        let parsed = std::str::from_utf8(pending.as_slice())
            .map(|_| ())
            .map_err(|error| (error.valid_up_to(), error.error_len()));
        match parsed {
            Ok(()) => {
                let text = String::from_utf8_lossy(pending.as_slice()).into_owned();
                pending.clear();
                emit(text);
                break;
            }
            Err((valid, invalid)) => {
                if valid > 0 {
                    let text = String::from_utf8_lossy(&pending[..valid]).into_owned();
                    pending.drain(..valid);
                    emit(text);
                    continue;
                }
                match invalid {
                    Some(length) => {
                        let take = length.max(1).min(pending.len());
                        pending.drain(..take);
                        emit("\u{FFFD}".to_string());
                    }
                    None => break,
                }
            }
        }
    }
}

fn spawn_reader(state: Arc<HostState>, session: Arc<HostSession>, master: File) {
    thread::spawn(move || {
        let fd = master.as_raw_fd();
        let mut pending: Vec<u8> = Vec::new();
        let mut buffer = [0u8; 8192];
        loop {
            let exited = {
                let mut session_state = lock(&session.state);
                while session_state.paused
                    && session_state.exit.is_none()
                    && !session.stop.load(Ordering::SeqCst)
                {
                    session_state = session
                        .pause_cv
                        .wait(session_state)
                        .unwrap_or_else(|error| error.into_inner());
                }
                if session.stop.load(Ordering::SeqCst) {
                    break;
                }
                session_state.exit.is_some()
            };
            let mut poll_fd = PollFd {
                fd,
                events: POLLIN,
                revents: 0,
            };
            let ready = unsafe { poll(&mut poll_fd, 1, if exited { 0 } else { 50 }) };
            if ready < 0 {
                let error = std::io::Error::last_os_error();
                if error.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                break;
            }
            if ready == 0 {
                if exited || session.stop.load(Ordering::SeqCst) {
                    break;
                }
                continue;
            }
            if poll_fd.revents & (POLLIN | POLLHUP | POLLERR) == 0 {
                continue;
            }
            let count = unsafe {
                read(
                    fd,
                    buffer.as_mut_ptr() as *mut c_void,
                    buffer.len(),
                )
            };
            if count <= 0 {
                if count < 0 {
                    let error = std::io::Error::last_os_error();
                    if error.kind() == std::io::ErrorKind::Interrupted
                        || error.kind() == std::io::ErrorKind::WouldBlock
                    {
                        continue;
                    }
                }
                break;
            }
            pending.extend_from_slice(&buffer[..count as usize]);
            flush_utf8(&mut pending, |text| {
                emit_output(&state, &session, text);
            });
        }
        if !pending.is_empty() {
            let text = String::from_utf8_lossy(&pending).into_owned();
            emit_output(&state, &session, text);
        }
        drop(master);
    });
}

fn decode_status(status: c_int) -> (i32, Option<u32>) {
    let signal = status & 0x7f;
    if signal == 0 {
        ((status >> 8) & 0xff, None)
    } else {
        (128 + signal, Some(signal as u32))
    }
}

fn spawn_waiter(state: Arc<HostState>, session: Arc<HostSession>) {
    thread::spawn(move || {
        let mut status: c_int = 0;
        let result = unsafe { waitpid(session.pid, &mut status, 0) };
        let (code, signal) = if result > 0 {
            decode_status(status)
        } else {
            (0, None)
        };
        let exit = ExitInfo { code, signal };
        {
            let mut session_state = lock(&session.state);
            if session_state.exit.is_none() {
                session_state.exit = Some(exit);
            }
            session.pause_cv.notify_all();
        }
        {
            let mut writer = lock(&session.writer);
            let _ = writer.take();
        }
        state.broadcast(json!({
            "kind": "exit",
            "id": session.id,
            "generation": session.generation,
            "exitCode": code,
            "signal": signal,
        }));
        if !session.persistent {
            state.remove_session(&session);
        }
    });
}

fn session_info(session: &HostSession) -> Value {
    let session_state = lock(&session.state);
    let mut info = json!({
        "id": session.id,
        "cwd": session.cwd,
        "generation": session.generation,
        "replay": session_state.replay.read(),
        "replaySeq": session_state.seq,
        "cols": session_state.cols,
        "rows": session_state.rows,
        "argv": session.argv,
        "title": session.title,
        "labels": *lock(&session.labels),
        "created_ms": session.created_ms,
    });
    if let Some(exit) = session_state.exit {
        info["exitCode"] = json!(exit.code);
        if let Some(signal) = exit.signal {
            info["signal"] = json!(signal);
        }
    }
    info
}

fn session_row(session: &HostSession) -> Value {
    let session_state = lock(&session.state);
    let mut row = json!({
        "id": session.id,
        "cwd": session.cwd,
        "cols": session_state.cols,
        "rows": session_state.rows,
        "argv": session.argv,
        "title": session.title,
        "labels": *lock(&session.labels),
        "created_ms": session.created_ms,
        "running": session_state.exit.is_none(),
    });
    if let Some(exit) = session_state.exit {
        row["exitCode"] = json!(exit.code);
        if let Some(signal) = exit.signal {
            row["signal"] = json!(signal);
        }
    }
    row
}

fn resize_session(session: &Arc<HostSession>, cols: u32, rows: u32) {
    let cols = clamp_dimension(cols as u64);
    let rows = clamp_dimension(rows as u64);
    {
        let mut session_state = lock(&session.state);
        if session_state.cols == cols && session_state.rows == rows {
            return;
        }
        if session_state.exit.is_some() {
            return;
        }
        session_state.cols = cols;
        session_state.rows = rows;
    }
    let writer = lock(&session.writer);
    if let Some(file) = writer.as_ref() {
        let winsize = Winsize {
            ws_row: rows as c_ushort,
            ws_col: cols as c_ushort,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        unsafe {
            ioctl(file.as_raw_fd(), TIOCSWINSZ, &winsize);
        }
    }
}

fn descendant_pids(root: i32) -> Vec<i32> {
    let Ok(output) = ProcessCommand::new("/bin/ps")
        .args(["-axo", "pid=,ppid="])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
    else {
        return Vec::new();
    };
    let text = String::from_utf8_lossy(&output.stdout);
    let mut children: HashMap<i32, Vec<i32>> = HashMap::new();
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let (Some(pid), Some(ppid)) = (parts.next(), parts.next()) else {
            continue;
        };
        if let (Ok(pid), Ok(ppid)) = (pid.parse::<i32>(), ppid.parse::<i32>()) {
            children.entry(ppid).or_default().push(pid);
        }
    }
    let mut found = Vec::new();
    let mut stack = vec![root];
    while let Some(parent) = stack.pop() {
        if let Some(next) = children.get(&parent) {
            for pid in next {
                if *pid != root && !found.contains(pid) {
                    found.push(*pid);
                    stack.push(*pid);
                }
            }
        }
    }
    found
}

fn terminate_session(state: &Arc<HostState>, session: &Arc<HostSession>) {
    session.stop.store(true, Ordering::SeqCst);
    {
        let mut session_state = lock(&session.state);
        session_state.paused = false;
        session.pause_cv.notify_all();
    }
    let exited = lock(&session.state).exit.is_some();
    if exited {
        let mut writer = lock(&session.writer);
        let _ = writer.take();
        return;
    }
    let pids = descendant_pids(session.pid);
    unsafe {
        kill(-session.pid, SIGHUP);
        kill(session.pid, SIGHUP);
    }
    for pid in &pids {
        unsafe {
            kill(*pid, SIGHUP);
            kill(*pid, SIGTERM);
        }
    }
    let session = session.clone();
    let state = state.clone();
    state.pending_terminations.fetch_add(1, Ordering::SeqCst);
    thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut exited = false;
        while Instant::now() < deadline {
            if lock(&session.state).exit.is_some() {
                exited = true;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        if !exited && lock(&session.state).exit.is_none() {
            unsafe {
                kill(-session.pid, SIGKILL);
                kill(session.pid, SIGKILL);
            }
            for pid in pids {
                if unsafe { kill(pid, 0) } == 0 {
                    unsafe {
                        kill(pid, SIGKILL);
                    }
                }
            }
        }
        state.pending_terminations.fetch_sub(1, Ordering::SeqCst);
    });
}

fn handle_open(state: &Arc<HostState>, request: &Value) -> Result<Value, String> {
    let id = request
        .get("id")
        .and_then(Value::as_str)
        .filter(|value| valid_id(value))
        .ok_or_else(|| "terminal id is invalid".to_string())?
        .to_string();
    let cols = clamp_dimension(request.get("cols").and_then(Value::as_u64).unwrap_or(80));
    let rows = clamp_dimension(request.get("rows").and_then(Value::as_u64).unwrap_or(24));
    let restart = request.get("restart").and_then(Value::as_bool).unwrap_or(false);
    let persistent = request
        .get("persistent")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let color_scheme = match request.get("colorScheme").and_then(Value::as_str) {
        Some("dark") => Some("dark"),
        Some("light") => Some("light"),
        Some(_) => return Err("terminal color scheme is invalid".into()),
        None => None,
    };
    let _open_guard = lock(&state.open_lock);
    let existing = lock(&state.sessions).get(&id).cloned();
    if let Some(existing) = existing {
        if !restart {
            {
                let mut session_state = lock(&existing.state);
                if session_state.paused {
                    session_state.paused = false;
                    existing.pause_cv.notify_all();
                }
            }
            resize_session(&existing, cols, rows);
            return Ok(session_info(&existing));
        }
        lock(&state.sessions).remove(&id);
        terminate_session(state, &existing);
    }
    let cwd = resolve_cwd(request.get("cwd").and_then(Value::as_str));
    let shell = default_shell().0;
    let parsed_argv = parse_argv(request.get("argv"))?;
    let recorded_argv = parsed_argv.clone().unwrap_or_default();
    let title = request
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(&id)
        .to_string();
    let labels = request
        .get("labels")
        .filter(|value| value.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    let created_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or(0);
    let (program, args) = match parsed_argv {
        Some(mut argv) if !argv.is_empty() => {
            let program = resolve_program(&argv.remove(0))?;
            (program, argv)
        }
        _ => default_shell(),
    };
    let env = build_environment(request.get("env"), &cwd, color_scheme, &shell)?;
    let (master, pid) = spawn_pty(&program, &args, &env, &cwd, cols, rows)?;
    let reader_file = master
        .try_clone()
        .map_err(|error| format!("terminal master clone failed: {error}"))?;
    let generation = state.next_generation.fetch_add(1, Ordering::SeqCst);
    let session = Arc::new(HostSession {
        id: id.clone(),
        cwd,
        argv: recorded_argv,
        title,
        labels: Mutex::new(labels),
        created_ms,
        persistent,
        generation,
        pid,
        writer: Mutex::new(Some(master)),
        state: Mutex::new(SessionState {
            cols,
            rows,
            paused: false,
            exit: None,
            replay: ReplayBuffer::new(),
            seq: 0,
        }),
        pause_cv: Condvar::new(),
        stop: AtomicBool::new(false),
    });
    state.seen_session.store(true, Ordering::SeqCst);
    lock(&state.sessions).insert(id, session.clone());
    spawn_reader(state.clone(), session.clone(), reader_file);
    spawn_waiter(state.clone(), session.clone());
    Ok(session_info(&session))
}

fn handle_write(state: &Arc<HostState>, request: &Value) -> Result<Value, String> {
    let Some(id) = request.get("id").and_then(Value::as_str) else {
        return Ok(Value::Null);
    };
    let Some(data) = request.get("data").and_then(Value::as_str) else {
        return Ok(Value::Null);
    };
    if data.is_empty() || data.len() > MAX_INPUT_BYTES {
        return Ok(Value::Null);
    }
    let Some(session) = lock(&state.sessions).get(id).cloned() else {
        return Ok(Value::Null);
    };
    let mut writer = lock(&session.writer);
    if let Some(file) = writer.as_mut() {
        let _ = file.write_all(data.as_bytes());
    }
    Ok(Value::Null)
}

fn handle_resize(state: &Arc<HostState>, request: &Value) -> Result<Value, String> {
    let Some(id) = request.get("id").and_then(Value::as_str) else {
        return Ok(Value::Null);
    };
    let cols = request.get("cols").and_then(Value::as_f64).unwrap_or(80.0);
    let rows = request.get("rows").and_then(Value::as_f64).unwrap_or(24.0);
    let cols = if cols.is_finite() && cols >= 1.0 { cols as u64 } else { 1 };
    let rows = if rows.is_finite() && rows >= 1.0 { rows as u64 } else { 1 };
    if let Some(session) = lock(&state.sessions).get(id).cloned() {
        resize_session(&session, clamp_dimension(cols), clamp_dimension(rows));
    }
    Ok(Value::Null)
}

fn handle_pause(state: &Arc<HostState>, request: &Value) -> Result<Value, String> {
    let Some(id) = request.get("id").and_then(Value::as_str) else {
        return Ok(Value::Null);
    };
    let Some(paused) = request.get("paused").and_then(Value::as_bool) else {
        return Ok(Value::Null);
    };
    if let Some(session) = lock(&state.sessions).get(id).cloned() {
        let mut session_state = lock(&session.state);
        if session_state.paused != paused {
            session_state.paused = paused;
            if !paused {
                session.pause_cv.notify_all();
            }
        }
    }
    Ok(Value::Null)
}

fn handle_kill(state: &Arc<HostState>, request: &Value) -> Result<Value, String> {
    let Some(id) = request.get("id").and_then(Value::as_str) else {
        return Ok(json!({"killed": false}));
    };
    let session = lock(&state.sessions).remove(id);
    let Some(session) = session else {
        return Ok(json!({"killed": false}));
    };
    terminate_session(state, &session);
    Ok(json!({"killed": true}))
}

fn handle_kill_all(state: &Arc<HostState>) -> Result<Value, String> {
    let sessions: Vec<Arc<HostSession>> = {
        let mut map = lock(&state.sessions);
        let ids: Vec<String> = map
            .iter()
            .filter(|(_, session)| session.persistent)
            .map(|(id, _)| id.clone())
            .collect();
        ids.into_iter()
            .filter_map(|id| map.remove(&id))
            .collect()
    };
    let running = sessions
        .iter()
        .filter(|session| lock(&session.state).exit.is_none())
        .count();
    for session in sessions {
        terminate_session(state, &session);
    }
    Ok(json!(running))
}

fn handle_list(state: &Arc<HostState>) -> Result<Value, String> {
    let sessions: Vec<Arc<HostSession>> = lock(&state.sessions).values().cloned().collect();
    let rows: Vec<Value> = sessions.iter().map(|session| session_row(session)).collect();
    Ok(Value::Array(rows))
}

fn handle_connection(stream: UnixStream, state: Arc<HostState>) -> Result<(), String> {
    let mut writer = stream
        .try_clone()
        .map_err(|error| format!("terminal socket clone failed: {error}"))?;
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader
        .read_line(&mut line)
        .map_err(|error| format!("terminal request read failed: {error}"))?;
    let request: Value = serde_json::from_str(line.trim())
        .map_err(|error| format!("terminal request parse failed: {error}"))?;
    let command = request.get("cmd").and_then(Value::as_str).unwrap_or("");
    if command == "subscribe" {
        let _ = writer.set_write_timeout(Some(Duration::from_millis(500)));
        let id = state.next_subscriber.fetch_add(1, Ordering::SeqCst);
        let subscriber = Arc::new(Mutex::new(writer));
        if let Err(error) = subscriber
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .write_all(b"{\"ok\":true,\"result\":{\"subscribed\":true}}\n")
        {
            return Err(format!("terminal subscribe failed: {error}"));
        }
        lock(&state.subscribers).insert(id, subscriber);
        let mut sink = [0u8; 64];
        loop {
            match reader.read(&mut sink) {
                Ok(0) | Err(_) => break,
                Ok(_) => continue,
            }
        }
        lock(&state.subscribers).remove(&id);
        let subscribers_empty = lock(&state.subscribers).is_empty();
        if subscribers_empty {
            let ephemeral: Vec<Arc<HostSession>> = {
                let mut map = lock(&state.sessions);
                let ids: Vec<String> = map
                    .iter()
                    .filter(|(_, session)| !session.persistent)
                    .map(|(id, _)| id.clone())
                    .collect();
                ids.into_iter()
                    .filter_map(|id| map.remove(&id))
                    .collect()
            };
            for session in ephemeral {
                terminate_session(&state, &session);
            }
        }
        return Ok(());
    }
    state.active_commands.fetch_add(1, Ordering::SeqCst);
    let _active = ActiveGuard(&state);
    let response = match command {
        "open" => handle_open(&state, &request),
        "write" => handle_write(&state, &request),
        "resize" => handle_resize(&state, &request),
        "pause" => handle_pause(&state, &request),
        "kill" => handle_kill(&state, &request),
        "kill_all" => handle_kill_all(&state),
        "list" => handle_list(&state),
        _ => Err("unknown terminal command".into()),
    };
    let payload = match response {
        Ok(result) => json!({"ok": true, "result": result}),
        Err(error) => json!({"ok": false, "error": error}),
    };
    let mut text = serde_json::to_string(&payload)
        .map_err(|error| format!("terminal response encode failed: {error}"))?;
    text.push('\n');
    writer
        .write_all(text.as_bytes())
        .map_err(|error| format!("terminal response write failed: {error}"))?;
    Ok(())
}

struct ActiveGuard<'a>(&'a HostState);

impl Drop for ActiveGuard<'_> {
    fn drop(&mut self) {
        self.0.active_commands.fetch_sub(1, Ordering::SeqCst);
    }
}

fn bind_host(socket: &Path) -> Result<Option<UnixListener>, String> {
    if UnixStream::connect(socket).is_ok() {
        return Ok(None);
    }
    let _ = std::fs::remove_file(socket);
    match UnixListener::bind(socket) {
        Ok(listener) => {
            let _ = std::fs::set_permissions(socket, std::fs::Permissions::from_mode(0o600));
            Ok(Some(listener))
        }
        Err(error) => {
            if UnixStream::connect(socket).is_ok() {
                Ok(None)
            } else {
                Err(format!("bind {}: {error}", socket.display()))
            }
        }
    }
}

fn run_host(socket: PathBuf) -> Result<(), String> {
    if let Some(parent) = socket.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("terminal host data dir: {error}"))?;
    }
    unsafe {
        umask(0o077);
    }
    let Some(listener) = bind_host(&socket)? else {
        return Ok(());
    };
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("terminal host listener: {error}"))?;
    let state = Arc::new(HostState::new());
    loop {
        match listener.accept() {
            Ok((stream, _)) => {
                let _ = stream.set_nonblocking(false);
                let state = state.clone();
                thread::spawn(move || {
                    let _ = handle_connection(stream, state);
                });
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if state.idle() {
                    break;
                }
                thread::sleep(Duration::from_millis(25));
            }
            Err(_) => thread::sleep(Duration::from_millis(25)),
        }
    }
    Ok(())
}

pub fn run_host_if_requested() -> bool {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() != Some("--terminal-host") {
        return false;
    }
    let Some(socket) = args.next() else {
        eprintln!("terminal host: missing socket path");
        std::process::exit(2);
    };
    if let Err(error) = run_host(PathBuf::from(socket)) {
        eprintln!("terminal host: {error}");
        std::process::exit(1);
    }
    true
}

static HOST_LOCK: LazyLock<tokio::sync::Mutex<()>> =
    LazyLock::new(|| tokio::sync::Mutex::new(()));
struct PumpState {
    alive: Option<Arc<AtomicBool>>,
}

static PUMP: LazyLock<Mutex<PumpState>> = LazyLock::new(|| Mutex::new(PumpState { alive: None }));

fn resolve_socket_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = crate::native_app_data(app)?;
    std::fs::create_dir_all(&dir).map_err(|error| format!("create app data directory: {error}"))?;
    Ok(dir.join("terminal-host.sock"))
}

fn subscribe_socket(socket: &Path) -> Result<(BufReader<UnixStream>, UnixStream), String> {
    let stream = UnixStream::connect(socket)
        .map_err(|error| format!("terminal host unavailable: {error}"))?;
    let mut writer = stream
        .try_clone()
        .map_err(|error| format!("terminal subscribe clone failed: {error}"))?;
    writer
        .write_all(b"{\"cmd\":\"subscribe\"}\n")
        .map_err(|error| format!("terminal subscribe write failed: {error}"))?;
    let mut reader = BufReader::new(stream);
    let mut ack = String::new();
    reader
        .read_line(&mut ack)
        .map_err(|error| format!("terminal subscribe read failed: {error}"))?;
    let parsed: Value = serde_json::from_str(ack.trim())
        .map_err(|error| format!("terminal subscribe parse failed: {error}"))?;
    if parsed.get("ok") != Some(&Value::Bool(true)) {
        return Err("terminal subscribe rejected".into());
    }
    Ok((reader, writer))
}

fn ensure_pump(app: &AppHandle, socket: &Path, force: bool) -> Result<(), String> {
    let mut pump = lock(&PUMP);
    if !force {
        if let Some(alive) = pump.alive.as_ref() {
            if alive.load(Ordering::SeqCst) {
                return Ok(());
            }
        }
    }
    let (mut reader, writer) = subscribe_socket(socket)?;
    let alive = Arc::new(AtomicBool::new(true));
    pump.alive = Some(alive.clone());
    let app_handle = app.clone();
    thread::spawn(move || {
        let _writer = writer;
        loop {
            let mut line = String::new();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let Ok(payload) = serde_json::from_str::<Value>(line.trim()) else {
                        continue;
                    };
                    if payload.get("kind").is_some() {
                        let _ = app_handle.emit_to("main", EVENT_NAME, payload);
                    }
                }
            }
        }
        alive.store(false, Ordering::SeqCst);
    });
    Ok(())
}

async fn ensure_host(app: &AppHandle) -> Result<PathBuf, String> {
    let socket = resolve_socket_path(app)?;
    let _guard = HOST_LOCK.lock().await;
    if UnixStream::connect(&socket).is_ok() {
        ensure_pump(app, &socket, false)?;
        return Ok(socket);
    }
    let exe = std::env::current_exe().map_err(|error| format!("current executable: {error}"))?;
    let mut command = ProcessCommand::new(exe);
    command
        .arg("--terminal-host")
        .arg(&socket)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    unsafe {
        command.pre_exec(|| {
            if setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    command
        .spawn()
        .map_err(|error| format!("start terminal host: {error}"))?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if UnixStream::connect(&socket).is_ok() {
            ensure_pump(app, &socket, true)?;
            return Ok(socket);
        }
        if Instant::now() >= deadline {
            return Err("terminal host did not start".into());
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

async fn send_host_request(socket: PathBuf, payload: Value) -> Result<Value, String> {
    let line = format!(
        "{}\n",
        serde_json::to_string(&payload).map_err(|error| format!("terminal encode: {error}"))?
    );
    tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let stream = UnixStream::connect(&socket)
            .map_err(|error| format!("terminal host unavailable: {error}"))?;
        let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
        let mut writer = stream
            .try_clone()
            .map_err(|error| format!("terminal socket clone failed: {error}"))?;
        writer
            .write_all(line.as_bytes())
            .map_err(|error| format!("terminal request write failed: {error}"))?;
        let mut reader = BufReader::new(stream);
        let mut response = String::new();
        reader
            .read_line(&mut response)
            .map_err(|error| format!("terminal response read failed: {error}"))?;
        let value: Value = serde_json::from_str(response.trim())
            .map_err(|error| format!("terminal response parse failed: {error}"))?;
        if value.get("ok") == Some(&Value::Bool(true)) {
            Ok(value.get("result").cloned().unwrap_or(Value::Null))
        } else {
            Err(value
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("terminal host error")
                .to_string())
        }
    })
    .await
    .map_err(|error| format!("terminal host task failed: {error}"))?
}

async fn host_request(app: &AppHandle, payload: Value) -> Result<Value, String> {
    let mut last_error = String::from("terminal host unavailable");
    for _ in 0..2 {
        match ensure_host(app).await {
            Ok(socket) => match send_host_request(socket, payload.clone()).await {
                Ok(result) => return Ok(result),
                Err(error) => last_error = error,
            },
            Err(error) => last_error = error,
        }
    }
    Err(last_error)
}

async fn host_request_if_running(app: &AppHandle, payload: Value) -> Result<Option<Value>, String> {
    let socket = resolve_socket_path(app)?;
    if UnixStream::connect(&socket).is_err() {
        return Ok(None);
    }
    Ok(Some(send_host_request(socket, payload).await?))
}

#[tauri::command]
pub async fn terminal_start(app: AppHandle, request: Value) -> Result<Value, String> {
    let object = request
        .as_object()
        .ok_or_else(|| "terminal start request must be an object".to_string())?;
    let id = object
        .get("id")
        .and_then(Value::as_str)
        .filter(|value| valid_id(value))
        .ok_or_else(|| "terminal id is invalid".to_string())?;
    let mut payload = json!({"cmd": "open", "id": id});
    for key in [
        "cwd",
        "argv",
        "env",
        "cols",
        "rows",
        "colorScheme",
        "restart",
        "persistent",
        "title",
        "labels",
    ] {
        if let Some(value) = object.get(key) {
            payload[key] = value.clone();
        }
    }
    host_request(&app, payload).await
}

#[tauri::command]
pub async fn terminal_write(app: AppHandle, id: String, data: String) -> Result<(), String> {
    if !valid_id(&id) {
        return Err("terminal id is invalid".into());
    }
    if data.is_empty() || data.len() > MAX_INPUT_BYTES {
        return Ok(());
    }
    let _ = host_request_if_running(&app, json!({"cmd": "write", "id": id, "data": data})).await;
    Ok(())
}

#[tauri::command]
pub async fn terminal_resize(
    app: AppHandle,
    id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    if !valid_id(&id) {
        return Err("terminal id is invalid".into());
    }
    let _ = host_request_if_running(
        &app,
        json!({"cmd": "resize", "id": id, "cols": clamp_dimension(cols as u64), "rows": clamp_dimension(rows as u64)}),
    )
    .await;
    Ok(())
}

#[tauri::command]
pub async fn terminal_pause(app: AppHandle, id: String, paused: bool) -> Result<(), String> {
    if !valid_id(&id) {
        return Err("terminal id is invalid".into());
    }
    let _ = host_request_if_running(&app, json!({"cmd": "pause", "id": id, "paused": paused})).await;
    Ok(())
}

#[tauri::command]
pub fn terminal_label(app: AppHandle, id: String, labels: Value) -> Result<Value, String> {
    if !valid_id(&id) {
        return Err("terminal id is invalid".into());
    }
    if !labels.is_object() {
        return Err("terminal labels must be an object".into());
    }
    let state = app.state::<Arc<HostState>>();
    let session = lock(&state.sessions).get(&id).cloned();
    let Some(session) = session else {
        return Err("terminal session not found".into());
    };
    *lock(&session.labels) = labels;
    Ok(session_info(&session))
}

#[tauri::command]
pub async fn terminal_kill(app: AppHandle, id: String) -> Result<Value, String> {
    if !valid_id(&id) {
        return Err("terminal id is invalid".into());
    }
    Ok(host_request_if_running(&app, json!({"cmd": "kill", "id": id}))
        .await?
        .unwrap_or_else(|| json!({"killed": false})))
}

#[tauri::command]
pub async fn terminal_kill_all(app: AppHandle) -> Result<u32, String> {
    let Some(result) = host_request_if_running(&app, json!({"cmd": "kill_all"})).await? else {
        return Ok(0);
    };
    Ok(result.as_u64().unwrap_or(0).min(u32::MAX as u64) as u32)
}

#[tauri::command]
pub async fn terminal_list(app: AppHandle) -> Result<Value, String> {
    Ok(host_request_if_running(&app, json!({"cmd": "list"}))
        .await?
        .unwrap_or_else(|| Value::Array(Vec::new())))
}
