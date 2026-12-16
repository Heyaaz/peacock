use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Webview};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};

use crate::browser;

const CDP_EVENT: &str = "native:browser-cdp-event";
const HELLO_LIMIT: usize = 4096;
const FRAME_LIMIT: usize = 16 * 1024 * 1024;

struct CdpGrant {
    key_hash: String,
}

struct CdpConnection {
    pane_id: String,
    sender: mpsc::UnboundedSender<Vec<u8>>,
    _closer: Option<oneshot::Sender<()>>,
}

#[derive(Default)]
struct CdpInner {
    grants: HashMap<String, CdpGrant>,
    connections: HashMap<u64, CdpConnection>,
    listener: Option<tokio::task::AbortHandle>,
    port: u16,
    next_connection: u64,
}

#[derive(Default)]
pub struct CdpState {
    inner: Mutex<CdpInner>,
}

struct CdpFailure {
    code: i64,
    message: String,
}

type CdpResult<T> = Result<T, CdpFailure>;

fn failure(code: i64, message: impl Into<String>) -> CdpFailure {
    CdpFailure {
        code,
        message: message.into(),
    }
}

fn unsupported(method: &str) -> CdpFailure {
    failure(-32601, format!("method not supported by the native browser pane: {method}"))
}

fn hash_secret(secret: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(secret.as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn same_hash(left: &str, right: &str) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in left.bytes().zip(right.bytes()) {
        diff |= a ^ b;
    }
    diff == 0
}

fn emit_event(app: &AppHandle, payload: Value) {
    let _ = app.emit(CDP_EVENT, payload);
}

async fn run_connection(app: AppHandle, mut stream: TcpStream) {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 1024];
    let hello = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let read = stream.read(&mut chunk).await.map_err(|_| ())?;
            if read == 0 {
                return Err(());
            }
            buffer.extend_from_slice(&chunk[..read]);
            if let Some(position) = buffer.iter().position(|byte| *byte == 0) {
                if position > HELLO_LIMIT {
                    return Err(());
                }
                let frame = buffer[..position].to_vec();
                let rest = buffer[position + 1..].to_vec();
                return Ok((frame, rest));
            }
            if buffer.len() > HELLO_LIMIT {
                return Err(());
            }
        }
    })
    .await;
    let Ok(Ok((frame, rest))) = hello else {
        return;
    };
    let Ok(message) = serde_json::from_slice::<Value>(&frame) else {
        return;
    };
    let Some(secret) = message.get("secret").and_then(Value::as_str) else {
        return;
    };
    let key_hash = hash_secret(secret);
    let pane_id = {
        let state = app.state::<CdpState>();
        let Ok(inner) = state.inner.lock() else {
            return;
        };
        inner
            .grants
            .iter()
            .find(|(_, grant)| same_hash(&grant.key_hash, &key_hash))
            .map(|(pane, _)| pane.clone())
    };
    let Some(pane_id) = pane_id else {
        return;
    };
    let (sender, mut receiver) = mpsc::unbounded_channel::<Vec<u8>>();
    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
    let connection_id = {
        let state = app.state::<CdpState>();
        let Ok(mut inner) = state.inner.lock() else {
            return;
        };
        inner.next_connection += 1;
        let id = inner.next_connection;
        inner.connections.insert(
            id,
            CdpConnection {
                pane_id: pane_id.clone(),
                sender,
                _closer: Some(shutdown_tx),
            },
        );
        id
    };
    emit_event(
        &app,
        json!({ "kind": "open", "id": pane_id, "connectionId": connection_id }),
    );
    let (mut reader, mut writer) = tokio::io::split(stream);
    let writer_task = tokio::spawn(async move {
        while let Some(bytes) = receiver.recv().await {
            if writer.write_all(&bytes).await.is_err() {
                break;
            }
        }
        let _ = writer.shutdown().await;
    });
    let mut buffer = rest;
    'outer: loop {
        while let Some(position) = buffer.iter().position(|byte| *byte == 0) {
            let frame: Vec<u8> = buffer.drain(..=position).collect();
            let bytes = &frame[..frame.len().saturating_sub(1)];
            if bytes.len() > FRAME_LIMIT {
                break 'outer;
            }
            let Ok(value) = serde_json::from_slice::<Value>(bytes) else {
                break 'outer;
            };
            emit_event(
                &app,
                json!({
                    "kind": "message",
                    "id": pane_id,
                    "connectionId": connection_id,
                    "message": value,
                }),
            );
        }
        if buffer.len() > FRAME_LIMIT {
            break;
        }
        let mut chunk = [0u8; 8192];
        tokio::select! {
            _ = &mut shutdown_rx => break,
            read = reader.read(&mut chunk) => {
                match read {
                    Ok(0) => break,
                    Ok(count) => buffer.extend_from_slice(&chunk[..count]),
                    Err(_) => break,
                }
            }
        }
    }
    {
        let state = app.state::<CdpState>();
        if let Ok(mut inner) = state.inner.lock() {
            inner.connections.remove(&connection_id);
        };
    }
    emit_event(
        &app,
        json!({ "kind": "close", "id": pane_id, "connectionId": connection_id }),
    );
    writer_task.abort();
}

#[tauri::command]
pub async fn native_browser_cdp_grant(
    app: AppHandle,
    id: String,
    key_hash: String,
) -> Result<u64, String> {
    if id.is_empty() || id.len() > 120 {
        return Err("invalid browser pane id".to_string());
    }
    let normalized = key_hash.to_ascii_lowercase();
    if normalized.len() != 64 || !normalized.chars().all(|character| character.is_ascii_hexdigit())
    {
        return Err("a grant key is a SHA-256 in hex".to_string());
    }
    let has_pane = {
        let browser_state = app.state::<browser::BrowserState>();
        let panes = browser_state
            .panes
            .lock()
            .map_err(|_| "browser state unavailable".to_string())?;
        panes.contains_key(&id)
    };
    if !has_pane {
        return Err("no browser pane with that id".to_string());
    }
    let existing_port = {
        let state = app.state::<CdpState>();
        let inner = state
            .inner
            .lock()
            .map_err(|_| "browser CDP state unavailable".to_string())?;
        if inner.listener.is_some() && inner.port != 0 {
            Some(inner.port)
        } else {
            None
        }
    };
    if existing_port.is_none() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|error| format!("bind browser CDP listener: {error}"))?;
        let port = listener
            .local_addr()
            .map_err(|error| format!("read browser CDP port: {error}"))?
            .port();
        let listener_app = app.clone();
        let task = tokio::spawn(async move {
            loop {
                match listener.accept().await {
                    Ok((stream, _)) => {
                        stream.set_nodelay(true).ok();
                        let connection_app = listener_app.clone();
                        tokio::spawn(async move {
                            run_connection(connection_app, stream).await;
                        });
                    }
                    Err(_) => break,
                }
            }
        });
        let abort = task.abort_handle();
        let state = app.state::<CdpState>();
        let mut inner = state
            .inner
            .lock()
            .map_err(|_| "browser CDP state unavailable".to_string())?;
        if inner.listener.is_none() {
            inner.port = port;
            inner.listener = Some(abort);
        } else {
            abort.abort();
        }
    }
    let mut closing = Vec::new();
    let port = {
        let state = app.state::<CdpState>();
        let mut inner = state
            .inner
            .lock()
            .map_err(|_| "browser CDP state unavailable".to_string())?;
        inner.grants.insert(
            id.clone(),
            CdpGrant {
                key_hash: normalized,
            },
        );
        let removed: Vec<u64> = inner
            .connections
            .iter()
            .filter(|(_, connection)| connection.pane_id == id)
            .map(|(key, _)| *key)
            .collect();
        for key in removed {
            if let Some(connection) = inner.connections.remove(&key) {
                closing.push(connection);
            }
        }
        inner.port as u64
    };
    drop(closing);
    Ok(port)
}

pub(crate) fn release_pane(app: &AppHandle, id: &str) -> Result<(), String> {
    let mut closing = Vec::new();
    let listener = {
        let state = app.state::<CdpState>();
        let mut inner = state
            .inner
            .lock()
            .map_err(|_| "browser CDP state unavailable".to_string())?;
        inner.grants.remove(id);
        let removed: Vec<u64> = inner
            .connections
            .iter()
            .filter(|(_, connection)| connection.pane_id == id)
            .map(|(key, _)| *key)
            .collect();
        for key in removed {
            if let Some(connection) = inner.connections.remove(&key) {
                closing.push(connection);
            }
        }
        if inner.grants.is_empty() {
            inner.port = 0;
            inner.listener.take()
        } else {
            None
        }
    };
    drop(closing);
    if let Some(listener) = listener {
        listener.abort();
    }
    Ok(())
}

#[tauri::command]
pub fn native_browser_cdp_revoke(app: AppHandle, id: String) -> Result<(), String> {
    release_pane(&app, &id)
}

#[tauri::command]
pub fn native_browser_cdp_write(
    app: AppHandle,
    connection_id: u64,
    message: Value,
) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(&message)
        .map_err(|error| format!("serialize browser CDP message: {error}"))?;
    if bytes.len() > FRAME_LIMIT {
        return Err("browser CDP message exceeds 16 MiB".to_string());
    }
    bytes.push(0);
    let state = app.state::<CdpState>();
    let inner = state
        .inner
        .lock()
        .map_err(|_| "browser CDP state unavailable".to_string())?;
    let connection = inner
        .connections
        .get(&connection_id)
        .ok_or_else(|| "browser CDP connection closed".to_string())?;
    connection
        .sender
        .send(bytes)
        .map_err(|_| "browser CDP connection closed".to_string())
}

async fn eval_json(webview: &Webview, script: String) -> CdpResult<Value> {
    let (sender, receiver) = oneshot::channel::<String>();
    let slot = Arc::new(Mutex::new(Some(sender)));
    webview
        .eval_with_callback(script, move |raw| {
            if let Some(tx) = slot.lock().ok().and_then(|mut guard| guard.take()) {
                let _ = tx.send(raw);
            }
        })
        .map_err(|error| failure(-32000, format!("evaluate browser page: {error}")))?;
    let raw = tokio::time::timeout(Duration::from_secs(15), receiver)
        .await
        .map_err(|_| failure(-32000, "browser page evaluation timed out"))?
        .map_err(|_| failure(-32000, "browser page evaluation was cancelled"))?;
    browser::parse_js_result(&raw).ok_or_else(|| failure(-32000, "browser page returned invalid JSON"))
}

async fn eval_ok(webview: &Webview, script: String) -> CdpResult<Value> {
    let parsed = eval_json(webview, script).await?;
    if parsed.get("ok").and_then(Value::as_bool) == Some(true) {
        return Ok(parsed.get("value").cloned().unwrap_or(Value::Null));
    }
    Err(failure(
        -32000,
        parsed
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("browser page script failed"),
    ))
}

async fn eval_async_json(webview: &Webview, script: String) -> CdpResult<Value> {
    #[cfg(target_os = "macos")]
    {
        use block2::RcBlock;
        use objc2::runtime::AnyObject;
        use objc2::MainThreadMarker;
        use objc2_foundation::{NSError, NSString};
        use objc2_web_kit::{WKContentWorld, WKWebView};

        let (sender, receiver) = oneshot::channel::<Result<String, String>>();
        let slot = Arc::new(Mutex::new(Some(sender)));
        let slot_for_block = slot.clone();
        let body = format!("return await ({script});");
        let outcome = webview.with_webview(move |platform| {
            let slot = slot_for_block;
            let send = |value: Result<String, String>| {
                if let Some(tx) = slot.lock().ok().and_then(|mut guard| guard.take()) {
                    let _ = tx.send(value);
                }
            };
            unsafe {
                let pointer = platform.inner() as *mut WKWebView;
                if pointer.is_null() {
                    send(Err("browser webview is unavailable".to_string()));
                    return;
                }
                let Some(marker) = MainThreadMarker::new() else {
                    send(Err("browser evaluation must run on the main thread".to_string()));
                    return;
                };
                let view = &*pointer;
                let slot_callback = slot.clone();
                let block = RcBlock::new(move |result: *mut AnyObject, error: *mut NSError| {
                    let value = if !error.is_null() {
                        Err((*error).localizedDescription().to_string())
                    } else if result.is_null() {
                        Err("browser page returned no value".to_string())
                    } else {
                        match (*result).downcast_ref::<NSString>() {
                            Some(text) => Ok(text.to_string()),
                            None => Err("browser page returned a non-string value".to_string()),
                        }
                    };
                    if let Some(tx) = slot_callback.lock().ok().and_then(|mut guard| guard.take()) {
                        let _ = tx.send(value);
                    }
                });
                let world = WKContentWorld::pageWorld(marker);
                view.callAsyncJavaScript_arguments_inFrame_inContentWorld_completionHandler(
                    &NSString::from_str(&body),
                    None,
                    None,
                    &world,
                    Some(&block),
                );
            }
        });
        outcome.map_err(|error| failure(-32000, format!("evaluate browser page: {error}")))?;
        let raw = tokio::time::timeout(Duration::from_secs(15), receiver)
            .await
            .map_err(|_| failure(-32000, "browser page evaluation timed out"))?
            .map_err(|_| failure(-32000, "browser page evaluation was cancelled"))?
            .map_err(|message| failure(-32000, format!("browser page evaluation failed: {message}")))?;
        browser::parse_js_result(&raw)
            .ok_or_else(|| failure(-32000, "browser page returned invalid JSON"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        eval_json(webview, script).await
    }
}

const RUNTIME_HELPERS: &str = r#"  var store = function (value) {
    if (value === null) return undefined;
    if (typeof value !== "object" && typeof value !== "function") return undefined;
    var objects = window.__peacockCdpObjects || (window.__peacockCdpObjects = new Map());
    var seq = (window.__peacockCdpObjectSeq || 0) + 1;
    window.__peacockCdpObjectSeq = seq;
    var key = String(seq);
    objects.set(key, value);
    return "peacock-obj:" + key;
  };
  var remote = function (value, byValue) {
    if (value === null) return { type: "object", subtype: "null", value: null };
    var type = typeof value;
    if (type === "undefined") return { type: "undefined" };
    if (type === "number" && !Number.isFinite(value)) return { type: "number", unserializableValue: String(value) };
    if (type === "bigint") return { type: "bigint", unserializableValue: String(value) };
    if (type === "string") return { type: "string", value: value };
    if (type === "boolean") return { type: "boolean", value: value };
    if (type === "number") return { type: "number", value: value };
    if (type === "symbol") return { type: "symbol", description: String(value) };
    if (type === "function") {
      var functionId = store(value);
      return { type: "function", className: "Function", description: String(value), ...(functionId ? { objectId: functionId } : {}) };
    }
    if (byValue) {
      var json = null;
      try { json = JSON.parse(JSON.stringify(value)); } catch (error) { json = String(value); }
      return { type: type, value: json };
    }
    var subtype = value instanceof Promise ? "promise" : (value instanceof Error ? "error" : undefined);
    var description = subtype === "promise" ? "Promise" : String(value);
    var className = subtype === "promise" ? "Promise" : (subtype === "error" ? (value.name || "Error") : undefined);
    var objectId = store(value);
    return { type: type, ...(subtype ? { subtype: subtype } : {}), ...(className ? { className: className } : {}), description: description, ...(objectId ? { objectId: objectId } : {}) };
  };
  var errorDetails = function (error) {
    var name = error && error.name ? String(error.name) : "Error";
    var message = error && error.message !== undefined ? String(error.message) : String(error);
    var description = error && error.stack ? String(error.stack) : name + ": " + message;
    var exception = { type: typeof error, ...(error && typeof error === "object" ? { subtype: "error", className: name } : {}), ...(typeof error === "string" ? { value: error } : {}), description: description };
    if (error !== null && (typeof error === "object" || typeof error === "function")) {
      var oid = store(error);
      if (oid) exception.objectId = oid;
    }
    return { exceptionId: 1, text: "Uncaught", lineNumber: 0, columnNumber: 0, exception: exception, stackTrace: { callFrames: [] } };
  };
"#;

const RUNTIME_EVAL: &str = r#"(async function () {
__HELPERS__
  try {
    var value = __AWAIT__(__EXPR__);
    return JSON.stringify({ ok: true, value: remote(value, __BY_VALUE__) });
  } catch (error) {
    var details = errorDetails(error);
    return JSON.stringify({ ok: false, error: details.exception.description, exceptionDetails: details });
  }
})()"#;

const RUNTIME_CALL: &str = r#"(async function () {
__HELPERS__
  var resolve = function (id) {
    if (typeof id !== "string") throw new Error("invalid object id");
    if (id.indexOf("peacock-node:") === 0) {
      var nodes = window.__peacockCdpNodes || (window.__peacockCdpNodes = new Map());
      var nodeId = Number(id.slice("peacock-node:".length));
      if (nodeId === 1) nodes.set(1, document);
      var node = nodes.get(nodeId);
      if (!node) throw new Error("node not found");
      return node;
    }
    if (id.indexOf("peacock-obj:") === 0) {
      var objects = window.__peacockCdpObjects || (window.__peacockCdpObjects = new Map());
      var value = objects.get(id.slice("peacock-obj:".length));
      if (value === undefined) throw new Error("object not found");
      return value;
    }
    throw new Error("object not found");
  };
  try {
    var rawArgs = __ARGS__;
    var args = rawArgs.map(function (arg) {
      if (arg && typeof arg === "object" && typeof arg.objectId === "string") return resolve(arg.objectId);
      if (arg && typeof arg === "object" && "unserializableValue" in arg) {
        var raw = String(arg.unserializableValue);
        if (raw === "NaN") return NaN;
        if (raw === "Infinity") return Infinity;
        if (raw === "-Infinity") return -Infinity;
        if (raw === "-0") return -0;
        return BigInt(raw);
      }
      return arg && typeof arg === "object" && "value" in arg ? arg.value : arg;
    });
    var fn = (__FN__);
    var self = __OBJECT__ ? resolve(__OBJECT__) : undefined;
    var value = __AWAIT__fn.apply(self, args);
    return JSON.stringify({ ok: true, value: remote(value, __BY_VALUE__) });
  } catch (error) {
    var details = errorDetails(error);
    return JSON.stringify({ ok: false, error: details.exception.description, exceptionDetails: details });
  }
})()"#;

const PAGE_SCRIPT: &str = r#"(function () {
  try {
    __BODY__
  } catch (error) {
    return JSON.stringify({ ok: false, error: String(error && error.stack || error) });
  }
})()"#;

fn page_script(body: &str) -> String {
    fill(PAGE_SCRIPT, &[("__BODY__", body)])
}

fn fill(template: &str, replacements: &[(&str, &str)]) -> String {
    let mut output = String::with_capacity(template.len() + 64);
    let mut rest = template;
    'outer: while !rest.is_empty() {
        for (key, value) in replacements {
            if !key.is_empty() && rest.starts_with(key) {
                output.push_str(value);
                rest = &rest[key.len()..];
                continue 'outer;
            }
        }
        let character = rest.chars().next().unwrap();
        output.push(character);
        rest = &rest[character.len_utf8()..];
    }
    output
}

fn runtime_script(
    template: &str,
    await_promise: bool,
    by_value: bool,
    extra: &[(&str, &str)],
) -> String {
    let mut replacements: Vec<(&str, &str)> = vec![
        ("__HELPERS__", RUNTIME_HELPERS),
        ("__AWAIT__", if await_promise { "await " } else { "" }),
        ("__BY_VALUE__", if by_value { "true" } else { "false" }),
    ];
    replacements.extend_from_slice(extra);
    fill(template, &replacements)
}

fn runtime_result(parsed: Value) -> CdpResult<Value> {
    if parsed.get("ok").and_then(Value::as_bool) == Some(true) {
        return Ok(json!({
            "result": parsed.get("value").cloned().unwrap_or(Value::Null)
        }));
    }
    if let Some(details) = parsed.get("exceptionDetails").cloned() {
        let exception = details.get("exception").cloned().unwrap_or_else(|| {
            json!({
                "type": "object",
                "subtype": "error",
                "description": parsed.get("error").cloned().unwrap_or(Value::Null)
            })
        });
        return Ok(json!({
            "result": exception,
            "exceptionDetails": details
        }));
    }
    Err(failure(
        -32000,
        parsed
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("browser page script failed"),
    ))
}

const DOM_PREFIX: &str = r#"var nodes = window.__peacockCdpNodes || (window.__peacockCdpNodes = new Map());
    nodes.set(1, document);
    var seq = window.__peacockCdpNodeSeq || 1;
    function register(node) {
      if (!node) return 0;
      for (var entry of nodes) if (entry[1] === node) return entry[0];
      seq += 1;
      window.__peacockCdpNodeSeq = seq;
      nodes.set(seq, node);
      return seq;
    }
    function lookup(id) {
      var key = Number(id) === 0 ? 1 : Number(id);
      var node = nodes.get(key);
      if (!node) throw new Error("node not found");
      return node;
    }
    function describe(node) {
      var el = node.nodeType === 1 ? node : null;
      var out = {
        nodeId: register(node),
        backendNodeId: register(node),
        nodeType: node.nodeType,
        nodeName: node.nodeName,
        localName: el ? el.localName : "",
        nodeValue: node.nodeValue || "",
        childNodeCount: node.childNodes ? node.childNodes.length : 0
      };
      if (node.nodeType === 9) {
        out.documentURL = location.href;
        out.baseURL = location.href;
        out.xmlVersion = "";
      }
      if (el) {
        out.attributes = Array.from(el.attributes).flatMap(function (attr) { return [attr.name, attr.value]; });
        out.frameId = "main";
      }
      return out;
    }
"#;

fn dom_script(body: &str) -> String {
    page_script(&format!("{DOM_PREFIX}{body}"))
}

fn params_of(params: &Value) -> Value {
    if params.is_object() {
        params.clone()
    } else {
        json!({})
    }
}

fn string_param(params: &Value, key: &str) -> Option<String> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(ToString::to_string)
}

fn bool_param(params: &Value, key: &str) -> bool {
    params
        .get(key)
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn dom_node_id(params: &Value) -> CdpResult<u64> {
    if let Some(node_id) = params.get("nodeId").and_then(Value::as_u64) {
        return Ok(node_id);
    }
    if let Some(node_id) = params.get("backendNodeId").and_then(Value::as_u64) {
        return Ok(node_id);
    }
    if let Some(object_id) = string_param(params, "objectId") {
        if let Some(rest) = object_id.strip_prefix("peacock-node:") {
            return rest
                .parse::<u64>()
                .map_err(|_| failure(-32602, "Invalid node id"));
        }
        return Err(failure(-32602, "Invalid node id"));
    }
    Ok(1)
}

async fn execute_command(
    app: &AppHandle,
    id: &str,
    webview: &Webview,
    info: (String, String, bool),
    method: &str,
    params: &Value,
) -> CdpResult<Value> {
    let (url, title, _loading) = info;
    let values = params_of(params);
    match method {
        "Target.getTargetInfo" => Ok(json!({
            "targetInfo": {
                "targetId": format!("native-{id}"),
                "type": "page",
                "title": title,
                "url": url,
                "attached": true,
                "canAccessOpener": false,
            }
        })),
        "Target.attachToTarget" => {
            let target_id = string_param(&values, "targetId").unwrap_or_default();
            if target_id != format!("native-{id}") {
                return Err(failure(-32602, "No target with given id found"));
            }
            Ok(json!({ "sessionId": format!("native-session-{id}") }))
        }
        "Target.detachFromTarget" | "Target.setAutoAttach" => Ok(json!({})),
        "Runtime.evaluate" => {
            let expression = string_param(&values, "expression")
                .ok_or_else(|| failure(-32602, "Runtime.evaluate requires an expression"))?;
            let by_value = bool_param(&values, "returnByValue");
            let await_promise = bool_param(&values, "awaitPromise");
            let script = runtime_script(
                RUNTIME_EVAL,
                await_promise,
                by_value,
                &[("__EXPR__", &expression)],
            );
            let parsed = eval_async_json(webview, script).await?;
            runtime_result(parsed)
        }
        "Runtime.callFunctionOn" => {
            let declaration = string_param(&values, "functionDeclaration")
                .ok_or_else(|| failure(-32602, "Runtime.callFunctionOn requires a functionDeclaration"))?;
            let args = values.get("arguments").cloned().unwrap_or_else(|| json!([]));
            if !args.is_array() {
                return Err(failure(-32602, "Runtime.callFunctionOn arguments must be an array"));
            }
            let object = string_param(&values, "objectId")
                .map(|value| serde_json::to_string(&value).unwrap_or_else(|_| "null".to_string()))
                .unwrap_or_else(|| "null".to_string());
            let by_value = bool_param(&values, "returnByValue");
            let await_promise = bool_param(&values, "awaitPromise");
            let args_json = args.to_string();
            let script = runtime_script(
                RUNTIME_CALL,
                await_promise,
                by_value,
                &[
                    ("__FN__", &declaration),
                    ("__ARGS__", &args_json),
                    ("__OBJECT__", &object),
                ],
            );
            let parsed = eval_async_json(webview, script).await?;
            runtime_result(parsed)
        }
        "Runtime.enable" | "Runtime.disable" | "Runtime.discardConsoleEntries"
        | "Runtime.runIfWaitingForDebugger" | "Page.enable" | "Page.disable"
        | "Page.setWebLifecycleState" | "Network.enable" | "Network.disable"
        | "Inspector.enable" | "DOM.enable" | "DOM.disable"
        | "Emulation.setFocusEmulationEnabled" | "Page.stopScreencast"
        | "Page.startScreencast" | "Page.screencastFrameAck"
        | "Page.handleJavaScriptDialog" | "Emulation.setDeviceMetricsOverride"
        | "Emulation.setEmulatedMedia" | "Target.activateTarget"
        | "Target.setDiscoverTargets" => Ok(json!({})),
        "Runtime.addBinding" => {
            let name = string_param(&values, "name")
                .ok_or_else(|| failure(-32602, "Runtime.addBinding requires a name"))?;
            let name_json = serde_json::to_string(&name).unwrap_or_default();
            let script = page_script(&fill(
                r#"var name = __NAME__;
    if (typeof name === "string" && name.length > 0) {
      try {
        if (typeof window[name] !== "function") {
          Object.defineProperty(window, name, {
            configurable: true,
            writable: true,
            value: function () {
              var calls = window.__peacockCdpBindingCalls || (window.__peacockCdpBindingCalls = []);
              calls.push({ name: name, payload: arguments[0], seq: (window.__peacockCdpBindingSeq || 0) + 1 });
              window.__peacockCdpBindingSeq = (window.__peacockCdpBindingSeq || 0) + 1;
            }
          });
        }
      } catch (error) {}
    }
    return JSON.stringify({ ok: true, value: {} });"#,
                &[("__NAME__", &name_json)],
            ));
            eval_ok(webview, script).await
        }
        "Runtime.removeBinding" => {
            let name = string_param(&values, "name")
                .ok_or_else(|| failure(-32602, "Runtime.removeBinding requires a name"))?;
            let name_json = serde_json::to_string(&name).unwrap_or_default();
            let script = page_script(&fill(
                r#"var name = __NAME__;
    try { if (typeof name === "string") delete window[name]; } catch (error) {}
    return JSON.stringify({ ok: true, value: {} });"#,
                &[("__NAME__", &name_json)],
            ));
            eval_ok(webview, script).await
        }
        "Network.getResponseBody" => {
            let request_id = string_param(&values, "requestId")
                .ok_or_else(|| failure(-32602, "Network.getResponseBody requires a requestId"))?;
            let key_json = serde_json::to_string(&request_id).unwrap_or_default();
            let script = page_script(&fill(
                r#"var responses = window.__peacockCdpResponses || {};
    var entry = responses[__ID__];
    if (!entry) throw new Error("No resource with given identifier found");
    return JSON.stringify({ ok: true, value: { body: String(entry.body || ""), base64Encoded: !!entry.base64Encoded } });"#,
                &[("__ID__", &key_json)],
            ));
            eval_ok(webview, script).await
        }
        "Page.addScriptToEvaluateOnNewDocument" => {
            let source = string_param(&values, "source")
                .ok_or_else(|| failure(-32602, "Page.addScriptToEvaluateOnNewDocument requires a source"))?;
            let identifier = browser::add_document_script(app, id, &source)
                .ok_or_else(|| failure(-32000, "no browser pane with that id"))?;
            Ok(json!({ "identifier": identifier }))
        }
        "Page.removeScriptToEvaluateOnNewDocument" => {
            let identifier = string_param(&values, "identifier").unwrap_or_default();
            let _ = browser::remove_document_script(app, id, &identifier);
            Ok(json!({}))
        }
        "Page.createIsolatedWorld" => {
            let frame_id = string_param(&values, "frameId").unwrap_or_default();
            if !frame_id.is_empty() && frame_id != "main" {
                return Err(failure(-32602, "No frame with given id"));
            }
            Ok(json!({ "executionContextId": 1 }))
        }
        "Runtime.releaseObject" => {
            let object_id = string_param(&values, "objectId").unwrap_or_default();
            let key_json = serde_json::to_string(&object_id).unwrap_or_default();
            let script = page_script(&fill(
                r#"var key = __KEY__;
    if (key.indexOf("peacock-obj:") === 0) {
      var objects = window.__peacockCdpObjects;
      if (objects) objects.delete(key.slice("peacock-obj:".length));
    } else if (key.indexOf("peacock-node:") === 0) {
      var nodes = window.__peacockCdpNodes;
      if (nodes) nodes.delete(Number(key.slice("peacock-node:".length)));
    }
    return JSON.stringify({ ok: true, value: {} });"#,
                &[("__KEY__", &key_json)],
            ));
            eval_ok(webview, script).await
        }
        "Page.navigate" => {
            let raw = string_param(&values, "url")
                .ok_or_else(|| failure(-32602, "Page.navigate requires a url"))?;
            let target = browser::parse_browsable_url(&raw).map_err(|message| failure(-32000, message))?;
            if !browser::navigation_allowed(app, &target) {
                return Err(failure(-32000, "navigation to this address is blocked"));
            }
            browser::navigate_pane(app, id, webview, target)
                .map_err(|error| failure(-32000, error))?;
            Ok(json!({ "frameId": "main", "loaderId": "native-pane" }))
        }
        "Page.reload" => {
            let ignore_cache = bool_param(&values, "ignoreCache");
            browser::reload_pane(app, id, ignore_cache)
                .map_err(|error| failure(-32000, error))?;
            Ok(json!({}))
        }
        "Page.getFrameTree" => Ok(json!({
            "frameTree": {
                "frame": {
                    "id": "main",
                    "loaderId": "native-pane",
                    "url": url,
                    "domainAndRegistry": "",
                    "mimeType": "text/html",
                    "securityOrigin": url,
                    "title": title,
                }
            }
        })),
        "Page.getNavigationHistory" => {
            let (current, entries) = browser::pane_history(app, id)
                .ok_or_else(|| failure(-32000, "no browser pane with that id"))?;
            let entries: Vec<Value> = if entries.is_empty() {
                vec![json!({ "id": 0, "url": url, "title": title, "transitionType": "typed" })]
            } else {
                entries
                    .into_iter()
                    .map(|(entry_id, entry_url, entry_title)| {
                        json!({
                            "id": entry_id,
                            "url": entry_url,
                            "title": entry_title,
                            "transitionType": "typed"
                        })
                    })
                    .collect()
            };
            Ok(json!({ "currentIndex": current, "entries": entries }))
        }
        "Page.navigateToHistoryEntry" => {
            let entry = values
                .get("entryId")
                .and_then(Value::as_u64)
                .ok_or_else(|| failure(-32602, "Page.navigateToHistoryEntry requires an entryId"))?;
            browser::navigate_history_entry(app, id, webview, entry)
                .map_err(|error| failure(-32000, error))?;
            Ok(json!({}))
        }
        "Page.getLayoutMetrics" => {
            let script = page_script(
                r#"var doc = document.documentElement;
    var width = Math.max(doc ? doc.scrollWidth : 0, window.innerWidth || 0);
    var height = Math.max(doc ? doc.scrollHeight : 0, window.innerHeight || 0);
    return JSON.stringify({
      ok: true,
      value: {
        layoutViewport: { pageX: window.scrollX || 0, pageY: window.scrollY || 0, clientWidth: window.innerWidth || 0, clientHeight: window.innerHeight || 0 },
        visualViewport: { offsetX: 0, offsetY: 0, pageX: window.scrollX || 0, pageY: window.scrollY || 0, clientWidth: window.innerWidth || 0, clientHeight: window.innerHeight || 0, scale: 1, zoom: 1 },
        contentSize: { x: 0, y: 0, width: width, height: height }
      }
    });"#,
            );
            let value = eval_ok(webview, script).await?;
            let mut merged = value;
            if let Some(object) = merged.as_object_mut() {
                let layout = object.get("layoutViewport").cloned().unwrap_or(Value::Null);
                let visual = object.get("visualViewport").cloned().unwrap_or(Value::Null);
                let content = object.get("contentSize").cloned().unwrap_or(Value::Null);
                object.insert("cssLayoutViewport".to_string(), layout);
                object.insert("cssVisualViewport".to_string(), visual);
                object.insert("cssContentSize".to_string(), content);
            }
            Ok(merged)
        }
        "Page.captureScreenshot" => {
            let snapshot = browser::capture_pane_snapshot(app, id).await.map_err(|error| failure(-32000, error))?;
            let data = snapshot
                .and_then(|value| value.strip_prefix("data:image/png;base64,").map(ToString::to_string))
                .ok_or_else(|| failure(-32000, "browser snapshot is unavailable"))?;
            Ok(json!({ "data": data }))
        }
        "DOM.getDocument" => {
            let depth = values.get("depth").and_then(Value::as_i64).unwrap_or(1);
            let depth_text = depth.to_string();
            let script = dom_script(&fill(
                r#"var depth = __DEPTH__;
    function tree(node, remaining) {
      var out = describe(node);
      if (remaining === -1 || remaining > 0) {
        var kids = Array.from(node.childNodes || []);
        if (kids.length > 0) out.children = kids.map(function (child) { return tree(child, remaining === -1 ? -1 : remaining - 1); });
      }
      return out;
    }
    return JSON.stringify({ ok: true, value: { root: tree(document, depth) } });"#,
                &[("__DEPTH__", &depth_text)],
            ));
            eval_ok(webview, script).await
        }
        "DOM.querySelectorAll" => {
            let node_id = dom_node_id(&values)?.max(1);
            let selector = string_param(&values, "selector")
                .ok_or_else(|| failure(-32602, "DOM.querySelectorAll requires a selector"))?;
            let node_text = node_id.to_string();
            let selector_json = serde_json::to_string(&selector).unwrap_or_default();
            let script = dom_script(&fill(
                r#"var root = lookup(__NODE__);
    if (!root.querySelectorAll) root = document;
    var list = Array.from(root.querySelectorAll(__SELECTOR__));
    return JSON.stringify({ ok: true, value: { nodeIds: list.map(register) } });"#,
                &[("__NODE__", &node_text), ("__SELECTOR__", &selector_json)],
            ));
            eval_ok(webview, script).await
        }
        "DOM.describeNode" => {
            let node_id = dom_node_id(&values)?;
            let node_text = node_id.to_string();
            let script = dom_script(&fill(
                r#"return JSON.stringify({ ok: true, value: { node: describe(lookup(__NODE__)) } });"#,
                &[("__NODE__", &node_text)],
            ));
            eval_ok(webview, script).await
        }
        "DOM.resolveNode" => {
            let node_id = dom_node_id(&values)?;
            let node_text = node_id.to_string();
            let script = dom_script(&fill(
                r#"var node = lookup(__NODE__);
    return JSON.stringify({ ok: true, value: { nodeType: node.nodeType, nodeName: node.nodeName } });"#,
                &[("__NODE__", &node_text)],
            ));
            let node = eval_ok(webview, script).await?;
            let node_name = node
                .get("nodeName")
                .and_then(Value::as_str)
                .unwrap_or("Node")
                .to_string();
            let node_type = node.get("nodeType").and_then(Value::as_u64).unwrap_or(1);
            let class_name = match node_type {
                9 => "Document",
                3 => "Text",
                _ => "Element",
            };
            Ok(json!({
                "object": {
                    "type": "object",
                    "subtype": "node",
                    "className": class_name,
                    "description": node_name,
                    "objectId": format!("peacock-node:{node_id}"),
                }
            }))
        }
        "DOM.getBoxModel" | "DOM.getContentQuads" => {
            let node_id = dom_node_id(&values)?;
            let node_text = node_id.to_string();
            let result = if method == "DOM.getContentQuads" {
                "{ quads: [quad] }"
            } else {
                "{ model: model }"
            };
            let script = dom_script(&fill(
                r#"var node = lookup(__NODE__);
    if (node.nodeType === 9) node = document.documentElement;
    var rect = node.getBoundingClientRect();
    var quad = [rect.left, rect.top, rect.right, rect.top, rect.right, rect.bottom, rect.left, rect.bottom];
    var model = { content: quad, padding: quad, border: quad, margin: quad, width: rect.width, height: rect.height };
    return JSON.stringify({ ok: true, value: __RESULT__ });"#,
                &[("__NODE__", &node_text), ("__RESULT__", result)],
            ));
            eval_ok(webview, script).await
        }
        "DOM.scrollIntoViewIfNeeded" => {
            let node_id = dom_node_id(&values)?;
            let node_text = node_id.to_string();
            let script = dom_script(&fill(
                r#"var node = lookup(__NODE__);
    if (node.nodeType === 9) node = document.documentElement;
    if (node && typeof node.scrollIntoView === "function") node.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    return JSON.stringify({ ok: true, value: {} });"#,
                &[("__NODE__", &node_text)],
            ));
            eval_ok(webview, script).await
        }
        "Input.dispatchMouseEvent" => {
            let params_json = values.to_string();
            let script = page_script(&fill(
                r#"var p = __PARAMS__;
    var x = Number(p.x || 0);
    var y = Number(p.y || 0);
    var el = document.elementFromPoint(x, y) || document.documentElement;
    var button = p.button === "right" ? 2 : p.button === "middle" ? 1 : 0;
    var type = p.type === "mousePressed" ? "mousedown" : p.type === "mouseReleased" ? "mouseup" : p.type === "mouseMoved" ? "mousemove" : p.type === "mouseWheel" ? "wheel" : p.type;
    var event;
    if (type === "wheel") {
      event = new WheelEvent("wheel", { clientX: x, clientY: y, deltaX: Number(p.deltaX || 0), deltaY: Number(p.deltaY || 0), bubbles: true, cancelable: true, view: window });
    } else {
      event = new MouseEvent(type, { clientX: x, clientY: y, button: button, buttons: Number(p.buttons || 0), detail: Number(p.clickCount || 1), bubbles: true, cancelable: true, view: window });
    }
    if (type === "mousedown" && el && typeof el.focus === "function") el.focus();
    el.dispatchEvent(event);
    if (type === "mousedown") window.__peacockCdpMouseDown = { target: el, button: button, x: x, y: y };
    if (type === "mouseup") {
      var down = window.__peacockCdpMouseDown;
      if (down && down.button === button) {
        var clickTarget = down.target;
        clickTarget.dispatchEvent(new MouseEvent("click", { clientX: x, clientY: y, button: button, buttons: 0, detail: Number(p.clickCount || 1), bubbles: true, cancelable: true, view: window }));
        if (Number(p.clickCount || 1) === 2) clickTarget.dispatchEvent(new MouseEvent("dblclick", { clientX: x, clientY: y, button: button, buttons: 0, detail: 2, bubbles: true, cancelable: true, view: window }));
        window.__peacockCdpMouseDown = null;
      }
    }
    return JSON.stringify({ ok: true, value: {} });"#,
                &[("__PARAMS__", &params_json)],
            ));
            eval_ok(webview, script).await
        }
        "Input.insertText" => {
            let params_json = values.to_string();
            let script = page_script(&fill(
                r#"var p = __PARAMS__;
    var text = String(p.text || "");
    var el = document.activeElement;
    if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) {
      if (el.disabled || el.readOnly) throw new Error("element is not editable");
      var proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      var descriptor = Object.getOwnPropertyDescriptor(proto, "value");
      var start = typeof el.selectionStart === "number" ? el.selectionStart : el.value.length;
      var end = typeof el.selectionEnd === "number" ? el.selectionEnd : start;
      var next = el.value.slice(0, start) + text + el.value.slice(end);
      if (descriptor && descriptor.set) descriptor.set.call(el, next); else el.value = next;
      el.selectionStart = el.selectionEnd = start + text.length;
      el.dispatchEvent(new Event("input", { bubbles: true, inputType: "insertText", data: text }));
      return JSON.stringify({ ok: true, value: {} });
    }
    if (el && el.isContentEditable) {
      document.execCommand("insertText", false, text);
      return JSON.stringify({ ok: true, value: {} });
    }
    if (!document.execCommand("insertText", false, text)) {
      if (el && typeof el.append === "function") el.append(text);
    }
    return JSON.stringify({ ok: true, value: {} });"#,
                &[("__PARAMS__", &params_json)],
            ));
            eval_ok(webview, script).await
        }
        "Input.dispatchKeyEvent" => {
            let params_json = values.to_string();
            let script = page_script(&fill(
                r#"var p = __PARAMS__;
    var el = document.activeElement || document.body || document.documentElement;
    var type = p.type === "keyUp" ? "keyup" : p.type === "rawKeyDown" ? "rawkeydown" : p.type === "char" ? "keypress" : "keydown";
    if (type === "rawkeydown") type = "keydown";
    var modifiers = Number(p.modifiers || 0);
    var ev = new KeyboardEvent(type, {
      key: String(p.key || ""),
      code: String(p.code || ""),
      keyCode: Number(p.windowsVirtualKeyCode || 0),
      which: Number(p.windowsVirtualKeyCode || 0),
      altKey: (modifiers & 1) !== 0,
      ctrlKey: (modifiers & 2) !== 0,
      metaKey: (modifiers & 4) !== 0,
      shiftKey: (modifiers & 8) !== 0,
      repeat: !!p.autoRepeat,
      bubbles: true,
      cancelable: true,
      view: window
    });
    el.dispatchEvent(ev);
    var text = typeof p.text === "string" ? p.text : "";
    if (text && type === "keydown" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA") && !el.disabled && !el.readOnly) {
        var proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        var descriptor = Object.getOwnPropertyDescriptor(proto, "value");
        var start = typeof el.selectionStart === "number" ? el.selectionStart : el.value.length;
        var end = typeof el.selectionEnd === "number" ? el.selectionEnd : start;
        var next = el.value.slice(0, start) + text + el.value.slice(end);
        if (descriptor && descriptor.set) descriptor.set.call(el, next); else el.value = next;
        el.selectionStart = el.selectionEnd = start + text.length;
        el.dispatchEvent(new Event("input", { bubbles: true, inputType: "insertText", data: text }));
      } else if (el && el.isContentEditable) {
        document.execCommand("insertText", false, text);
      }
    }
    return JSON.stringify({ ok: true, value: {} });"#,
                &[("__PARAMS__", &params_json)],
            ));
            eval_ok(webview, script).await
        }
        _ => Err(unsupported(method)),
    }
}

#[tauri::command]
pub async fn native_browser_cdp_command(
    app: AppHandle,
    id: String,
    method: String,
    params: Option<Value>,
) -> Value {
    let params = params.unwrap_or_else(|| json!({}));
    let result = async {
        if id.is_empty() || id.len() > 120 {
            return Err(failure(-32602, "invalid browser pane id"));
        }
        let granted = {
            let state = app.state::<CdpState>();
            let inner = state
                .inner
                .lock()
                .map_err(|_| failure(-32000, "browser CDP state unavailable"))?;
            inner.grants.contains_key(&id)
        };
        if !granted {
            return Err(failure(-32000, "no active agent grant for this browser pane"));
        }
        let webview = browser::current_webview(&app, &id).map_err(|message| failure(-32000, message))?;
        let info = browser::pane_info(&app, &id).ok_or_else(|| failure(-32000, "no browser pane with that id"))?;
        execute_command(&app, &id, &webview, info, &method, &params).await
    }
    .await;
    match result {
        Ok(value) => json!({ "ok": true, "value": value }),
        Err(error) => json!({ "ok": false, "code": error.code, "message": error.message }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_secrets_as_lowercase_sha256() {
        assert_eq!(
            hash_secret("secret"),
            "2bb80d537b1da3e38bd30361aa855686bde0eacd7162fef6a25fe97bf527a25b"
        );
        assert!(same_hash(&hash_secret("secret"), &hash_secret("secret")));
        assert!(!same_hash(&hash_secret("secret"), &hash_secret("other")));
        assert!(!same_hash("short", "longer"));
    }

    #[test]
    fn runtime_templates_avoid_eval_and_do_not_rescan_inserted_text() {
        let script = runtime_script(
            RUNTIME_EVAL,
            false,
            true,
            &[("__EXPR__", "__BY_VALUE__ + 1")],
        );
        assert!(!script.contains("eval"));
        assert!(script.contains("var value = (__BY_VALUE__ + 1);"));
        assert!(script.contains("remote(value, true)"));
        let awaited = runtime_script(RUNTIME_EVAL, true, false, &[("__EXPR__", "x")]);
        assert!(awaited.contains("var value = await (x);"));
        assert!(awaited.contains("remote(value, false)"));
        let call = runtime_script(
            RUNTIME_CALL,
            true,
            true,
            &[
                ("__FN__", "function (a) { return a; }"),
                ("__ARGS__", "[{\"value\":\"__OBJECT__\"}]"),
                ("__OBJECT__", "null"),
            ],
        );
        assert!(!call.contains("eval"));
        assert!(call.contains("var fn = (function (a) { return a; });"));
        assert!(call.contains("[{\"value\":\"__OBJECT__\"}]"));
    }
}
