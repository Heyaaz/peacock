use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::ffi::{CString, OsString};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::os::raw::{c_char, c_int, c_short, c_uint, c_ulong, c_ushort, c_void};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::io::{AsRawFd, FromRawFd, RawFd};
use std::net::Shutdown;
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command as ProcessCommand, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

const EVENT_NAME: &str = "terminal:event";
const REPLAY_LIMIT: usize = 512 * 1024;
const MAX_DIMENSION: u32 = 1000;
const MAX_INPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_ARGV: usize = 256;
const SEND_QUIET: Duration = Duration::from_secs(3);
const DELEGATION_CONFIG_LIMIT: usize = 64 * 1024;
const OSC7501_PREFIX: &str = "\x1b]7501;";

const TIOCSWINSZ: c_ulong = libc::TIOCSWINSZ as c_ulong;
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

pub(crate) fn resolve_program(program: &str) -> Result<String, String> {
    if program.is_empty() || program.len() > 4096 || program.contains('\0') {
        return Err("invalid terminal program".into());
    }
    if program.contains('/') {
        if is_executable(Path::new(program)) {
            return Ok(program.to_string());
        }
        return Err(format!("not an executable file: {program}"));
    }
    let base = crate::login_shell_path()
        .or_else(|| std::env::var("PATH").ok())
        .unwrap_or_default();
    let path_var = crate::runtime_path(&base, home_dir().as_deref());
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
            | "CODEX_HOME"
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

const FALLBACK_UTF8_LOCALE: &str = "en_US.UTF-8";

fn default_locale_region(language: &str) -> Option<&'static str> {
    Some(match language {
        "ar" => "SA",
        "cs" => "CZ",
        "da" => "DK",
        "de" => "DE",
        "el" => "GR",
        "en" => "US",
        "es" => "ES",
        "fi" => "FI",
        "fr" => "FR",
        "he" => "IL",
        "hu" => "HU",
        "it" => "IT",
        "ja" => "JP",
        "ko" => "KR",
        "nb" => "NO",
        "nl" => "NL",
        "no" => "NO",
        "pl" => "PL",
        "pt" => "BR",
        "ru" => "RU",
        "sv" => "SE",
        "th" => "TH",
        "tr" => "TR",
        "uk" => "UA",
        "vi" => "VN",
        "zh" => "CN",
        _ => return None,
    })
}

fn locale_separator(rest: &[u8]) -> bool {
    rest.is_empty() || matches!(rest[0], b'-' | b'_' | b'.' | b'@')
}

fn locale_script(rest: &[u8]) -> Option<usize> {
    (rest.len() >= 5
        && matches!(rest[0], b'-' | b'_')
        && rest[1..5].iter().all(u8::is_ascii_alphabetic))
    .then_some(5)
}

fn locale_region(rest: &[u8]) -> Option<usize> {
    if rest.len() >= 3 && matches!(rest[0], b'-' | b'_') {
        if rest.len() >= 4 && rest[1..4].iter().all(u8::is_ascii_digit) {
            return Some(4);
        }
        if rest[1..3].iter().all(u8::is_ascii_alphabetic) {
            return Some(3);
        }
    }
    None
}

fn parse_locale_name(value: &str) -> Option<(String, Option<String>, Option<String>)> {
    let bytes = value.as_bytes();
    let letters = bytes.iter().take_while(|byte| byte.is_ascii_alphabetic()).count();
    for language_length in [3usize, 2] {
        if letters < language_length {
            continue;
        }
        let rest = &bytes[language_length..];
        let scripts = [locale_script(rest), None];
        for script in scripts {
            let after_script = &rest[script.unwrap_or(0)..];
            let regions = [locale_region(after_script), None];
            for region in regions {
                let after_region = &after_script[region.unwrap_or(0)..];
                if !locale_separator(after_region) {
                    continue;
                }
                let language = value[..language_length].to_ascii_lowercase();
                let script_text = script.map(|_| value[language_length + 1..language_length + 5].to_ascii_lowercase());
                let start = language_length + script.unwrap_or(0) + 1;
                let region_text = region.map(|length| value[start..start + length - 1].to_string());
                return Some((language, script_text, region_text));
            }
        }
    }
    None
}

fn utf8_locale_name(app_locale: Option<&str>) -> String {
    let Some((language, script, region)) = parse_locale_name(app_locale.unwrap_or("").trim()) else {
        return FALLBACK_UTF8_LOCALE.to_string();
    };
    if let Some(region) = region.filter(|value| value.len() == 2 && value.bytes().all(|byte| byte.is_ascii_alphabetic())) {
        return format!("{language}_{}.UTF-8", region.to_ascii_uppercase());
    }
    if language == "zh" && script.as_deref() == Some("hant") {
        return "zh_TW.UTF-8".to_string();
    }
    match default_locale_region(&language) {
        Some(region) => format!("{language}_{region}.UTF-8"),
        None => FALLBACK_UTF8_LOCALE.to_string(),
    }
}

fn has_locale(env: &BTreeMap<String, String>) -> bool {
    ["LANG", "LC_ALL", "LC_CTYPE"]
        .iter()
        .any(|name| env.get(*name).is_some_and(|value| !value.is_empty()))
}

fn build_environment(
    extra: Option<&Value>,
    cwd: &str,
    color_scheme: Option<&str>,
    shell: &str,
    locale: Option<&str>,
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
    let base = crate::login_shell_path()
        .or(host_path)
        .unwrap_or_default();
    let path = crate::runtime_path(&base, home_dir().as_deref());
    if !path.is_empty() {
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
    if !has_locale(&env) {
        env.insert("LANG".into(), utf8_locale_name(locale));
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

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ModeParse {
    Ground,
    Escape,
    Csi,
    Private,
    Bang,
}

#[derive(Clone, Debug)]
struct TerminalModes {
    cursor_visible: bool,
    application_cursor: bool,
    bracketed_paste: bool,
    focus_reporting: bool,
    alt_screen: Option<u32>,
    mouse_protocol: Option<u32>,
    mouse_encoding: Option<u32>,
    parse: ModeParse,
    params: String,
}

impl TerminalModes {
    fn new() -> Self {
        Self {
            cursor_visible: true,
            application_cursor: false,
            bracketed_paste: false,
            focus_reporting: false,
            alt_screen: None,
            mouse_protocol: None,
            mouse_encoding: None,
            parse: ModeParse::Ground,
            params: String::new(),
        }
    }

    fn feed(&mut self, text: &str) {
        for byte in text.bytes() {
            self.step(byte);
        }
    }

    fn step(&mut self, byte: u8) {
        if byte == 0x1b {
            self.parse = ModeParse::Escape;
            return;
        }
        match self.parse {
            ModeParse::Ground => {}
            ModeParse::Escape => {
                if byte == b'c' {
                    self.reset();
                }
                self.parse = if byte == b'[' { ModeParse::Csi } else { ModeParse::Ground };
            }
            ModeParse::Csi => {
                self.params.clear();
                self.parse = match byte {
                    b'?' => ModeParse::Private,
                    b'!' => ModeParse::Bang,
                    _ => ModeParse::Ground,
                };
            }
            ModeParse::Bang => {
                if byte == b'p' {
                    self.cursor_visible = true;
                    self.application_cursor = false;
                }
                self.parse = ModeParse::Ground;
            }
            ModeParse::Private => {
                if byte.is_ascii_digit() || byte == b';' || byte == b':' {
                    if self.params.len() < 256 {
                        self.params.push(byte as char);
                    }
                    return;
                }
                if byte == b'h' || byte == b'l' {
                    let params = std::mem::take(&mut self.params);
                    self.apply(&params, byte == b'h');
                }
                self.parse = ModeParse::Ground;
            }
        }
    }

    fn restore(&self) -> String {
        let mut sequences = String::new();
        let mut set = |mode: u32, on: bool| {
            sequences.push_str(&format!("\x1b[?{mode}{}", if on { 'h' } else { 'l' }));
        };
        if let Some(mode) = self.alt_screen {
            set(mode, true);
        }
        if !self.cursor_visible {
            set(25, false);
        }
        if self.application_cursor {
            set(1, true);
        }
        if self.bracketed_paste {
            set(2004, true);
        }
        if self.focus_reporting {
            set(1004, true);
        }
        if let Some(mode) = self.mouse_protocol {
            set(mode, true);
        }
        if let Some(mode) = self.mouse_encoding {
            set(mode, true);
        }
        sequences
    }

    fn reset(&mut self) {
        self.cursor_visible = true;
        self.application_cursor = false;
        self.bracketed_paste = false;
        self.focus_reporting = false;
        self.alt_screen = None;
        self.mouse_protocol = None;
        self.mouse_encoding = None;
    }

    fn apply(&mut self, params: &str, on: bool) {
        for param in params.split(';') {
            let mode = param.split(':').next().unwrap_or("");
            if !mode.is_empty() && mode.bytes().all(|byte| byte.is_ascii_digit()) {
                if let Ok(mode) = mode.parse::<u32>() {
                    self.set(mode, on);
                }
            }
        }
    }

    fn set(&mut self, mode: u32, on: bool) {
        match mode {
            1 => self.application_cursor = on,
            25 => self.cursor_visible = on,
            47 | 1047 | 1049 => self.alt_screen = on.then_some(mode),
            1000 | 1002 | 1003 => {
                if on {
                    self.mouse_protocol = Some(mode);
                } else if self.mouse_protocol == Some(mode) {
                    self.mouse_protocol = None;
                }
            }
            1005 | 1006 | 1015 => {
                if on {
                    self.mouse_encoding = Some(mode);
                } else if self.mouse_encoding == Some(mode) {
                    self.mouse_encoding = None;
                }
            }
            1004 => self.focus_reporting = on,
            2004 => self.bracketed_paste = on,
            _ => {}
        }
    }
}

struct ReplayBuffer {
    text: String,
    limit: usize,
    dropped: TerminalModes,
    trimmed: bool,
}

impl ReplayBuffer {
    fn new() -> Self {
        Self::with_limit(REPLAY_LIMIT)
    }

    fn with_limit(limit: usize) -> Self {
        Self {
            text: String::new(),
            limit,
            dropped: TerminalModes::new(),
            trimmed: false,
        }
    }

    fn push(&mut self, chunk: &str) {
        self.text.push_str(chunk);
        if self.text.len() <= self.limit {
            return;
        }
        let mut cut = self.text.len() - self.limit;
        while cut < self.text.len() && !self.text.is_char_boundary(cut) {
            cut += 1;
        }
        if let Some(offset) = self.text[cut..].find('\n') {
            if offset < 4096 {
                cut += offset + 1;
            }
        }
        self.dropped.feed(&self.text[..cut]);
        let bytes = self.text.as_bytes();
        while self.dropped.parse != ModeParse::Ground && cut < bytes.len() {
            self.dropped.step(bytes[cut]);
            cut += 1;
        }
        while cut < self.text.len() && !self.text.is_char_boundary(cut) {
            cut += 1;
        }
        self.text.drain(..cut);
        self.trimmed = true;
    }

    fn read(&self) -> String {
        if !self.trimmed {
            return self.text.clone();
        }
        let mut restored = self.dropped.restore();
        restored.push_str(&self.text);
        restored
    }
}

#[derive(Clone, Copy)]
struct ExitInfo {
    code: i32,
    signal: Option<u32>,
}

fn normalize_osc_state(raw: &str) -> Option<&'static str> {
    let normalized = raw.trim().to_ascii_lowercase().replace([' ', '-'], "_");
    match normalized.as_str() {
        "needs_you" | "need_you" | "waiting" | "attention" | "prompt" | "blocked" => {
            Some("needs_you")
        }
        "working" | "running" | "busy" | "thinking" => Some("working"),
        "done" | "completed" | "finished" | "success" => Some("done"),
        "idle" | "clear" | "ready" => Some("idle"),
        "error" | "failed" => Some("error"),
        _ => None,
    }
}

struct Osc7501Record {
    status: Value,
    id: Option<String>,
    clear: bool,
}

fn is_colon_record(payload: &str) -> bool {
    payload
        .get(..6)
        .is_some_and(|head| head.eq_ignore_ascii_case("state="))
        && !payload.contains([';', ','])
        && payload.contains(':')
        && payload.split(':').all(|part| {
            part.split_once('=').is_some_and(|(key, value)| {
                !key.is_empty()
                    && key.chars().all(|ch| ch.is_ascii_alphabetic() || ch == '_')
                    && !value.contains('=')
            })
        })
}

fn osc_text(value: Option<&str>, limit: usize) -> Option<String> {
    value
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(|text| text.chars().take(limit).collect())
}

fn parse_osc7501_record(payload: &str) -> Option<Osc7501Record> {
    let trimmed = payload.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (raw_state, msg, kind, id) = if trimmed.starts_with('{') {
        let value: Value = serde_json::from_str(trimmed).ok()?;
        let field = |key: &str| value.get(key).and_then(Value::as_str);
        (
            field("state")?.to_string(),
            osc_text(field("msg"), 200),
            osc_text(field("kind"), 32),
            osc_text(field("id"), 128),
        )
    } else if !trimmed.contains(['=', ';', ',']) {
        (trimmed.to_string(), None, None, None)
    } else {
        let separators: &[char] = if is_colon_record(trimmed) {
            &[':']
        } else {
            &[';', ',']
        };
        let (mut state, mut msg, mut kind, mut id) = (None, None, None, None);
        for part in trimmed.split(separators) {
            let Some((key, value)) = part.split_once('=') else {
                continue;
            };
            match key.trim().to_ascii_lowercase().as_str() {
                "state" => state = Some(value.trim().to_string()),
                "msg" => msg = osc_text(Some(value), 200),
                "kind" => kind = osc_text(Some(value), 32),
                "id" => id = osc_text(Some(value), 128),
                _ => {}
            }
        }
        (state?, msg, kind, id)
    };
    let status = match normalize_osc_state(&raw_state)? {
        "needs_you" => {
            let mut object = serde_json::Map::new();
            object.insert("state".into(), json!("blocked"));
            object.insert(
                "kind".into(),
                json!(kind.unwrap_or_else(|| "permission".to_string())),
            );
            if let Some(msg) = msg {
                object.insert("msg".into(), json!(msg));
            }
            if let Some(id) = &id {
                object.insert("id".into(), json!(id));
            }
            Value::Object(object)
        }
        state => json!({"state": state}),
    };
    Some(Osc7501Record {
        status,
        id,
        clear: raw_state.trim().eq_ignore_ascii_case("clear"),
    })
}

#[cfg(test)]
fn parse_osc7501_status(payload: &str) -> Option<Value> {
    parse_osc7501_record(payload).map(|record| record.status)
}

struct Osc7501Scanner {
    tail: String,
    chat: Option<Value>,
    dialogs: Vec<(String, Value)>,
}

impl Osc7501Scanner {
    fn new() -> Self {
        Self {
            tail: String::new(),
            chat: None,
            dialogs: Vec::new(),
        }
    }

    fn settle(&mut self, record: Osc7501Record) -> Option<Value> {
        let Osc7501Record { status, id, clear } = record;
        let blocked = status.get("state").and_then(Value::as_str) == Some("blocked");
        if let Some(id) = id.filter(|_| clear || blocked) {
            let open = self.dialogs.len();
            self.dialogs.retain(|(known, _)| *known != id);
            if !clear {
                self.dialogs.push((id, status.clone()));
                return Some(status);
            }
            if self.dialogs.len() == open {
                return None;
            }
            return Some(
                self.dialogs
                    .last()
                    .map(|(_, dialog)| dialog.clone())
                    .or_else(|| self.chat.clone())
                    .unwrap_or_else(|| json!({"state": "working"})),
            );
        }
        if clear {
            self.dialogs.clear();
            self.chat = None;
            return Some(status);
        }
        self.chat = Some(status.clone());
        self.dialogs.is_empty().then_some(status)
    }

    fn feed(&mut self, chunk: &str) -> Vec<Value> {
        if self.tail.is_empty() && !chunk.contains('\x1b') {
            return Vec::new();
        }
        let combined = format!("{}{}", self.tail, chunk);
        self.tail.clear();
        let mut statuses = Vec::new();
        let mut cursor = 0usize;
        while let Some(offset) = combined[cursor..].find(OSC7501_PREFIX) {
            let start = cursor + offset;
            let body_start = start + OSC7501_PREFIX.len();
            let bytes = combined.as_bytes();
            let mut index = body_start;
            let mut found = None;
            while index < bytes.len() {
                if bytes[index] == 0x07 {
                    found = Some((index, index + 1));
                    break;
                }
                if bytes[index] == 0x1b {
                    if index + 1 >= bytes.len() {
                        break;
                    }
                    if bytes[index + 1] == b'\\' {
                        found = Some((index, index + 2));
                        break;
                    }
                }
                index += 1;
            }
            let Some((payload_end, after)) = found else {
                let tail = &combined[start..];
                if tail.len() <= 512 {
                    self.tail = tail.to_string();
                }
                return statuses;
            };
            if let Some(status) = parse_osc7501_record(&combined[body_start..payload_end])
                .and_then(|record| self.settle(record))
            {
                statuses.push(status);
            }
            cursor = after;
        }
        let trailing = &combined[cursor..];
        if let Some(escape) = trailing.rfind('\x1b') {
            if trailing.len() - escape <= OSC7501_PREFIX.len() {
                self.tail = trailing[escape..].to_string();
            }
        }
        statuses
    }
}

fn quiet_remaining(now: Instant, last_input: Option<Instant>, quiet: Duration) -> Option<Duration> {
    let last = last_input?;
    let elapsed = now.saturating_duration_since(last);
    (elapsed < quiet).then(|| quiet - elapsed)
}

fn bracketed_paste(text: &str) -> String {
    let safe: String = text.chars().filter(|ch| *ch != '\x1b').collect();
    format!("\x1b[200~{safe}\x1b[201~\r")
}

struct InputState {
    holding: bool,
    held: Vec<String>,
    last_input: Option<Instant>,
    seq: u64,
    submit_seq: u64,
    submit_at: Option<Instant>,
    typed: Option<usize>,
    line: Option<String>,
    submitted: Option<String>,
    cols: u32,
    pasted: bool,
    submitted_pasted: bool,
    recent: VecDeque<(u64, String)>,
    blind_seq: Option<u64>,
    stash_seq: Option<u64>,
}

impl InputState {
    fn new() -> Self {
        Self {
            holding: false,
            held: Vec::new(),
            last_input: None,
            seq: 0,
            submit_seq: 0,
            submit_at: None,
            typed: Some(0),
            line: Some(String::new()),
            submitted: None,
            cols: 80,
            pasted: false,
            submitted_pasted: false,
            recent: VecDeque::new(),
            blind_seq: None,
            stash_seq: None,
        }
    }

    fn note(&mut self, data: &str) -> Option<(u64, InputKey)> {
        let key = classify_input(data);
        if key == InputKey::Submit {
            self.typed = Some(0);
        } else {
            self.typed = self.typed.and_then(|typed| count_typed(typed, data));
        }
        if let Some(mut line) = self.line.take() {
            if let Some(followed) = follow_line(&mut line, data, self.cols) {
                self.pasted |= followed.pasted;
                if followed.deleted && key != InputKey::Submit {
                    self.typed = countable(&line);
                }
                self.line = Some(line).filter(|line| line.len() <= MAX_INPUT_BYTES);
            }
        }
        if key == InputKey::Reply {
            return None;
        }
        self.seq += 1;
        if stashes(data) {
            self.stash_seq = Some(self.seq);
        }
        if key == InputKey::Submit {
            self.submit_seq = self.seq;
            self.submit_at = Some(Instant::now());
            self.note_submit();
        }
        Some((self.seq, key))
    }

    fn note_submit(&mut self) {
        let line = self.line.take();
        if line.is_none() {
            self.blind_seq = Some(self.seq);
        }
        self.submitted = line.as_deref().and_then(submit_hash);
        self.submitted_pasted = self.pasted;
        if let Some(hash) = &self.submitted {
            self.recent.push_back((self.seq, hash.clone()));
            if self.recent.len() > RECENT_SUBMITS {
                self.recent.pop_front();
            }
        }
        let continued = line.and_then(|line| line.strip_suffix('\\').map(|kept| format!("{kept}\n")));
        self.pasted &= continued.is_some();
        self.line = Some(continued.unwrap_or_default());
    }

    fn row(&self) -> Value {
        let mut row = json!({"seq": self.seq, "submitSeq": self.submit_seq});
        if let Some(at) = self.submit_at {
            row["submitAgeMs"] = json!(at.elapsed().as_millis() as u64);
        }
        if let Some(typed) = self.typed {
            row["typed"] = json!(typed);
        }
        if let Some(hash) = &self.submitted {
            row["submitHash"] = json!(hash);
            let same: Vec<u64> = self.recent.iter().filter(|(_, seen)| seen == hash).map(|(seq, _)| *seq).collect();
            row["submitSame"] = json!(same);
            if self.submitted_pasted {
                row["submitPasted"] = json!(true);
            }
        }
        if let Some(seq) = self.blind_seq {
            row["blindSeq"] = json!(seq);
        }
        if let Some(seq) = self.stash_seq {
            row["stashSeq"] = json!(seq);
        }
        row
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum InputKey {
    Reply,
    Submit,
    Escape,
    Text,
}

impl InputKey {
    fn name(self) -> &'static str {
        match self {
            InputKey::Reply => "reply",
            InputKey::Submit => "submit",
            InputKey::Escape => "escape",
            InputKey::Text => "text",
        }
    }
}

fn string_reply_length(bytes: &[u8], bell: bool) -> Option<usize> {
    let mut index = 2;
    while index < bytes.len() {
        if bell && bytes[index] == 0x07 {
            return Some(index + 1);
        }
        if bytes[index] == 0x1b {
            return (bytes.get(index + 1) == Some(&b'\\')).then_some(index + 2);
        }
        index += 1;
    }
    None
}

fn csi_reply_length(bytes: &[u8]) -> Option<usize> {
    let mut index = 2;
    let prefix = bytes.get(index).copied().filter(|byte| matches!(byte, b'<'..=b'?'));
    if prefix.is_some() {
        index += 1;
    }
    let params = index;
    while bytes.get(index).is_some_and(|byte| matches!(byte, b'0'..=b'9' | b';' | b':')) {
        index += 1;
    }
    let digits = index > params;
    let separated = bytes[params..index].contains(&b';');
    let released = prefix.is_none()
        && bytes[params..index]
            .split(|byte| *byte == b';')
            .nth(1)
            .is_some_and(|field| field.ends_with(b":3"));
    let dollar = bytes.get(index) == Some(&b'$');
    while bytes.get(index).is_some_and(|byte| (0x20..=0x2f).contains(byte)) {
        index += 1;
    }
    let end = *bytes.get(index)?;
    let length = index + 1;
    let reply = match (prefix, end) {
        (Some(b'<'), b'M' | b'm') => true,
        (None, b'M') if !digits => return (bytes.len() >= length + 3).then_some(length + 3),
        (None, b'M') => true,
        (None, b'I' | b'O') => !digits,
        (None | Some(b'?'), b'R') => separated,
        (Some(b'?' | b'>' | b'='), b'c') => true,
        (None | Some(b'?'), b'n') => digits,
        (None, b't') => digits,
        (None | Some(b'?'), b'y') => dollar,
        (Some(b'?'), b'u') => true,
        (None, b'u' | b'~' | b'A'..=b'F' | b'H' | b'P' | b'Q' | b'S') => released,
        _ => false,
    };
    reply.then_some(length)
}

fn reply_length(bytes: &[u8]) -> Option<usize> {
    if bytes.first() != Some(&0x1b) {
        return None;
    }
    match bytes.get(1)? {
        b'[' => csi_reply_length(bytes),
        b']' => string_reply_length(bytes, true),
        b'P' | b'_' | b'^' => string_reply_length(bytes, false),
        _ => None,
    }
}

fn mouse_press(report: &[u8]) -> bool {
    let number = |digits: &[u8]| -> Option<u32> {
        std::str::from_utf8(digits).ok()?.split(';').next()?.parse().ok()
    };
    let button = match report {
        [0x1b, b'[', b'M', button, ..] => u32::from(*button).checked_sub(32),
        [0x1b, b'[', b'<', rest @ .., b'M'] => number(rest),
        [0x1b, b'[', rest @ .., b'M'] => number(rest).and_then(|code| code.checked_sub(32)),
        _ => None,
    };
    button.is_some_and(|button| button & 96 == 0)
}

fn answers_only(data: &str) -> bool {
    let mut rest = data.as_bytes();
    while !rest.is_empty() {
        match reply_length(rest) {
            Some(length) if !mouse_press(&rest[..length]) => rest = &rest[length..],
            _ => return false,
        }
    }
    true
}

fn count_typed(mut typed: usize, data: &str) -> Option<usize> {
    let bytes = data.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if let Some(length) = reply_length(&bytes[index..]) {
            if typed > 0 && mouse_press(&bytes[index..index + length]) {
                return None;
            }
            index += length;
            continue;
        }
        let key = data.get(index..)?.chars().next()?;
        match key {
            '\x7f' => typed = typed.saturating_sub(1),
            '/' | '!' | '@' | '#' | '$' | '?' if typed == 0 => return None,
            ' '..='~' | '\u{ac00}'..='\u{d7a3}' => typed += 1,
            _ => return None,
        }
        index += key.len_utf8();
    }
    Some(typed)
}

const NEWLINE_KEYS: [&str; 5] = ["\n", "\x1b\r", "\x1b[13;2u", "\x1b[13;3u", "\x1b[27;2;13~"];
const ENTER_KEYS: [&str; 3] = ["\r", "\x1b[13u", "\x1b[13;1u"];
const BACKSPACE_KEYS: [&str; 4] = ["\x7f", "\x1b[127u", "\x1b[127;1:1u", "\x1b[127;1:2u"];
const CLEAR_KEYS: [&str; 2] = ["\x15", "\x1b[117;5u"];
const WORD_KEYS: [&str; 4] = ["\x17", "\x1b[119;5u", "\x1b\x7f", "\x1b[127;3u"];
const STASH_KEYS: [&str; 2] = ["\x13", "\x1b[115;5u"];
const MODE_KEYS: [char; 6] = ['/', '!', '#', '@', '$', '?'];
const PASTE_START: &str = "\x1b[200~";
const PASTE_END: &str = "\x1b[201~";
const WRAP_MARGIN: usize = 10;
const RECENT_SUBMITS: usize = 64;

struct Followed {
    deleted: bool,
    pasted: bool,
}

fn hangul(ch: char) -> bool {
    ('\u{ac00}'..='\u{d7a3}').contains(&ch)
}

fn countable(line: &str) -> Option<usize> {
    let plain = !line.starts_with(MODE_KEYS) && line.chars().all(|ch| matches!(ch, ' '..='~') || hangul(ch));
    plain.then(|| line.chars().count())
}

fn clear_line(line: &mut String, cols: u32) -> Option<()> {
    let width: usize = line.chars().map(|ch| if ch.is_ascii() { 1 } else { 2 }).sum();
    if line.starts_with(MODE_KEYS) || line.contains('\n') || width + WRAP_MARGIN >= cols as usize {
        return None;
    }
    line.clear();
    Some(())
}

fn delete_word(line: &mut String) -> Option<()> {
    if line.starts_with(MODE_KEYS) {
        return None;
    }
    let Some(last) = line.chars().next_back() else {
        return Some(());
    };
    let start = if last.is_ascii_alphanumeric() {
        line.trim_end_matches(|ch: char| ch.is_ascii_alphanumeric()).len()
    } else if hangul(last) {
        line.trim_end_matches(hangul).len()
    } else {
        return None;
    };
    if line[..start].chars().next_back().is_some_and(|ch| ch != ' ') {
        return None;
    }
    line.truncate(start);
    Some(())
}

fn stashes(data: &str) -> bool {
    let mut parts = data.split(PASTE_START);
    let typed = parts.next().into_iter().chain(parts.filter_map(|part| part.split_once(PASTE_END).map(|(_, after)| after)));
    typed.into_iter().any(|text| STASH_KEYS.iter().any(|key| text.contains(key)))
}

fn follow_line(line: &mut String, data: &str, cols: u32) -> Option<Followed> {
    let mut followed = Followed { deleted: false, pasted: false };
    let mut rest = data;
    let known = |keys: &[&'static str], rest: &str| keys.iter().find(|key| rest.starts_with(**key)).map(|key| key.len());
    while let Some(key) = rest.chars().next() {
        let length = if let Some(pasted) = rest.strip_prefix(PASTE_START) {
            let (pasted, after) = pasted.split_once(PASTE_END)?;
            line.push_str(&pasted.replace("\r\n", "\n").replace('\r', "\n"));
            followed.pasted = true;
            rest.len() - after.len()
        } else if let Some(length) = known(&NEWLINE_KEYS, rest) {
            line.push('\n');
            length
        } else if let Some(length) = known(&BACKSPACE_KEYS, rest) {
            line.pop();
            length
        } else if let Some(length) = known(&CLEAR_KEYS, rest) {
            clear_line(line, cols)?;
            followed.deleted = true;
            length
        } else if let Some(length) = known(&WORD_KEYS, rest) {
            delete_word(line)?;
            followed.deleted = true;
            length
        } else if let Some(length) = known(&ENTER_KEYS, rest) {
            if classify_input(&rest[length..]) != InputKey::Reply {
                return None;
            }
            length
        } else if let Some(length) = reply_length(rest.as_bytes()) {
            if !line.is_empty() && mouse_press(&rest.as_bytes()[..length]) {
                return None;
            }
            length
        } else if key.is_control() {
            return None;
        } else {
            line.push(key);
            key.len_utf8()
        };
        rest = rest.get(length..).unwrap_or_default();
    }
    Some(followed)
}

fn submit_hash(line: &str) -> Option<String> {
    use sha2::{Digest, Sha256};
    let text = line.trim();
    (!text.is_empty()).then(|| Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect())
}

fn classify_input(data: &str) -> InputKey {
    let mut rest = data.as_bytes();
    let mut typed = Vec::new();
    while !rest.is_empty() {
        let length = reply_length(rest);
        if let Some(length) = length {
            rest = &rest[length..];
            continue;
        }
        typed.push(rest[0]);
        rest = &rest[1..];
    }
    match typed.as_slice() {
        [] => InputKey::Reply,
        b"\x1b" | b"\x03" | b"\x1b[27u" | b"\x1b[27;1u" => InputKey::Escape,
        b"\x1b[13u" | b"\x1b[13;1u" => InputKey::Submit,
        keys if keys.ends_with(b"\r") && !keys.ends_with(b"\x1b\r") => InputKey::Submit,
        _ => InputKey::Text,
    }
}

struct SessionState {
    cols: u32,
    rows: u32,
    paused: bool,
    exit: Option<ExitInfo>,
    reader_done: bool,
    replay: ReplayBuffer,
    seq: u64,
    reported: bool,
    status: Option<Value>,
    turn: u64,
    osc: Osc7501Scanner,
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
    send_lock: Mutex<()>,
    input: Mutex<InputState>,
    input_cv: Condvar,
    screen_waiters: AtomicUsize,
}

const SUBSCRIBER_QUEUE_CAPACITY: usize = 512;
const OUTPUT_COALESCE_WINDOW: Duration = Duration::from_millis(12);
const OUTPUT_COALESCE_MAX_BYTES: usize = 32 * 1024;
const OUTPUT_IDLE_THRESHOLD: Duration = Duration::from_millis(16);
const PTY_BURST_MIN: usize = 512;
const PTY_BURST_WAIT_MS: c_int = 1;
const PTY_BURST_CAP: Duration = Duration::from_millis(4);

struct SubscriberHandle {
    sender: std::sync::mpsc::SyncSender<Arc<str>>,
    stream: UnixStream,
}

impl SubscriberHandle {
    fn shutdown(&self) {
        let _ = self.stream.shutdown(Shutdown::Both);
    }
}

struct HostState {
    sessions: Mutex<HashMap<String, Arc<HostSession>>>,
    subscribers: Mutex<HashMap<u64, SubscriberHandle>>,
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

    fn add_subscriber(self: &Arc<Self>, id: u64, writer: UnixStream) -> Result<(), String> {
        self.add_subscriber_with_capacity(id, writer, SUBSCRIBER_QUEUE_CAPACITY)
    }

    fn add_subscriber_with_capacity(
        self: &Arc<Self>,
        id: u64,
        writer: UnixStream,
        capacity: usize,
    ) -> Result<(), String> {
        let control = writer
            .try_clone()
            .map_err(|error| format!("terminal subscriber clone failed: {error}"))?;
        let (sender, receiver) = std::sync::mpsc::sync_channel::<Arc<str>>(capacity);
        lock(&self.subscribers).insert(
            id,
            SubscriberHandle {
                sender,
                stream: control,
            },
        );
        let state = Arc::clone(self);
        thread::spawn(move || {
            let mut writer = writer;
            for line in receiver {
                if writer.write_all(line.as_bytes()).is_err() {
                    let _ = writer.shutdown(Shutdown::Both);
                    lock(&state.subscribers).remove(&id);
                    break;
                }
            }
        });
        Ok(())
    }

    fn broadcast(&self, event: Value) {
        if lock(&self.subscribers).is_empty() {
            return;
        }
        let Ok(mut line) = serde_json::to_string(&event) else {
            return;
        };
        line.push('\n');
        let line: Arc<str> = Arc::from(line);
        let mut dropped = Vec::new();
        {
            let mut map = lock(&self.subscribers);
            let mut dead = Vec::new();
            for (&id, subscriber) in map.iter() {
                if subscriber.sender.try_send(Arc::clone(&line)).is_err() {
                    dead.push(id);
                }
            }
            for id in dead {
                if let Some(subscriber) = map.remove(&id) {
                    dropped.push(subscriber);
                }
            }
        }
        for subscriber in dropped {
            subscriber.shutdown();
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
        let reports = session_state.osc.feed(&text);
        for status in reports {
            let next_state = status.get("state").and_then(Value::as_str).unwrap_or("");
            let previous_state = session_state
                .status
                .as_ref()
                .and_then(|value| value.get("state"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if next_state == "working" && previous_state != "working" {
                session_state.turn += 1;
            }
            session_state.reported = true;
            session_state.status = Some(status);
        }
        session_state.seq
    };
    if session.screen_waiters.load(Ordering::Acquire) > 0 {
        session.input_cv.notify_all();
    }
    state.broadcast(json!({
        "kind": "output",
        "id": session.id,
        "generation": session.generation,
        "data": text,
        "seq": seq,
    }));
}

fn drain_utf8_into(pending: &mut Vec<u8>, out: &mut String) {
    if pending.is_empty() {
        return;
    }
    let mut cursor = 0;
    while cursor < pending.len() {
        match std::str::from_utf8(&pending[cursor..]) {
            Ok(valid) => {
                out.push_str(valid);
                cursor = pending.len();
                break;
            }
            Err(error) => {
                let valid_len = error.valid_up_to();
                if valid_len > 0 {
                    let valid = unsafe {
                        std::str::from_utf8_unchecked(&pending[cursor..cursor + valid_len])
                    };
                    out.push_str(valid);
                    cursor += valid_len;
                }
                match error.error_len() {
                    Some(invalid_len) => {
                        let take = invalid_len.max(1).min(pending.len() - cursor);
                        out.push('\u{FFFD}');
                        cursor += take;
                    }
                    None => break,
                }
            }
        }
    }
    if cursor == pending.len() {
        pending.clear();
    } else if cursor > 0 {
        pending.drain(..cursor);
    }
}

#[cfg(test)]
fn flush_utf8<F: FnMut(String)>(pending: &mut Vec<u8>, mut emit: F) {
    let mut text = String::new();
    drain_utf8_into(pending, &mut text);
    if !text.is_empty() {
        emit(text);
    }
}

struct OutputCoalescer {
    pending_utf8: Vec<u8>,
    buffer: String,
    buffered_since: Option<Instant>,
    last_flush: Option<Instant>,
    pending_osc7501: bool,
}

impl OutputCoalescer {
    fn new() -> Self {
        Self {
            pending_utf8: Vec::new(),
            buffer: String::new(),
            buffered_since: None,
            last_flush: None,
            pending_osc7501: false,
        }
    }

    fn push(&mut self, bytes: &[u8], now: Instant) -> Option<String> {
        let was_empty = self.buffer.is_empty();
        let prev_len = self.buffer.len();
        self.pending_utf8.extend_from_slice(bytes);
        drain_utf8_into(&mut self.pending_utf8, &mut self.buffer);
        if self.buffer.len() == prev_len {
            return None;
        }
        let mut scan_start = prev_len.saturating_sub(OSC7501_PREFIX.len());
        while scan_start > 0 && !self.buffer.is_char_boundary(scan_start) {
            scan_start -= 1;
        }
        let added = &self.buffer[scan_start..];
        let mut flush_for_osc = false;
        if let Some(first) = added.find(OSC7501_PREFIX) {
            let last = added.rfind(OSC7501_PREFIX).unwrap_or(first);
            let last_tail = &added[last + OSC7501_PREFIX.len()..];
            let last_complete = last_tail.contains('\x07') || last_tail.contains("\x1b\\");
            self.pending_osc7501 = !last_complete;
            if last_complete || last > first {
                flush_for_osc = true;
            }
        } else if self.pending_osc7501 && (added.contains('\x07') || added.contains("\x1b\\")) {
            self.pending_osc7501 = false;
            flush_for_osc = true;
        }
        if was_empty {
            self.buffered_since = Some(now);
        }
        let idle = self
            .last_flush
            .map_or(true, |last| now.saturating_duration_since(last) >= OUTPUT_IDLE_THRESHOLD);
        if (was_empty && idle)
            || flush_for_osc
            || self.buffer.len() >= OUTPUT_COALESCE_MAX_BYTES
            || self
                .buffered_since
                .is_some_and(|since| now.saturating_duration_since(since) >= OUTPUT_COALESCE_WINDOW)
        {
            return self.take_buffer(now);
        }
        None
    }

    fn poll_timeout_ms(&self, now: Instant, exited: bool) -> c_int {
        if exited {
            return 0;
        }
        if let Some(since) = self.buffered_since {
            let elapsed = now.saturating_duration_since(since);
            if elapsed >= OUTPUT_COALESCE_WINDOW {
                return 0;
            }
            let remaining = OUTPUT_COALESCE_WINDOW - elapsed;
            return remaining.as_millis().clamp(1, 50) as c_int;
        }
        50
    }

    fn flush_if_due(&mut self, now: Instant) -> Option<String> {
        let due = self
            .buffered_since
            .is_some_and(|since| now.saturating_duration_since(since) >= OUTPUT_COALESCE_WINDOW);
        if due {
            return self.take_buffer(now);
        }
        None
    }

    fn flush_now(&mut self, now: Instant) -> Option<String> {
        self.take_buffer(now)
    }

    fn flush_all_lossy(&mut self, now: Instant) -> Option<String> {
        if !self.pending_utf8.is_empty() {
            let lossy = String::from_utf8_lossy(&self.pending_utf8);
            self.buffer.push_str(&lossy);
            self.pending_utf8.clear();
        }
        self.take_buffer(now)
    }

    fn take_buffer(&mut self, now: Instant) -> Option<String> {
        self.buffered_since = None;
        if self.buffer.is_empty() {
            return None;
        }
        self.last_flush = Some(now);
        Some(std::mem::take(&mut self.buffer))
    }
}

fn read_burst(fd: c_int, buffer: &mut [u8], first: usize) -> usize {
    let mut filled = first;
    if filled < PTY_BURST_MIN {
        return filled;
    }
    let deadline = Instant::now() + PTY_BURST_CAP;
    while filled < buffer.len() && Instant::now() < deadline {
        let mut poll_fd = PollFd {
            fd,
            events: POLLIN,
            revents: 0,
        };
        if unsafe { poll(&mut poll_fd, 1, PTY_BURST_WAIT_MS) } <= 0 {
            break;
        }
        let count = unsafe {
            read(
                fd,
                buffer.as_mut_ptr().add(filled) as *mut c_void,
                buffer.len() - filled,
            )
        };
        if count <= 0 {
            break;
        }
        filled += count as usize;
    }
    filled
}

fn spawn_reader(state: Arc<HostState>, session: Arc<HostSession>, master: File) {
    thread::spawn(move || {
        let fd = master.as_raw_fd();
        let mut coalescer = OutputCoalescer::new();
        let mut buffer = [0u8; 32768];
        loop {
            let exited = {
                let mut session_state = lock(&session.state);
                if session_state.paused
                    && session_state.exit.is_none()
                    && !session.stop.load(Ordering::SeqCst)
                {
                    drop(session_state);
                    if let Some(text) = coalescer.flush_now(Instant::now()) {
                        emit_output(&state, &session, text);
                    }
                    session_state = lock(&session.state);
                }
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
            let now = Instant::now();
            if let Some(text) = coalescer.flush_if_due(now) {
                emit_output(&state, &session, text);
            }
            let timeout_ms = coalescer.poll_timeout_ms(now, exited);
            let mut poll_fd = PollFd {
                fd,
                events: POLLIN,
                revents: 0,
            };
            let ready = unsafe { poll(&mut poll_fd, 1, timeout_ms) };
            if ready < 0 {
                let error = std::io::Error::last_os_error();
                if error.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                break;
            }
            if ready == 0 {
                if let Some(text) = coalescer.flush_if_due(Instant::now()) {
                    emit_output(&state, &session, text);
                }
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
            let filled = read_burst(fd, &mut buffer, count as usize);
            if let Some(text) = coalescer.push(&buffer[..filled], Instant::now()) {
                emit_output(&state, &session, text);
            }
        }
        if let Some(text) = coalescer.flush_all_lossy(Instant::now()) {
            emit_output(&state, &session, text);
        }
        {
            let mut session_state = lock(&session.state);
            session_state.reader_done = true;
            session.pause_cv.notify_all();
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
        let result = loop {
            let result = unsafe { waitpid(session.pid, &mut status, 0) };
            if result < 0
                && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted
            {
                continue;
            }
            break result;
        };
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
        session.input_cv.notify_all();
        {
            let mut writer = lock(&session.writer);
            let _ = writer.take();
        }
        {
            let deadline = Instant::now() + Duration::from_millis(250);
            let mut session_state = lock(&session.state);
            while !session_state.reader_done {
                let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                    break;
                };
                if remaining.is_zero() {
                    break;
                }
                let (next, _) = session
                    .pause_cv
                    .wait_timeout(session_state, remaining)
                    .unwrap_or_else(|error| error.into_inner());
                session_state = next;
            }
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
        "reported": session_state.reported,
        "status": session_state.status.clone(),
        "turn": session_state.turn,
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
    let input = lock(&session.input).row();
    let session_state = lock(&session.state);
    let mut row = json!({
        "id": session.id,
        "generation": session.generation,
        "cwd": session.cwd,
        "cols": session_state.cols,
        "rows": session_state.rows,
        "argv": session.argv,
        "title": session.title,
        "labels": *lock(&session.labels),
        "created_ms": session.created_ms,
        "running": session_state.exit.is_none(),
        "pid": session.pid,
        "reported": session_state.reported,
        "status": session_state.status.clone(),
        "turn": session_state.turn,
        "input": input,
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

#[cfg(target_os = "macos")]
fn process_start(pid: i32) -> Option<(u64, u64)> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as c_int;
    let read = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, info.as_mut_ptr().cast(), size) };
    (read == size).then(|| {
        let info = unsafe { info.assume_init() };
        (info.pbi_start_tvsec, info.pbi_start_tvusec)
    })
}

#[cfg(not(target_os = "macos"))]
fn process_start(_pid: i32) -> Option<(u64, u64)> {
    None
}

fn may_signal(pid: i32) -> bool {
    pid > 1 && pid != std::process::id() as i32 && unsafe { libc::getpgid(pid) != libc::getpgrp() }
}

fn kill_unchanged(descendants: &[(i32, Option<(u64, u64)>)]) {
    for &(pid, started) in descendants {
        if started.is_some() && may_signal(pid) && process_start(pid) == started {
            unsafe {
                kill(pid, SIGKILL);
            }
        }
    }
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
    if session.pid <= 1 || session.pid == unsafe { libc::getpgrp() } {
        return;
    }
    let descendants: Vec<(i32, Option<(u64, u64)>)> = descendant_pids(session.pid)
        .into_iter()
        .map(|pid| (pid, process_start(pid)))
        .collect();
    unsafe {
        kill(-session.pid, SIGHUP);
        kill(session.pid, SIGHUP);
    }
    for &(pid, _) in &descendants {
        if may_signal(pid) {
            unsafe {
                kill(pid, SIGHUP);
                kill(pid, SIGTERM);
            }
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
            kill_unchanged(&descendants);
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
            let mut info = session_info(&existing);
            info["attached"] = json!(true);
            return Ok(info);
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
    let locale = request
        .get("locale")
        .and_then(Value::as_str)
        .filter(|value| value.len() <= 64);
    let env = build_environment(request.get("env"), &cwd, color_scheme, &shell, locale)?;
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
            reader_done: false,
            replay: ReplayBuffer::new(),
            seq: 0,
            reported: false,
            status: None,
            turn: 0,
            osc: Osc7501Scanner::new(),
        }),
        pause_cv: Condvar::new(),
        stop: AtomicBool::new(false),
        send_lock: Mutex::new(()),
        input: Mutex::new(InputState::new()),
        input_cv: Condvar::new(),
        screen_waiters: AtomicUsize::new(0),
    });
    state.seen_session.store(true, Ordering::SeqCst);
    lock(&state.sessions).insert(id, session.clone());
    spawn_reader(state.clone(), session.clone(), reader_file);
    spawn_waiter(state.clone(), session.clone());
    let mut info = session_info(&session);
    info["attached"] = json!(false);
    Ok(info)
}

fn write_session_data(session: &HostSession, data: &[u8]) -> Result<(), String> {
    let mut writer = lock(&session.writer);
    let Some(file) = writer.as_mut() else {
        return Err("terminal session has finished".into());
    };
    file.write_all(data)
        .map_err(|error| format!("terminal write failed: {error}"))?;
    let _ = file.flush();
    Ok(())
}

struct ScreenWaiterGuard<'a>(&'a AtomicUsize);

impl Drop for ScreenWaiterGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Release);
    }
}

const PASTE_LARGE_BYTES: usize = 1024;
const PASTE_SETTLE_SHORT_MS: u64 = if cfg!(test) { 10 } else { 40 };
const PASTE_SETTLE_MULTI_MS: u64 = if cfg!(test) { 20 } else { 140 };
const PASTE_SETTLE_STEP_MS: u64 = if cfg!(test) { 5 } else { 40 };

fn paste_settle(head: &str) -> Duration {
    if head.contains(['\r', '\n']) || head.len() >= PASTE_LARGE_BYTES {
        let extra = ((head.len() / 8192).min(5) as u64) * PASTE_SETTLE_STEP_MS;
        Duration::from_millis(PASTE_SETTLE_MULTI_MS + extra)
    } else {
        Duration::from_millis(PASTE_SETTLE_SHORT_MS)
    }
}

fn paste_submit_split(data: &str) -> Option<usize> {
    if data.starts_with(PASTE_START) && data.ends_with("\x1b[201~\r") {
        Some(data.len() - 1)
    } else {
        None
    }
}

fn release_held(session: &HostSession) {
    loop {
        let held = {
            let mut input = lock(&session.input);
            if input.held.is_empty() {
                input.holding = false;
                break;
            }
            std::mem::take(&mut input.held)
        };
        let mut failed = false;
        for chunk in held {
            if write_session_data(session, chunk.as_bytes()).is_err() {
                failed = true;
                break;
            }
        }
        if failed {
            lock(&session.input).holding = false;
            break;
        }
    }
    session.input_cv.notify_all();
}

fn send_guarded(
    session: &Arc<HostSession>,
    data: &str,
    quiet: Duration,
    expect: Option<(u64, u64)>,
    screen: Option<u64>,
    settle: bool,
) -> Result<Option<Option<(u64, InputKey)>>, String> {
    let _send = lock(&session.send_lock);
    let _screen_guard = screen.map(|_| {
        session.screen_waiters.fetch_add(1, Ordering::AcqRel);
        ScreenWaiterGuard(&session.screen_waiters)
    });
    let noted = loop {
        let cols = {
            let session_state = lock(&session.state);
            if session_state.exit.is_some() {
                return Err("terminal session has finished".into());
            }
            if screen.is_some_and(|seen| seen != session_state.seq) {
                return Ok(None);
            }
            session_state.cols
        };
        let mut input = lock(&session.input);
        if expect.is_some_and(|expected| expected != (session.generation, input.seq)) {
            return Ok(None);
        }
        let Some(remaining) = quiet_remaining(Instant::now(), input.last_input, quiet) else {
            input.holding = true;
            input.cols = cols;
            break input.note(data);
        };
        let _ = session
            .input_cv
            .wait_timeout(input, remaining)
            .unwrap_or_else(|error| error.into_inner());
    };
    let outcome = if settle {
        if let Some(split) = paste_submit_split(data) {
            let head = &data[..split];
            let tail = &data[split..];
            match write_session_data(session, head.as_bytes()) {
                Ok(()) => {
                    let delay = paste_settle(head);
                    if !delay.is_zero() {
                        thread::sleep(delay);
                    }
                    write_session_data(session, tail.as_bytes())
                }
                Err(error) => Err(error),
            }
        } else {
            write_session_data(session, data.as_bytes())
        }
    } else {
        write_session_data(session, data.as_bytes())
    };
    release_held(session);
    outcome.map(|_| Some(noted))
}

fn send_guarded_after(
    session: &Arc<HostSession>,
    data: &str,
    quiet: Duration,
    expect: Option<(u64, u64)>,
    screen: Option<u64>,
) -> Result<bool, String> {
    send_guarded(session, data, quiet, expect, screen, false).map(|sent| sent.is_some())
}

fn announce_input(state: &HostState, session: &HostSession, noted: Option<(u64, InputKey)>) {
    if let Some((seq, key)) = noted {
        state.broadcast(json!({
            "kind": "input",
            "id": session.id,
            "generation": session.generation,
            "seq": seq,
            "key": key.name(),
        }));
    }
}

fn send_and_announce(
    state: &HostState,
    session: &Arc<HostSession>,
    data: &str,
    expect: Option<(u64, u64)>,
    screen: Option<u64>,
    settle: bool,
) -> Result<bool, String> {
    let Some(noted) = send_guarded(session, data, SEND_QUIET, expect, screen, settle)? else {
        return Ok(false);
    };
    announce_input(state, session, noted);
    Ok(true)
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
    let cols = lock(&session.state).cols;
    let (noted, held) = {
        let mut input = lock(&session.input);
        if !answers_only(data) {
            input.last_input = Some(Instant::now());
        }
        input.cols = cols;
        let noted = input.note(data);
        if input.holding {
            input.held.push(data.to_string());
        }
        (noted, input.holding)
    };
    session.input_cv.notify_all();
    if !held {
        let _ = write_session_data(&session, data.as_bytes());
    }
    announce_input(state, &session, noted);
    Ok(Value::Null)
}

fn session_for_command<'a>(
    state: &'a Arc<HostState>,
    request: &Value,
) -> Result<Arc<HostSession>, String> {
    let id = request
        .get("id")
        .and_then(Value::as_str)
        .filter(|value| valid_id(value))
        .ok_or_else(|| "terminal id is invalid".to_string())?;
    lock(&state.sessions)
        .get(id)
        .cloned()
        .ok_or_else(|| "terminal session not found".to_string())
}

fn handle_send(state: &Arc<HostState>, request: &Value) -> Result<Value, String> {
    let session = session_for_command(state, request)?;
    let text = request
        .get("text")
        .and_then(Value::as_str)
        .ok_or_else(|| "terminal send text is required".to_string())?;
    if text.len() > MAX_INPUT_BYTES {
        return Err("terminal send text is too long".into());
    }
    let expect = request.get("expect").filter(|value| !value.is_null()).map(|value| {
        let number = |key: &str| value.get(key).and_then(Value::as_u64).unwrap_or(u64::MAX);
        (number("generation"), number("seq"))
    });
    let screen = request
        .get("expect")
        .and_then(|expect| expect.get("output"))
        .filter(|value| !value.is_null())
        .map(|value| value.as_u64().unwrap_or(u64::MAX));
    let sent = send_and_announce(state, &session, &bracketed_paste(text), expect, screen, true)?;
    Ok(json!({"sent": sent}))
}

const CONFIRM_KEYS: [&str; 3] = ["\r", "\x1b[A", "\x1b[B"];

fn handle_confirm(state: &Arc<HostState>, request: &Value) -> Result<Value, String> {
    let session = session_for_command(state, request)?;
    let data = request
        .get("data")
        .and_then(Value::as_str)
        .filter(|data| CONFIRM_KEYS.contains(data))
        .ok_or_else(|| "terminal confirm key is not allowed".to_string())?;
    let number = |key: &str| {
        request
            .get("expect")
            .and_then(|expect| expect.get(key))
            .and_then(Value::as_u64)
            .ok_or_else(|| "terminal confirm needs the screen it was read from".to_string())
    };
    let expect = (number("generation")?, number("seq")?);
    let sent = send_and_announce(state, &session, data, Some(expect), Some(number("output")?), false)?;
    Ok(json!({"sent": sent}))
}

fn handle_resubmit(state: &Arc<HostState>, request: &Value) -> Result<Value, String> {
    let session = session_for_command(state, request)?;
    let number = |key: &str| {
        request
            .get("expect")
            .and_then(|expect| expect.get(key))
            .and_then(Value::as_u64)
            .ok_or_else(|| "terminal resubmit needs generation and seq".to_string())
    };
    let expected = (number("generation")?, number("seq")?);
    let _send = lock(&session.send_lock);
    if lock(&session.state).exit.is_some() {
        return Err("terminal session has finished".into());
    }
    {
        let mut input = lock(&session.input);
        let matches = expected == (session.generation, input.seq)
            && input.submit_seq == input.seq
            && input.submitted_pasted
            && input.submitted.is_some();
        if !matches {
            return Ok(json!({"sent": false}));
        }
        input.holding = true;
        input.submit_at = Some(Instant::now());
    }
    let outcome = write_session_data(&session, b"\r");
    release_held(&session);
    outcome.map(|_| json!({"sent": true}))
}

fn handle_keys(state: &Arc<HostState>, request: &Value) -> Result<Value, String> {
    let session = session_for_command(state, request)?;
    let data = request
        .get("data")
        .and_then(Value::as_str)
        .ok_or_else(|| "terminal key data is required".to_string())?;
    if data.len() > MAX_INPUT_BYTES {
        return Err("terminal key data is too long".into());
    }
    if !data.is_empty() {
        send_and_announce(state, &session, data, None, None, false)?;
    }
    Ok(json!({"sent": true}))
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

fn handle_label(state: &Arc<HostState>, request: &Value) -> Result<Value, String> {
    let id = request
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "terminal id is required".to_string())?;
    let labels = request
        .get("labels")
        .filter(|value| value.is_object())
        .cloned()
        .ok_or_else(|| "terminal labels must be an object".to_string())?;
    let session = lock(&state.sessions).get(id).cloned();
    let Some(session) = session else {
        return Err("terminal session not found".into());
    };
    *lock(&session.labels) = labels;
    Ok(session_row(&session))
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
    loop {
        line.clear();
        let read = reader
            .read_line(&mut line)
            .map_err(|error| format!("terminal request read failed: {error}"))?;
        if read == 0 {
            return Ok(());
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let request: Value = serde_json::from_str(trimmed)
            .map_err(|error| format!("terminal request parse failed: {error}"))?;
        let command = request.get("cmd").and_then(Value::as_str).unwrap_or("");
        if command == "subscribe" {
            let _ = writer.set_write_timeout(Some(Duration::from_millis(500)));
            if let Err(error) = writer.write_all(b"{\"ok\":true,\"result\":{\"subscribed\":true}}\n")
            {
                return Err(format!("terminal subscribe failed: {error}"));
            }
            let id = state.next_subscriber.fetch_add(1, Ordering::SeqCst);
            state.add_subscriber(id, writer)?;
            let mut sink = [0u8; 64];
            loop {
                match reader.read(&mut sink) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => continue,
                }
            }
            if let Some(subscriber) = lock(&state.subscribers).remove(&id) {
                subscriber.shutdown();
            }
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
        let payload = {
            let _active = ActiveGuard(&state);
            let response = match command {
                "open" => handle_open(&state, &request),
                "write" => handle_write(&state, &request),
                "send" => handle_send(&state, &request),
                "keys" => handle_keys(&state, &request),
                "confirm" => handle_confirm(&state, &request),
                "resubmit" => handle_resubmit(&state, &request),
                "resize" => handle_resize(&state, &request),
                "pause" => handle_pause(&state, &request),
                "kill" => handle_kill(&state, &request),
                "kill_all" => handle_kill_all(&state),
                "label" => handle_label(&state, &request),
                "list" => handle_list(&state),
                _ => Err(UNKNOWN_HOST_COMMAND.into()),
            };
            match response {
                Ok(result) => json!({"ok": true, "result": result}),
                Err(error) => json!({"ok": false, "error": error}),
            }
        };
        let mut text = serde_json::to_string(&payload)
            .map_err(|error| format!("terminal response encode failed: {error}"))?;
        text.push('\n');
        writer
            .write_all(text.as_bytes())
            .map_err(|error| format!("terminal response write failed: {error}"))?;
    }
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
    let _lock = hold_host_lock(&socket);
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("terminal host listener: {error}"))?;
    let state = Arc::new(HostState::new());
    let listener_fd = listener.as_raw_fd();
    loop {
        let mut accepted = false;
        loop {
            match listener.accept() {
                Ok((stream, _)) => {
                    accepted = true;
                    let _ = stream.set_nonblocking(false);
                    let state = state.clone();
                    thread::spawn(move || {
                        let _ = handle_connection(stream, state);
                    });
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    thread::sleep(Duration::from_millis(25));
                    break;
                }
            }
        }
        if !accepted && state.idle() {
            break;
        }
        let mut poll_fd = libc::pollfd {
            fd: listener_fd,
            events: libc::POLLIN,
            revents: 0,
        };
        let ready = unsafe { libc::poll(&mut poll_fd, 1, 250) };
        if ready < 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            thread::sleep(Duration::from_millis(25));
        } else if ready == 0 && state.idle() {
            break;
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

const TERMINAL_SOCKET_LIMIT: usize = 100;

fn old_terminal_socket(directory: &Path, temporary: &Path) -> Option<PathBuf> {
    use sha2::{Digest, Sha256};
    let old = directory.with_file_name(crate::renamed::OLD_IDENTIFIER);
    if old.join("terminal-host.sock").as_os_str().len() <= TERMINAL_SOCKET_LIMIT {
        return None;
    }
    let digest = Sha256::digest(old.to_string_lossy().as_bytes());
    let hex: String = digest.iter().take(5).map(|byte| format!("{byte:02x}")).collect();
    Some(temporary.join(format!("peacock-terminal-{hex}")).join("terminal-host.sock"))
}

fn pick_terminal_socket(directory: &Path, temporary: &Path) -> Result<PathBuf, String> {
    let local = directory.join("terminal-host.sock");
    if local.as_os_str().len() <= TERMINAL_SOCKET_LIMIT {
        return Ok(local);
    }
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(directory.to_string_lossy().as_bytes());
    let hex: String = digest.iter().take(5).map(|byte| format!("{byte:02x}")).collect();
    let fallback = temporary
        .join(format!("themis-terminal-{hex}"))
        .join("terminal-host.sock");
    if fallback.as_os_str().len() <= TERMINAL_SOCKET_LIMIT {
        return Ok(fallback);
    }
    Err("No terminal socket path is short enough on this machine".into())
}

fn resolve_socket_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = crate::native_app_data(app)?;
    std::fs::create_dir_all(&dir).map_err(|error| format!("create app data directory: {error}"))?;
    if let Some(old) = old_terminal_socket(&dir, &std::env::temp_dir()) {
        if UnixStream::connect(&old).is_ok() {
            return Ok(old);
        }
    }
    let socket = pick_terminal_socket(&dir, &std::env::temp_dir())?;
    if let Some(parent) = socket.parent() {
        if parent != dir.as_path() {
            std::fs::create_dir_all(parent)
                .map_err(|error| format!("create terminal socket directory: {error}"))?;
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }
    }
    Ok(socket)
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
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let Ok(payload) = serde_json::from_str::<Value>(line.trim()) else {
                        continue;
                    };
                    if payload.get("kind").is_some() {
                        let _ = app_handle.emit_to("main", EVENT_NAME, payload);
                    }
                    if line.capacity() > 128 * 1024 {
                        line.shrink_to(16 * 1024);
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

const HOST_POOL_CAPACITY: usize = 4;

struct PooledHostConn {
    writer: UnixStream,
    reader: BufReader<UnixStream>,
}

struct HostConnPool {
    socket: Option<PathBuf>,
    idle: Vec<PooledHostConn>,
}

static HOST_POOL: LazyLock<Mutex<HostConnPool>> = LazyLock::new(|| {
    Mutex::new(HostConnPool {
        socket: None,
        idle: Vec::new(),
    })
});

fn take_pooled_conn(socket: &Path) -> Option<PooledHostConn> {
    let mut pool = lock(&HOST_POOL);
    if pool.socket.as_deref() != Some(socket) {
        pool.idle.clear();
        pool.socket = Some(socket.to_path_buf());
        return None;
    }
    pool.idle.pop()
}

fn return_pooled_conn(socket: &Path, conn: PooledHostConn) {
    let mut pool = lock(&HOST_POOL);
    if pool.socket.as_deref() != Some(socket) {
        pool.idle.clear();
        pool.socket = Some(socket.to_path_buf());
    }
    if pool.idle.len() < HOST_POOL_CAPACITY {
        pool.idle.push(conn);
    }
}

fn clear_pooled_conns(socket: &Path) {
    let mut pool = lock(&HOST_POOL);
    if pool.socket.as_deref() == Some(socket) {
        pool.idle.clear();
    }
}

fn connect_host_conn(socket: &Path) -> Result<PooledHostConn, std::io::Error> {
    let stream = UnixStream::connect(socket)?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let writer = stream.try_clone()?;
    Ok(PooledHostConn {
        writer,
        reader: BufReader::new(stream),
    })
}

fn roundtrip_host_conn(
    conn: &mut PooledHostConn,
    line: &[u8],
) -> Result<String, std::io::Error> {
    conn.writer.write_all(line)?;
    let mut response = String::new();
    let read = conn.reader.read_line(&mut response)?;
    if read == 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "terminal host closed connection",
        ));
    }
    Ok(response)
}

fn retryable_conn_error(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        std::io::ErrorKind::BrokenPipe
            | std::io::ErrorKind::ConnectionReset
            | std::io::ErrorKind::ConnectionAborted
            | std::io::ErrorKind::UnexpectedEof
            | std::io::ErrorKind::NotConnected
    )
}

fn host_absent_error(socket: &Path, error: &std::io::Error) -> bool {
    match error.kind() {
        std::io::ErrorKind::NotFound => true,
        std::io::ErrorKind::ConnectionRefused => !host_lock_held(socket),
        _ => false,
    }
}

fn decode_host_response(response: &str) -> Result<Result<Value, String>, String> {
    let mut value: Value = serde_json::from_str(response.trim())
        .map_err(|error| format!("terminal response parse failed: {error}"))?;
    if value.get("ok") == Some(&Value::Bool(true)) {
        let result = value
            .as_object_mut()
            .and_then(|object| object.remove("result"))
            .unwrap_or(Value::Null);
        Ok(Ok(result))
    } else {
        let message = value
            .as_object_mut()
            .and_then(|object| object.remove("error"))
            .and_then(|error| match error {
                Value::String(text) => Some(text),
                _ => None,
            })
            .unwrap_or_else(|| "terminal host error".to_string());
        Ok(Err(message))
    }
}

fn exchange_host_request(
    socket: &Path,
    line: &str,
    allow_absent: bool,
) -> Result<Option<Value>, String> {
    if let Some(mut conn) = take_pooled_conn(socket) {
        match roundtrip_host_conn(&mut conn, line.as_bytes()) {
            Ok(response) => {
                let parsed = decode_host_response(&response)?;
                return_pooled_conn(socket, conn);
                return parsed.map(Some);
            }
            Err(error) if retryable_conn_error(&error) => {
                clear_pooled_conns(socket);
            }
            Err(error) => {
                return Err(format!("terminal request failed: {error}"));
            }
        }
    }
    let mut conn = match connect_host_conn(socket) {
        Ok(conn) => conn,
        Err(error) if allow_absent && host_absent_error(socket, &error) => return Ok(None),
        Err(error) => return Err(format!("terminal host unavailable: {error}")),
    };
    let response = roundtrip_host_conn(&mut conn, line.as_bytes())
        .map_err(|error| format!("terminal request failed: {error}"))?;
    let parsed = decode_host_response(&response)?;
    return_pooled_conn(socket, conn);
    parsed.map(Some)
}

#[derive(Default)]
struct SessionInputs {
    sent: u64,
    undisturbed: u64,
}

static SESSION_INPUTS: LazyLock<Mutex<HashMap<String, SessionInputs>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn count_input(payload: &Value) {
    let Some(id) = payload.get("id").and_then(Value::as_str) else {
        return;
    };
    match payload.get("cmd").and_then(Value::as_str) {
        Some("write" | "send" | "keys" | "confirm") => {
            lock(&SESSION_INPUTS).entry(id.to_string()).or_default().sent += 1;
        }
        Some("kill") => {
            lock(&SESSION_INPUTS).remove(id);
        }
        _ => {}
    }
}

fn claim_inputs(id: &str, count: u64) {
    let mut inputs = lock(&SESSION_INPUTS);
    let inputs = inputs.entry(id.to_string()).or_default();
    inputs.undisturbed = inputs.sent + count;
}

fn untouched_since_send(id: &str) -> bool {
    lock(&SESSION_INPUTS)
        .get(id)
        .is_some_and(|inputs| inputs.undisturbed > 0 && inputs.sent == inputs.undisturbed)
}

async fn send_host_request_inner(
    socket: PathBuf,
    payload: Value,
    allow_absent: bool,
) -> Result<Option<Value>, String> {
    count_input(&payload);
    let line = format!(
        "{}\n",
        serde_json::to_string(&payload).map_err(|error| format!("terminal encode: {error}"))?
    );
    tokio::task::spawn_blocking(move || exchange_host_request(&socket, &line, allow_absent))
        .await
        .map_err(|error| format!("terminal host task failed: {error}"))?
}

async fn send_host_request(socket: PathBuf, payload: Value) -> Result<Value, String> {
    send_host_request_inner(socket, payload, false)
        .await?
        .ok_or_else(|| "terminal host unavailable".to_string())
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

fn host_lock_held(socket: &Path) -> bool {
    let Ok(lock) = File::open(socket.with_extension("lock")) else {
        return false;
    };
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) } != 0 {
        return std::io::Error::last_os_error().kind() == std::io::ErrorKind::WouldBlock;
    }
    unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_UN) };
    false
}

fn hold_host_lock(socket: &Path) -> Option<File> {
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .open(socket.with_extension("lock"))
        .ok()?;
    for _ in 0..40 {
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return Some(lock);
        }
        thread::sleep(Duration::from_millis(25));
    }
    None
}

#[cfg(test)]
fn running_host(socket: &Path) -> Result<bool, String> {
    let Err(error) = UnixStream::connect(socket) else {
        return Ok(true);
    };
    if host_absent_error(socket, &error) {
        Ok(false)
    } else {
        Err(format!("terminal host unavailable: {error}"))
    }
}

async fn host_request_if_running(app: &AppHandle, payload: Value) -> Result<Option<Value>, String> {
    let socket = resolve_socket_path(app)?;
    send_host_request_inner(socket, payload, true).await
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
        "locale",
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
pub async fn terminal_send(app: AppHandle, id: String, text: String, expect: Option<Value>) -> Result<Value, String> {
    if !valid_id(&id) {
        return Err("terminal id is invalid".into());
    }
    if text.len() > MAX_INPUT_BYTES {
        return Err("terminal input is too long".into());
    }
    send_text(resolve_socket_path(&app)?, &id, &text, expect)
        .await?
        .ok_or_else(|| "terminal session not found".to_string())
}

const UNKNOWN_HOST_COMMAND: &str = "unknown terminal command";
static SPLIT_SEND: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(|| tokio::sync::Mutex::new(()));

async fn host_splits_paste(socket: &Path) -> bool {
    let probed = send_host_request_inner(socket.to_path_buf(), json!({"cmd": "resubmit", "id": ""}), true).await;
    !matches!(probed, Err(error) if error == UNKNOWN_HOST_COMMAND)
}

async fn send_text(socket: PathBuf, id: &str, text: &str, expect: Option<Value>) -> Result<Option<Value>, String> {
    let request = |payload: Value| send_host_request_inner(socket.clone(), payload, true);
    if expect.is_some() || host_splits_paste(&socket).await {
        return request(json!({"cmd": "send", "id": id, "text": text, "expect": expect})).await;
    }
    let _sending = SPLIT_SEND.lock().await;
    claim_inputs(id, 2);
    let pasted = bracketed_paste(text);
    let (body, enter) = pasted.split_at(pasted.len() - 1);
    if request(json!({"cmd": "keys", "id": id, "data": body})).await?.is_none() {
        return Ok(None);
    }
    tokio::time::sleep(paste_settle(body)).await;
    request(json!({"cmd": "keys", "id": id, "data": enter})).await
}

#[tauri::command]
pub async fn terminal_keys(app: AppHandle, id: String, data: String, expect: Option<Value>) -> Result<Value, String> {
    if !valid_id(&id) {
        return Err("terminal id is invalid".into());
    }
    if data.len() > MAX_INPUT_BYTES {
        return Err("terminal input is too long".into());
    }
    let request = match expect {
        Some(expect) => json!({"cmd": "confirm", "id": id, "data": data, "expect": expect}),
        None => json!({"cmd": "keys", "id": id, "data": data}),
    };
    host_request_if_running(&app, request)
        .await?
        .ok_or_else(|| "terminal session not found".to_string())
}

#[tauri::command]
pub async fn terminal_resubmit(app: AppHandle, id: String, expect: Value) -> Result<Value, String> {
    if !valid_id(&id) {
        return Err("terminal id is invalid".into());
    }
    resubmit(resolve_socket_path(&app)?, &id, expect)
        .await?
        .ok_or_else(|| "terminal session not found".to_string())
}

async fn resubmit(socket: PathBuf, id: &str, expect: Value) -> Result<Option<Value>, String> {
    let asked = json!({"cmd": "resubmit", "id": id, "expect": expect});
    match send_host_request_inner(socket.clone(), asked, true).await {
        Err(error) if error == UNKNOWN_HOST_COMMAND => {
            if !untouched_since_send(id) {
                return Ok(Some(json!({"sent": false})));
            }
            claim_inputs(id, 1);
            send_host_request_inner(socket, json!({"cmd": "keys", "id": id, "data": "\r"}), true).await
        }
        answered => answered,
    }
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
pub async fn terminal_label(app: AppHandle, id: String, labels: Value) -> Result<Value, String> {
    if !valid_id(&id) {
        return Err("terminal id is invalid".into());
    }
    if !labels.is_object() {
        return Err("terminal labels must be an object".into());
    }
    host_request_if_running(&app, json!({"cmd": "label", "id": id, "labels": labels}))
        .await?
        .ok_or_else(|| "terminal session not found".to_string())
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
    let Some(rows) = host_request_if_running(&app, json!({"cmd": "list"})).await? else {
        return Ok(Value::Array(Vec::new()));
    };
    if let Ok(socket) = resolve_socket_path(&app) {
        let _ = ensure_pump(&app, &socket, false);
    }
    Ok(rows)
}

const HOOK_EVENT_NAME: &str = "terminal:hook";
const APPROVAL_HOOK_EVENT: &str = "PermissionRequest";
const APPROVAL_HOOK_TIMEOUT_SECONDS: u64 = 600 + 20;
const CLAUDE_HOOK_EVENTS: [&str; 8] = [
    "SessionStart",
    "UserPromptSubmit",
    "Stop",
    "SessionEnd",
    "Notification",
    "PreToolUse",
    "PostToolUse",
    "PermissionRequest",
];
const HOOK_SOCKET_LIMIT: usize = 100;
const HOOK_MESSAGE_LIMIT: u64 = 4 * 1024 * 1024;
const HOOK_HOLD_IDLE: Duration = Duration::from_secs(30);

struct HookServer {
    socket: PathBuf,
    relay: PathBuf,
    claude_settings: PathBuf,
    omp_extension: PathBuf,
    token: String,
    channels: Mutex<HashMap<u64, UnixStream>>,
    next_channel: AtomicU64,
}

static HOOKS: LazyLock<Mutex<Option<Arc<HookServer>>>> = LazyLock::new(|| Mutex::new(None));

#[derive(Debug, PartialEq)]
struct HookMessage {
    event: String,
    session: Option<String>,
    payload: Value,
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn hook_session_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn hook_event_name(value: &str) -> bool {
    !value.is_empty() && value.len() <= 64 && value.bytes().all(|byte| byte.is_ascii_alphabetic())
}

fn same_token(given: &str, expected: &str) -> bool {
    let given = given.as_bytes();
    let expected = expected.as_bytes();
    if given.len() != expected.len() {
        return false;
    }
    given
        .iter()
        .zip(expected.iter())
        .fold(0u8, |difference, (left, right)| difference | (left ^ right))
        == 0
}

fn pick_hook_socket(directory: &Path, temporary: &Path) -> Result<PathBuf, String> {
    let local = directory.join("h.sock");
    if local.as_os_str().len() <= HOOK_SOCKET_LIMIT {
        return Ok(local);
    }
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(directory.to_string_lossy().as_bytes());
    let hex: String = digest.iter().take(5).map(|byte| format!("{byte:02x}")).collect();
    let fallback = temporary.join(format!("gajae-hooks-{hex}")).join("h.sock");
    if fallback.as_os_str().len() <= HOOK_SOCKET_LIMIT {
        return Ok(fallback);
    }
    Err("No hook socket path is short enough on this machine".into())
}

const HOOK_TEXT_UNITS: usize = 12_001;

fn clip_hook_text(text: &mut String) {
    if text.len() <= HOOK_TEXT_UNITS {
        return;
    }
    let mut units = 0;
    let mut end = text.len();
    for (at, character) in text.char_indices() {
        units += character.len_utf16();
        if units >= HOOK_TEXT_UNITS {
            end = at + character.len_utf8();
            break;
        }
    }
    text.truncate(end);
}

fn slim_hook_response(response: &mut Value) {
    match response {
        Value::String(text) => clip_hook_text(text),
        Value::Array(parts) => {
            for part in parts {
                if let Value::Object(fields) = part {
                    fields.retain(|key, _| key == "type" || key == "text");
                    if let Some(Value::String(text)) = fields.get_mut("text") {
                        clip_hook_text(text);
                    }
                }
            }
        }
        Value::Object(fields) => {
            fields.retain(|key, _| matches!(key.as_str(), "stdout" | "stderr" | "content" | "backgroundTaskId"));
            for (key, value) in fields.iter_mut() {
                match (key.as_str(), value) {
                    ("content", Value::Object(_)) => {}
                    ("content", value) => slim_hook_response(value),
                    ("stdout" | "stderr", Value::String(text)) => clip_hook_text(text),
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

fn slim_hook_payload(event: &str, payload: &mut Value) {
    if event != "PostToolUse" {
        return;
    }
    if let Value::Object(fields) = payload {
        fields.remove("tool_input");
        if let Some(response) = fields.get_mut("tool_response") {
            slim_hook_response(response);
        }
    }
}

const RELAY_ZSH: &str = r###"LC_ALL=C
zmodload zsh/net/socket zsh/system 2>/dev/null || { export THEMIS_RELAY_SH=1; exec /bin/sh __RELAY__ "$1" }
trap '' PIPE
drain() { while sysread -s 65536 chunk; do :; done; exit 0 }
zsocket __SOCKET__ 2>/dev/null || drain
integer fd=$REPLY
IFS= read -r token 2>/dev/null < __TOKEN__
[[ $GAJAE_SESSION_ID == *[^A-Za-z0-9_-]* ]] && GAJAE_SESSION_ID=
head="{\"token\":\"$token\",\"event\":\"$1\",\"session\":\"$GAJAE_SESSION_ID\",\"payload\":"
integer any=0
while sysread -s 65536 chunk; do
  chunk=${chunk//[$'\n\r']/}
  [[ -n $chunk ]] || continue
  any=1
  syswrite -o $fd -- "$head$chunk" 2>/dev/null || drain
  head=
done
(( any )) || head+='{}'
syswrite -o $fd -- "$head}"$'\n' 2>/dev/null || exit 0
if [[ $1 != PermissionRequest ]]; then
  sysread -i $fd -t 2 chunk
  exit 0
fi
answer=
integer code=0 waited=0
while (( waited < 62 )); do
  sysread -i $fd -t 10 chunk
  code=$?
  if (( code == 0 )); then answer+=$chunk
  elif (( code == 4 )); then waited+=1; syswrite -o $fd -- $'\n' 2>/dev/null || break
  else break
  fi
done
answer=${answer%$'\n'}
[[ $answer == '{"hookSpecificOutput":'* ]] && print -r -- "$answer"
exit 0
"###;

fn relay_zsh(socket: &Path, token_file: &Path, relay: &Path) -> String {
    RELAY_ZSH
        .replace("__RELAY__", &shell_quote(&relay.to_string_lossy()))
        .replace("__SOCKET__", &shell_quote(&socket.to_string_lossy()))
        .replace("__TOKEN__", &shell_quote(&token_file.to_string_lossy()))
}

fn relay_script(socket: &Path, token_file: &Path, direct: &Path) -> String {
    let direct = shell_quote(&direct.to_string_lossy());
    [
        "#!/bin/sh".to_string(),
        format!("if [ -z \"$THEMIS_RELAY_SH\" ] && [ -x /bin/zsh ] && [ -r {direct} ]; then exec /bin/zsh -f {direct} \"$1\"; fi"),
        format!("SOCK={}", shell_quote(&socket.to_string_lossy())),
        format!("TOKEN=$(cat {} 2>/dev/null)", shell_quote(&token_file.to_string_lossy())),
        "PAYLOAD=$(tr -d '\\n\\r')".to_string(),
        "[ -n \"$PAYLOAD\" ] || PAYLOAD='{}'".to_string(),
        "case \"$GAJAE_SESSION_ID\" in *[!A-Za-z0-9_-]*) GAJAE_SESSION_ID= ;; esac".to_string(),
        "LINE=$(printf '{\"token\":\"%s\",\"event\":\"%s\",\"session\":\"%s\",\"payload\":%s}' \"$TOKEN\" \"$1\" \"$GAJAE_SESSION_ID\" \"$PAYLOAD\")".to_string(),
        format!("if [ \"$1\" = \"{APPROVAL_HOOK_EVENT}\" ]; then"),
        format!(
            "  ANSWER=$( {{ printf '%s\\n' \"$LINE\"; i=0; while [ $i -lt {} ] && sleep 0.2; do echo; i=$((i+1)); done; }} | /usr/bin/nc -U \"$SOCK\" 2>/dev/null )",
            APPROVAL_HOOK_TIMEOUT_SECONDS * 5
        ),
        "  case \"$ANSWER\" in '{\"hookSpecificOutput\":'*) printf '%s\\n' \"$ANSWER\" ;; esac".to_string(),
        "  exit 0".to_string(),
        "fi".to_string(),
        "printf '%s\\n' \"$LINE\" | /usr/bin/nc -U -w 2 \"$SOCK\" >/dev/null 2>&1".to_string(),
        "exit 0".to_string(),
        String::new(),
    ]
    .join("\n")
}

fn claude_hook_settings(relay: &Path) -> Value {
    let relay = shell_quote(&relay.to_string_lossy());
    let mut hooks = serde_json::Map::new();
    for event in CLAUDE_HOOK_EVENTS {
        let mut command = json!({
            "type": "command",
            "command": format!("/bin/sh {relay} {event}"),
        });
        if event == APPROVAL_HOOK_EVENT {
            command["timeout"] = json!(APPROVAL_HOOK_TIMEOUT_SECONDS);
        }
        hooks.insert(event.to_string(), json!([{ "hooks": [command] }]));
    }
    json!({ "hooks": hooks })
}

// Adapted from Ovis (https://github.com/devswha/ovis) server/approvals/extension.ts and omp.ts,
// MIT License, Copyright (c) 2026 devswha. See THIRD_PARTY_NOTICES.md.
const OMP_APPROVAL_EXTENSION: &str = r#"import { spawn } from "node:child_process";
const RELAY = __RELAY__;
const REMEMBERED = 64;

function askGajae(request, signal) {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    let child;
    const stop = () => { try { child?.kill(); } catch {} };
    const finish = (decision) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", stop);
      resolve(decision);
    };
    try {
      child = spawn(RELAY.command, RELAY.args, { stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      finish(null);
      return;
    }
    signal.addEventListener("abort", stop, { once: true });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stdin.on("error", () => {});
    child.on("error", () => finish(null));
    child.on("close", () => {
      let behavior;
      try { behavior = JSON.parse(out)?.hookSpecificOutput?.decision?.behavior; } catch {}
      finish(behavior === "allow" || behavior === "deny" ? behavior : null);
    });
    child.stdin.end(JSON.stringify(request));
  });
}

const gajaeDecision = (request, signal) => askGajae(request, signal).then((decision) => decision ?? new Promise(() => {}));

export default function gajaeApprovals(pi) {
  const calls = new Map();
  const requested = [];
  const wrapped = new WeakSet();
  pi.on("tool_call", (event) => {
    if (typeof event?.toolCallId !== "string") return undefined;
    calls.set(event.toolCallId, { toolName: event.toolName, input: event.input });
    if (calls.size > REMEMBERED) calls.delete(calls.keys().next().value);
    return undefined;
  });
  pi.on("tool_approval_requested", (event) => {
    if (typeof event?.toolCallId !== "string" || typeof event?.toolName !== "string") return undefined;
    requested.push({ toolCallId: event.toolCallId, toolName: event.toolName, reason: event.reason });
    if (requested.length > REMEMBERED) requested.shift();
    return undefined;
  });
  pi.on("tool_result", (event) => { calls.delete(event?.toolCallId); });
  pi.on("session_start", (_event, ctx) => {
    const ui = ctx?.ui;
    if (ctx?.mode !== "tui" || !ctx.hasUI || typeof ui?.approve !== "function" || wrapped.has(ui)) return;
    wrapped.add(ui);
    const approve = ui.approve.bind(ui);
    let asked = Promise.resolve();
    ui.approve = async (prompt, opts) => {
      const head = requested[0];
      const named = head !== undefined && typeof prompt?.full === "string" && prompt.full.includes(head.toolName);
      if (named) requested.shift();
      const request = named && !prompt.grants?.length
        ? {
            hook_event_name: "PermissionRequest",
            agent: "omp",
            tool_use_id: head.toolCallId,
            tool_name: head.toolName,
            tool_input: calls.get(head.toolCallId)?.input ?? {},
            reason: typeof head.reason === "string" ? head.reason : null,
            prompt: prompt.full,
          }
        : null;
      const before = asked;
      let answered;
      const mine = new Promise((resolve) => { answered = resolve; });
      asked = before.then(() => mine);
      if (request === null) return approve(prompt, opts).finally(answered);
      const closing = new AbortController();
      const signal = opts?.signal ? AbortSignal.any([closing.signal, opts.signal]) : closing.signal;
      try {
        return await Promise.race([
          approve(prompt, { ...opts, signal }),
          before.then(() => gajaeDecision(request, signal)).then((decision) => (decision === "allow" ? "once" : "deny")),
        ]);
      } finally {
        closing.abort();
        answered();
      }
    };
  });
}
"#;

fn omp_approval_extension(relay: &Path) -> String {
    let relay = json!({
        "command": "/bin/sh",
        "args": [relay.to_string_lossy(), APPROVAL_HOOK_EVENT],
    });
    OMP_APPROVAL_EXTENSION.replace("__RELAY__", &relay.to_string())
}

fn parse_hook_line(line: &str, token: &str) -> Option<HookMessage> {
    let value: Value = serde_json::from_str(line.trim()).ok()?;
    let object = value.as_object()?;
    let given = object.get("token").and_then(Value::as_str)?;
    if !same_token(given, token) {
        return None;
    }
    let event = object
        .get("event")
        .and_then(Value::as_str)
        .filter(|event| hook_event_name(event))?
        .to_string();
    let payload = object
        .get("payload")
        .filter(|payload| payload.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    let session = object
        .get("session")
        .and_then(Value::as_str)
        .filter(|session| hook_session_id(session))
        .map(str::to_string);
    Some(HookMessage {
        event,
        session,
        payload,
    })
}

fn write_private(file: &Path, content: &str, mode: u32) -> Result<(), String> {
    let temporary = file.with_extension(format!("tmp-{}", std::process::id()));
    std::fs::write(&temporary, content)
        .map_err(|error| format!("write {}: {error}", temporary.display()))?;
    std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(mode))
        .map_err(|error| format!("chmod {}: {error}", temporary.display()))?;
    std::fs::rename(&temporary, file).map_err(|error| format!("rename {}: {error}", file.display()))
}

fn remove_if_present(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err(format!("remove {}: {error}", path.display()))
        }
        _ => Ok(()),
    }
}

fn claude_read_settings_path(data: &Path, session: &str) -> Result<PathBuf, String> {
    if !valid_id(session) {
        return Err("terminal id is invalid".into());
    }
    Ok(data.join("agent-hooks").join(format!("claude-read-{session}.json")))
}

const CLAUDE_APP_DATA_SECRETS: [&str; 7] =
    ["delegate", "delegate-mcp", "agent-hooks", "browser-profile", "automations", "*.json", "*.sock"];
const CLAUDE_REOPENING_SETTINGS: [&str; 2] = ["/sandbox/network/allowUnixSockets", "/sandbox/network/allowMachLookup"];

fn literal_path(path: PathBuf) -> Result<String, String> {
    path.into_os_string()
        .into_string()
        .ok()
        .filter(|path| !path.contains(['*', '?', '[', ']']))
        .ok_or_else(|| "경로에 *, ?, [, ] 문자가 있어 읽기 전용을 보장할 수 없습니다".to_string())
}

fn literal_paths(paths: &[PathBuf]) -> Result<Vec<String>, String> {
    paths.iter().cloned().map(literal_path).collect()
}

fn claude_read_denials(concealed: &crate::read_only::Concealed) -> Result<Vec<String>, String> {
    let mut rules = Vec::new();
    for folder in &concealed.unreadable {
        let base = literal_path(folder.clone())?;
        let open: Vec<&std::ffi::OsStr> = concealed
            .readable
            .iter()
            .filter(|path| path.parent() == Some(folder.as_path()))
            .filter_map(|path| path.file_name())
            .collect();
        if open.is_empty() {
            rules.push(format!("Read(/{base}/**)"));
            continue;
        }
        let mut names: std::collections::BTreeSet<String> =
            CLAUDE_APP_DATA_SECRETS.iter().map(|name| name.to_string()).collect();
        let unlisted = |error: std::io::Error| format!("read {}: {error}", folder.display());
        match std::fs::read_dir(folder) {
            Ok(entries) => {
                for entry in entries {
                    let name = entry.map_err(unlisted)?.file_name();
                    if !open.contains(&name.as_os_str()) {
                        names.insert(literal_path(PathBuf::from(name))?);
                    }
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(unlisted(error)),
        }
        for name in names {
            rules.push(format!("Read(/{base}/{name})"));
            rules.push(format!("Read(/{base}/{name}/**)"));
        }
    }
    Ok(rules)
}

fn refuse_reopening_settings(workspace: &Path, roots: &[String], homes: &[PathBuf]) -> Result<(), String> {
    let workspace =
        std::fs::canonicalize(workspace).map_err(|error| format!("resolve {}: {error}", workspace.display()))?;
    let folders: std::collections::BTreeSet<&Path> = workspace
        .ancestors()
        .take_while(|folder| folder.parent().is_some() && !homes.iter().any(|home| home == folder))
        .chain(roots.iter().map(Path::new))
        .collect();
    for folder in folders {
        for name in ["settings.json", "settings.local.json"] {
            let path = folder.join(".claude").join(name);
            let text = match std::fs::read_to_string(&path) {
                Ok(text) if text.trim().is_empty() => continue,
                Ok(text) => text,
                Err(error)
                    if error.kind() == std::io::ErrorKind::NotFound || error.raw_os_error() == Some(libc::ENOTDIR) =>
                {
                    continue
                }
                Err(error) => return Err(format!("read {}: {error}", path.display())),
            };
            let settings: Value = serde_json::from_str(&text).map_err(|error| {
                format!("{}: 설정을 읽지 못해 읽기 전용 워커를 열지 않습니다 ({error})", path.display())
            })?;
            let reopening = CLAUDE_REOPENING_SETTINGS.iter().find(|key| {
                settings
                    .pointer(key)
                    .is_some_and(|value| !value.is_null() && !matches!(value.as_array(), Some(list) if list.is_empty()))
            });
            if let Some(key) = reopening {
                return Err(format!(
                    "{}: {} 설정이 있으면 격리가 다시 열려 읽기 전용 워커를 열지 않습니다",
                    path.display(),
                    key.trim_start_matches('/').replace('/', ".")
                ));
            }
        }
    }
    Ok(())
}

fn read_only_roots(workspace: &Path) -> Result<Vec<String>, String> {
    crate::read_only::protected_roots(workspace)?
        .into_iter()
        .map(literal_path)
        .collect()
}

fn write_claude_read_settings(
    surroundings: &crate::read_only::Surroundings,
    data: &Path,
    session: &str,
    workspace: &Path,
) -> Result<PathBuf, String> {
    let path = claude_read_settings_path(data, session)?;
    let directory = data.join("agent-hooks");
    let roots = read_only_roots(workspace)?;
    let concealed = crate::read_only::concealed(surroundings, data);
    refuse_reopening_settings(workspace, &roots, &concealed.homes)?;
    let mut settings = claude_hook_settings(&directory.join("relay.sh"));
    settings["permissions"] = json!({"ask": ["Bash"], "deny": claude_read_denials(&concealed)?});
    settings["sandbox"] = json!({
        "enabled": true,
        "failIfUnavailable": true,
        "autoAllowBashIfSandboxed": true,
        "allowUnsandboxedCommands": false,
        "allowAppleEvents": false,
        "enableWeakerNetworkIsolation": false,
        "enableWeakerNestedSandbox": false,
        "network": {"allowAllUnixSockets": false, "allowUnixSockets": [], "allowLocalBinding": false},
        "filesystem": {
            "disabled": false,
            "denyWrite": ([roots, literal_paths(&concealed.unwritable)?].concat()),
            "denyRead": literal_paths(&concealed.unreadable)?,
            "allowRead": literal_paths(&concealed.readable)?,
        },
    });
    let settings = serde_json::to_string_pretty(&settings).map_err(|error| format!("read settings: {error}"))?;
    std::fs::create_dir_all(&directory).map_err(|error| format!("create {}: {error}", directory.display()))?;
    std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
        .map_err(|error| format!("chmod {}: {error}", directory.display()))?;
    write_private(&path, &format!("{settings}\n"), 0o600)?;
    Ok(path)
}

fn write_delegation_config(data: &Path, session: &str, content: Option<&str>) -> Result<Option<PathBuf>, String> {
    if !valid_id(session) {
        return Err("terminal id is invalid".into());
    }
    let directory = data.join("delegate-mcp");
    let path = directory.join(format!("{session}.json"));
    let Some(content) = content else {
        remove_if_present(&claude_read_settings_path(data, session)?)?;
        remove_if_present(&path)?;
        return Ok(None);
    };
    let described = content.len() <= DELEGATION_CONFIG_LIMIT
        && serde_json::from_str::<Value>(content)
            .is_ok_and(|value| value.get("mcpServers").is_some_and(Value::is_object));
    if !described {
        return Err("delegation config is invalid".into());
    }
    std::fs::create_dir_all(&directory).map_err(|error| format!("create {}: {error}", directory.display()))?;
    std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
        .map_err(|error| format!("chmod {}: {error}", directory.display()))?;
    let temporary = path.with_extension(format!("tmp-{}", std::process::id()));
    let _ = std::fs::remove_file(&temporary);
    let written = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temporary)
        .and_then(|mut file| file.write_all(content.as_bytes()))
        .and_then(|_| std::fs::rename(&temporary, &path));
    if let Err(error) = written {
        let _ = std::fs::remove_file(&temporary);
        return Err(format!("save {}: {error}", path.display()));
    }
    Ok(Some(path))
}

#[tauri::command]
pub async fn terminal_delegation_config(
    window: tauri::WebviewWindow,
    app: AppHandle,
    session_id: String,
    content: Option<String>,
    read_workspace: Option<String>,
) -> Result<Value, String> {
    if window.label() != "main" {
        return Err("delegation config is only available to the main window".into());
    }
    let data = crate::native_app_data(&app)?;
    let path = match read_workspace {
        Some(workspace) => Some(write_claude_read_settings(
            &crate::read_only::Surroundings::current(),
            &data,
            &session_id,
            Path::new(&workspace),
        )?),
        None => write_delegation_config(&data, &session_id, content.as_deref())?,
    };
    Ok(json!({"path": path.map(|path| path.to_string_lossy().into_owned())}))
}

fn hook_token(path: &Path) -> Result<String, String> {
    let existing = std::fs::read_to_string(path).unwrap_or_default();
    let existing = existing.trim();
    if existing.len() == 64 && existing.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()) {
        return Ok(existing.to_string());
    }
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).map_err(|error| format!("hook token: {error}"))?;
    let token: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    write_private(path, &format!("{token}\n"), 0o600)?;
    Ok(token)
}

fn hook_paths(server: &HookServer) -> Value {
    json!({
        "listening": true,
        "claudeSettingsPath": server.claude_settings.to_string_lossy(),
        "ompExtensionPath": server.omp_extension.to_string_lossy(),
        "relayPath": server.relay.to_string_lossy(),
        "socketPath": server.socket.to_string_lossy(),
    })
}

fn read_hook_line<R: BufRead>(reader: &mut R) -> Option<String> {
    let mut buffer = Vec::new();
    let read = reader.take(HOOK_MESSAGE_LIMIT + 1).read_until(b'\n', &mut buffer).ok()?;
    if read == 0 || buffer.last() != Some(&b'\n') {
        return None;
    }
    String::from_utf8(buffer).ok()
}

fn hook_event_payload(message: &HookMessage, channel: Option<u64>) -> Value {
    let mut payload = json!({
        "kind": "hook",
        "event": message.event,
        "payload": message.payload,
    });
    if let Some(session) = &message.session {
        payload["session"] = json!(session);
    }
    if let Some(channel) = channel {
        payload["channel"] = json!(channel);
    }
    payload
}

fn serve_hook_connection<E: Fn(Value)>(emit: E, server: Arc<HookServer>, stream: UnixStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let Ok(reader_stream) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(reader_stream);
    let message = read_hook_line(&mut reader).and_then(|line| parse_hook_line(&line, &server.token));
    let Some(mut message) = message else {
        let _ = stream.shutdown(Shutdown::Both);
        return;
    };
    if message.event != APPROVAL_HOOK_EVENT {
        let _ = stream.shutdown(Shutdown::Both);
        slim_hook_payload(&message.event, &mut message.payload);
        emit(hook_event_payload(&message, None));
        return;
    }
    let Ok(held) = stream.try_clone() else {
        let _ = stream.shutdown(Shutdown::Both);
        return;
    };
    let channel = server.next_channel.fetch_add(1, Ordering::SeqCst);
    lock(&server.channels).insert(channel, held);
    emit(hook_event_payload(&message, Some(channel)));
    let _ = stream.set_read_timeout(Some(HOOK_HOLD_IDLE));
    let mut sink = [0u8; 256];
    loop {
        match reader.read(&mut sink) {
            Ok(0) | Err(_) => break,
            Ok(_) => continue,
        }
    }
    if let Some(held) = lock(&server.channels).remove(&channel) {
        let _ = held.shutdown(Shutdown::Both);
    }
    let _ = stream.shutdown(Shutdown::Both);
    emit(json!({"kind": "hook-closed", "channel": channel}));
}

fn reply_hook(server: &HookServer, channel: u64, answer: &str) {
    let Some(mut stream) = lock(&server.channels).remove(&channel) else {
        return;
    };
    if !answer.is_empty() {
        let _ = stream.write_all(format!("{answer}\n").as_bytes());
    }
    let _ = stream.shutdown(Shutdown::Write);
}

fn start_hook_server(app: &AppHandle) -> Result<Arc<HookServer>, String> {
    let mut slot = lock(&HOOKS);
    if let Some(server) = slot.as_ref() {
        return Ok(server.clone());
    }
    let directory = crate::native_app_data(app)?.join("agent-hooks");
    std::fs::create_dir_all(&directory)
        .map_err(|error| format!("create {}: {error}", directory.display()))?;
    std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))
        .map_err(|error| format!("chmod {}: {error}", directory.display()))?;
    let token = hook_token(&directory.join("token"))?;
    let socket = pick_hook_socket(&directory, &std::env::temp_dir())?;
    let relay = directory.join("relay.sh");
    let claude_settings = directory.join("claude-settings.json");
    let omp_extension = directory.join("omp-approvals.js");
    let token_file = directory.join("token");
    let direct = directory.join("relay.zsh");
    write_private(&direct, &relay_zsh(&socket, &token_file, &relay), 0o600)?;
    write_private(&relay, &relay_script(&socket, &token_file, &direct), 0o700)?;
    let settings = serde_json::to_string_pretty(&claude_hook_settings(&relay))
        .map_err(|error| format!("hook settings: {error}"))?;
    write_private(&claude_settings, &format!("{settings}\n"), 0o600)?;
    write_private(&omp_extension, &omp_approval_extension(&relay), 0o600)?;
    if let Some(parent) = socket.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("create {}: {error}", parent.display()))?;
        let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
    }
    let _ = std::fs::remove_file(&socket);
    let listener = UnixListener::bind(&socket).map_err(|error| format!("bind {}: {error}", socket.display()))?;
    std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))
        .map_err(|error| format!("chmod {}: {error}", socket.display()))?;
    let server = Arc::new(HookServer {
        socket,
        relay,
        claude_settings,
        omp_extension,
        token,
        channels: Mutex::new(HashMap::new()),
        next_channel: AtomicU64::new(1),
    });
    let accept_server = server.clone();
    let accept_app = app.clone();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else {
                continue;
            };
            let app = accept_app.clone();
            let server = accept_server.clone();
            thread::spawn(move || {
                serve_hook_connection(
                    move |payload| {
                        let _ = app.emit_to("main", HOOK_EVENT_NAME, payload);
                    },
                    server,
                    stream,
                )
            });
        }
    });
    *slot = Some(server.clone());
    Ok(server)
}

#[tauri::command]
pub async fn terminal_hooks_start(app: AppHandle) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || start_hook_server(&app).map(|server| hook_paths(&server)))
        .await
        .map_err(|error| format!("hook channel task failed: {error}"))?
}

#[tauri::command]
pub async fn terminal_hook_reply(channel: u64, answer: String) -> Result<(), String> {
    if answer.len() > 64 * 1024 || answer.contains('\n') {
        return Err("hook answer is invalid".into());
    }
    let Some(server) = lock(&HOOKS).clone() else {
        return Err("the agent hook channel is not running".into());
    };
    tokio::task::spawn_blocking(move || reply_hook(&server, channel, &answer))
        .await
        .map_err(|error| format!("hook reply task failed: {error}"))
}

const TRANSCRIPT_READ_LIMIT: u64 = 8 * 1024 * 1024;

fn claude_project_directory(home: &Path, cwd: &str) -> PathBuf {
    let real = std::fs::canonicalize(cwd)
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|_| cwd.to_string());
    let encoded: String = real
        .chars()
        .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' })
        .collect();
    home.join(".claude").join("projects").join(encoded)
}

fn agent_transcript_roots_with(home: &Path, codex_home: Option<OsString>) -> Vec<PathBuf> {
    let mut roots = vec![
        home.join(".claude").join("projects"),
        home.join(".omp").join("agent"),
    ];
    let codex = codex_home
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| home.join(".codex"));
    let real = std::fs::canonicalize(&codex)
        .ok()
        .filter(|path| *path != codex);
    for base in std::iter::once(codex).chain(real) {
        roots.push(base.join("sessions"));
        roots.push(base.join("archived_sessions"));
    }
    roots
}

fn agent_transcript_roots(home: &Path) -> Vec<PathBuf> {
    agent_transcript_roots_with(home, std::env::var_os("CODEX_HOME"))
}

fn transcript_path_allowed_in(path: &Path, roots: &[PathBuf]) -> bool {
    if !path.is_absolute()
        || path.components().any(|component| {
            matches!(component, std::path::Component::ParentDir | std::path::Component::CurDir)
        })
        || path.extension().and_then(|extension| extension.to_str()) != Some("jsonl")
    {
        return false;
    }
    roots
        .iter()
        .any(|root| path.starts_with(root) && path != root.as_path())
}

fn transcript_path_allowed(home: &Path, path: &Path) -> bool {
    transcript_path_allowed_in(path, &agent_transcript_roots(home))
}

fn transcript_target(home: &Path, request: &Value) -> Result<PathBuf, String> {
    if let Some(path) = request.get("path").and_then(Value::as_str) {
        if path.len() > 4096 {
            return Err("transcript path is too long".into());
        }
        return Ok(PathBuf::from(path));
    }
    let cwd = request
        .get("claudeCwd")
        .and_then(Value::as_str)
        .filter(|value| value.starts_with('/') && value.len() <= 4096)
        .ok_or_else(|| "transcript location is required".to_string())?;
    let session = request
        .get("claudeSession")
        .and_then(Value::as_str)
        .filter(|value| hook_session_id(value))
        .ok_or_else(|| "Claude session id is invalid".to_string())?;
    Ok(claude_project_directory(home, cwd).join(format!("{session}.jsonl")))
}

pub(crate) fn resolve_allowed_transcript_file(
    home: &Path,
    request: &Value,
) -> Result<Option<(PathBuf, String, u64, String)>, String> {
    let path = transcript_target(home, request)?;
    if !transcript_path_allowed(home, &path) {
        return Err("transcript path is outside the agent transcript folders".into());
    }
    let shown = path.to_string_lossy().into_owned();
    let canonical = match std::fs::canonicalize(&path) {
        Ok(canonical) => canonical,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("resolve transcript: {error}")),
    };
    let roots: Vec<PathBuf> = agent_transcript_roots(home)
        .iter()
        .filter_map(|root| std::fs::canonicalize(root).ok())
        .collect();
    if !transcript_path_allowed_in(&canonical, &roots) {
        return Err("transcript path is outside the agent transcript folders".into());
    }
    let metadata = match std::fs::metadata(&canonical) {
        Ok(metadata) if metadata.is_file() => metadata,
        _ => return Ok(None),
    };
    let size = metadata.len();
    let identity = format!("{}:{}", metadata.dev(), metadata.ino());
    Ok(Some((canonical, shown, size, identity)))
}

fn read_transcript(home: &Path, request: &Value) -> Result<Value, String> {
    let path = transcript_target(home, request)?;
    if !transcript_path_allowed(home, &path) {
        return Err("transcript path is outside the agent transcript folders".into());
    }
    let shown = path.to_string_lossy().into_owned();
    let Some((canonical, _, size, identity)) = resolve_allowed_transcript_file(home, request)? else {
        return Ok(json!({"path": shown, "missing": true}));
    };
    let offset = request.get("offset").and_then(Value::as_u64).unwrap_or(0);
    let limit = request
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .min(TRANSCRIPT_READ_LIMIT);
    if limit == 0 || offset >= size {
        return Ok(json!({"path": shown, "size": size, "identity": identity, "text": "", "consumed": 0, "read": 0}));
    }
    let length = limit.min(size - offset);
    let mut file = File::open(&canonical).map_err(|error| format!("open transcript: {error}"))?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|error| format!("seek transcript: {error}"))?;
    let mut buffer = Vec::with_capacity(length as usize);
    file.take(length)
        .read_to_end(&mut buffer)
        .map_err(|error| format!("read transcript: {error}"))?;
    let (raw_text, consumed) = match buffer.iter().rposition(|byte| *byte == b'\n') {
        Some(end) => (String::from_utf8_lossy(&buffer[..=end]).into_owned(), end + 1),
        None => (String::new(), 0),
    };
    let text = match request.get("format").and_then(Value::as_str) {
        Some("claude") => crate::agent_core::compact_transcript_jsonl(
            &raw_text,
            crate::agent_core::TranscriptFilterFormat::Claude,
        ),
        Some("omp") => crate::agent_core::compact_transcript_jsonl(
            &raw_text,
            crate::agent_core::TranscriptFilterFormat::Omp,
        ),
        _ => raw_text,
    };
    Ok(json!({
        "path": shown,
        "size": size,
        "identity": identity,
        "text": text,
        "consumed": consumed,
        "read": buffer.len(),
    }))
}

#[tauri::command]
pub async fn terminal_transcript_read(request: Value) -> Result<Value, String> {
    let home = home_dir().ok_or_else(|| "home directory is unavailable".to_string())?;
    tokio::task::spawn_blocking(move || read_transcript(&home, &request))
        .await
        .map_err(|error| format!("transcript task failed: {error}"))?
}

const OMP_LOCATE_READ_LIMIT: u64 = 64 * 1024;

fn system_time_ms(time: SystemTime) -> f64 {
    time.duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn metadata_mtime_ms(metadata: &std::fs::Metadata) -> f64 {
    metadata.modified().map(system_time_ms).unwrap_or(0.0)
}

fn metadata_birth_ms(metadata: &std::fs::Metadata) -> Option<f64> {
    let born = system_time_ms(metadata.created().ok()?);
    (born > 0.0).then_some(born)
}

fn normalize_absolute(path: &Path) -> PathBuf {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    let mut normalized = PathBuf::new();
    for component in joined.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

fn omp_canonical(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| normalize_absolute(path))
}

fn omp_session_folders(cwd: &Path, home: &Path, tmp: &Path) -> Vec<String> {
    fn unique_paths(values: [PathBuf; 2]) -> Vec<PathBuf> {
        let mut out = Vec::new();
        for value in values {
            if !out.contains(&value) {
                out.push(value);
            }
        }
        out
    }
    fn under(prefix: &str, base: &Path, target: &Path) -> Option<String> {
        let rel = if base == target {
            String::new()
        } else {
            target.strip_prefix(base).ok()?.to_string_lossy().into_owned()
        };
        let encoded: String = rel
            .chars()
            .map(|ch| if matches!(ch, '/' | '\\' | ':') { '-' } else { ch })
            .collect();
        if encoded.is_empty() {
            Some(prefix.to_string())
        } else if prefix.ends_with('-') {
            Some(format!("{prefix}{encoded}"))
        } else {
            Some(format!("{prefix}-{encoded}"))
        }
    }
    let targets = unique_paths([normalize_absolute(cwd), omp_canonical(cwd)]);
    let homes = unique_paths([normalize_absolute(home), omp_canonical(home)]);
    let temps = unique_paths([normalize_absolute(tmp), omp_canonical(tmp)]);
    let mut keys = Vec::new();
    for target in targets {
        for base in &homes {
            if let Some(key) = under("-", base, &target) {
                if !keys.contains(&key) {
                    keys.push(key);
                }
            }
        }
        for base in &temps {
            if let Some(key) = under("-tmp", base, &target) {
                if !keys.contains(&key) {
                    keys.push(key);
                }
            }
        }
        let text = target.to_string_lossy();
        let text = text.as_ref();
        let trimmed = text
            .strip_prefix('/')
            .or_else(|| text.strip_prefix('\\'))
            .unwrap_or(text);
        let encoded: String = trimmed
            .chars()
            .map(|ch| if matches!(ch, '/' | '\\' | ':') { '-' } else { ch })
            .collect();
        let key = format!("--{encoded}--");
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
    keys
}

fn read_limited_text(path: &Path, limit: u64) -> std::io::Result<String> {
    let file = File::open(path)?;
    let mut reader = file.take(limit);
    let mut buffer = Vec::new();
    reader.read_to_end(&mut buffer)?;
    Ok(String::from_utf8_lossy(&buffer).into_owned())
}

struct OmpSessionHeader {
    id: String,
    cwd: Option<String>,
}

fn omp_session_header(path: &Path) -> Option<OmpSessionHeader> {
    let text = read_limited_text(path, OMP_LOCATE_READ_LIMIT).ok()?;
    for line in text.split('\n').take(8) {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some(object) = value.as_object() else {
            continue;
        };
        if object.get("type").and_then(Value::as_str) != Some("session") {
            continue;
        }
        let Some(id) = object
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        return Some(OmpSessionHeader {
            id: id.to_string(),
            cwd: object
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::to_string),
        });
    }
    None
}

fn valid_omp_tty(tty: &str) -> bool {
    let Some(rest) = tty.strip_prefix("tty") else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 32
        && rest
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '.')
}

const OMP_TTY_CACHE_TTL: Duration = Duration::from_secs(30);
const OMP_TTY_MISS_TTL: Duration = Duration::from_secs(5);
const OMP_BREADCRUMB_CHECK_INTERVAL: Duration = Duration::from_secs(15);
const OMP_CACHE_MAX_ENTRIES: usize = 128;

struct OmpTtyCacheEntry {
    tty: Option<String>,
    cached_at: Instant,
}

#[derive(Clone)]
struct OmpKnownCacheEntry {
    canonical: PathBuf,
    session_id: Option<String>,
    breadcrumb_path: Option<PathBuf>,
    breadcrumb_stamp: Option<(i64, i64, u64)>,
    checked_at: Instant,
}

type OmpKnownKey = (PathBuf, String, Option<u32>, String);

static OMP_TTY_CACHE: LazyLock<Mutex<HashMap<u32, OmpTtyCacheEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static OMP_KNOWN_CACHE: LazyLock<Mutex<HashMap<OmpKnownKey, OmpKnownCacheEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn omp_pid_alive(pid: u32) -> bool {
    if pid <= 1 || pid > i32::MAX as u32 {
        return false;
    }
    let result = unsafe { kill(pid as c_int, 0) };
    if result == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

fn omp_tty_of_process_uncached(pid: u32) -> Option<String> {
    if pid <= 1 {
        return None;
    }
    let output = ProcessCommand::new("/bin/ps")
        .args(["-o", "tty=", "-p", &pid.to_string()])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let tty = String::from_utf8_lossy(&output.stdout).trim().to_string();
    valid_omp_tty(&tty).then_some(tty)
}

fn omp_tty_cached_in<F>(
    cache: &Mutex<HashMap<u32, OmpTtyCacheEntry>>,
    pid: u32,
    alive: bool,
    now: Instant,
    resolve: F,
) -> Option<String>
where
    F: FnOnce(u32) -> Option<String>,
{
    if pid <= 1 {
        return None;
    }
    if !alive {
        lock(cache).remove(&pid);
        return None;
    }
    {
        let map = lock(cache);
        if let Some(entry) = map.get(&pid) {
            let ttl = if entry.tty.is_some() {
                OMP_TTY_CACHE_TTL
            } else {
                OMP_TTY_MISS_TTL
            };
            if now.saturating_duration_since(entry.cached_at) < ttl {
                return entry.tty.clone();
            }
        }
    }
    let tty = resolve(pid);
    let mut map = lock(cache);
    if map.len() >= OMP_CACHE_MAX_ENTRIES {
        map.retain(|_, entry| {
            let ttl = if entry.tty.is_some() {
                OMP_TTY_CACHE_TTL
            } else {
                OMP_TTY_MISS_TTL
            };
            now.saturating_duration_since(entry.cached_at) < ttl
        });
        if map.len() >= OMP_CACHE_MAX_ENTRIES {
            map.clear();
        }
    }
    map.insert(
        pid,
        OmpTtyCacheEntry {
            tty: tty.clone(),
            cached_at: now,
        },
    );
    tty
}

fn omp_tty_of_process(pid: u32) -> Option<String> {
    omp_tty_cached_in(
        &OMP_TTY_CACHE,
        pid,
        omp_pid_alive(pid),
        Instant::now(),
        omp_tty_of_process_uncached,
    )
}

fn omp_inside_jsonl_with_root(
    root: &Path,
    candidate: &Path,
) -> Option<(PathBuf, std::fs::Metadata)> {
    if !candidate.is_absolute() || !candidate.to_string_lossy().ends_with(".jsonl") {
        return None;
    }
    let resolved = std::fs::canonicalize(candidate).ok()?;
    if resolved == root || !resolved.starts_with(root) {
        return None;
    }
    if resolved.extension().and_then(|extension| extension.to_str()) != Some("jsonl") {
        return None;
    }
    let metadata = std::fs::metadata(&resolved).ok()?;
    if !metadata.is_file() {
        return None;
    }
    Some((resolved, metadata))
}

fn omp_inside_jsonl(root: &Path, candidate: &Path) -> Option<PathBuf> {
    let root = std::fs::canonicalize(root).ok()?;
    omp_inside_jsonl_with_root(&root, candidate).map(|(resolved, _)| resolved)
}

fn metadata_stamp(metadata: &std::fs::Metadata) -> (i64, i64, u64) {
    (metadata.mtime(), metadata.mtime_nsec(), metadata.len())
}

fn omp_locate_value(path: &str, session_id: Option<&str>) -> Value {
    let mut result = json!({"path": path});
    if let Some(id) = session_id {
        result["id"] = json!(id);
    }
    result
}

fn omp_locate_result(path: &str, canonical: &Path) -> Value {
    let header = omp_session_header(canonical);
    omp_locate_value(path, header.as_ref().map(|item| item.id.as_str()))
}

fn omp_known_session_resolved(home: &Path, known: &str) -> Option<(Value, PathBuf)> {
    if known.is_empty() || known.len() > 4096 {
        return None;
    }
    let agent = home.join(".omp").join("agent");
    let canonical = omp_inside_jsonl(&agent.join("sessions"), Path::new(known))?;
    Some((omp_locate_result(known, &canonical), canonical))
}

#[cfg(test)]
fn omp_known_session(home: &Path, known: &str) -> Option<Value> {
    omp_known_session_resolved(home, known).map(|(value, _)| value)
}

fn omp_breadcrumb_meta(
    home: &Path,
    workspace: &str,
    since_ms: f64,
    tty: &str,
) -> Option<(Value, PathBuf, PathBuf, (i64, i64, u64))> {
    if !valid_omp_tty(tty) {
        return None;
    }
    let agent = home.join(".omp").join("agent");
    let terminal_dir = agent.join("terminal-sessions");
    let directory = std::fs::canonicalize(&terminal_dir).ok()?;
    let file = std::fs::canonicalize(terminal_dir.join(tty)).ok()?;
    if file == directory || !file.starts_with(&directory) {
        return None;
    }
    let metadata = std::fs::metadata(&file).ok()?;
    if !metadata.is_file() || metadata.len() > OMP_LOCATE_READ_LIMIT {
        return None;
    }
    let mtime = metadata_mtime_ms(&metadata);
    let started = if mtime > 0.0 {
        mtime
    } else {
        metadata_birth_ms(&metadata).unwrap_or(0.0)
    };
    if started < since_ms - 1000.0 {
        return None;
    }
    let text = read_limited_text(&file, OMP_LOCATE_READ_LIMIT).ok()?;
    let mut lines = text.split('\n');
    let cwd = lines.next().unwrap_or("").trim();
    let transcript = lines.next().unwrap_or("").trim();
    if cwd.is_empty() || transcript.is_empty() || transcript.len() > 4096 {
        return None;
    }
    if omp_canonical(Path::new(cwd)) != omp_canonical(Path::new(workspace)) {
        return None;
    }
    let canonical = omp_inside_jsonl(&agent.join("sessions"), Path::new(transcript))?;
    let value = omp_locate_result(transcript, &canonical);
    Some((value, canonical, file, metadata_stamp(&metadata)))
}

#[cfg(test)]
fn omp_breadcrumb(home: &Path, workspace: &str, since_ms: f64, tty: &str) -> Option<Value> {
    omp_breadcrumb_meta(home, workspace, since_ms, tty).map(|(value, _, _, _)| value)
}

fn omp_newest_session(
    home: &Path,
    workspace: &str,
    since_ms: f64,
    exclude: &[String],
    tmp: &Path,
) -> Option<Value> {
    let agent = home.join(".omp").join("agent");
    let sessions = agent.join("sessions");
    let root = std::fs::canonicalize(&sessions).ok()?;
    let target = omp_canonical(Path::new(workspace));
    let excluded: std::collections::HashSet<String> = exclude.iter().cloned().collect();
    let mut candidates: Vec<(f64, PathBuf, PathBuf)> = Vec::new();
    let mut seen: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();
    for folder in omp_session_folders(Path::new(workspace), home, tmp) {
        let directory = sessions.join(&folder);
        let Ok(directory_canon) = std::fs::canonicalize(&directory) else {
            continue;
        };
        if directory_canon == root || !directory_canon.starts_with(&root) {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&directory) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            if !name.to_string_lossy().ends_with(".jsonl") {
                continue;
            }
            let file = directory.join(&name);
            if excluded.contains(file.to_string_lossy().as_ref()) {
                continue;
            }
            let Some((canonical, metadata)) = omp_inside_jsonl_with_root(&root, &file) else {
                continue;
            };
            if excluded.contains(canonical.to_string_lossy().as_ref()) {
                continue;
            }
            if !seen.insert(canonical.clone()) {
                continue;
            }
            let mtime = metadata_mtime_ms(&metadata);
            let started = metadata_birth_ms(&metadata).map_or(mtime, |born| born.max(mtime));
            if started < since_ms - 2000.0 {
                continue;
            }
            candidates.push((mtime, file, canonical));
        }
    }
    candidates.sort_by(|left, right| {
        right
            .0
            .partial_cmp(&left.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| left.1.cmp(&right.1))
    });
    for (_, file, canonical) in candidates {
        let Some(header) = omp_session_header(&canonical) else {
            continue;
        };
        let Some(cwd) = header.cwd else {
            continue;
        };
        if omp_canonical(Path::new(&cwd)) != target {
            continue;
        }
        return Some(json!({
            "path": file.to_string_lossy(),
            "id": header.id,
        }));
    }
    None
}

fn try_omp_known_fast_path(
    home: &Path,
    workspace: &str,
    pid: Option<u32>,
    known: &str,
    now: Instant,
) -> Option<Value> {
    let key = (
        home.to_path_buf(),
        workspace.to_string(),
        pid,
        known.to_string(),
    );
    let entry = lock(&OMP_KNOWN_CACHE).get(&key).cloned()?;
    if now.saturating_duration_since(entry.checked_at) >= OMP_BREADCRUMB_CHECK_INTERVAL {
        return None;
    }
    let known_ok = std::fs::symlink_metadata(Path::new(known))
        .map(|metadata| metadata.file_type().is_file())
        .unwrap_or(false)
        && std::fs::symlink_metadata(&entry.canonical)
            .map(|metadata| metadata.file_type().is_file())
            .unwrap_or(false);
    if !known_ok {
        lock(&OMP_KNOWN_CACHE).remove(&key);
        return None;
    }
    if let Some(breadcrumb_path) = &entry.breadcrumb_path {
        let current_stamp = std::fs::metadata(breadcrumb_path)
            .ok()
            .filter(|metadata| metadata.is_file())
            .map(|metadata| metadata_stamp(&metadata));
        if current_stamp != entry.breadcrumb_stamp {
            lock(&OMP_KNOWN_CACHE).remove(&key);
            return None;
        }
    }
    Some(omp_locate_value(known, entry.session_id.as_deref()))
}

fn store_omp_known_cache(
    home: &Path,
    workspace: &str,
    pid: Option<u32>,
    path: &str,
    entry: OmpKnownCacheEntry,
    now: Instant,
) {
    let key = (
        home.to_path_buf(),
        workspace.to_string(),
        pid,
        path.to_string(),
    );
    let mut map = lock(&OMP_KNOWN_CACHE);
    if map.len() >= OMP_CACHE_MAX_ENTRIES {
        map.retain(|_, item| {
            now.saturating_duration_since(item.checked_at) < OMP_BREADCRUMB_CHECK_INTERVAL
        });
        if map.len() >= OMP_CACHE_MAX_ENTRIES {
            map.clear();
        }
    }
    map.insert(key, entry);
}

fn locate_omp_transcript(
    home: &Path,
    workspace: &str,
    since_ms: f64,
    pid: Option<u32>,
    known_path: Option<&str>,
    exclude: &[String],
) -> Option<Value> {
    let since = if since_ms.is_finite() { since_ms } else { 0.0 };
    let now = Instant::now();
    if let Some(known) = known_path {
        if let Some(found) = try_omp_known_fast_path(home, workspace, pid, known, now) {
            return Some(found);
        }
    }
    let mut breadcrumb_path = None;
    let mut breadcrumb_stamp = None;
    if let Some(pid) = pid {
        if let Some(tty) = omp_tty_of_process(pid) {
            if let Some((found, canonical, file, stamp)) =
                omp_breadcrumb_meta(home, workspace, since, &tty)
            {
                if let Some(path) = found.get("path").and_then(Value::as_str) {
                    let session_id = found.get("id").and_then(Value::as_str).map(str::to_string);
                    store_omp_known_cache(
                        home,
                        workspace,
                        Some(pid),
                        path,
                        OmpKnownCacheEntry {
                            canonical,
                            session_id,
                            breadcrumb_path: Some(file),
                            breadcrumb_stamp: Some(stamp),
                            checked_at: now,
                        },
                        now,
                    );
                }
                return Some(found);
            }
            let candidate = home
                .join(".omp")
                .join("agent")
                .join("terminal-sessions")
                .join(&tty);
            breadcrumb_stamp = std::fs::metadata(&candidate)
                .ok()
                .filter(|metadata| metadata.is_file())
                .map(|metadata| metadata_stamp(&metadata));
            breadcrumb_path = Some(candidate);
        }
    }
    if let Some(known) = known_path {
        if let Some((found, canonical)) = omp_known_session_resolved(home, known) {
            let session_id = found.get("id").and_then(Value::as_str).map(str::to_string);
            store_omp_known_cache(
                home,
                workspace,
                pid,
                known,
                OmpKnownCacheEntry {
                    canonical,
                    session_id,
                    breadcrumb_path,
                    breadcrumb_stamp,
                    checked_at: now,
                },
                now,
            );
            return Some(found);
        }
    }
    omp_newest_session(home, workspace, since, exclude, &std::env::temp_dir())
}

#[tauri::command]
pub async fn terminal_omp_locate(
    workspace: String,
    since_ms: f64,
    pid: Option<u32>,
    known_path: Option<String>,
    exclude: Vec<String>,
) -> Result<Option<Value>, String> {
    if workspace.is_empty() || workspace.len() > 4096 {
        return Err("workspace path is invalid".into());
    }
    tokio::task::spawn_blocking(move || -> Result<Option<Value>, String> {
        let Some(home) = home_dir() else {
            return Ok(None);
        };
        Ok(locate_omp_transcript(
            &home,
            &workspace,
            since_ms,
            pid,
            known_path.as_deref(),
            &exclude,
        ))
    })
    .await
    .map_err(|error| format!("omp locate task failed: {error}"))?
}

fn claude_session_id_valid(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

fn claude_session_of_pid(home: &Path, pid: u32, workspace: &str) -> Option<Value> {
    if pid <= 1 {
        return None;
    }
    let file = home.join(".claude").join("sessions").join(format!("{pid}.json"));
    let metadata = std::fs::symlink_metadata(&file).ok()?;
    if !metadata.file_type().is_file() || metadata.len() > 64 * 1024 {
        return None;
    }
    let text = std::fs::read_to_string(&file).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    if value.get("pid").and_then(Value::as_u64) != Some(u64::from(pid)) {
        return None;
    }
    let session_id = value.get("sessionId").and_then(Value::as_str)?;
    if !claude_session_id_valid(session_id) {
        return None;
    }
    let cwd = value
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|cwd| !cwd.is_empty() && cwd.len() <= 4096)
        .or_else(|| Some(workspace).filter(|workspace| !workspace.is_empty() && workspace.len() <= 4096));
    let mut found = json!({ "sessionId": session_id });
    if let Some(cwd) = cwd {
        let encoded: String = std::fs::canonicalize(cwd)
            .unwrap_or_else(|_| PathBuf::from(cwd))
            .to_string_lossy()
            .chars()
            .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' })
            .collect();
        let transcript = home
            .join(".claude")
            .join("projects")
            .join(encoded)
            .join(format!("{session_id}.jsonl"));
        found["cwd"] = json!(cwd);
        found["transcriptPath"] = json!(transcript.to_string_lossy());
    }
    Some(found)
}

#[tauri::command]
pub async fn terminal_claude_session(pid: u32, workspace: String) -> Result<Option<Value>, String> {
    if workspace.len() > 4096 {
        return Err("workspace path is invalid".into());
    }
    tokio::task::spawn_blocking(move || -> Result<Option<Value>, String> {
        let Some(home) = home_dir() else {
            return Ok(None);
        };
        Ok(claude_session_of_pid(&home, pid, &workspace))
    })
    .await
    .map_err(|error| format!("claude session task failed: {error}"))?
}

#[cfg(test)]
mod omp_locate_tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let unique = format!(
            "themis-omp-{name}-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_nanos()).unwrap_or(0)
        );
        let path = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    fn session_file(home: &Path, folder: &str, name: &str, id: &str, cwd: &Path) -> PathBuf {
        let directory = home.join(".omp").join("agent").join("sessions").join(folder);
        std::fs::create_dir_all(&directory).unwrap();
        let file = directory.join(name);
        let header = json!({"type": "session", "id": id, "cwd": cwd.to_string_lossy()});
        std::fs::write(&file, format!("{header}\n")).unwrap();
        file
    }

    #[test]
    fn omp_session_folders_follow_encoded_folder_rules() {
        let folders = omp_session_folders(
            Path::new("/Users/me/proj"),
            Path::new("/Users/me"),
            Path::new("/tmp"),
        );
        assert!(folders.contains(&"-proj".to_string()));
        assert!(folders.contains(&"--Users-me-proj--".to_string()));
        let temp_folders = omp_session_folders(
            Path::new("/tmp/work"),
            Path::new("/Users/me"),
            Path::new("/tmp"),
        );
        assert!(temp_folders.contains(&"-tmp-work".to_string()));
    }

    #[test]
    fn omp_breadcrumb_returns_a_bounded_canonical_session() {
        let home = scratch("breadcrumb");
        let workspace = home.join("work");
        std::fs::create_dir_all(&workspace).unwrap();
        let transcript = session_file(&home, "-work", "s1.jsonl", "s1", &workspace);
        let terminal_dir = home.join(".omp").join("agent").join("terminal-sessions");
        std::fs::create_dir_all(&terminal_dir).unwrap();
        let breadcrumb = terminal_dir.join("ttys001");
        std::fs::write(
            &breadcrumb,
            format!("{}\n{}\n", workspace.display(), transcript.display()),
        )
        .unwrap();
        let workspace_text = workspace.to_string_lossy();
        let found = omp_breadcrumb(&home, &workspace_text, 0.0, "ttys001").unwrap();
        assert_eq!(found["path"], json!(transcript.to_string_lossy()));
        assert_eq!(found["id"], json!("s1"));
        let future = system_time_ms(SystemTime::now()) + 1_000_000.0;
        assert!(omp_breadcrumb(&home, &workspace_text, future, "ttys001").is_none());
        let other = home.join("other");
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(
            &breadcrumb,
            format!("{}\n{}\n", other.display(), transcript.display()),
        )
        .unwrap();
        assert!(omp_breadcrumb(&home, &workspace_text, 0.0, "ttys001").is_none());
        let outside = home.join("outside.jsonl");
        std::fs::write(&outside, "{}\n").unwrap();
        std::fs::write(
            &breadcrumb,
            format!("{}\n{}\n", workspace.display(), outside.display()),
        )
        .unwrap();
        assert!(omp_breadcrumb(&home, &workspace_text, 0.0, "ttys001").is_none());
        assert!(omp_breadcrumb(&home, &workspace_text, 0.0, "../ttys001").is_none());
        std::fs::write(&breadcrumb, "x".repeat(70 * 1024)).unwrap();
        assert!(omp_breadcrumb(&home, &workspace_text, 0.0, "ttys001").is_none());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn omp_newest_session_scans_encoded_folders_and_rejects_escapes() {
        let home = scratch("newest");
        let workspace = home.join("work");
        std::fs::create_dir_all(&workspace).unwrap();
        let file = session_file(&home, "-work", "s1.jsonl", "s1", &workspace);
        let workspace_text = workspace.to_string_lossy();
        let tmp = std::env::temp_dir();
        let found = omp_newest_session(&home, &workspace_text, 0.0, &[], &tmp).unwrap();
        assert_eq!(found["path"], json!(file.to_string_lossy()));
        assert_eq!(found["id"], json!("s1"));
        assert!(omp_newest_session(
            &home,
            &workspace_text,
            0.0,
            &[file.to_string_lossy().to_string()],
            &tmp,
        )
        .is_none());
        let future = system_time_ms(SystemTime::now()) + 1_000_000.0;
        assert!(omp_newest_session(&home, &workspace_text, future, &[], &tmp).is_none());
        let outside = home.join("outside.jsonl");
        let header = json!({"type": "session", "id": "bad", "cwd": workspace_text});
        std::fs::write(&outside, format!("{header}\n")).unwrap();
        let escape = file.parent().unwrap().join("escape.jsonl");
        std::os::unix::fs::symlink(&outside, &escape).unwrap();
        std::fs::remove_file(&file).unwrap();
        assert!(omp_newest_session(&home, &workspace_text, 0.0, &[], &tmp).is_none());
        std::fs::remove_file(&escape).unwrap();
        let foreign = session_file(&home, "-work", "foreign.jsonl", "f1", &home);
        assert!(omp_newest_session(&home, &workspace_text, 0.0, &[], &tmp).is_none());
        let _ = std::fs::remove_file(&foreign);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn omp_known_session_skips_workspace_and_since_checks() {
        let home = scratch("known");
        let workspace = home.join("work");
        std::fs::create_dir_all(&workspace).unwrap();
        let file = session_file(&home, "-work", "known.jsonl", "k1", &workspace);
        let known = file.to_string_lossy().to_string();
        let found = omp_known_session(&home, &known).unwrap();
        assert_eq!(found["path"], json!(known));
        assert_eq!(found["id"], json!("k1"));
        let future = system_time_ms(SystemTime::now()) + 1_000_000.0;
        let prioritized = locate_omp_transcript(
            &home,
            "/different/workspace",
            future,
            None,
            Some(&known),
            &[],
        )
        .unwrap();
        assert_eq!(prioritized["id"], json!("k1"));
        assert!(omp_known_session(
            &home,
            &file.parent().unwrap().join("missing.jsonl").to_string_lossy(),
        )
        .is_none());
        let outside = home.join("outside.jsonl");
        std::fs::write(&outside, "{}\n").unwrap();
        assert!(omp_known_session(&home, &outside.to_string_lossy()).is_none());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn claude_session_of_pid_recovers_matching_live_session_and_rejects_escapes() {
        let home = scratch("claude-session");
        let workspace = home.join("work space");
        std::fs::create_dir_all(&workspace).unwrap();
        let sessions = home.join(".claude").join("sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        let record = sessions.join("4242.json");
        std::fs::write(
            &record,
            json!({"pid": 4242, "sessionId": "a5a6-ffa2", "cwd": workspace.to_string_lossy()}).to_string(),
        )
        .unwrap();
        let workspace_text = workspace.to_string_lossy();
        let found = claude_session_of_pid(&home, 4242, &workspace_text).unwrap();
        assert_eq!(found["sessionId"], json!("a5a6-ffa2"));
        let transcript = found["transcriptPath"].as_str().unwrap();
        assert!(transcript.ends_with("/a5a6-ffa2.jsonl"));
        assert!(transcript.contains("/.claude/projects/"));
        assert!(claude_session_of_pid(&home, 4343, &workspace_text).is_none());
        std::fs::write(
            &sessions.join("5151.json"),
            json!({"pid": 4242, "sessionId": "wrong-pid"}).to_string(),
        )
        .unwrap();
        assert!(claude_session_of_pid(&home, 5151, &workspace_text).is_none());
        std::fs::write(
            &sessions.join("6262.json"),
            json!({"pid": 6262, "sessionId": "../escape"}).to_string(),
        )
        .unwrap();
        assert!(claude_session_of_pid(&home, 6262, &workspace_text).is_none());
        let escaped = home.join("outside.json");
        std::fs::write(&escaped, json!({"pid": 7272, "sessionId": "valid"}).to_string()).unwrap();
        std::os::unix::fs::symlink(&escaped, &sessions.join("7272.json")).unwrap();
        assert!(claude_session_of_pid(&home, 7272, &workspace_text).is_none());
        let _ = std::fs::remove_dir_all(&home);
    }
}

#[cfg(test)]
mod input_tracking_tests {
    use super::*;

    fn tracked(writer: Option<File>) -> Arc<HostSession> {
        Arc::new(HostSession {
            id: "t1".into(),
            cwd: "/tmp".into(),
            argv: vec!["/bin/sh".into()],
            title: "t1".into(),
            labels: Mutex::new(json!({})),
            created_ms: 0,
            persistent: true,
            generation: 4,
            pid: 0,
            writer: Mutex::new(writer),
            state: Mutex::new(SessionState {
                cols: 80,
                rows: 24,
                paused: false,
                exit: None,
                reader_done: false,
                replay: ReplayBuffer::new(),
                seq: 0,
                reported: false,
                status: None,
                turn: 0,
                osc: Osc7501Scanner::new(),
            }),
            pause_cv: Condvar::new(),
            stop: AtomicBool::new(false),
            send_lock: Mutex::new(()),
            input: Mutex::new(InputState::new()),
            input_cv: Condvar::new(),
            screen_waiters: AtomicUsize::new(0),
        })
    }

    fn scratch_file(name: &str) -> PathBuf {
        let unique = format!(
            "themis-input-{name}-{}-{}.txt",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_nanos()).unwrap_or(0)
        );
        std::env::temp_dir().join(unique)
    }

    #[test]
    fn terminal_replies_and_mouse_reports_are_not_typing() {
        for reply in [
            "\x1b[12;40R",
            "\x1b[?62;22c",
            "\x1b[>1;10;0c",
            "\x1b[0n",
            "\x1b[?997;1n",
            "\x1b[I",
            "\x1b[O",
            "\x1b[?2026;2$y",
            "\x1b[?1u",
            "\x1b[8;24;80t",
            "\x1b[<0;10;5M",
            "\x1b[<0;10;5m",
            "\x1b[M !!",
            "\x1b]11;rgb:0000/0000/0000\x07",
            "\x1b]10;rgb:ffff/ffff/ffff\x1b\\",
            "\x1bP>|ghostty 1.0\x1b\\",
            "\x1b[?62c\x1b[1;1R",
        ] {
            assert_eq!(classify_input(reply), InputKey::Reply, "{reply:?}");
        }
    }

    #[test]
    fn only_typing_and_clicks_restart_the_quiet_wait() {
        let state = Arc::new(HostState::new());
        let path = scratch_file("quiet");
        let session = tracked(Some(File::create(&path).unwrap()));
        lock(&state.sessions).insert("t1".into(), session.clone());
        let restarts = |data: &str| {
            lock(&session.input).last_input = None;
            handle_write(&state, &json!({"id": "t1", "data": data})).unwrap();
            let restarted = lock(&session.input).last_input.is_some();
            restarted
        };
        for passive in ["\x1b[?62;22c", "\x1b[1;1R", "\x1b[I", "\x1b[O", "\x1b[<35;10;5M", "\x1b[<0;10;5m", "\x1b[?62c\x1b[1;1R"] {
            assert!(!restarts(passive), "{passive:?}");
        }
        for active in ["a", "\r", "\x1b", "\x7f", "\x1b[<0;10;5M", "\x1b[1;1Ra", "\x1b[I\x1b[<0;10;5M"] {
            assert!(restarts(active), "{active:?}");
        }
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn keys_are_typing_and_enter_or_escape_are_named() {
        for typed in ["a", "\x1b[A", "\x7f", "\x1b\r", "\n", "\x1b[13;2u", "\x1b]", "\x1bP", "\x1b[200~x\x1b[201~", "\x1b[?1u a"] {
            assert_eq!(classify_input(typed), InputKey::Text, "{typed:?}");
        }
        for submit in ["\r", "\x1b[13u", "\x1b[13;1u", "\x1b[200~hi\x1b[201~\r", "go\r"] {
            assert_eq!(classify_input(submit), InputKey::Submit, "{submit:?}");
        }
        for escape in ["\x1b", "\x03", "\x1b[27u"] {
            assert_eq!(classify_input(escape), InputKey::Escape, "{escape:?}");
        }
    }

    #[test]
    fn the_session_row_counts_typing_and_remembers_the_last_submit() {
        let state = Arc::new(HostState::new());
        let path = scratch_file("row");
        let session = tracked(Some(File::create(&path).unwrap()));
        lock(&state.sessions).insert("t1".into(), session.clone());
        assert_eq!(session_row(&session)["input"], json!({"seq": 0, "submitSeq": 0, "typed": 0}));
        handle_write(&state, &json!({"id": "t1", "data": "\x1b[1;1R"})).unwrap();
        handle_write(&state, &json!({"id": "t1", "data": "a"})).unwrap();
        handle_write(&state, &json!({"id": "t1", "data": "\r"})).unwrap();
        handle_write(&state, &json!({"id": "t1", "data": "b"})).unwrap();
        let row = session_row(&session);
        assert_eq!(row["input"]["seq"], 3);
        assert_eq!(row["input"]["submitSeq"], 2);
        assert!(row["input"]["submitAgeMs"].as_u64().unwrap() < 5_000);
        handle_send(&state, &json!({"id": "t1", "text": "from the phone"})).unwrap();
        handle_keys(&state, &json!({"id": "t1", "data": "\x1b"})).unwrap();
        let row = session_row(&session);
        assert_eq!(row["input"]["seq"], 5);
        assert_eq!(row["input"]["submitSeq"], 4);
        let _ = std::fs::remove_file(&path);
    }

    fn submitted_after(chunks: &[&str]) -> Value {
        let mut input = InputState::new();
        for chunk in chunks {
            input.note(chunk);
        }
        input.row().get("submitHash").cloned().unwrap_or(Value::Null)
    }

    fn digest(text: &str) -> Value {
        use sha2::{Digest, Sha256};
        json!(Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect::<String>())
    }

    #[test]
    fn an_enter_names_what_it_submitted_only_when_every_key_was_followed() {
        assert_eq!(
            submitted_after(&["fix the 한x", "\x7f", "글", "\x1b[13;2u", "bug", "\r"]),
            json!("aba15ee17edb62020b395e3caa30e97d1aef557ef5995f7162d21701cd6f59b5")
        );
        assert_eq!(submitted_after(&["status?", "\r"]), digest("status?"));
        assert_eq!(submitted_after(&["\x1b[I", "ㅋㅋ 👍\r"]), digest("ㅋㅋ 👍"));
        assert_eq!(submitted_after(&["see ", "\x1b[200~line one\rline two\x1b[201~", "\r"]), digest("see line one\nline two"));
        assert_eq!(submitted_after(&[&bracketed_paste("wake  ")]), digest("wake"));
        for newline in ["\x1b\r", "\n", "\x1b[13;2u"] {
            assert_eq!(submitted_after(&["one", newline, "two", "\r"]), digest("one\ntwo"), "{newline:?}");
        }
        assert_eq!(submitted_after(&["one\\", "\r"]), digest("one\\"));
        assert_eq!(submitted_after(&["one\\", "\r", "two", "\x1b[13u"]), digest("one\ntwo"));
        assert_eq!(submitted_after(&["\r"]), Value::Null);
        assert_eq!(submitted_after(&["first", "\r", "\r"]), Value::Null);
        assert_eq!(submitted_after(&["first", "\r", "half"]), digest("first"));
    }

    #[test]
    fn a_send_that_names_the_screen_it_saw_is_dropped_once_the_screen_moved_on() {
        let state = Arc::new(HostState::new());
        let path = scratch_file("send-screen");
        let session = tracked(Some(File::create(&path).unwrap()));
        lock(&state.sessions).insert("t1".into(), session.clone());
        lock(&session.state).seq = 7;
        let send = |expect: Value| handle_send(&state, &json!({"id": "t1", "text": "hi", "expect": expect})).unwrap();
        assert_eq!(send(json!({"generation": 4, "seq": 0, "output": 6})), json!({"sent": false}));
        assert_eq!(send(json!({"generation": 4, "seq": 0, "output": "7"})), json!({"sent": false}));
        lock(&session.input).last_input = Instant::now().checked_sub(SEND_QUIET - Duration::from_millis(300));
        let sending = {
            let state = state.clone();
            thread::spawn(move || {
                handle_send(&state, &json!({"id": "t1", "text": "hi", "expect": {"generation": 4, "seq": 0, "output": 7}}))
            })
        };
        thread::sleep(Duration::from_millis(60));
        lock(&session.state).seq = 8;
        assert_eq!(sending.join().unwrap().unwrap(), json!({"sent": false}));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "");
        assert_eq!(send(json!({"generation": 4, "seq": 0, "output": 8})), json!({"sent": true}));
        lock(&session.state).seq = 20;
        assert_eq!(send(json!({"generation": 4, "seq": 1})), json!({"sent": true}));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "\x1b[200~hi\x1b[201~\r\x1b[200~hi\x1b[201~\r");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_confirm_key_is_dropped_when_the_screen_changes_while_it_waits() {
        let state = Arc::new(HostState::new());
        let path = scratch_file("confirm-wait");
        let session = tracked(Some(File::create(&path).unwrap()));
        lock(&state.sessions).insert("t1".into(), session.clone());
        lock(&session.state).seq = 7;
        lock(&session.input).last_input = Instant::now().checked_sub(SEND_QUIET - Duration::from_millis(300));
        let confirming = {
            let state = state.clone();
            thread::spawn(move || {
                handle_confirm(&state, &json!({"id": "t1", "data": "\r", "expect": {"generation": 4, "seq": 0, "output": 7}}))
            })
        };
        thread::sleep(Duration::from_millis(60));
        lock(&session.state).seq = 8;
        assert_eq!(confirming.join().unwrap().unwrap(), json!({"sent": false}));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "");
        let _ = std::fs::remove_file(&path);
    }

    fn row_after(chunks: &[&str]) -> Value {
        let mut input = InputState::new();
        for chunk in chunks {
            input.note(chunk);
        }
        input.row()
    }

    #[test]
    fn a_key_it_cannot_follow_leaves_the_submit_unnamed() {
        for unknown in [
            vec!["\x1b[A", "\x13", "ok", "\r"],
            vec!["draft", "\x13", "ok", "\r"],
            vec!["abc", "\x1b[D", "\r"],
            vec!["abc", "\x1b[D", "X", "\r"],
            vec!["ab", "\t", "\r"],
            vec!["abc", "\x1b", "\r"],
            vec!["abc", "\x01", "\r"],
            vec!["abc", "\x1b[3~", "\r"],
            vec!["abc", "\x1b[Z", "\r"],
            vec!["abc", "\x1bb", "\r"],
            vec!["abc", "\x1b[<0;10;5M", "\r"],
            vec!["abc", "\x08", "\r"],
        ] {
            assert_eq!(submitted_after(&unknown), Value::Null, "{unknown:?}");
        }
        for silent in ["\x1b[I", "\x1b[<64;10;5M", "\x1b[<0;10;5m", "\x1b[97;1:3u", "\x1b[57441;2:3u", "\x1b[1;1:3A"] {
            assert_eq!(submitted_after(&["ab", silent, "c", "\r"]), digest("abc"), "{silent:?}");
        }
        assert_eq!(submitted_after(&["ab", "\x1b[127u", "c", "\r"]), digest("ac"));
        assert_eq!(submitted_after(&["\x1b[A", "\r", "next", "\r"]), digest("next"));
        assert_eq!(row_after(&["ab", "\x1b[97;1:3u"])["seq"], 1);
    }

    #[test]
    fn line_and_word_deletion_are_followed_only_when_the_result_is_certain() {
        assert_eq!(submitted_after(&["hello world", "\x15", "hi", "\r"]), digest("hi"));
        assert_eq!(submitted_after(&["abc", "\x1b[117;5u", "x", "\r"]), digest("x"));
        assert_eq!(submitted_after(&["fix the bug", "\x17", "test", "\r"]), digest("fix the test"));
        assert_eq!(submitted_after(&["one two", "\x1b[119;5u", "\r"]), digest("one"));
        assert_eq!(submitted_after(&["안녕 세상", "\x1b\x7f", "\r"]), digest("안녕"));
        assert_eq!(submitted_after(&["ab cd", "\x1b[127;3u", "\r"]), digest("ab"));
        assert_eq!(typed_after(&["abc", "\x15"]), 0);
        assert_eq!(typed_after(&["fix it", "\x17"]), 4);
        assert_eq!(typed_after(&["word", "\x1b\x7f"]), 0);
        let long = "x ".repeat(60);
        for unsure in [
            vec!["a.b", "\x17", "\r"],
            vec!["foo ", "\x17", "\r"],
            vec!["one\x1b\rtwo", "\x15", "x", "\r"],
            vec![long.as_str(), "\x15", "hi", "\r"],
            vec!["!ls", "\x15", "hi", "\r"],
        ] {
            assert_eq!(submitted_after(&unsure), Value::Null, "{unsure:?}");
        }
    }

    #[test]
    fn the_row_tells_what_is_needed_to_match_a_submit_with_its_hook() {
        let row = row_after(&["go", "\r", "other", "\r", "go", "\r"]);
        assert_eq!(row["submitSame"], json!([2, 6]));
        assert!(row.get("submitPasted").is_none() && row.get("blindSeq").is_none() && row.get("stashSeq").is_none());
        assert_eq!(row_after(&[&bracketed_paste("long text")])["submitPasted"], true);
        assert!(row_after(&[&bracketed_paste("long text"), "typed", "\r"]).get("submitPasted").is_none());
        assert_eq!(row_after(&["\x1b[A", "\r", "go", "\r"])["blindSeq"], 2);
        assert_eq!(row_after(&["abc", "\x13", "ok", "\r"])["stashSeq"], 2);
        assert_eq!(row_after(&["abc", "\x1b[115;5u"])["stashSeq"], 2);
    }

    fn typed_after(chunks: &[&str]) -> Value {
        let mut input = InputState::new();
        for chunk in chunks {
            input.note(chunk);
        }
        input.row().get("typed").cloned().unwrap_or(Value::Null)
    }

    #[test]
    fn backspacing_plain_text_leaves_the_box_empty_again() {
        assert_eq!(typed_after(&[]), 0);
        assert_eq!(typed_after(&["a", "b"]), 2);
        assert_eq!(typed_after(&["ab", "\x7f", "\x7f"]), 0);
        assert_eq!(typed_after(&["a\x7f\x7f\x7f"]), 0);
        assert_eq!(typed_after(&["a", "\x7f", "\x7f", "b"]), 1);
        let hangul = "아직 쓰는 중인 글";
        let mut chunks: Vec<String> = hangul.chars().map(String::from).collect();
        assert_eq!(typed_after(&chunks.iter().map(String::as_str).collect::<Vec<_>>()), hangul.chars().count());
        chunks.extend(hangul.chars().map(|_| "\x7f".to_string()));
        assert_eq!(typed_after(&chunks.iter().map(String::as_str).collect::<Vec<_>>()), 0);
        assert_eq!(typed_after(&["see a/b @x #1 ?"]), 15);
        assert_eq!(typed_after(&["a", "\x1b[1;1R", "\x1b[I", "\x7f"]), 0);
    }

    #[test]
    fn anything_that_cannot_be_counted_stays_uncertain_until_the_next_enter() {
        for uncountable in [
            "\t", "\n", "\x01", "\x08", "\x1b", "\x03", "\x1b[A", "\x1b[D", "\x1b[3~", "\x1b\r",
            "\x1b[13;2u", "\x1b[200~x\x1b[201~", "😀", "ㅎ", "\u{1112}", "é", "a\rb",
        ] {
            assert_eq!(typed_after(&["a", uncountable]), Value::Null, "{uncountable:?}");
            assert_eq!(typed_after(&["a", uncountable, "\x7f", "\x7f", "\x7f"]), Value::Null, "{uncountable:?}");
            assert_eq!(typed_after(&["a", uncountable, "\r"]), 0, "{uncountable:?}");
        }
        for first in ["/", "!", "@", "#", "$", "?", "/help", "?x"] {
            assert_eq!(typed_after(&[first]), Value::Null, "{first:?}");
            assert_eq!(typed_after(&["a\x7f", first]), Value::Null, "{first:?}");
        }
    }

    #[test]
    fn a_click_into_typed_text_makes_it_uncountable() {
        for click in ["\x1b[<0;10;5M", "\x1b[<2;10;5M", "\x1b[<16;10;5M", "\x1b[M !!", "\x1b[32;10;5M"] {
            assert_eq!(typed_after(&["ab", click, "\x7f\x7f"]), Value::Null, "{click:?}");
            assert_eq!(typed_after(&[click]), 0, "{click:?}");
        }
        for other in ["\x1b[<0;10;5m", "\x1b[<64;10;5M", "\x1b[<65;10;5M", "\x1b[<35;10;5M", "\x1b[M`!!"] {
            assert_eq!(typed_after(&["ab", other]), 2, "{other:?}");
        }
    }

    #[test]
    fn a_guarded_send_is_dropped_when_anything_was_typed_after_the_check() {
        let state = Arc::new(HostState::new());
        let path = scratch_file("guard");
        let session = tracked(Some(File::create(&path).unwrap()));
        lock(&state.sessions).insert("t1".into(), session.clone());
        let send = |expect: Value| handle_send(&state, &json!({"id": "t1", "text": "wake", "expect": expect})).unwrap();
        assert_eq!(send(json!({"generation": 3, "seq": 0})), json!({"sent": false}));
        assert_eq!(send(json!({"generation": 4, "seq": 1})), json!({"sent": false}));
        assert_eq!(send(json!({"generation": "4", "seq": 0})), json!({"sent": false}));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "");
        lock(&session.input).last_input = Some(Instant::now());
        let sender = {
            let session = session.clone();
            thread::spawn(move || send_guarded_after(&session, "SEND", Duration::from_millis(150), Some((4, 0)), None))
        };
        thread::sleep(Duration::from_millis(40));
        handle_write(&state, &json!({"id": "t1", "data": "h"})).unwrap();
        assert_eq!(sender.join().unwrap(), Ok(false));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "h");
        assert_eq!(send(json!({"generation": 4, "seq": 1})), json!({"sent": true}));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "h\x1b[200~wake\x1b[201~\r");
        assert!(!lock(&session.input).holding);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_confirm_key_reaches_only_the_screen_it_was_read_from() {
        let state = Arc::new(HostState::new());
        let path = scratch_file("confirm");
        let session = tracked(Some(File::create(&path).unwrap()));
        lock(&state.sessions).insert("t1".into(), session.clone());
        lock(&session.state).seq = 7;
        let confirm = |data: &str, expect: Value| handle_confirm(&state, &json!({"id": "t1", "data": data, "expect": expect}));
        let now = json!({"generation": 4, "seq": 0, "output": 7});
        for stale in [
            json!({"generation": 3, "seq": 0, "output": 7}),
            json!({"generation": 4, "seq": 1, "output": 7}),
            json!({"generation": 4, "seq": 0, "output": 6}),
        ] {
            assert_eq!(confirm("\r", stale).unwrap(), json!({"sent": false}));
        }
        for refused in ["y", "1", "\x1b", "\x03", "\r\r", "rm -rf /\r", ""] {
            assert!(confirm(refused, now.clone()).is_err(), "{refused:?}");
        }
        assert!(confirm("\r", Value::Null).is_err());
        assert!(confirm("\r", json!({"generation": 4, "seq": 0})).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "");
        assert_eq!(confirm("\x1b[B", now.clone()).unwrap(), json!({"sent": true}));
        assert_eq!(confirm("\r", now).unwrap(), json!({"sent": false}));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "\x1b[B");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn typing_is_announced_to_subscribers_but_replies_are_not() {
        let state = Arc::new(HostState::new());
        let (mut client, server) = UnixStream::pair().unwrap();
        state.add_subscriber(1, server).unwrap();
        let path = scratch_file("events");
        lock(&state.sessions).insert("t1".into(), tracked(Some(File::create(&path).unwrap())));
        handle_write(&state, &json!({"id": "t1", "data": "\x1b[1;1R"})).unwrap();
        handle_write(&state, &json!({"id": "t1", "data": "\x1b"})).unwrap();
        state.subscribers.lock().unwrap().clear();
        let mut received = String::new();
        client.read_to_string(&mut received).unwrap();
        let events: Vec<Value> = received.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
        assert_eq!(events, vec![json!({"kind": "input", "id": "t1", "generation": 4, "seq": 1, "key": "escape"})]);
        let _ = std::fs::remove_file(&path);
    }
}

#[cfg(test)]
mod delegation_config_tests {
    use super::*;

    #[test]
    fn the_conductor_config_is_private_and_removable() {
        let data = std::env::temp_dir().join(format!(
            "themis-delegation-config-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_nanos()).unwrap_or(0)
        ));
        std::fs::create_dir_all(&data).unwrap();
        let content = r#"{"mcpServers":{"themis":{"type":"stdio","command":"/bin/x","args":[],"env":{}}}}"#;
        let path = write_delegation_config(&data, "terminal-a", Some(content)).unwrap().unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), content);
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        assert!(write_delegation_config(&data, "../escape", Some(content)).is_err());
        assert!(write_delegation_config(&data, "terminal-a", Some("[1]")).is_err());
        assert!(write_delegation_config(&data, "terminal-a", Some("{}")).is_err());
        assert_eq!(write_delegation_config(&data, "terminal-a", None).unwrap(), None);
        assert!(!path.exists());
        assert_eq!(write_delegation_config(&data, "terminal-a", None).unwrap(), None);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn a_read_worker_cannot_write_into_its_folder_or_repository() {
        let base = std::env::temp_dir().join(format!(
            "themis-read-settings-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_nanos()).unwrap_or(0)
        ));
        let (data, repo, plain) = (base.join("data"), base.join("repo"), base.join("plain"));
        for folder in [repo.join(".git/worktrees/wt"), repo.join("packages/app"), base.join("wt"), plain.clone(), base.join("a[1]")] {
            std::fs::create_dir_all(folder).unwrap();
        }
        std::fs::write(repo.join(".git/worktrees/wt/commondir"), "../..\n").unwrap();
        std::fs::write(base.join("wt/.git"), "gitdir: ../repo/.git/worktrees/wt\n").unwrap();
        std::os::unix::fs::symlink(repo.join("packages/app"), base.join("link")).unwrap();
        let real = |path: PathBuf| std::fs::canonicalize(path).unwrap().to_string_lossy().into_owned();
        let surroundings = crate::read_only::Surroundings::of_home(&base.join("home"));
        let denied = |workspace: PathBuf| {
            let path = write_claude_read_settings(&surroundings, &data, "terminal-a", &workspace).unwrap();
            let settings: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(settings["permissions"]["ask"], json!(["Bash"]));
            assert!(settings["permissions"].get("allow").is_none());
            assert_eq!(settings["sandbox"]["enabled"], true);
            assert_eq!(settings["sandbox"]["failIfUnavailable"], true);
            assert_eq!(settings["sandbox"]["autoAllowBashIfSandboxed"], true);
            assert_eq!(settings["sandbox"]["allowUnsandboxedCommands"], false);
            assert_eq!(settings["hooks"], claude_hook_settings(&data.join("agent-hooks/relay.sh"))["hooks"]);
            let beyond = crate::read_only::concealed(&surroundings, &data).unwritable;
            let mut roots = settings["sandbox"]["filesystem"]["denyWrite"].as_array().unwrap().clone();
            let concealed = roots.split_off(roots.len() - beyond.len());
            assert_eq!(Value::Array(concealed), json!(beyond));
            Value::Array(roots)
        };

        let mut inside = vec![real(repo.join("packages/app")), real(repo.clone()), real(repo.join(".git"))];
        inside.sort();
        assert_eq!(denied(base.join("link")), json!(inside));
        let mut worktree = vec![real(base.join("wt")), real(repo.clone()), real(repo.join(".git")), real(repo.join(".git/worktrees/wt"))];
        worktree.sort();
        assert_eq!(denied(base.join("wt")), json!(worktree));
        assert_eq!(denied(plain.clone()), json!([real(plain)]));

        let write = |session: &str, workspace: &Path| write_claude_read_settings(&surroundings, &data, session, workspace);
        assert!(write("terminal-b", &base.join("a[1]")).is_err());
        assert!(write("terminal-b", &base.join("missing")).is_err());
        assert!(write("../escape", &repo).is_err());
        std::fs::create_dir_all(base.join("broken")).unwrap();
        std::fs::write(base.join("broken/.git"), "gitdir: ../gone\n").unwrap();
        assert!(write("terminal-b", &base.join("broken")).is_err());
        let home = PathBuf::from(std::env::var_os("HOME").unwrap());
        assert!(write("terminal-b", &home).is_err());
        assert!(!claude_read_settings_path(&data, "terminal-b").unwrap().exists());

        assert_eq!(write_delegation_config(&data, "terminal-a", None).unwrap(), None);
        assert!(!claude_read_settings_path(&data, "terminal-a").unwrap().exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    fn read_base(label: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!(
            "themis-read-{label}-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_nanos()).unwrap_or(0)
        ));
        std::fs::create_dir_all(base.join("repo/.git")).unwrap();
        std::fs::create_dir_all(base.join("home")).unwrap();
        std::fs::canonicalize(base).unwrap()
    }

    #[test]
    fn a_read_worker_cannot_read_app_data_but_its_attachments() {
        let base = read_base("data");
        let (home, data) = (base.join("home"), base.join("app data"));
        for folder in ["delegate", "attachments", "browser-profile", "something-new"] {
            std::fs::create_dir_all(data.join(folder)).unwrap();
        }
        std::fs::write(data.join("remote-devices.json"), "{}").unwrap();
        let surroundings = crate::read_only::Surroundings::of_home(&home);
        let path = write_claude_read_settings(&surroundings, &data, "terminal-a", &base.join("repo")).unwrap();
        let settings: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let listed = |pointer: &str| -> Vec<String> {
            settings.pointer(pointer).and_then(Value::as_array).map_or_else(Vec::new, |entries| {
                entries.iter().filter_map(|entry| entry.as_str().map(str::to_string)).collect()
            })
        };
        let denied = listed("/permissions/deny");
        let installed = home.join("Library/Application Support/dev.themis.native");
        for name in ["delegate", "delegate-mcp", "agent-hooks", "browser-profile", "something-new", "remote-devices.json", "*.json"] {
            let rule = format!("Read(/{}/{name})", data.display());
            assert!(denied.contains(&rule), "{rule} not in {denied:?}");
        }
        for name in ["delegate", "agent-hooks"] {
            let rule = format!("Read(/{}/{name}/**)", installed.display());
            assert!(denied.contains(&rule), "{rule} not in {denied:?}");
        }
        assert!(denied.contains(&format!("Read(/{}/**)", home.join(".omp/run/daemon").display())));
        assert!(denied.iter().all(|rule| !rule.contains("attachments")), "{denied:?}");
        let text = |path: PathBuf| path.to_string_lossy().into_owned();
        assert!(listed("/sandbox/filesystem/denyRead").contains(&text(data.clone())));
        assert!(listed("/sandbox/filesystem/denyRead").contains(&text(installed.clone())));
        assert!(listed("/sandbox/filesystem/allowRead").contains(&text(data.join("attachments"))));
        for kept in [data.clone(), home.join(".zshrc"), home.join("Library/LaunchAgents")] {
            assert!(listed("/sandbox/filesystem/denyWrite").contains(&text(kept.clone())), "{}", kept.display());
        }
        assert_eq!(
            settings["sandbox"]["network"],
            json!({"allowAllUnixSockets": false, "allowUnixSockets": [], "allowLocalBinding": false})
        );
        assert_eq!(settings["sandbox"]["filesystem"]["disabled"], false);
        assert_eq!(settings["sandbox"]["allowAppleEvents"], false);
        assert_eq!(settings["sandbox"]["enableWeakerNetworkIsolation"], false);
        assert_eq!(settings["sandbox"]["enableWeakerNestedSandbox"], false);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_read_worker_does_not_open_where_project_settings_would_reopen_sockets() {
        let base = read_base("reopen");
        let (home, data) = (base.join("home"), base.join("data"));
        let repo = home.join("repo");
        let workspace = repo.join("packages/app");
        for folder in [repo.join(".git"), workspace.clone()] {
            std::fs::create_dir_all(folder).unwrap();
        }
        let surroundings = crate::read_only::Surroundings::of_home(&home);
        let write = || write_claude_read_settings(&surroundings, &data, "terminal-a", &workspace);
        let put = |folder: &Path, name: &str, content: &str| {
            std::fs::create_dir_all(folder.join(".claude")).unwrap();
            std::fs::write(folder.join(".claude").join(name), content).unwrap();
        };
        let sockets = r#"{"sandbox":{"network":{"allowUnixSockets":["/tmp/x.sock"]}}}"#;
        let harmless = r#"{"permissions":{"allow":["Bash(ls:*)"]},"sandbox":{"network":{"allowUnixSockets":[],"allowAllUnixSockets":true}}}"#;
        put(&workspace, "settings.json", harmless);
        put(&home, "settings.json", sockets);
        assert!(write().is_ok());
        for (folder, name, content) in [
            (workspace.clone(), "settings.json", sockets),
            (workspace.clone(), "settings.local.json", sockets),
            (repo.clone(), "settings.local.json", sockets),
            (repo.join("packages"), "settings.json", r#"{"sandbox":{"network":{"allowMachLookup":["com.apple.x"]}}}"#),
            (repo.clone(), "settings.json", "{ not json"),
        ] {
            put(&folder, name, content);
            let refused = write();
            assert!(refused.as_ref().is_err_and(|error| error.contains(name)), "{}/{name}: {refused:?}", folder.display());
            put(&folder, name, "{}");
        }
        assert!(write().is_ok());
        let _ = std::fs::remove_dir_all(&base);
    }
}

#[cfg(test)]
mod termination_tests {
    use super::*;

    struct Sleeper(std::process::Child);

    impl Drop for Sleeper {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    #[test]
    fn a_descendant_is_killed_only_while_it_is_still_the_process_that_was_collected() {
        let mut child = Sleeper(ProcessCommand::new("/bin/sleep").arg("30").process_group(0).spawn().unwrap());
        let pid = child.0.id() as i32;
        let (seconds, micros) = process_start(pid).unwrap();
        kill_unchanged(&[(pid, Some((seconds, micros + 1))), (pid, None)]);
        thread::sleep(Duration::from_millis(100));
        assert!(child.0.try_wait().unwrap().is_none());
        kill_unchanged(&[(pid, Some((seconds, micros)))]);
        let status = child.0.wait().unwrap();
        assert_eq!(std::os::unix::process::ExitStatusExt::signal(&status), Some(SIGKILL));
    }

    #[test]
    fn the_host_itself_and_pids_below_two_are_never_signalled() {
        for pid in [-1, 0, 1, std::process::id() as i32] {
            assert!(!may_signal(pid), "{pid}");
        }
    }
}

#[cfg(test)]
mod label_tests {
    use super::*;

    #[test]
    fn label_requests_fail_without_a_session() {
        let state = Arc::new(HostState::new());
        let missing = handle_label(&state, &json!({"id": "t1", "labels": {"a": "b"}}));
        assert_eq!(missing.unwrap_err(), "terminal session not found");
        let invalid = handle_label(&state, &json!({"id": "t1", "labels": "x"}));
        assert_eq!(invalid.unwrap_err(), "terminal labels must be an object");
    }
}

#[cfg(test)]
mod send_tests {
    use super::*;

    fn host_session(writer: Option<File>) -> Arc<HostSession> {
        Arc::new(HostSession {
            id: "t1".into(),
            cwd: "/tmp".into(),
            argv: vec!["/bin/sh".into()],
            title: "t1".into(),
            labels: Mutex::new(json!({})),
            created_ms: 0,
            persistent: true,
            generation: 1,
            pid: 0,
            writer: Mutex::new(writer),
            state: Mutex::new(SessionState {
                cols: 80,
                rows: 24,
                paused: false,
                exit: None,
                reader_done: false,
                replay: ReplayBuffer::new(),
                seq: 0,
                reported: false,
                status: None,
                turn: 0,
                osc: Osc7501Scanner::new(),
            }),
            pause_cv: Condvar::new(),
            stop: AtomicBool::new(false),
            send_lock: Mutex::new(()),
            input: Mutex::new(InputState::new()),
            input_cv: Condvar::new(),
            screen_waiters: AtomicUsize::new(0),
        })
    }

    #[test]
    fn osc_status_maps_to_host_status_objects() {
        assert_eq!(
            parse_osc7501_status(r#"{"state":"needs_you","msg":"trust this folder"}"#),
            Some(json!({"state": "blocked", "kind": "permission", "msg": "trust this folder"}))
        );
        assert_eq!(
            parse_osc7501_status("state=working"),
            Some(json!({"state": "working"}))
        );
        assert_eq!(
            parse_osc7501_status("done"),
            Some(json!({"state": "done"}))
        );
        assert_eq!(parse_osc7501_status("idle"), Some(json!({"state": "idle"})));
        assert_eq!(parse_osc7501_status("unknown"), None);
    }

    #[test]
    fn osc_scanner_handles_split_chunks_and_bell_or_st_terminators() {
        let mut scanner = Osc7501Scanner::new();
        assert!(scanner.feed("\x1b]75").is_empty());
        assert_eq!(
            scanner.feed("01;working\x07"),
            vec![json!({"state": "working"})]
        );
        assert_eq!(
            scanner.feed("\x1b]7501;done\x1b\\"),
            vec![json!({"state": "done"})]
        );
        assert_eq!(
            scanner.feed("noise\x1b]7501;state=needs_you;msg=approve\x07"),
            vec![json!({"state": "blocked", "kind": "permission", "msg": "approve"})]
        );
    }

    #[test]
    fn codex_colon_records_and_dialogs_keep_the_session_blocked() {
        let osc = |payload: &str| format!("\x1b]7501;{payload}\x1b\\");
        let trust = "state=blocked:app=codex:kind=permission:id=startup/trust";
        assert_eq!(
            parse_osc7501_status("state=blocked:app=codex:kind=question"),
            Some(json!({"state": "blocked", "kind": "question"}))
        );
        assert_eq!(
            parse_osc7501_status("state=error:app=codex"),
            Some(json!({"state": "error"}))
        );
        assert_eq!(
            parse_osc7501_status("state=needs_you;msg=Run: npm test"),
            Some(json!({"state": "blocked", "kind": "permission", "msg": "Run: npm test"}))
        );

        let blocked = json!({"state": "blocked", "kind": "permission", "id": "startup/trust"});
        let mut scanner = Osc7501Scanner::new();
        assert_eq!(scanner.feed(&osc(trust)), vec![blocked.clone()]);
        assert_eq!(
            scanner.feed(&osc("state=clear:id=startup/trust")),
            vec![json!({"state": "working"})]
        );
        assert_eq!(
            scanner.feed(&osc("state=idle:app=codex")),
            vec![json!({"state": "idle"})]
        );
        assert_eq!(scanner.feed(&osc(trust)), vec![blocked]);
        assert!(scanner.feed(&osc("state=working:app=codex")).is_empty());
        assert_eq!(
            scanner.feed(&osc("state=clear:id=startup/trust")),
            vec![json!({"state": "working"})]
        );
        assert_eq!(
            scanner.feed(&osc("state=clear")),
            vec![json!({"state": "idle"})]
        );
        assert!(scanner.feed(&osc("state=clear:id=startup/trust")).is_empty());
    }

    #[test]
    fn output_reports_update_turn_and_status() {
        let state = Arc::new(HostState::new());
        let session = host_session(None);
        emit_output(&state, &session, "\x1b]7501;working\x07".into());
        emit_output(&state, &session, "\x1b]7501;done\x07".into());
        emit_output(&state, &session, "\x1b]7501;working\x07".into());
        let session_state = lock(&session.state);
        assert!(session_state.reported);
        assert_eq!(session_state.turn, 2);
        assert_eq!(session_state.status, Some(json!({"state": "working"})));
    }

    #[test]
    fn quiet_remaining_requires_three_seconds_without_input() {
        let now = Instant::now();
        assert_eq!(quiet_remaining(now, None, SEND_QUIET), None);
        let recent = now.checked_sub(Duration::from_secs(1)).unwrap();
        assert_eq!(
            quiet_remaining(now, Some(recent), SEND_QUIET),
            Some(Duration::from_secs(2))
        );
        let old = now.checked_sub(Duration::from_secs(4)).unwrap();
        assert_eq!(quiet_remaining(now, Some(old), SEND_QUIET), None);
    }

    #[test]
    fn send_and_keys_write_bracketed_paste_and_report_missing_sessions() {
        let state = Arc::new(HostState::new());
        assert_eq!(
            handle_send(&state, &json!({"id": "t1", "text": "hi"})).unwrap_err(),
            "terminal session not found"
        );
        assert_eq!(
            handle_keys(&state, &json!({"id": "t1", "data": "\x1b"})).unwrap_err(),
            "terminal session not found"
        );
        let unique = format!(
            "themis-send-test-{}-{}.txt",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_nanos()).unwrap_or(0)
        );
        let path = std::env::temp_dir().join(unique);
        let writer = File::create(&path).unwrap();
        let session = host_session(Some(writer));
        lock(&state.sessions).insert("t1".into(), session);
        assert_eq!(
            handle_send(&state, &json!({"id": "t1", "text": "hello\x1b"})).unwrap(),
            json!({"sent": true})
        );
        assert_eq!(
            handle_keys(&state, &json!({"id": "t1", "data": "\x03"})).unwrap(),
            json!({"sent": true})
        );
        let written = std::fs::read_to_string(&path).unwrap();
        assert_eq!(written, "\x1b[200~hello\x1b[201~\r\x03");
        lock(&state.sessions).remove("t1");
        drop(state);
        let _ = std::fs::remove_file(&path);
    }

    const HOST_SENT: &str = r#"{"ok":true,"result":{"sent":true}}"#;

    fn fake_host(resubmit: &'static str) -> (PathBuf, Arc<Mutex<Vec<Value>>>) {
        let mut random = [0u8; 6];
        getrandom::getrandom(&mut random).unwrap();
        let name: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        let socket = PathBuf::from("/tmp").join(format!("themis-old-{name}.sock"));
        let listener = UnixListener::bind(&socket).unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let requests = seen.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let mut line = String::new();
                if BufReader::new(stream.try_clone().unwrap()).read_line(&mut line).unwrap_or(0) == 0 {
                    continue;
                }
                let request: Value = serde_json::from_str(&line).unwrap();
                let probe = request["cmd"] == "resubmit";
                if !probe {
                    lock(&requests).push(request);
                }
                let _ = stream.write_all(format!("{}\n", if probe { resubmit } else { HOST_SENT }).as_bytes());
            }
        });
        (socket, seen)
    }

    #[tokio::test]
    async fn an_older_host_gets_the_paste_and_the_enter_apart() {
        let unknown = r#"{"ok":false,"error":"unknown terminal command"}"#;
        let expect = json!({"generation": 1, "seq": 2});
        let enter = json!({"cmd": "keys", "id": "old-a", "data": "\r"});

        let (socket, seen) = fake_host(unknown);
        assert_eq!(resubmit(socket.clone(), "old-a", expect.clone()).await.unwrap(), Some(json!({"sent": false})));
        send_text(socket.clone(), "old-a", "one\ntwo", None).await.unwrap();
        let body = json!({"cmd": "keys", "id": "old-a", "data": "\x1b[200~one\ntwo\x1b[201~"});
        assert_eq!(*lock(&seen), [body, enter.clone()]);

        for _ in 0..2 {
            assert_eq!(resubmit(socket.clone(), "old-a", expect.clone()).await.unwrap(), Some(json!({"sent": true})));
        }
        assert_eq!(lock(&seen)[2..], [enter.clone(), enter]);

        send_host_request_inner(socket.clone(), json!({"cmd": "write", "id": "old-a", "data": "x"}), true).await.unwrap();
        assert_eq!(resubmit(socket.clone(), "old-a", expect.clone()).await.unwrap(), Some(json!({"sent": false})));
        assert_eq!(lock(&seen).len(), 5);

        send_text(socket.clone(), "old-a", "wake", Some(expect.clone())).await.unwrap();
        assert_eq!(lock(&seen)[5..], [json!({"cmd": "send", "id": "old-a", "text": "wake", "expect": expect})]);
        let _ = std::fs::remove_file(&socket);
    }

    #[tokio::test]
    async fn a_current_host_gets_the_whole_message_at_once() {
        let (socket, seen) = fake_host(r#"{"ok":false,"error":"terminal id is invalid"}"#);
        send_text(socket.clone(), "new-a", "one\ntwo", None).await.unwrap();
        assert_eq!(*lock(&seen), [json!({"cmd": "send", "id": "new-a", "text": "one\ntwo", "expect": null})]);
        let _ = std::fs::remove_file(&socket);
    }

    #[test]
    fn finished_session_rejects_send() {
        let state = Arc::new(HostState::new());
        lock(&state.sessions).insert("t1".into(), host_session(None));
        assert_eq!(
            handle_send(&state, &json!({"id": "t1", "text": "hi"})).unwrap_err(),
            "terminal session has finished"
        );
    }

    #[test]
    fn quiet_send_does_not_hold_or_reorder_typing_during_wait() {
        let state = Arc::new(HostState::new());
        let unique = format!(
            "themis-quiet-test-{}-{}.txt",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_nanos()).unwrap_or(0)
        );
        let path = std::env::temp_dir().join(unique);
        let writer = File::create(&path).unwrap();
        let session = host_session(Some(writer));
        lock(&state.sessions).insert("t1".into(), session.clone());
        lock(&session.input).last_input = Some(Instant::now());
        let sender = {
            let session = session.clone();
            thread::spawn(move || {
                send_guarded_after(&session, "SEND", Duration::from_millis(120), None, None)
            })
        };
        thread::sleep(Duration::from_millis(30));
        handle_write(&state, &json!({"id": "t1", "data": "x"})).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "x");
        assert!(sender.join().unwrap().unwrap());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "xSEND");
        lock(&state.sessions).remove("t1");
        drop(state);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn broadcast_shuts_down_a_dead_subscriber() {
        let state = Arc::new(HostState::new());
        let (_client, server) = UnixStream::pair().unwrap();
        let mut probe = server.try_clone().unwrap();
        server.shutdown(Shutdown::Write).unwrap();
        probe.set_nonblocking(true).unwrap();
        state.add_subscriber(7, server).unwrap();
        state.broadcast(json!({"kind": "output", "id": "t1", "data": "x"}));
        let deadline = Instant::now() + Duration::from_secs(1);
        while !lock(&state.subscribers).is_empty() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        assert!(lock(&state.subscribers).is_empty());
        let mut buffer = [0u8; 8];
        assert_eq!(probe.read(&mut buffer).unwrap(), 0);
    }

    #[test]
    fn flush_utf8_preserves_incomplete_sequences_and_replaces_invalid_bytes_in_one_pass() {
        let mut pending = Vec::new();
        pending.extend_from_slice("hello ".as_bytes());
        pending.push(0xFF);
        pending.push(0xFE);
        pending.extend_from_slice("한".as_bytes());
        pending.extend_from_slice(&"글".as_bytes()[..2]);
        let mut chunks = Vec::new();
        flush_utf8(&mut pending, |text| chunks.push(text));
        assert_eq!(chunks, vec!["hello \u{FFFD}\u{FFFD}한".to_string()]);
        assert_eq!(pending, "글".as_bytes()[..2]);
        pending.extend_from_slice(&"글".as_bytes()[2..]);
        chunks.clear();
        flush_utf8(&mut pending, |text| chunks.push(text));
        assert_eq!(chunks, vec!["글".to_string()]);
        assert!(pending.is_empty());
    }

    #[test]
    fn output_coalescer_flushes_first_chunk_immediately_batches_bursts_and_flushes_osc_and_size() {
        let mut coalescer = OutputCoalescer::new();
        let start = Instant::now();
        assert_eq!(coalescer.push(b"a", start), Some("a".to_string()));
        assert_eq!(
            coalescer.push(b"b", start + Duration::from_millis(2)),
            None
        );
        assert_eq!(
            coalescer.push(b"c", start + Duration::from_millis(5)),
            None
        );
        assert_eq!(
            coalescer.flush_if_due(start + Duration::from_millis(10)),
            None
        );
        assert_eq!(
            coalescer.flush_if_due(start + Duration::from_millis(14)),
            Some("bc".to_string())
        );
        let t2 = start + Duration::from_millis(16);
        assert_eq!(coalescer.push(b"x", t2), None);
        assert_eq!(
            coalescer.push(b"\x1b]7501;working\x07", t2 + Duration::from_millis(1)),
            Some("x\x1b]7501;working\x07".to_string())
        );
        let big = vec![b'z'; OUTPUT_COALESCE_MAX_BYTES];
        assert_eq!(
            coalescer.push(&big, t2 + Duration::from_millis(2)),
            Some("z".repeat(OUTPUT_COALESCE_MAX_BYTES))
        );
        assert_eq!(
            coalescer.push(b"after-idle", t2 + Duration::from_millis(30)),
            Some("after-idle".to_string())
        );
    }

    #[test]
    fn slow_subscriber_with_full_queue_is_dropped_without_blocking_other_subscribers() {
        let state = Arc::new(HostState::new());
        let (_slow_client, slow_server) = UnixStream::pair().unwrap();
        let (mut fast_client, fast_server) = UnixStream::pair().unwrap();
        let slow_probe = slow_server.try_clone().unwrap();
        let (blocked_tx, _blocked_rx) = std::sync::mpsc::sync_channel::<Arc<str>>(2);
        blocked_tx.try_send(Arc::from("1\n")).unwrap();
        blocked_tx.try_send(Arc::from("2\n")).unwrap();
        lock(&state.subscribers).insert(
            1,
            SubscriberHandle {
                sender: blocked_tx,
                stream: slow_server,
            },
        );
        state.add_subscriber_with_capacity(2, fast_server, 16).unwrap();
        let started = Instant::now();
        state.broadcast(json!({"kind": "output", "id": "t1", "data": "hello"}));
        assert!(started.elapsed() < Duration::from_millis(100));
        assert!(!lock(&state.subscribers).contains_key(&1));
        assert!(lock(&state.subscribers).contains_key(&2));
        let mut probe = slow_probe;
        probe.set_nonblocking(true).unwrap();
        let mut buf = [0u8; 8];
        assert_eq!(probe.read(&mut buf).unwrap(), 0);
        lock(&state.subscribers).clear();
        let mut received = String::new();
        fast_client.read_to_string(&mut received).unwrap();
        let parsed: Value = serde_json::from_str(received.trim()).unwrap();
        assert_eq!(parsed["data"], json!("hello"));
    }

    #[test]
    fn persistent_connection_reuses_socket_and_reconnects_after_server_close() {
        let folder = std::env::temp_dir().join(format!(
            "pk-persist-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&folder).unwrap();
        let socket = folder.join("host.sock");
        let missing = exchange_host_request(&socket, "{\"cmd\":\"list\"}\n", true);
        assert_eq!(missing, Ok(None));

        let listener = UnixListener::bind(&socket).unwrap();
        let state = Arc::new(HostState::new());
        let accepted = Arc::new(AtomicU64::new(0));
        let first_server_stream: Arc<Mutex<Option<UnixStream>>> = Arc::new(Mutex::new(None));
        let accept_count = Arc::clone(&accepted);
        let server_state = Arc::clone(&state);
        let first_control = Arc::clone(&first_server_stream);
        let server = thread::spawn(move || {
            let mut workers = Vec::new();
            for stream in listener.incoming().take(3) {
                let Ok(stream) = stream else {
                    break;
                };
                let count = accept_count.fetch_add(1, Ordering::SeqCst) + 1;
                if count == 1 {
                    *lock(&first_control) = stream.try_clone().ok();
                }
                let state = Arc::clone(&server_state);
                workers.push(thread::spawn(move || {
                    let _ = handle_connection(stream, state);
                }));
            }
            for worker in workers {
                let _ = worker.join();
            }
        });

        let first = exchange_host_request(&socket, "{\"cmd\":\"list\"}\n", true).unwrap();
        let second = exchange_host_request(&socket, "{\"cmd\":\"list\"}\n", true).unwrap();
        assert_eq!(first, Some(json!([])));
        assert_eq!(second, Some(json!([])));
        assert_eq!(accepted.load(Ordering::SeqCst), 1);

        let mut oneshot = UnixStream::connect(&socket).unwrap();
        oneshot.write_all(b"{\"cmd\":\"list\"}\n").unwrap();
        let mut reply = String::new();
        BufReader::new(&oneshot).read_line(&mut reply).unwrap();
        let parsed: Value = serde_json::from_str(reply.trim()).unwrap();
        assert_eq!(parsed, json!({"ok": true, "result": []}));
        drop(oneshot);
        assert_eq!(accepted.load(Ordering::SeqCst), 2);

        if let Some(stream) = lock(&first_server_stream).take() {
            let _ = stream.shutdown(Shutdown::Both);
        }
        thread::sleep(Duration::from_millis(20));
        let reconnected = exchange_host_request(&socket, "{\"cmd\":\"list\"}\n", true).unwrap();
        assert_eq!(reconnected, Some(json!([])));
        assert_eq!(accepted.load(Ordering::SeqCst), 3);

        clear_pooled_conns(&socket);
        server.join().unwrap();
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[test]
    fn omp_known_fast_path_reuses_valid_entry_and_invalidates_on_change() {
        let unique = format!(
            "themis-omp-fast-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0)
        );
        let home = std::env::temp_dir().join(unique);
        let workspace = home.join("work");
        let sessions = home.join(".omp").join("agent").join("sessions").join("-work");
        let terminal_dir = home.join(".omp").join("agent").join("terminal-sessions");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&sessions).unwrap();
        std::fs::create_dir_all(&terminal_dir).unwrap();
        let file = sessions.join("s1.jsonl");
        std::fs::write(
            &file,
            format!(
                "{}\n",
                json!({"type": "session", "id": "s1", "cwd": workspace.to_string_lossy()})
            ),
        )
        .unwrap();
        let breadcrumb = terminal_dir.join("ttys099");
        std::fs::write(
            &breadcrumb,
            format!("{}\n{}\n", workspace.display(), file.display()),
        )
        .unwrap();
        let workspace_text = workspace.to_string_lossy().to_string();
        let known = file.to_string_lossy().to_string();
        let now = Instant::now();
        let stamp = metadata_stamp(&std::fs::metadata(&breadcrumb).unwrap());
        store_omp_known_cache(
            &home,
            &workspace_text,
            Some(99999),
            &known,
            OmpKnownCacheEntry {
                canonical: std::fs::canonicalize(&file).unwrap(),
                session_id: Some("s1".to_string()),
                breadcrumb_path: Some(breadcrumb.clone()),
                breadcrumb_stamp: Some(stamp),
                checked_at: now,
            },
            now,
        );
        let hit = try_omp_known_fast_path(
            &home,
            &workspace_text,
            Some(99999),
            &known,
            now + Duration::from_secs(5),
        );
        assert_eq!(hit, Some(json!({"path": known, "id": "s1"})));
        let expired = try_omp_known_fast_path(
            &home,
            &workspace_text,
            Some(99999),
            &known,
            now + OMP_BREADCRUMB_CHECK_INTERVAL,
        );
        assert_eq!(expired, None);
        std::fs::write(
            &breadcrumb,
            format!("{}\n{}/other.jsonl\n", workspace.display(), sessions.display()),
        )
        .unwrap();
        let stale = try_omp_known_fast_path(
            &home,
            &workspace_text,
            Some(99999),
            &known,
            now + Duration::from_secs(5),
        );
        assert_eq!(stale, None);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn omp_tty_cache_reuses_hits_and_invalidates_on_expiry_or_exit() {
        let cache = Mutex::new(HashMap::new());
        let t0 = Instant::now();
        let calls = AtomicU64::new(0);
        let first = omp_tty_cached_in(&cache, 4242, true, t0, |_| {
            calls.fetch_add(1, Ordering::SeqCst);
            Some("ttys009".to_string())
        });
        assert_eq!(first.as_deref(), Some("ttys009"));
        let second = omp_tty_cached_in(&cache, 4242, true, t0 + Duration::from_secs(10), |_| {
            calls.fetch_add(1, Ordering::SeqCst);
            Some("ttys010".to_string())
        });
        assert_eq!(second.as_deref(), Some("ttys009"));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let expired = omp_tty_cached_in(&cache, 4242, true, t0 + OMP_TTY_CACHE_TTL, |_| {
            calls.fetch_add(1, Ordering::SeqCst);
            Some("ttys011".to_string())
        });
        assert_eq!(expired.as_deref(), Some("ttys011"));
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        let dead = omp_tty_cached_in(&cache, 4242, false, t0 + OMP_TTY_CACHE_TTL, |_| {
            calls.fetch_add(1, Ordering::SeqCst);
            Some("ttys012".to_string())
        });
        assert_eq!(dead, None);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert!(!lock(&cache).contains_key(&4242));
    }
}

#[cfg(test)]
mod agent_tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let unique = format!(
            "themis-terminal-{name}-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).map(|value| value.as_nanos()).unwrap_or(0)
        );
        let path = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&path).unwrap();
        path
    }

fn test_server(token: &str) -> Arc<HookServer> {
        Arc::new(HookServer {
            socket: PathBuf::from("/tmp/h.sock"),
            relay: PathBuf::from("/tmp/relay.sh"),
            claude_settings: PathBuf::from("/tmp/claude-settings.json"),
            omp_extension: PathBuf::from("/tmp/omp-approvals.js"),
            token: token.to_string(),
            channels: Mutex::new(HashMap::new()),
            next_channel: AtomicU64::new(1),
        })
    }

    #[test]
    fn a_plain_hook_is_emitted_and_its_connection_closed() {
        let token = "c".repeat(64);
        let server = test_server(&token);
        let (mut client, served) = UnixStream::pair().unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        let serving = thread::spawn({
            let server = server.clone();
            move || serve_hook_connection(move |payload| sender.send(payload).unwrap(), server, served)
        });
        client
            .write_all(format!("{{\"token\":\"{token}\",\"event\":\"Stop\",\"session\":\"terminal-1\",\"payload\":{{}}}}\n").as_bytes())
            .unwrap();
        serving.join().unwrap();
        let event = receiver.recv().unwrap();
        assert_eq!(event, json!({"kind": "hook", "event": "Stop", "session": "terminal-1", "payload": {}}));
        let mut rest = String::new();
        client.read_to_string(&mut rest).unwrap();
        assert_eq!(rest, "");
        assert!(lock(&server.channels).is_empty());
    }

    #[test]
    fn an_approval_is_held_until_it_is_answered() {
        let token = "d".repeat(64);
        let server = test_server(&token);
        let (client, served) = UnixStream::pair().unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        let serving = thread::spawn({
            let server = server.clone();
            move || serve_hook_connection(move |payload| sender.send(payload).unwrap(), server, served)
        });
        let mut writer = client.try_clone().unwrap();
        writer
            .write_all(
                format!("{{\"token\":\"{token}\",\"event\":\"PermissionRequest\",\"payload\":{{\"tool_name\":\"Bash\"}}}}\n\n\n")
                    .as_bytes(),
            )
            .unwrap();
        let held = receiver.recv().unwrap();
        assert_eq!(held["channel"], json!(1));
        assert_eq!(held["payload"]["tool_name"], json!("Bash"));
        assert!(lock(&server.channels).contains_key(&1));
        reply_hook(&server, 1, "{\"hookSpecificOutput\":{}}");
        let mut answer = String::new();
        BufReader::new(client.try_clone().unwrap()).read_line(&mut answer).unwrap();
        assert_eq!(answer, "{\"hookSpecificOutput\":{}}\n");
        drop(writer);
        drop(client);
        serving.join().unwrap();
        assert_eq!(receiver.recv().unwrap(), json!({"kind": "hook-closed", "channel": 1}));
        assert!(lock(&server.channels).is_empty());
    }

    #[test]
    fn a_tool_result_reaches_the_window_without_the_parts_it_never_reads() {
        let mut payload = json!({
            "session_id": "s", "tool_use_id": "t",
            "tool_input": {"content": "x".repeat(50_000)},
            "tool_response": {"originalFile": "y".repeat(50_000), "backgroundTaskId": "b", "stdout": "가".repeat(20_000), "stderr": "e",
                "content": [{"type": "text", "text": "z".repeat(20_000), "citations": [1]}, 3]},
        });
        slim_hook_payload("PostToolUse", &mut payload);
        assert_eq!(payload["tool_response"]["stdout"], json!("가".repeat(12_001)));
        assert_eq!(payload["tool_response"]["content"], json!([{"type": "text", "text": "z".repeat(12_001)}, 3]));
        payload["tool_response"]["stdout"] = json!("");
        payload["tool_response"]["content"] = json!([]);
        assert_eq!(
            payload,
            json!({"session_id": "s", "tool_use_id": "t", "tool_response": {"backgroundTaskId": "b", "stdout": "", "stderr": "e", "content": []}})
        );
        for event in ["PreToolUse", "PermissionRequest", "Stop"] {
            let request = json!({"tool_input": {"command": "ls"}, "tool_response": {"filePath": "/x"}});
            let mut same = request.clone();
            slim_hook_payload(event, &mut same);
            assert_eq!(same, request);
        }
    }

    #[test]
    fn the_relay_carries_events_answers_and_never_fails_the_agent() {
        use std::process::{Command, Stdio};
        let directory = scratch("relay it's");
        let socket = std::env::temp_dir().join(format!("pkr{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&socket);
        let token = "a".repeat(64);
        let (relay, direct, token_file) = (directory.join("relay.sh"), directory.join("relay.zsh"), directory.join("token"));
        std::fs::write(&token_file, format!("{token}\n")).unwrap();
        std::fs::write(&relay, relay_script(&socket, &token_file, &direct)).unwrap();
        std::fs::write(&direct, relay_zsh(&socket, &token_file, &relay)).unwrap();
        let run = |event: &str, session: &str, payload: Vec<u8>, fallback: bool| {
            let mut command = Command::new("/bin/sh");
            command
                .arg(&relay)
                .arg(event)
                .env("GAJAE_SESSION_ID", session)
                .envs([("code", "/work/code"), ("waited", "700"), ("SECONDS", "700")])
                .env_remove("THEMIS_RELAY_SH");
            if fallback {
                command.env("THEMIS_RELAY_SH", "1");
            }
            let mut child = command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
            let mut input = child.stdin.take().unwrap();
            let writing = thread::spawn(move || input.write_all(&payload).is_ok());
            let output = child.wait_with_output().unwrap();
            assert!(output.status.success(), "{event} {output:?}");
            assert!(output.stderr.is_empty(), "{event} {output:?}");
            (String::from_utf8(output.stdout).unwrap(), writing.join().unwrap())
        };
        for event in ["PostToolUse", "PermissionRequest"] {
            assert_eq!(run(event, "terminal-1", vec![b' '; 1024 * 1024], false), (String::new(), true));
        }
        let listener = UnixListener::bind(&socket).unwrap();
        let server = test_server(&token);
        let (sender, receiver) = std::sync::mpsc::channel();
        let accepting = server.clone();
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let (server, sender, answering) = (accepting.clone(), sender.clone(), accepting.clone());
                thread::spawn(move || {
                    let emit = move |payload: Value| {
                        if let Some(channel) = payload["channel"].as_u64().filter(|_| payload["kind"] == "hook") {
                            reply_hook(&answering, channel, "{\"hookSpecificOutput\":{\"x\":\"가\\\\n\"}}");
                        }
                        let _ = sender.send(payload);
                    };
                    serve_hook_connection(emit, server, stream)
                });
            }
        });
        let next = || receiver.recv_timeout(Duration::from_secs(10)).unwrap();
        for fallback in [false, true] {
            assert_eq!(run("Stop", "terminal-1", b"{\"a\":\r\n\"\\\\n \xea\xb0\x80\"}\n".to_vec(), fallback).0, "");
            assert_eq!(next(), json!({"kind": "hook", "event": "Stop", "session": "terminal-1", "payload": {"a": "\\n 가"}}));
            run("Stop", "bad id", Vec::new(), fallback);
            assert_eq!(next(), json!({"kind": "hook", "event": "Stop", "payload": {}}));
            let large = json!({"tool_name": "가".repeat(400_000)});
            run("PreToolUse", "terminal-1", large.to_string().into_bytes(), fallback);
            assert_eq!(next()["payload"], large);
            let answer = run("PermissionRequest", "terminal-1", b"{\"tool_name\":\"Bash\"}".to_vec(), fallback).0;
            assert_eq!(answer, "{\"hookSpecificOutput\":{\"x\":\"가\\\\n\"}}\n");
            assert_eq!(next()["event"], json!("PermissionRequest"));
            assert_eq!(next()["kind"], json!("hook-closed"));
        }
        assert!(run("PostToolUse", "terminal-1", vec![b'x'; 5 * 1024 * 1024], false).1);
        let _ = std::fs::remove_file(&socket);
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[test]
    fn a_hook_with_the_wrong_token_is_dropped() {
        let server = test_server(&"e".repeat(64));
        let (mut client, served) = UnixStream::pair().unwrap();
        let (sender, receiver) = std::sync::mpsc::channel::<Value>();
        let serving = thread::spawn({
            let server = server.clone();
            move || serve_hook_connection(move |payload| sender.send(payload).unwrap(), server, served)
        });
        client
            .write_all(format!("{{\"token\":\"{}\",\"event\":\"Stop\",\"payload\":{{}}}}\n", "f".repeat(64)).as_bytes())
            .unwrap();
        serving.join().unwrap();
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn trimmed_replay_restores_the_modes_its_dropped_part_set() {
        let mut replay = ReplayBuffer::with_limit(64);
        replay.push("\x1b[?1049h\x1b[?2004h\x1b[?25l\x1b[?1000h\x1b[?1006h");
        for index in 0..20 {
            replay.push(&format!("line {index}\r\n"));
        }
        let text = replay.read();
        assert!(text.starts_with("\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[?1000h\x1b[?1006h"));
        assert!(text.ends_with("line 19\r\n"));
        assert!(!text.contains("line 0\r\n"));
    }

    #[test]
    fn trimmed_replay_forgets_modes_that_were_turned_off_again() {
        let mut replay = ReplayBuffer::with_limit(32);
        replay.push("\x1b[?1049h\x1b[?2004h");
        replay.push("\x1b[?1049l\x1b[?2004l");
        for index in 0..10 {
            replay.push(&format!("row {index}\n"));
        }
        let text = replay.read();
        assert!(!text.contains("\x1b[?1049h"));
        assert!(!text.contains("\x1b[?2004h"));
        assert!(text.ends_with("row 9\n"));
    }

    #[test]
    fn trimmed_replay_never_starts_inside_a_mode_sequence() {
        let mut replay = ReplayBuffer::with_limit(8);
        replay.push("abcdefgh\x1b[?2004hijkl");
        let text = replay.read();
        assert!(text.starts_with("\x1b[?2004h"));
        assert!(text.ends_with("ijkl"));
        assert!(!text.contains("?2004hijkl\x1b"));
    }

    #[test]
    fn untrimmed_replay_is_returned_as_written() {
        let mut replay = ReplayBuffer::with_limit(1024);
        replay.push("\x1b[?1049hhello");
        assert_eq!(replay.read(), "\x1b[?1049hhello");
    }

    #[test]
    fn utf8_locale_follows_the_app_locale() {
        assert_eq!(utf8_locale_name(Some("ko-KR")), "ko_KR.UTF-8");
        assert_eq!(utf8_locale_name(Some("ko")), "ko_KR.UTF-8");
        assert_eq!(utf8_locale_name(Some("en-GB")), "en_GB.UTF-8");
        assert_eq!(utf8_locale_name(Some("ja_JP.UTF-8")), "ja_JP.UTF-8");
        assert_eq!(utf8_locale_name(Some("zh-Hant")), "zh_TW.UTF-8");
        assert_eq!(utf8_locale_name(Some("zh-Hant-HK")), "zh_HK.UTF-8");
        assert_eq!(utf8_locale_name(Some("zh-Hans")), "zh_CN.UTF-8");
        assert_eq!(utf8_locale_name(Some("es-419")), "es_ES.UTF-8");
        assert_eq!(utf8_locale_name(Some("xx")), FALLBACK_UTF8_LOCALE);
        assert_eq!(utf8_locale_name(Some("english")), FALLBACK_UTF8_LOCALE);
        assert_eq!(utf8_locale_name(Some("")), FALLBACK_UTF8_LOCALE);
        assert_eq!(utf8_locale_name(None), FALLBACK_UTF8_LOCALE);
    }

    #[test]
    fn a_locale_is_only_added_when_none_is_set() {
        let mut env = BTreeMap::new();
        assert!(!has_locale(&env));
        env.insert("LC_MESSAGES".to_string(), "C".to_string());
        assert!(!has_locale(&env));
        env.insert("LC_CTYPE".to_string(), "UTF-8".to_string());
        assert!(has_locale(&env));
        let mut lang = BTreeMap::new();
        lang.insert("LANG".to_string(), String::new());
        assert!(!has_locale(&lang));
    }

    #[test]
    fn the_terminal_environment_keeps_an_explicit_locale() {
        let env = build_environment(Some(&json!({"LANG": "de_DE.UTF-8"})), "/tmp", None, "/bin/zsh", Some("ko"))
            .unwrap();
        let lang = env.iter().find(|(key, _)| key == "LANG").map(|(_, value)| value.as_str());
        assert_eq!(lang, Some("de_DE.UTF-8"));
    }

    #[test]
    fn hook_lines_need_the_token_and_a_valid_event() {
        let token = "a".repeat(64);
        let line = format!(r#"{{"token":"{token}","event":"Stop","session":"terminal-1","payload":{{"session_id":"x"}}}}"#);
        assert_eq!(
            parse_hook_line(&line, &token),
            Some(HookMessage {
                event: "Stop".into(),
                session: Some("terminal-1".into()),
                payload: json!({"session_id": "x"}),
            })
        );
        assert_eq!(parse_hook_line(&line, &"b".repeat(64)), None);
        let bad_event = format!(r#"{{"token":"{token}","event":"Stop!","payload":{{}}}}"#);
        assert_eq!(parse_hook_line(&bad_event, &token), None);
        let odd = format!(r#"{{"token":"{token}","event":"Stop","session":"a b","payload":[1]}}"#);
        assert_eq!(
            parse_hook_line(&odd, &token),
            Some(HookMessage { event: "Stop".into(), session: None, payload: json!({}) })
        );
        assert_eq!(parse_hook_line("not json", &token), None);
    }

    #[test]
    fn the_relay_and_settings_name_the_socket_and_every_hook() {
        let relay = relay_script(Path::new("/tmp/h it's.sock"), Path::new("/data/token"), Path::new("/data/it's/relay.zsh"));
        assert!(relay.starts_with("#!/bin/sh\nif [ -z \"$THEMIS_RELAY_SH\" ]"));
        assert!(relay.contains("exec /bin/zsh -f '/data/it'\\''s/relay.zsh' \"$1\"; fi"));
        let direct = relay_zsh(Path::new("/tmp/h it's.sock"), Path::new("/data/token"), Path::new("/data/relay.sh"));
        assert!(direct.contains("zsocket '/tmp/h it'\\''s.sock' 2>/dev/null"));
        assert!(direct.contains("exec /bin/sh '/data/relay.sh' \"$1\""));
        assert!(!direct.contains("__"));
        assert!(relay.contains("SOCK='/tmp/h it'\\''s.sock'"));
        assert!(relay.contains("TOKEN=$(cat '/data/token' 2>/dev/null)"));
        assert!(relay.contains("while [ $i -lt 3100 ]"));
        assert!(relay.contains("/usr/bin/nc -U -w 2 \"$SOCK\""));
        let settings = claude_hook_settings(Path::new("/data/relay.sh"));
        let hooks = settings["hooks"].as_object().unwrap();
        assert_eq!(hooks.len(), CLAUDE_HOOK_EVENTS.len());
        assert_eq!(hooks["Stop"][0]["hooks"][0]["command"], json!("/bin/sh '/data/relay.sh' Stop"));
        assert_eq!(hooks["Stop"][0]["hooks"][0].get("timeout"), None);
        assert_eq!(hooks["PermissionRequest"][0]["hooks"][0]["timeout"], json!(620));
        let extension = omp_approval_extension(Path::new("/data/relay.sh"));
        assert!(extension.contains(r#""args":["/data/relay.sh","PermissionRequest"]"#));
        assert!(!extension.contains("__RELAY__"));
    }

    #[test]
    fn a_long_hook_folder_puts_its_socket_in_the_temporary_folder() {
        let short = pick_hook_socket(Path::new("/data/agent-hooks"), Path::new("/tmp")).unwrap();
        assert_eq!(short, PathBuf::from("/data/agent-hooks/h.sock"));
        let long = format!("/{}", "d".repeat(120));
        let fallback = pick_hook_socket(Path::new(&long), Path::new("/tmp")).unwrap();
        assert!(fallback.starts_with("/tmp"));
        assert!(fallback.to_string_lossy().contains("gajae-hooks-"));
        assert!(fallback.ends_with("h.sock"));
    }

    #[test]
    fn transcripts_are_read_by_whole_lines_inside_the_agent_folders() {
        let home = scratch("home");
        let folder = home.join(".claude").join("projects").join("-work");
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("abc.jsonl");
        std::fs::write(&file, "{\"a\":1}\n{\"b\":2}\n{\"c\"").unwrap();
        let read = read_transcript(&home, &json!({"path": file, "offset": 0, "limit": 1024})).unwrap();
        assert_eq!(read["text"], json!("{\"a\":1}\n{\"b\":2}\n"));
        assert_eq!(read["consumed"], json!(16));
        assert_eq!(read["read"], json!(20));
        assert_eq!(read["size"], json!(20));
        let filtered_file = folder.join("filtered.jsonl");
        let raw_filtered = "{\"type\":\"progress\",\"pct\":1}\n{\"type\":\"user\",\"uuid\":\"u1\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n";
        std::fs::write(&filtered_file, raw_filtered).unwrap();
        let filtered = read_transcript(
            &home,
            &json!({"format": "claude", "path": filtered_file, "offset": 0, "limit": 1024}),
        )
        .unwrap();
        assert_eq!(filtered["consumed"], json!(raw_filtered.len()));
        assert!(!filtered["text"].as_str().unwrap().contains("\"progress\""));
        assert!(filtered["text"].as_str().unwrap().contains("\"uuid\":\"u1\""));
        let partial = read_transcript(&home, &json!({"path": file, "offset": 16, "limit": 1024})).unwrap();
        assert_eq!(partial["consumed"], json!(0));
        assert_eq!(partial["read"], json!(4));
        let stat = read_transcript(&home, &json!({"path": file})).unwrap();
        assert_eq!(stat["size"], json!(20));
        assert_eq!(stat["text"], json!(""));
        let missing = read_transcript(&home, &json!({"path": folder.join("gone.jsonl")})).unwrap();
        assert_eq!(missing["missing"], json!(true));
        let outside = home.join("notes.jsonl");
        assert!(read_transcript(&home, &json!({"path": outside})).is_err());
        let escape = format!("{}/../../../etc/x.jsonl", folder.display());
        assert!(read_transcript(&home, &json!({"path": escape})).is_err());
        let other = folder.join("abc.txt");
        assert!(read_transcript(&home, &json!({"path": other})).is_err());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn transcript_symlinks_cannot_leave_the_agent_folders() {
        let home = scratch("symlink-home");
        let folder = home.join(".claude").join("projects").join("-work");
        std::fs::create_dir_all(&folder).unwrap();
        let outside = home.join("secret.jsonl");
        std::fs::write(&outside, "{\"secret\":true}\n").unwrap();
        let escape = folder.join("escape.jsonl");
        std::os::unix::fs::symlink(&outside, &escape).unwrap();
        assert!(read_transcript(&home, &json!({"path": escape, "limit": 64})).is_err());
        let inside = folder.join("inside.jsonl");
        std::fs::write(&inside, "{\"ok\":true}\n").unwrap();
        let linked = folder.join("linked.jsonl");
        std::os::unix::fs::symlink(&inside, &linked).unwrap();
        let read = read_transcript(&home, &json!({"path": linked, "limit": 64})).unwrap();
        assert_eq!(read["text"], json!("{\"ok\":true}\n"));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn only_a_host_that_is_really_gone_counts_as_none() {
        let folder = std::env::temp_dir().join(format!("pk-gone-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let socket = folder.join("h.sock");
        let settled = || {
            let deadline = Instant::now() + Duration::from_secs(5);
            while running_host(&socket) != Ok(false) && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(20));
            }
            running_host(&socket)
        };
        assert_eq!(running_host(&socket), Ok(false));
        let listener = UnixListener::bind(&socket).unwrap();
        assert_eq!(running_host(&socket), Ok(true));
        drop(listener);
        assert_eq!(settled(), Ok(false));
        let held = File::create(socket.with_extension("lock")).unwrap();
        assert_eq!(unsafe { libc::flock(std::os::fd::AsRawFd::as_raw_fd(&held), libc::LOCK_EX) }, 0);
        assert!(running_host(&socket).is_err());
        drop(held);
        assert_eq!(settled(), Ok(false));
        let closed = folder.join("closed");
        std::fs::create_dir_all(&closed).unwrap();
        std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o000)).unwrap();
        let refused = running_host(&closed.join("h.sock"));
        std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(refused.is_err(), "{refused:?}");
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[test]
    fn a_long_terminal_data_folder_puts_its_socket_in_the_temporary_folder() {
        let home = |name: usize| PathBuf::from(format!("/Users/{}/Library/Application Support/dev.themis.native", "n".repeat(name)));
        assert_eq!(old_terminal_socket(&home(27), Path::new("/tmp")), None);
        let old = old_terminal_socket(&home(28), Path::new("/tmp")).unwrap();
        assert!(old.starts_with("/tmp") && old.to_string_lossy().contains("peacock-terminal-"), "{}", old.display());
        let short = pick_terminal_socket(Path::new("/data"), Path::new("/tmp")).unwrap();
        assert_eq!(short, PathBuf::from("/data/terminal-host.sock"));
        let long = format!("/{}", "d".repeat(120));
        let fallback = pick_terminal_socket(Path::new(&long), Path::new("/tmp")).unwrap();
        assert!(fallback.starts_with("/tmp"));
        assert!(fallback.to_string_lossy().contains("themis-terminal-"));
        assert!(fallback.ends_with("terminal-host.sock"));
        assert!(fallback.as_os_str().len() <= TERMINAL_SOCKET_LIMIT);
        assert_eq!(
            fallback,
            pick_terminal_socket(Path::new(&long), Path::new("/tmp")).unwrap()
        );
    }

    #[test]
    fn codex_transcripts_are_limited_to_its_session_folders() {
        let home = scratch("codex-home");
        let real = home.join("real-codex");
        std::fs::create_dir_all(real.join("sessions")).unwrap();
        let linked = home.join("linked-codex");
        std::os::unix::fs::symlink(&real, &linked).unwrap();
        let canonical = std::fs::canonicalize(&real).unwrap();

        let default_roots = agent_transcript_roots_with(&home, None);
        let allowed = |path: PathBuf, roots: &[PathBuf]| transcript_path_allowed_in(&path, roots);
        let codex = home.join(".codex");
        assert!(allowed(codex.join("sessions/2026/12/28/rollout-a.jsonl"), &default_roots));
        assert!(allowed(codex.join("archived_sessions/rollout-a.jsonl"), &default_roots));
        assert!(!allowed(codex.join("history.jsonl"), &default_roots));
        assert!(!allowed(codex.join("log/a.jsonl"), &default_roots));

        let moved = agent_transcript_roots_with(&home, Some(linked.clone().into_os_string()));
        assert!(allowed(linked.join("sessions/rollout-a.jsonl"), &moved));
        assert!(allowed(canonical.join("sessions/rollout-a.jsonl"), &moved));
        assert!(!allowed(canonical.join("auth.jsonl"), &moved));
        assert!(!allowed(codex.join("sessions/rollout-a.jsonl"), &moved));

        let ignored = agent_transcript_roots_with(&home, Some("relative/codex".into()));
        assert!(allowed(codex.join("sessions/rollout-a.jsonl"), &ignored));
        assert!(allowed_env_name("CODEX_HOME"));
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn claude_transcripts_are_located_from_the_real_working_folder() {
        let home = scratch("claude-home");
        let work = scratch("claude-work");
        let real = std::fs::canonicalize(&work).unwrap();
        let encoded: String = real
            .to_string_lossy()
            .chars()
            .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' })
            .collect();
        let folder = home.join(".claude").join("projects").join(&encoded);
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("s-1.jsonl"), "{}\n").unwrap();
        let read = read_transcript(
            &home,
            &json!({"claudeCwd": work, "claudeSession": "s-1", "limit": 64}),
        )
        .unwrap();
        assert_eq!(read["path"], json!(folder.join("s-1.jsonl")));
        assert_eq!(read["text"], json!("{}\n"));
        assert!(read_transcript(&home, &json!({"claudeCwd": work, "claudeSession": "../x"})).is_err());
        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_dir_all(&work);
    }
}

#[cfg(test)]
mod paste_resubmit_tests {
    use super::*;

    fn test_session(writer: Option<File>) -> Arc<HostSession> {
        Arc::new(HostSession {
            id: "pr1".into(),
            cwd: "/tmp".into(),
            argv: vec!["/bin/sh".into()],
            title: "pr1".into(),
            labels: Mutex::new(json!({})),
            created_ms: 0,
            persistent: true,
            generation: 7,
            pid: 0,
            writer: Mutex::new(writer),
            state: Mutex::new(SessionState {
                cols: 80,
                rows: 24,
                paused: false,
                exit: None,
                reader_done: false,
                replay: ReplayBuffer::new(),
                seq: 0,
                reported: false,
                status: None,
                turn: 0,
                osc: Osc7501Scanner::new(),
            }),
            pause_cv: Condvar::new(),
            stop: AtomicBool::new(false),
            send_lock: Mutex::new(()),
            input: Mutex::new(InputState::new()),
            input_cv: Condvar::new(),
            screen_waiters: AtomicUsize::new(0),
        })
    }

    fn temp_sink(tag: &str) -> (PathBuf, File) {
        let path = std::env::temp_dir().join(format!(
            "themis-pr-{tag}-{}-{}.txt",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|v| v.as_nanos())
                .unwrap_or(0)
        ));
        let file = File::create(&path).unwrap();
        (path, file)
    }

    #[test]
    fn paste_submit_split_and_settle_distinguish_single_and_multiline() {
        let pasted = bracketed_paste("line1\nline2");
        let split = paste_submit_split(&pasted).unwrap();
        assert_eq!(&pasted[..split], "\x1b[200~line1\nline2\x1b[201~");
        assert_eq!(&pasted[split..], "\r");
        assert!(paste_submit_split("plain\r").is_none());
        assert!(paste_settle("\x1b[200~line1\nline2\x1b[201~") > paste_settle("\x1b[200~hi\x1b[201~"));
    }

    #[test]
    fn split_paste_buffers_user_typing_fifo_during_settle_and_preserves_seq() {
        let (path, file) = temp_sink("fifo");
        let state = Arc::new(HostState::new());
        let session = test_session(Some(file));
        lock(&state.sessions).insert("pr1".into(), session.clone());

        let state_bg = state.clone();
        let typing = thread::spawn(move || {
            thread::sleep(Duration::from_millis(5));
            handle_write(&state_bg, &json!({"id": "pr1", "data": "xyz"})).unwrap();
        });

        let result = handle_send(&state, &json!({"id": "pr1", "text": "line1\nline2"})).unwrap();
        typing.join().unwrap();
        assert_eq!(result["sent"], json!(true));
        let written = std::fs::read_to_string(&path).unwrap();
        assert_eq!(written, "\x1b[200~line1\nline2\x1b[201~\rxyz");
        let input = lock(&session.input);
        assert_eq!(input.submit_seq, 1);
        assert_eq!(input.seq, 2);
        assert!(input.submitted_pasted);
        assert!(!input.holding);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn handle_resubmit_replays_enter_only_when_pasted_submit_is_unchanged() {
        let (path, file) = temp_sink("resubmit");
        let state = Arc::new(HostState::new());
        let session = test_session(Some(file));
        lock(&state.sessions).insert("pr1".into(), session.clone());

        let before_send = handle_resubmit(
            &state,
            &json!({"id": "pr1", "expect": {"generation": 7, "seq": 0}}),
        )
        .unwrap();
        assert_eq!(before_send["sent"], json!(false));

        handle_send(&state, &json!({"id": "pr1", "text": "do task"})).unwrap();
        let hash_before = lock(&session.input).submitted.clone();
        let seq_before = lock(&session.input).seq;
        let submit_seq_before = lock(&session.input).submit_seq;

        let retried = handle_resubmit(
            &state,
            &json!({"id": "pr1", "expect": {"generation": 7, "seq": seq_before}}),
        )
        .unwrap();
        assert_eq!(retried["sent"], json!(true));
        {
            let input = lock(&session.input);
            assert_eq!(input.seq, seq_before);
            assert_eq!(input.submit_seq, submit_seq_before);
            assert_eq!(input.submitted, hash_before);
            assert!(input.submitted_pasted);
        }

        handle_write(&state, &json!({"id": "pr1", "data": "k"})).unwrap();
        let after_typing = handle_resubmit(
            &state,
            &json!({"id": "pr1", "expect": {"generation": 7, "seq": seq_before}}),
        )
        .unwrap();
        assert_eq!(after_typing["sent"], json!(false));

        let written = std::fs::read_to_string(&path).unwrap();
        assert_eq!(written, "\x1b[200~do task\x1b[201~\r\rk");
        let _ = std::fs::remove_file(&path);
    }
}

#[cfg(test)]
mod pty_burst_tests {
    use super::*;

    extern "C" {
        fn openpty(
            amaster: *mut c_int,
            aslave: *mut c_int,
            name: *mut c_char,
            termp: *const c_void,
            winp: *const c_void,
        ) -> c_int;
    }

    fn events_for(frames: Vec<Vec<Vec<u8>>>, gap: Duration) -> Vec<String> {
        let mut master: c_int = -1;
        let mut slave: c_int = -1;
        assert_eq!(
            unsafe {
                openpty(
                    &mut master,
                    &mut slave,
                    std::ptr::null_mut(),
                    std::ptr::null(),
                    std::ptr::null(),
                )
            },
            0
        );
        let master = unsafe { File::from_raw_fd(master) };
        let mut slave = unsafe { File::from_raw_fd(slave) };
        let state = Arc::new(HostState::new());
        let (mut client, server) = UnixStream::pair().unwrap();
        state.add_subscriber(1, server).unwrap();
        let session = Arc::new(HostSession {
            id: "t1".into(),
            cwd: "/tmp".into(),
            argv: vec!["/bin/sh".into()],
            title: "t1".into(),
            labels: Mutex::new(json!({})),
            created_ms: 0,
            persistent: true,
            generation: 1,
            pid: 0,
            writer: Mutex::new(None),
            state: Mutex::new(SessionState {
                cols: 80,
                rows: 24,
                paused: false,
                exit: None,
                reader_done: false,
                replay: ReplayBuffer::new(),
                seq: 0,
                reported: false,
                status: None,
                turn: 0,
                osc: Osc7501Scanner::new(),
            }),
            pause_cv: Condvar::new(),
            stop: AtomicBool::new(false),
            send_lock: Mutex::new(()),
            input: Mutex::new(InputState::new()),
            input_cv: Condvar::new(),
            screen_waiters: AtomicUsize::new(0),
        });
        spawn_reader(state.clone(), session.clone(), master);
        for frame in frames {
            thread::sleep(gap);
            for part in frame {
                slave.write_all(&part).unwrap();
            }
        }
        thread::sleep(Duration::from_millis(60));
        drop(slave);
        let deadline = Instant::now() + Duration::from_secs(2);
        while !lock(&session.state).reader_done && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        assert!(lock(&session.state).reader_done);
        lock(&state.subscribers).clear();
        let mut received = String::new();
        client.read_to_string(&mut received).unwrap();
        received
            .lines()
            .map(|line| {
                let value: Value = serde_json::from_str(line).unwrap();
                value["data"].as_str().unwrap().to_string()
            })
            .collect()
    }

    #[test]
    fn a_frame_written_in_one_call_reaches_subscribers_as_one_event() {
        let frames = vec![vec!["가".repeat(2000).into_bytes()]; 5];
        let events = events_for(frames, Duration::from_millis(50));
        assert_eq!(events.concat(), "가".repeat(10_000));
        assert_eq!(events.len(), 5);
    }

    #[test]
    fn a_frame_flushed_just_under_the_pty_chunk_reaches_subscribers_as_one_event() {
        let frames = vec![vec![vec![b'a'; 1021]; 6]; 5];
        let events = events_for(frames, Duration::from_millis(50));
        assert_eq!(events.concat().len(), 1021 * 30);
        assert_eq!(events.len(), 5);
    }

    #[test]
    fn a_steady_writer_cannot_hold_a_burst_past_its_cap() {
        let mut part = vec![vec![b'a'; 1024]];
        part.extend(vec![vec![b'b'; 1024]; 200]);
        let events = events_for(vec![part], Duration::from_millis(30));
        assert_eq!(events.concat().len(), 1024 * 201);
        assert!(events.len() >= 6);
        assert!(events.iter().all(|event| event.len() < 2 * OUTPUT_COALESCE_MAX_BYTES));
    }
}
