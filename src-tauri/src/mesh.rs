use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::os::unix::process::ExitStatusExt;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;

const MAX_READ_BYTES: u64 = 8 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 512 * 1024;
const MAX_FILE_ENTRIES: usize = 300;
const MAX_HTTP_BYTES: usize = 1024 * 1024;
const MAX_FORWARD_BODY_BYTES: usize = 8 * 1024 * 1024;
const FORWARD_TIMEOUT: Duration = Duration::from_secs(25);

#[derive(Serialize)]
pub struct HostInfo {
    hostname: String,
    platform: &'static str,
}

#[tauri::command]
pub fn native_mesh_host_info() -> HostInfo {
    HostInfo {
        hostname: local_hostname(),
        platform: if cfg!(windows) { "win32" } else { "posix" },
    }
}

fn local_hostname() -> String {
    if let Ok(name) = std::env::var("COMPUTERNAME") {
        if !name.trim().is_empty() {
            return name.trim().to_string();
        }
    }
    if let Ok(name) = std::env::var("HOSTNAME") {
        if !name.trim().is_empty() {
            return name.trim().to_string();
        }
    }
    for program in ["/bin/hostname", "hostname"] {
        if let Ok(output) = std::process::Command::new(program).output() {
            if output.status.success() {
                let name = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !name.is_empty() {
                    return name;
                }
            }
        }
    }
    "Peacock".to_string()
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct MeshWsEvent {
    socket_id: String,
    kind: &'static str,
    binary: Option<bool>,
    data: Option<String>,
    code: Option<u16>,
    reason: Option<String>,
}

enum WsControl {
    Message(Message),
    Close(Option<u16>, String),
}

#[derive(Clone)]
struct WsHandle {
    tx: mpsc::UnboundedSender<WsControl>,
}

static MESH_SOCKETS: LazyLock<Mutex<HashMap<String, WsHandle>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

const RETIRED_GENERATION_LIMIT: usize = 16;

#[derive(Default)]
struct GenerationState {
    current: Option<String>,
    retired: VecDeque<String>,
}

static MESH_GENERATION: LazyLock<Mutex<GenerationState>> =
    LazyLock::new(|| Mutex::new(GenerationState::default()));

fn adopt_in(state: &Mutex<GenerationState>, generation: &str) -> Result<bool, String> {
    if !valid_socket_id(generation) {
        return Err("invalid mesh generation".into());
    }
    let mut state = state
        .lock()
        .map_err(|_| "mesh generation registry unavailable".to_string())?;
    if state.current.as_deref() == Some(generation) {
        return Ok(false);
    }
    if state.retired.iter().any(|value| value == generation) {
        return Err("mesh generation is stale".into());
    }
    let previous = state.current.replace(generation.to_string());
    let replaced = previous.is_some();
    if let Some(previous) = previous {
        state.retired.push_back(previous);
        while state.retired.len() > RETIRED_GENERATION_LIMIT {
            state.retired.pop_front();
        }
    }
    Ok(replaced)
}

fn adopt_generation(generation: Option<&str>) -> Result<(), String> {
    let Some(generation) = generation else {
        return Ok(());
    };
    if adopt_in(&MESH_GENERATION, generation)? {
        sweep_registries(&MESH_SOCKETS, &MESH_FORWARDS, &MESH_FORWARD_REPLIES);
    }
    Ok(())
}

fn sweep_registries(
    sockets: &Mutex<HashMap<String, WsHandle>>,
    forwards: &Mutex<HashMap<String, ForwardEntry>>,
    replies: &Mutex<HashMap<String, oneshot::Sender<ForwardReply>>>,
) {
    let stale_sockets: Vec<WsHandle> = match sockets.lock() {
        Ok(mut registry) => registry.drain().map(|(_, handle)| handle).collect(),
        Err(_) => Vec::new(),
    };
    for handle in stale_sockets {
        let _ = handle
            .tx
            .send(WsControl::Close(Some(1001), "renderer reloaded".into()));
    }
    let stale_forwards: Vec<ForwardEntry> = match forwards.lock() {
        Ok(mut registry) => registry.drain().map(|(_, entry)| entry).collect(),
        Err(_) => Vec::new(),
    };
    for entry in stale_forwards {
        entry.abort.abort();
    }
    if let Ok(mut registry) = replies.lock() {
        registry.clear();
    }
}

fn emit_ws(app: &AppHandle, event: MeshWsEvent) {
    let _ = app.emit("native:mesh-ws", event);
}

fn truncate_close_reason(reason: &str) -> String {
    if reason.len() <= 123 {
        return reason.to_string();
    }
    let mut end = 123;
    while end > 0 && !reason.is_char_boundary(end) {
        end -= 1;
    }
    reason[..end].to_string()
}

fn valid_socket_id(socket_id: &str) -> bool {
    !socket_id.is_empty()
        && socket_id.len() <= 128
        && socket_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.'))
}

fn valid_ws_url(url: &str) -> bool {
    (url.starts_with("ws://") || url.starts_with("wss://"))
        && url.len() <= 4096
        && !url
            .chars()
            .any(|character| character.is_control() || character.is_whitespace())
}

#[tauri::command]
pub async fn native_mesh_ws_open(
    app: AppHandle,
    socket_id: String,
    url: String,
    generation: Option<String>,
) -> Result<(), String> {
    if !valid_socket_id(&socket_id) {
        return Err("invalid mesh socket id".into());
    }
    adopt_generation(generation.as_deref())?;
    if !valid_ws_url(&url) {
        return Err("invalid relay WebSocket URL".into());
    }
    let connect = tokio_tungstenite::connect_async(url.as_str());
    let (stream, _) = tokio::time::timeout(Duration::from_secs(15), connect)
        .await
        .map_err(|_| "relay WebSocket connect timed out".to_string())?
        .map_err(|error| format!("relay WebSocket connect failed: {error}"))?;
    let (mut sink, mut stream) = stream.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<WsControl>();
    {
        let mut sockets = MESH_SOCKETS
            .lock()
            .map_err(|_| "mesh socket registry unavailable".to_string())?;
        if sockets.contains_key(&socket_id) {
            return Err("mesh socket already exists".into());
        }
        sockets.insert(socket_id.clone(), WsHandle { tx });
    }
    let task_app = app.clone();
    let task_id = socket_id.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                control = rx.recv() => {
                    match control {
                        Some(WsControl::Message(message)) => {
                            if let Err(error) = sink.send(message).await {
                                emit_ws(&task_app, MeshWsEvent {
                                    socket_id: task_id.clone(),
                                    kind: "error",
                                    binary: None,
                                    data: Some(error.to_string()),
                                    code: None,
                                    reason: None,
                                });
                                emit_ws(&task_app, MeshWsEvent {
                                    socket_id: task_id.clone(),
                                    kind: "close",
                                    binary: None,
                                    data: None,
                                    code: Some(1006),
                                    reason: Some("relay send failed".into()),
                                });
                                break;
                            }
                        }
                        Some(WsControl::Close(code, reason)) => {
                            let normalized = code.unwrap_or(1000);
                            let trimmed = truncate_close_reason(&reason);
                            let frame = CloseFrame {
                                code: CloseCode::from(normalized),
                                reason: trimmed.clone().into(),
                            };
                            let _ = sink.send(Message::Close(Some(frame))).await;
                            let _ = sink.flush().await;
                            emit_ws(&task_app, MeshWsEvent {
                                socket_id: task_id.clone(),
                                kind: "close",
                                binary: None,
                                data: None,
                                code: Some(normalized),
                                reason: Some(trimmed),
                            });
                            break;
                        }
                        None => break,
                    }
                }
                incoming = stream.next() => {
                    match incoming {
                        Some(Ok(Message::Binary(bytes))) => {
                            emit_ws(&task_app, MeshWsEvent {
                                socket_id: task_id.clone(),
                                kind: "message",
                                binary: Some(true),
                                data: Some(STANDARD.encode(bytes)),
                                code: None,
                                reason: None,
                            });
                        }
                        Some(Ok(Message::Text(text))) => {
                            emit_ws(&task_app, MeshWsEvent {
                                socket_id: task_id.clone(),
                                kind: "message",
                                binary: Some(false),
                                data: Some(text.to_string()),
                                code: None,
                                reason: None,
                            });
                        }
                        Some(Ok(Message::Close(frame))) => {
                            let code = frame.as_ref().map(|value| u16::from(value.code)).unwrap_or(1000);
                            let reason = frame
                                .as_ref()
                                .map(|value| value.reason.to_string())
                                .unwrap_or_default();
                            emit_ws(&task_app, MeshWsEvent {
                                socket_id: task_id.clone(),
                                kind: "close",
                                binary: None,
                                data: None,
                                code: Some(code),
                                reason: Some(reason),
                            });
                            break;
                        }
                        Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) | Some(Ok(Message::Frame(_))) => {}
                        Some(Err(error)) => {
                            emit_ws(&task_app, MeshWsEvent {
                                socket_id: task_id.clone(),
                                kind: "error",
                                binary: None,
                                data: Some(error.to_string()),
                                code: None,
                                reason: None,
                            });
                            emit_ws(&task_app, MeshWsEvent {
                                socket_id: task_id.clone(),
                                kind: "close",
                                binary: None,
                                data: None,
                                code: Some(1006),
                                reason: Some("relay connection failed".into()),
                            });
                            break;
                        }
                        None => {
                            emit_ws(&task_app, MeshWsEvent {
                                socket_id: task_id.clone(),
                                kind: "close",
                                binary: None,
                                data: None,
                                code: Some(1006),
                                reason: Some("relay connection closed".into()),
                            });
                            break;
                        }
                    }
                }
            }
        }
        if let Ok(mut sockets) = MESH_SOCKETS.lock() {
            sockets.remove(&task_id);
        }
    });
    Ok(())
}

#[tauri::command]
pub fn native_mesh_ws_send(socket_id: String, data: String, binary: bool) -> Result<(), String> {
    let handle = {
        let sockets = MESH_SOCKETS
            .lock()
            .map_err(|_| "mesh socket registry unavailable".to_string())?;
        sockets
            .get(&socket_id)
            .cloned()
            .ok_or_else(|| "mesh socket is not open".to_string())?
    };
    let message = if binary {
        let bytes = STANDARD
            .decode(data.as_bytes())
            .map_err(|error| format!("invalid mesh socket frame: {error}"))?;
        Message::Binary(bytes.into())
    } else {
        Message::Text(data.into())
    };
    handle
        .tx
        .send(WsControl::Message(message))
        .map_err(|_| "mesh socket is closed".to_string())
}

#[tauri::command]
pub fn native_mesh_ws_close(socket_id: String, code: Option<u16>, reason: String) -> Result<(), String> {
    let handle = {
        let mut sockets = MESH_SOCKETS
            .lock()
            .map_err(|_| "mesh socket registry unavailable".to_string())?;
        sockets.remove(&socket_id)
    };
    let Some(handle) = handle else {
        return Ok(());
    };
    if handle
        .tx
        .send(WsControl::Close(code, reason))
        .is_err()
    {
        return Ok(());
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpGetResponse {
    status: u16,
    body: String,
}

#[tauri::command]
pub async fn native_mesh_http_get(url: String) -> Result<HttpGetResponse, String> {
    if !(url.starts_with("http://") || url.starts_with("https://"))
        || url.len() > 4096
        || url.chars().any(|character| character.is_control() || character.is_whitespace())
    {
        return Err("invalid relay HTTP URL".into());
    }
    let marker = "\n__PEACOCK_HTTP_STATUS__:";
    let write_out = format!("{marker}%{{http_code}}");
    let max_filesize = MAX_HTTP_BYTES.to_string();
    let output = Command::new("curl")
        .args([
            "--silent",
            "--show-error",
            "--max-time",
            "10",
            "--max-filesize",
            max_filesize.as_str(),
            "--proto",
            "=http,https",
            "--write-out",
            write_out.as_str(),
            "--url",
            url.as_str(),
        ])
        .stdin(Stdio::null())
        .output()
        .await
        .map_err(|error| format!("relay HTTP request failed: {error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "relay HTTP request failed".to_string()
        } else {
            format!("relay HTTP request failed: {stderr}")
        });
    }
    let stdout = String::from_utf8(output.stdout)
        .map_err(|_| "relay HTTP response is not UTF-8".to_string())?;
    let index = stdout
        .rfind(marker)
        .ok_or_else(|| "relay HTTP response lacks a status".to_string())?;
    let status = stdout[index + marker.len()..]
        .trim()
        .parse::<u16>()
        .map_err(|_| "relay HTTP response status is invalid".to_string())?;
    if index > MAX_HTTP_BYTES {
        return Err("relay HTTP response is too large".into());
    }
    Ok(HttpGetResponse {
        status,
        body: stdout[..index].to_string(),
    })
}

#[tauri::command]
pub fn native_mesh_list_files(directory: Option<String>) -> Result<Value, String> {
    let requested = directory.unwrap_or_default();
    let trimmed = requested.trim();
    let mut base = if trimmed.is_empty() {
        std::env::current_dir().map_err(|error| format!("current directory unavailable: {error}"))?
    } else {
        PathBuf::from(trimmed)
    };
    if !base.is_absolute() {
        base = std::env::current_dir()
            .map_err(|error| format!("current directory unavailable: {error}"))?
            .join(base);
    }
    let resolved = fs::canonicalize(&base)
        .map_err(|error| format!("Cannot open directory {}: {error}", base.display()))?;
    if !resolved.is_dir() {
        return Err("Selected path is not a directory".into());
    }
    let mut raw_entries: Vec<(String, PathBuf)> = Vec::new();
    for entry in fs::read_dir(&resolved).map_err(|error| format!("read directory: {error}"))? {
        let entry = entry.map_err(|error| format!("read directory entry: {error}"))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == ".git" || name == "node_modules" {
            continue;
        }
        if raw_entries.len() >= MAX_FILE_ENTRIES {
            break;
        }
        raw_entries.push((name, entry.path()));
    }
    let mut items: Vec<(String, PathBuf, bool, Option<u64>)> = raw_entries
        .into_iter()
        .map(|(name, path)| {
            let metadata = fs::metadata(&path).ok();
            let is_directory = metadata.as_ref().is_some_and(|value| value.is_dir());
            let size = metadata
                .as_ref()
                .filter(|value| value.is_file())
                .map(|value| value.len());
            (name, path, is_directory, size)
        })
        .collect();
    items.sort_by(|left, right| {
        right
            .2
            .cmp(&left.2)
            .then_with(|| left.0.to_lowercase().cmp(&right.0.to_lowercase()))
    });
    let entries: Vec<Value> = items
        .into_iter()
        .map(|(name, path, is_directory, size)| {
            let mut entry = Map::new();
            entry.insert("name".into(), json!(name));
            entry.insert("path".into(), json!(path.to_string_lossy()));
            entry.insert(
                "kind".into(),
                json!(if is_directory { "directory" } else { "file" }),
            );
            if let Some(size) = size {
                entry.insert("size".into(), json!(size));
            }
            Value::Object(entry)
        })
        .collect();
    Ok(json!({
        "directory": resolved.to_string_lossy(),
        "entries": entries,
        "platform": if cfg!(windows) { "win32" } else { "posix" },
    }))
}

#[tauri::command]
pub fn native_mesh_read_file(file_path: String) -> Result<Value, String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("Missing filePath".into());
    }
    let mut path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        path = std::env::current_dir()
            .map_err(|error| format!("current directory unavailable: {error}"))?
            .join(path);
    }
    let resolved = fs::canonicalize(&path)
        .map_err(|error| format!("Cannot open file {}: {error}", path.display()))?;
    let metadata =
        fs::metadata(&resolved).map_err(|error| format!("Cannot open file: {error}"))?;
    if !metadata.is_file() {
        return Err("Selected path is not a file".into());
    }
    if metadata.len() > MAX_READ_BYTES {
        return Err("File exceeds 8 MB read-only viewer limit".into());
    }
    let bytes = fs::read(&resolved).map_err(|error| format!("read file: {error}"))?;
    let name = resolved
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("file")
        .to_string();
    Ok(classify_file(
        resolved.to_string_lossy().into_owned(),
        name,
        &bytes,
    ))
}

fn classify_file(file_path: String, name: String, bytes: &[u8]) -> Value {
    let extension = Path::new(&name)
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| format!(".{}", value.to_ascii_lowercase()))
        .unwrap_or_default();
    let image_mime = match extension.as_str() {
        ".png" => Some("image/png"),
        ".jpg" | ".jpeg" => Some("image/jpeg"),
        ".gif" => Some("image/gif"),
        ".webp" => Some("image/webp"),
        ".svg" => Some("image/svg+xml"),
        _ => None,
    };
    if let Some(mime) = image_mime {
        return json!({
            "path": file_path,
            "name": name,
            "kind": "image",
            "mimeType": mime,
            "size": bytes.len(),
            "dataUrl": format!("data:{mime};base64,{}", STANDARD.encode(bytes)),
        });
    }
    if extension == ".pdf" {
        return json!({
            "path": file_path,
            "name": name,
            "kind": "pdf",
            "mimeType": "application/pdf",
            "size": bytes.len(),
            "dataUrl": format!("data:application/pdf;base64,{}", STANDARD.encode(bytes)),
        });
    }
    let sample = &bytes[..bytes.len().min(8192)];
    if sample.contains(&0) {
        return json!({
            "path": file_path,
            "name": name,
            "kind": "binary",
            "size": bytes.len(),
        });
    }
    let truncated = bytes.len() > MAX_TEXT_BYTES;
    let prefix = if truncated {
        &bytes[..MAX_TEXT_BYTES]
    } else {
        bytes
    };
    let text = String::from_utf8_lossy(prefix).into_owned();
    let kind = if extension == ".md" || extension == ".markdown" {
        "markdown"
    } else {
        "text"
    };
    let mut value = json!({
        "path": file_path,
        "name": name,
        "kind": kind,
        "size": bytes.len(),
        "text": text,
    });
    if truncated {
        if let Some(object) = value.as_object_mut() {
            object.insert("truncated".into(), json!(true));
        }
    }
    value
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct MeshForwardEvent {
    forward_id: String,
    request_id: String,
    method: String,
    path: String,
    headers: Value,
    body_b64: String,
    port: u16,
}

struct ForwardReply {
    status: u16,
    headers: Value,
    body: Vec<u8>,
}

struct ForwardEntry {
    local_url: String,
    local_port: u16,
    abort: tokio::task::AbortHandle,
}

static MESH_FORWARDS: LazyLock<Mutex<HashMap<String, ForwardEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static MESH_FORWARD_REPLIES: LazyLock<Mutex<HashMap<String, oneshot::Sender<ForwardReply>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static FORWARD_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[tauri::command]
pub async fn native_mesh_forward_start(
    app: AppHandle,
    forward_id: String,
    remote_port: u16,
    generation: Option<String>,
) -> Result<Value, String> {
    if !valid_socket_id(&forward_id) {
        return Err("invalid forward id".into());
    }
    adopt_generation(generation.as_deref())?;
    if remote_port == 0 {
        return Err("invalid remote port".into());
    }
    if let Some(existing) = MESH_FORWARDS
        .lock()
        .map_err(|_| "forward registry unavailable".to_string())?
        .get(&forward_id)
    {
        return Ok(json!({
            "localUrl": existing.local_url,
            "localPort": existing.local_port,
        }));
    }
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|error| format!("bind local forward: {error}"))?;
    let local_port = listener
        .local_addr()
        .map_err(|error| format!("read local forward address: {error}"))?
        .port();
    let task_app = app.clone();
    let task_id = forward_id.clone();
    let handle = tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    let connection_app = task_app.clone();
                    let connection_id = task_id.clone();
                    tokio::spawn(async move {
                        handle_forward_connection(connection_app, connection_id, remote_port, stream)
                            .await;
                    });
                }
                Err(_) => break,
            }
        }
    });
    let local_url = format!("http://127.0.0.1:{local_port}");
    let mut forwards = MESH_FORWARDS
        .lock()
        .map_err(|_| "forward registry unavailable".to_string())?;
    forwards.insert(
        forward_id,
        ForwardEntry {
            local_url: local_url.clone(),
            local_port,
            abort: handle.abort_handle(),
        },
    );
    Ok(json!({"localUrl": local_url, "localPort": local_port}))
}

#[tauri::command]
pub fn native_mesh_forward_stop(forward_id: String) -> Result<(), String> {
    let entry = MESH_FORWARDS
        .lock()
        .map_err(|_| "forward registry unavailable".to_string())?
        .remove(&forward_id);
    if let Some(entry) = entry {
        entry.abort.abort();
    }
    Ok(())
}

#[tauri::command]
pub fn native_mesh_forward_reply(
    request_id: String,
    status: u16,
    headers: Value,
    body_b64: String,
) -> Result<(), String> {
    let body = STANDARD
        .decode(body_b64.as_bytes())
        .map_err(|error| format!("invalid forward reply body: {error}"))?;
    let sender = MESH_FORWARD_REPLIES
        .lock()
        .map_err(|_| "forward reply registry unavailable".to_string())?
        .remove(&request_id)
        .ok_or_else(|| "forward request has expired".to_string())?;
    let normalized_status = if (100..=999).contains(&status) {
        status
    } else {
        502
    };
    sender
        .send(ForwardReply {
            status: normalized_status,
            headers,
            body,
        })
        .map_err(|_| "forward request is gone".to_string())
}

fn find_header_end(buffer: &[u8]) -> Option<usize> {
    buffer
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map(|position| position + 4)
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        301 => "Moved Permanently",
        302 => "Found",
        304 => "Not Modified",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        413 => "Payload Too Large",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "OK",
    }
}

fn valid_header_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "!#$%&'*+-.^_`|~/".contains(character))
}

fn valid_header_value(value: &str) -> bool {
    value.len() <= 8192 && !value.chars().any(|character| character == '\r' || character == '\n' || character == '\0')
}

fn header_value_lines(value: &Value) -> Vec<String> {
    match value {
        Value::String(text) => vec![text.clone()],
        Value::Array(items) => items
            .iter()
            .filter_map(|item| item.as_str().map(str::to_string))
            .collect(),
        _ => Vec::new(),
    }
}

async fn handle_forward_connection(
    app: AppHandle,
    forward_id: String,
    remote_port: u16,
    mut stream: TcpStream,
) {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        match stream.read(&mut chunk).await {
            Ok(0) => return,
            Ok(count) => {
                buffer.extend_from_slice(&chunk[..count]);
                if buffer.len() > 64 * 1024 + MAX_FORWARD_BODY_BYTES {
                    let _ = write_http_response(
                        &mut stream,
                        ForwardReply {
                            status: 413,
                            headers: json!({"content-type": "text/plain; charset=utf-8"}),
                            body: b"Request is too large".to_vec(),
                        },
                    )
                    .await;
                    return;
                }
                if let Some(position) = find_header_end(&buffer) {
                    break position;
                }
            }
            Err(_) => return,
        }
    };
    let header_text = String::from_utf8_lossy(&buffer[..header_end - 4]);
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("GET").to_string();
    let path = parts.next().unwrap_or("/").to_string();
    let mut headers = Map::new();
    let mut content_length = 0usize;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let name = name.trim().to_ascii_lowercase();
        let value = value.trim().to_string();
        if name == "content-length" {
            content_length = value.parse::<usize>().unwrap_or(0);
        }
        if name == "host" {
            continue;
        }
        if valid_header_name(&name) && valid_header_value(&value) {
            headers.insert(name, json!(value));
        }
    }
    if content_length > MAX_FORWARD_BODY_BYTES {
        let _ = write_http_response(
            &mut stream,
            ForwardReply {
                status: 413,
                headers: json!({"content-type": "text/plain; charset=utf-8"}),
                body: b"Request is too large".to_vec(),
            },
        )
        .await;
        return;
    }
    let total = header_end + content_length;
    if buffer.len() < total {
        if stream.read_buf(&mut buffer).await.is_err() {
            return;
        }
        while buffer.len() < total {
            let mut tail = [0u8; 4096];
            match stream.read(&mut tail).await {
                Ok(0) => break,
                Ok(count) => {
                    buffer.extend_from_slice(&tail[..count]);
                    if buffer.len() > 64 * 1024 + MAX_FORWARD_BODY_BYTES {
                        return;
                    }
                }
                Err(_) => return,
            }
        }
    }
    let body_end = total.min(buffer.len());
    let body = &buffer[header_end..body_end];
    let sequence = FORWARD_SEQUENCE.fetch_add(1, Ordering::SeqCst) + 1;
    let request_id = format!("fwd-{forward_id}-{sequence}");
    let (sender, receiver) = oneshot::channel::<ForwardReply>();
    if let Ok(mut replies) = MESH_FORWARD_REPLIES.lock() {
        replies.insert(request_id.clone(), sender);
    }
    let _ = app.emit(
        "native:mesh-forward",
        MeshForwardEvent {
            forward_id: forward_id.clone(),
            request_id: request_id.clone(),
            method: method.clone(),
            path: path.clone(),
            headers: Value::Object(headers.clone()),
            body_b64: STANDARD.encode(body),
            port: remote_port,
        },
    );
    let reply = tokio::time::timeout(FORWARD_TIMEOUT, receiver).await;
    if let Ok(mut replies) = MESH_FORWARD_REPLIES.lock() {
        replies.remove(&request_id);
    }
    let response = match reply {
        Ok(Ok(reply)) => reply,
        _ => ForwardReply {
            status: 504,
            headers: json!({"content-type": "text/plain; charset=utf-8"}),
            body: b"Remote tunnel timed out".to_vec(),
        },
    };
    let _ = write_http_response(&mut stream, response).await;
}

fn response_head(response: &ForwardReply) -> String {
    let mut head = format!(
        "HTTP/1.1 {} {}\r\n",
        response.status,
        reason_phrase(response.status)
    );
    if let Value::Object(headers) = &response.headers {
        for (name, value) in headers {
            let lower = name.to_ascii_lowercase();
            if lower == "transfer-encoding" || lower == "connection" || lower == "content-length" {
                continue;
            }
            if !valid_header_name(name) {
                continue;
            }
            for text in header_value_lines(value) {
                if !valid_header_value(&text) {
                    continue;
                }
                head.push_str(&format!("{name}: {text}\r\n"));
            }
        }
    }
    head.push_str(&format!(
        "content-length: {}\r\nconnection: close\r\n\r\n",
        response.body.len()
    ));
    head
}

async fn write_http_response(stream: &mut TcpStream, response: ForwardReply) -> std::io::Result<()> {
    let head = response_head(&response);
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(&response.body).await?;
    stream.shutdown().await
}

#[tauri::command]
pub async fn native_mesh_exec(
    argv: Vec<String>,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
    input: Option<String>,
    timeout: Option<u64>,
) -> Result<Value, String> {
    let login_path = tokio::task::spawn_blocking(crate::login_shell_path)
        .await
        .ok()
        .flatten();
    run_exec(argv, cwd, env, input, timeout, login_path).await
}

fn exec_path(login_path: Option<String>, env: Option<&HashMap<String, String>>) -> Option<String> {
    if env.is_some_and(|values| values.contains_key("PATH")) {
        return None;
    }
    login_path.filter(|value| !value.is_empty() && !value.contains('\0'))
}

async fn run_exec(
    argv: Vec<String>,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
    input: Option<String>,
    timeout: Option<u64>,
    login_path: Option<String>,
) -> Result<Value, String> {
    if argv.is_empty() || argv.len() > 256 || argv.iter().any(|arg| arg.contains('\0') || arg.len() > 65536) {
        return Err("invalid exec argv".into());
    }
    if let Some(directory) = cwd.as_deref() {
        if !Path::new(directory).is_absolute() {
            return Err("exec cwd must be absolute".into());
        }
    }
    if env.as_ref().is_some_and(|values| values.len() > 256) {
        return Err("too many exec environment entries".into());
    }
    if input.as_ref().is_some_and(|value| value.len() > 1024 * 1024) {
        return Err("exec input exceeds 1 MiB".into());
    }
    let seconds = timeout.unwrap_or(15).clamp(1, 120);
    let started = std::time::Instant::now();
    let mut command = Command::new(&argv[0]);
    command
        .args(&argv[1..])
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(directory) = cwd.as_deref() {
        command.current_dir(directory);
    }
    if let Some(path) = exec_path(login_path, env.as_ref()) {
        command.env("PATH", path);
    }
    if let Some(values) = env.as_ref() {
        for (key, value) in values {
            if key.is_empty() || key.contains('=') || key.contains('\0') || value.contains('\0') {
                return Err("invalid exec environment entry".into());
            }
            command.env(key, value);
        }
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("start exec command: {error}"))?;
    if let (Some(text), Some(mut stdin)) = (input, child.stdin.take()) {
        let _ = stdin.write_all(text.as_bytes()).await;
    }
    let waited = tokio::time::timeout(
        Duration::from_secs(seconds),
        child.wait_with_output(),
    )
    .await;
    let ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
    match waited {
        Ok(Ok(output)) => {
            let truncated = output.stdout.len() > MAX_READ_BYTES as usize
                || output.stderr.len() > MAX_READ_BYTES as usize;
            let stdout = &output.stdout[..output.stdout.len().min(MAX_READ_BYTES as usize)];
            let stderr = &output.stderr[..output.stderr.len().min(MAX_READ_BYTES as usize)];
            Ok(json!({
                "code": output.status.code(),
                "ms": ms,
                "stdout": STANDARD.encode(stdout),
                "stderr": STANDARD.encode(stderr),
                "timed_out": false,
                "truncated": truncated,
                "signal": output.status.signal(),
            }))
        }
        Ok(Err(error)) => Err(format!("wait for exec command: {error}")),
        Err(_) => Ok(json!({
            "code": null,
            "ms": ms,
            "stdout": "",
            "stderr": "",
            "timed_out": true,
            "truncated": false,
            "signal": null,
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn reply(headers: Value) -> ForwardReply {
        ForwardReply {
            status: 200,
            headers,
            body: b"ok".to_vec(),
        }
    }

    #[test]
    fn response_head_writes_each_set_cookie_on_its_own_line() {
        let head = response_head(&reply(json!({
            "set-cookie": ["a=1; Path=/", "b=2; HttpOnly"],
            "content-type": "text/plain",
            "connection": "keep-alive",
            "content-length": "999",
        })));
        let lines: Vec<&str> = head.split("\r\n").collect();
        assert_eq!(lines[0], "HTTP/1.1 200 OK");
        assert!(lines.contains(&"set-cookie: a=1; Path=/"));
        assert!(lines.contains(&"set-cookie: b=2; HttpOnly"));
        assert!(lines.contains(&"content-type: text/plain"));
        assert!(!head.contains("keep-alive"));
        assert!(!head.contains("999"));
        assert!(head.ends_with("content-length: 2\r\nconnection: close\r\n\r\n"));
    }

    #[test]
    fn response_head_drops_unsafe_header_values() {
        let head = response_head(&reply(json!({
            "x-ok": "fine",
            "x-bad": "a\r\nInjected: yes",
            "x-list": ["good", "bad\nvalue"],
        })));
        assert!(head.contains("x-ok: fine"));
        assert!(head.contains("x-list: good"));
        assert!(!head.contains("Injected"));
        assert!(!head.contains("bad"));
    }

    #[test]
    fn exec_path_yields_to_an_explicit_path_in_the_request_environment() {
        let mut env = HashMap::new();
        env.insert("PATH".to_string(), "/custom".to_string());
        assert_eq!(exec_path(Some("/login".into()), Some(&env)), None);
        assert_eq!(
            exec_path(Some("/login".into()), None),
            Some("/login".to_string())
        );
        assert_eq!(exec_path(Some(String::new()), None), None);
        assert_eq!(exec_path(None, None), None);
    }

    #[tokio::test]
    async fn exec_finds_commands_through_the_login_path() {
        let directory = std::env::temp_dir().join(format!(
            "peacock-mesh-exec-{}-{}",
            std::process::id(),
            FORWARD_SEQUENCE.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir_all(&directory).unwrap();
        let probe = directory.join("peacock-login-probe");
        fs::write(&probe, "#!/bin/sh\nprintf probe-ok\n").unwrap();
        fs::set_permissions(&probe, fs::Permissions::from_mode(0o755)).unwrap();
        let login = format!("{}:/usr/bin:/bin", directory.display());
        let found = run_exec(
            vec!["peacock-login-probe".into()],
            None,
            None,
            None,
            Some(5),
            Some(login.clone()),
        )
        .await
        .unwrap();
        assert_eq!(found["code"], json!(0));
        assert_eq!(
            STANDARD.decode(found["stdout"].as_str().unwrap()).unwrap(),
            b"probe-ok"
        );
        let missing = run_exec(
            vec!["peacock-login-probe".into()],
            None,
            None,
            None,
            Some(5),
            None,
        )
        .await;
        assert!(missing.is_err());
        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn a_new_generation_retires_the_previous_one() {
        let state = Mutex::new(GenerationState::default());
        assert_eq!(adopt_in(&state, "gen-1"), Ok(false));
        assert_eq!(adopt_in(&state, "gen-1"), Ok(false));
        assert_eq!(adopt_in(&state, "gen-2"), Ok(true));
        assert_eq!(
            adopt_in(&state, "gen-1"),
            Err("mesh generation is stale".to_string())
        );
        assert_eq!(adopt_in(&state, "gen-2"), Ok(false));
        assert!(adopt_in(&state, "bad generation").is_err());
    }

    #[tokio::test]
    async fn sweeping_closes_sockets_and_stops_forward_listeners() {
        let sockets: Mutex<HashMap<String, WsHandle>> = Mutex::new(HashMap::new());
        let forwards: Mutex<HashMap<String, ForwardEntry>> = Mutex::new(HashMap::new());
        let replies: Mutex<HashMap<String, oneshot::Sender<ForwardReply>>> =
            Mutex::new(HashMap::new());
        let (tx, mut rx) = mpsc::unbounded_channel::<WsControl>();
        sockets.lock().unwrap().insert("s1".into(), WsHandle { tx });
        let listener = tokio::spawn(async {
            std::future::pending::<()>().await;
        });
        forwards.lock().unwrap().insert(
            "f1".into(),
            ForwardEntry {
                local_url: "http://127.0.0.1:1".into(),
                local_port: 1,
                abort: listener.abort_handle(),
            },
        );
        let (reply_tx, reply_rx) = oneshot::channel::<ForwardReply>();
        replies.lock().unwrap().insert("r1".into(), reply_tx);

        sweep_registries(&sockets, &forwards, &replies);

        assert!(sockets.lock().unwrap().is_empty());
        assert!(forwards.lock().unwrap().is_empty());
        assert!(replies.lock().unwrap().is_empty());
        match rx.recv().await {
            Some(WsControl::Close(code, reason)) => {
                assert_eq!(code, Some(1001));
                assert_eq!(reason, "renderer reloaded");
            }
            _ => panic!("the socket should have been told to close"),
        }
        assert!(listener.await.unwrap_err().is_cancelled());
        assert!(reply_rx.await.is_err());
    }
}
