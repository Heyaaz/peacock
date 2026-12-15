use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex as StdMutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{watch, Mutex as AsyncMutex};

pub(crate) const ACP_EVENT: &str = "native:acp";
const ACP_STOP_GRACE: Duration = Duration::from_secs(2);
const ACP_MAX_LINE_BYTES: usize = 80 * 1024 * 1024;
const ACP_MAX_WRITE_BYTES: usize = 80 * 1024 * 1024;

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

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum AcpEvent {
    Line { id: String, line: String },
    Stderr { id: String, text: String },
    Exit { id: String, code: Option<i32>, signal: Option<i32> },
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

fn agy_program() -> Result<std::path::PathBuf, String> {
    crate::native_ops::find_executable("agy").ok_or_else(|| {
        "Antigravity CLI(agy)를 찾지 못했습니다. agy를 설치하거나 PATH에 추가한 뒤 다시 시도해 주세요.".to_string()
    })
}

fn emit(app: &AppHandle, event: AcpEvent) {
    let _ = app.emit_to("main", ACP_EVENT, event);
}

#[tauri::command]
pub async fn native_acp_available() -> Result<Value, String> {
    Ok(match agy_program() {
        Ok(path) => json!({"installed": true, "binary": path.to_string_lossy()}),
        Err(reason) => json!({"installed": false, "reason": reason}),
    })
}

#[tauri::command]
pub async fn native_acp_start(app: AppHandle, id: String, cwd: String) -> Result<Value, String> {
    if !valid_process_id(&id) {
        return Err("Antigravity process id is invalid".into());
    }
    let directory = Path::new(&cwd);
    if !directory.is_absolute() || !directory.is_dir() {
        return Err("Antigravity workspace must be an existing absolute folder".into());
    }
    if PROCESSES.lock().map(|map| map.contains_key(&id)).unwrap_or(true) {
        return Err("Antigravity process id is already running".into());
    }
    let program = agy_program()?;
    let mut child = Command::new(&program)
        .arg("acp")
        .current_dir(directory)
        .env_clear()
        .envs(crate::omp_child_environment())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| format!("failed to start {}: {error}", program.display()))?;
    let pid = child.id();
    let stdin = Arc::new(AsyncMutex::new(child.stdin.take()));
    let mut stdout = child.stdout.take().ok_or_else(|| "agy stdout unavailable".to_string())?;
    let mut stderr = child.stderr.take().ok_or_else(|| "agy stderr unavailable".to_string())?;
    let (stop, mut stop_rx) = watch::channel(false);
    if let Ok(mut map) = PROCESSES.lock() {
        map.insert(id.clone(), AcpProcess { stdin: stdin.clone(), stop, pid });
    }
    let out_app = app.clone();
    let out_id = id.clone();
    let stdout_task = tokio::spawn(async move {
        let mut splitter = LineSplitter::new();
        let mut buffer = [0u8; 16 * 1024];
        loop {
            match stdout.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(read) => {
                    for line in splitter.feed(&buffer[..read]) {
                        emit(&out_app, AcpEvent::Line { id: out_id.clone(), line });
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
        let finished = loop {
            if *stop_rx.borrow() {
                break None;
            }
            tokio::select! {
                result = child.wait() => break Some(result),
                changed = stop_rx.changed() => {
                    if changed.is_err() {
                        break None;
                    }
                }
            }
        };
        let status = match finished {
            Some(result) => result.ok(),
            None => {
                stdin.lock().await.take();
                if let Some(pid) = child.id() {
                    unsafe {
                        libc::kill(pid as libc::pid_t, libc::SIGTERM);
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
        };
        let _ = stdout_task.await;
        let _ = stderr_task.await;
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
pub async fn native_acp_write(id: String, data: String) -> Result<(), String> {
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
pub async fn native_acp_stop(id: String) -> Result<(), String> {
    if let Ok(map) = PROCESSES.lock() {
        if let Some(process) = map.get(&id) {
            let _ = process.stop.send(true);
        }
    }
    Ok(())
}

pub(crate) fn stop_all() {
    if let Ok(map) = PROCESSES.lock() {
        for process in map.values() {
            let _ = process.stop.send(true);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
