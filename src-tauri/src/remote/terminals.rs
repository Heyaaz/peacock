use super::*;
use std::collections::HashSet;
use tokio::sync::mpsc;

const TERMINAL_STREAMS_PER_DEVICE: usize = 2;
const TERMINAL_STREAMS_TOTAL: usize = 8;
const TERMINAL_INPUT_MAX_BODY_BYTES: usize = 64 * 1024;
const TERMINAL_INPUT_CHARS_PER_SECOND: usize = 64 * 1024;
const TERMINAL_INPUT_REQUESTS_PER_SECOND: u64 = 40;
const SCREEN_DEFAULT_LINES: u32 = 200;
const SCREEN_MAX_LINES: u32 = 500;
const STREAM_PAUSE_HIGH: usize = 1024 * 1024;
const STREAM_PAUSE_LOW: usize = 256 * 1024;
const STREAM_BUFFER_LIMIT: usize = 4 * 1024 * 1024;
const STREAM_STALLED: Duration = Duration::from_secs(30);
const MAX_TERMINAL_RECORDS: usize = 512;
const NOT_OPEN_MESSAGE: &str = "Open this terminal on the desktop first";
const GONE_MESSAGE: &str = "This terminal has ended";
const RESIZED_MESSAGE: &str = "The terminal changed size; attach again";
const UNAVAILABLE_MESSAGE: &str = "The other computer did not answer";
const NOT_AVAILABLE_MESSAGE: &str = "This terminal is not available on this device";

#[derive(Clone, Debug, PartialEq)]
pub(super) struct TerminalRecord {
    pub id: String,
    pub machine_id: String,
    pub agent_kind: String,
    pub row: Value,
}

pub(super) enum StreamControl {
    Output(String),
    Exit(Value),
    Close(&'static str),
}

struct Applying {
    seq: u64,
    outcome: watch::Receiver<Option<(u16, Value)>>,
}

struct StreamEntry {
    device_id: String,
    device_name: String,
    session_id: String,
    machine_id: String,
    control: mpsc::UnboundedSender<StreamControl>,
    attached: bool,
    closing: Option<&'static str>,
    last_seq: u64,
    applying: Option<Applying>,
    bytes_in: usize,
    bytes_out: usize,
    pending: usize,
    paused_since: Option<Instant>,
    opened_at: Instant,
}

struct RateWindow {
    started: Instant,
    bytes: usize,
    requests: u64,
}

#[derive(Default)]
pub(super) struct TerminalHub {
    records: Vec<TerminalRecord>,
    streams: HashMap<String, StreamEntry>,
    rates: HashMap<String, RateWindow>,
    reads: HashSet<String>,
}

pub(super) fn device_allowed(identity: bool, device: Option<&DeviceRecord>) -> bool {
    if identity {
        return false;
    }
    matches!(device, Some(device) if device.permission == "control" && device.terminal == Some(true))
}

pub(super) fn record_allowed(
    identity: bool,
    device: Option<&DeviceRecord>,
    record: Option<&TerminalRecord>,
    machines: &[String],
) -> bool {
    if !device_allowed(identity, device) {
        return false;
    }
    let Some(record) = record else {
        return false;
    };
    record.agent_kind == "shell"
        && !record.machine_id.is_empty()
        && machines.iter().any(|machine| machine == &record.machine_id)
}

pub(super) fn is_route_id(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("terminal-") else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 128
        && rest
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
}

fn is_attach_id(value: &str) -> bool {
    let parts: Vec<&str> = value.split('-').collect();
    let lengths = [8usize, 4, 4, 4, 12];
    parts.len() == 5
        && parts.iter().zip(lengths).all(|(part, length)| {
            part.len() == length
                && part
                    .chars()
                    .all(|character| character.is_ascii_digit() || ('a'..='f').contains(&character))
        })
}

fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

pub(super) fn parse_record(value: &Value) -> Option<TerminalRecord> {
    let object = value.as_object()?;
    let id = object.get("id")?.as_str()?;
    if !is_route_id(id) {
        return None;
    }
    let machine_id = object.get("machineId")?.as_str()?;
    if !valid_terminal_machine_id(machine_id) {
        return None;
    }
    let agent_kind = object
        .get("agentKind")
        .and_then(Value::as_str)
        .unwrap_or("shell");
    let row = object.get("row")?;
    if !row.is_object() || row.get("id").and_then(Value::as_str) != Some(id) {
        return None;
    }
    Some(TerminalRecord {
        id: id.to_string(),
        machine_id: machine_id.to_string(),
        agent_kind: agent_kind.to_string(),
        row: row.clone(),
    })
}

pub(super) fn sync_records(shared: &Arc<Shared>, values: &[Value]) {
    let mut records: Vec<TerminalRecord> = Vec::new();
    for value in values.iter().take(MAX_TERMINAL_RECORDS) {
        if let Some(record) = parse_record(value) {
            if !records.iter().any(|existing| existing.id == record.id) {
                records.push(record);
            }
        }
    }
    let changed = {
        let mut hub = lock(&shared.terminals);
        if hub.records == records {
            false
        } else {
            hub.records = records;
            true
        }
    };
    if changed {
        notify_changed(shared, None);
    }
}

pub(super) fn notify_changed(shared: &Arc<Shared>, device_id: Option<String>) {
    if device_id.is_none() {
        revalidate(shared, None);
    }
    let _ = shared.bus.send(BusMessage::Terminals(device_id));
}

fn device_snapshot(shared: &Arc<Shared>, access: &Access) -> Option<DeviceRecord> {
    if access.identity {
        return None;
    }
    lock(&shared.devices).get(&access.id).cloned()
}

fn access_to_record(shared: &Arc<Shared>, access: &Access, session_id: &str) -> Option<TerminalRecord> {
    let device = device_snapshot(shared, access);
    let machines = lock(&shared.settings).terminal_machines.clone();
    let record = lock(&shared.terminals)
        .records
        .iter()
        .find(|record| record.id == session_id)
        .cloned();
    if record_allowed(access.identity, device.as_ref(), record.as_ref(), &machines) {
        record
    } else {
        None
    }
}

pub(super) fn revalidate(shared: &Arc<Shared>, device_id: Option<&str>) {
    let candidates: Vec<(String, String, String)> = lock(&shared.terminals)
        .streams
        .iter()
        .filter(|(_, entry)| device_id.is_none_or(|id| entry.device_id == id))
        .map(|(attach_id, entry)| {
            (
                attach_id.clone(),
                entry.device_id.clone(),
                entry.session_id.clone(),
            )
        })
        .collect();
    if candidates.is_empty() {
        return;
    }
    let machines = lock(&shared.settings).terminal_machines.clone();
    for (attach_id, owner, session_id) in candidates {
        let device = lock(&shared.devices).get(&owner).cloned();
        let record = lock(&shared.terminals)
            .records
            .iter()
            .find(|record| record.id == session_id)
            .cloned();
        if !record_allowed(false, device.as_ref(), record.as_ref(), &machines) {
            request_close(shared, &attach_id, "access-removed");
        }
    }
}

fn request_close(shared: &Arc<Shared>, attach_id: &str, reason: &'static str) {
    let control = {
        let mut hub = lock(&shared.terminals);
        let Some(entry) = hub.streams.get_mut(attach_id) else {
            return;
        };
        if entry.closing.is_some() {
            return;
        }
        entry.closing = Some(reason);
        entry.control.clone()
    };
    let _ = control.send(StreamControl::Close(reason));
}

fn stream_access(entry: &StreamEntry) -> Access {
    Access {
        id: entry.device_id.clone(),
        name: entry.device_name.clone(),
        permission: "control".to_string(),
        identity: false,
    }
}

fn notify_host<H: HostEmit>(shared: &Arc<Shared>, host: &H, attach_id: &str, operation: &'static str) {
    let access = {
        let hub = lock(&shared.terminals);
        match hub.streams.get(attach_id) {
            Some(entry) => stream_access(entry),
            None => Access {
                id: "terminal-relay".to_string(),
                name: "Terminal relay".to_string(),
                permission: "control".to_string(),
                identity: false,
            },
        }
    };
    let shared = Arc::clone(shared);
    let host = host.clone();
    let params = json!({ "attachId": attach_id });
    tokio::spawn(async move {
        let _ = dispatch_host_operation(&host, &shared, &access, operation, params, Value::Null).await;
    });
}

pub(super) fn push_output<H: HostEmit>(
    shared: &Arc<Shared>,
    host: &H,
    attach_id: &str,
    data: String,
) -> Result<(), String> {
    let (control, hard, pause) = {
        let mut hub = lock(&shared.terminals);
        let Some(entry) = hub.streams.get_mut(attach_id) else {
            return Err("Unknown terminal attach".into());
        };
        if entry.closing.is_some() {
            return Err("This terminal attach is closing".into());
        }
        entry.pending += data.len();
        let hard = entry.pending > STREAM_BUFFER_LIMIT;
        let pause = !hard && entry.paused_since.is_none() && entry.pending > STREAM_PAUSE_HIGH;
        if pause {
            entry.paused_since = Some(Instant::now());
        }
        (entry.control.clone(), hard, pause)
    };
    if hard {
        request_close(shared, attach_id, "stalled");
        return Ok(());
    }
    let _ = control.send(StreamControl::Output(data));
    if pause {
        notify_host(shared, host, attach_id, "terminal-pause");
    }
    Ok(())
}

pub(super) fn push_exit(shared: &Arc<Shared>, attach_id: &str, end: Value) -> Result<(), String> {
    let control = {
        let hub = lock(&shared.terminals);
        let Some(entry) = hub.streams.get(attach_id) else {
            return Err("Unknown terminal attach".into());
        };
        entry.control.clone()
    };
    let _ = control.send(StreamControl::Exit(end));
    Ok(())
}

fn written<H: HostEmit>(shared: &Arc<Shared>, host: &H, attach_id: &str, bytes: usize) {
    let resume = {
        let mut hub = lock(&shared.terminals);
        let Some(entry) = hub.streams.get_mut(attach_id) else {
            return;
        };
        entry.bytes_out += bytes;
        entry.pending = entry.pending.saturating_sub(bytes);
        if entry.paused_since.is_some() && entry.pending <= STREAM_PAUSE_LOW {
            entry.paused_since = None;
            true
        } else {
            false
        }
    };
    if resume {
        notify_host(shared, host, attach_id, "terminal-resume");
    }
}

fn finish_stream<H: HostEmit>(shared: &Arc<Shared>, host: &H, attach_id: &str, reason: &str) {
    let entry = lock(&shared.terminals).streams.remove(attach_id);
    let Some(entry) = entry else {
        return;
    };
    eprintln!(
        "remote terminal attach closed: {} ({}) session {} on {}, {}, in {} chars, out {} chars, {}s",
        entry.device_name,
        entry.device_id,
        entry.session_id,
        entry.machine_id,
        reason,
        entry.bytes_in,
        entry.bytes_out,
        entry.opened_at.elapsed().as_secs()
    );
    if entry.attached {
        send_detach(shared, host, &stream_access(&entry), attach_id);
    }
}

fn send_detach<H: HostEmit>(shared: &Arc<Shared>, host: &H, access: &Access, attach_id: &str) {
    let shared = Arc::clone(shared);
    let host = host.clone();
    let access = access.clone();
    let params = json!({ "attachId": attach_id });
    tokio::spawn(async move {
        let _ = dispatch_host_operation(&host, &shared, &access, "terminal-detach", params, Value::Null).await;
    });
}

fn host_code(result: &Value) -> &str {
    if result.get("ok").and_then(Value::as_bool) == Some(true) {
        return "ok";
    }
    result.get("code").and_then(Value::as_str).unwrap_or("failed")
}

async fn send_host_failure(stream: &mut TcpStream, code: &str, fallback: &str, head_only: bool) {
    let _ = match code {
        "not-open" => send_error(stream, 409, "conflict", NOT_OPEN_MESSAGE, head_only).await,
        "gone" => send_error(stream, 410, "gone", GONE_MESSAGE, head_only).await,
        _ => send_error(stream, host::failure_status(fallback), "unavailable", fallback, head_only).await,
    };
}

pub(super) async fn handle<H: HostEmit>(
    mut stream: TcpStream,
    request: &HttpRequest,
    path: &str,
    query: &str,
    shared: Arc<Shared>,
    host: H,
    access: Access,
) {
    let method = request.method.as_str();
    let head_only = method == "HEAD";
    let read_only = method == "GET" || head_only;
    if path == "/api/terminals" {
        if !read_only {
            let _ = send_error(
                &mut stream,
                405,
                "invalid",
                "Method is not supported for this endpoint",
                false,
            )
            .await;
            return;
        }
        handle_list(&mut stream, &shared, &access, head_only).await;
        return;
    }
    let Some(rest) = path.strip_prefix("/api/terminals/") else {
        let _ = send_error(&mut stream, 404, "not-found", "Unknown endpoint", head_only).await;
        return;
    };
    let mut segments = rest.split('/');
    let raw_id = segments.next().unwrap_or("");
    let leaf = segments.next().unwrap_or("");
    let session_id = percent_decode(raw_id, false);
    let leaf_known = matches!(leaf, "screen" | "stream" | "input");
    let session_id = match session_id {
        Some(id) if leaf_known && segments.next().is_none() && is_route_id(&id) => id,
        _ => {
            let _ = send_error(&mut stream, 404, "not-found", "Unknown endpoint", head_only).await;
            return;
        }
    };
    let Some(record) = access_to_record(&shared, &access, &session_id) else {
        let _ = send_error(&mut stream, 403, "forbidden", NOT_AVAILABLE_MESSAGE, head_only).await;
        return;
    };
    let method_fits = if leaf == "input" { method == "POST" } else { method == "GET" };
    if !method_fits {
        let _ = send_error(
            &mut stream,
            405,
            "invalid",
            "Method is not supported for this endpoint",
            head_only,
        )
        .await;
        return;
    }
    match leaf {
        "screen" => handle_screen(&mut stream, &shared, &host, &access, &record, query).await,
        "input" => handle_input(&mut stream, request, &shared, &host, &access, &record).await,
        _ => handle_stream(stream, shared, host, access, record).await,
    }
}

async fn handle_list(stream: &mut TcpStream, shared: &Arc<Shared>, access: &Access, head_only: bool) {
    let device = device_snapshot(shared, access);
    if !device_allowed(access.identity, device.as_ref()) {
        let _ = send_error(
            stream,
            403,
            "forbidden",
            "This device has no terminal access",
            head_only,
        )
        .await;
        return;
    }
    let machines = lock(&shared.settings).terminal_machines.clone();
    let sessions: Vec<Value> = lock(&shared.terminals)
        .records
        .iter()
        .filter(|record| record_allowed(false, device.as_ref(), Some(record), &machines))
        .map(|record| record.row.clone())
        .collect();
    let _ = send_json(stream, 200, Some(&json!({ "sessions": sessions })), head_only).await;
}

fn parse_screen_lines(query: &str) -> Result<u32, String> {
    let message = format!("lines must be 0 to {SCREEN_MAX_LINES}");
    let values = parse_query(query).map_err(|_| message.clone())?;
    let mut lines = SCREEN_DEFAULT_LINES;
    for (key, value) in values {
        let digits = !value.is_empty() && value.len() <= 4 && value.chars().all(|c| c.is_ascii_digit());
        let parsed = if digits { value.parse::<u32>().ok() } else { None };
        match parsed {
            Some(count) if key == "lines" && count <= SCREEN_MAX_LINES => lines = count,
            _ => return Err(message),
        }
    }
    Ok(lines)
}

async fn handle_screen<H: HostEmit>(
    stream: &mut TcpStream,
    shared: &Arc<Shared>,
    host: &H,
    access: &Access,
    record: &TerminalRecord,
    query: &str,
) {
    let lines = match parse_screen_lines(query) {
        Ok(lines) => lines,
        Err(message) => {
            let _ = send_error(stream, 400, "invalid", &message, false).await;
            return;
        }
    };
    if !lock(&shared.terminals).reads.insert(access.id.clone()) {
        let _ = send_error(
            stream,
            429,
            "rate-limited",
            "A screen read is already running",
            false,
        )
        .await;
        return;
    }
    let outcome = dispatch_host_operation(
        host,
        shared,
        access,
        "terminal-read",
        json!({ "sessionId": record.id, "lines": lines }),
        Value::Null,
    )
    .await;
    lock(&shared.terminals).reads.remove(&access.id);
    match outcome {
        Ok(result) if host_code(&result) == "ok" => {
            if access_to_record(shared, access, &record.id).is_none() {
                let _ = send_error(stream, 403, "forbidden", NOT_AVAILABLE_MESSAGE, false).await;
                return;
            }
            let screen = json!({
                "text": result.get("text").and_then(Value::as_str).unwrap_or(""),
                "complete": result.get("complete").and_then(Value::as_bool).unwrap_or(false),
                "at": iso8601(now_ms()),
            });
            let _ = send_json(stream, 200, Some(&json!({ "screen": screen })), false).await;
        }
        Ok(result) => {
            eprintln!(
                "remote terminal read failed ({}): {}",
                access.name,
                host_code(&result)
            );
            send_host_failure(stream, host_code(&result), UNAVAILABLE_MESSAGE, false).await;
        }
        Err(message) => {
            eprintln!("remote terminal read failed ({}): {message}", access.name);
            send_host_failure(stream, "failed", &message, false).await;
        }
    }
}

struct InputBody {
    attach_id: String,
    seq: u64,
    data: String,
}

fn parse_input(body: &Value) -> Option<InputBody> {
    let object = body.as_object()?;
    let attach_id = object.get("attachId")?.as_str()?;
    if !is_attach_id(attach_id) {
        return None;
    }
    let seq = object.get("seq")?.as_f64()?;
    if !seq.is_finite() || seq.fract() != 0.0 || !(1.0..=9007199254740991.0).contains(&seq) {
        return None;
    }
    let data = object.get("data")?.as_str()?;
    let length = utf16_len(data);
    if length == 0 || length > TERMINAL_INPUT_MAX_BODY_BYTES {
        return None;
    }
    Some(InputBody {
        attach_id: attach_id.to_string(),
        seq: seq as u64,
        data: data.to_string(),
    })
}

fn take_budget(rates: &mut HashMap<String, RateWindow>, key: &str, length: usize) -> bool {
    let now = Instant::now();
    let fresh = rates
        .get(key)
        .is_none_or(|window| now.duration_since(window.started) >= Duration::from_secs(1));
    if fresh {
        rates.insert(
            key.to_string(),
            RateWindow {
                started: now,
                bytes: 0,
                requests: 0,
            },
        );
        rates.retain(|other, window| {
            other == key || now.duration_since(window.started) < Duration::from_secs(1)
        });
    }
    let window = rates.get_mut(key).expect("rate window was just inserted");
    if window.requests + 1 > TERMINAL_INPUT_REQUESTS_PER_SECOND
        || window.bytes + length > TERMINAL_INPUT_CHARS_PER_SECOND
    {
        return false;
    }
    window.requests += 1;
    window.bytes += length;
    true
}

enum InputPlan {
    Reply(u16, Value),
    Wait(watch::Receiver<Option<(u16, Value)>>),
    Apply(watch::Sender<Option<(u16, Value)>>),
}

fn error_body(code: &str, message: &str) -> Value {
    json!({ "error": { "code": code, "message": message } })
}

async fn handle_input<H: HostEmit>(
    stream: &mut TcpStream,
    request: &HttpRequest,
    shared: &Arc<Shared>,
    host: &H,
    access: &Access,
    record: &TerminalRecord,
) {
    if request.header("origin").is_none_or(str::is_empty) {
        let _ = send_error(stream, 403, "forbidden", "Unexpected origin", false).await;
        return;
    }
    if request.body.len() > TERMINAL_INPUT_MAX_BODY_BYTES {
        let _ = send_error(stream, 413, "invalid", "Request body is too large", false).await;
        return;
    }
    let body = match parse_json_body(&request.body) {
        Ok(body) => body,
        Err(message) => {
            let _ = send_error(stream, 400, "invalid", &message, false).await;
            return;
        }
    };
    let Some(input) = parse_input(&body) else {
        let _ = send_error(
            stream,
            400,
            "invalid",
            "An input needs attachId, seq and data",
            false,
        )
        .await;
        return;
    };
    let input_length = utf16_len(&input.data);
    let plan = {
        let mut hub = lock(&shared.terminals);
        let TerminalHub { streams, rates, .. } = &mut *hub;
        match streams.get_mut(&input.attach_id) {
            Some(entry)
                if entry.closing.is_none()
                    && entry.attached
                    && entry.device_id == access.id
                    && entry.session_id == record.id =>
            {
                if input.seq <= entry.last_seq {
                    InputPlan::Reply(200, json!({ "applied": false, "seq": entry.last_seq }))
                } else if let Some(applying) = entry.applying.as_ref() {
                    if applying.seq == input.seq {
                        InputPlan::Wait(applying.outcome.clone())
                    } else {
                        InputPlan::Reply(429, error_body("rate-limited", "One input at a time"))
                    }
                } else if input.seq != entry.last_seq + 1 {
                    let control = entry.control.clone();
                    entry.closing = Some("sequence-gap");
                    let _ = control.send(StreamControl::Close("sequence-gap"));
                    InputPlan::Reply(
                        409,
                        error_body("conflict", "Input arrived out of order; attach again"),
                    )
                } else if !take_budget(
                    rates,
                    &format!("{}\n{}", entry.device_id, entry.session_id),
                    input_length,
                ) {
                    InputPlan::Reply(
                        429,
                        error_body("rate-limited", "Typing too fast for this terminal"),
                    )
                } else {
                    let (sender, receiver) = watch::channel(None);
                    entry.applying = Some(Applying {
                        seq: input.seq,
                        outcome: receiver,
                    });
                    InputPlan::Apply(sender)
                }
            }
            _ => InputPlan::Reply(
                409,
                error_body("conflict", "This live view has closed; attach again"),
            ),
        }
    };
    let (status, payload) = match plan {
        InputPlan::Reply(status, payload) => (status, payload),
        InputPlan::Wait(mut receiver) => match receiver.changed().await {
            Ok(()) => receiver.borrow().clone().unwrap_or_else(|| {
                (503, error_body("unavailable", "The operation did not complete"))
            }),
            Err(_) => (503, error_body("unavailable", "The operation did not complete")),
        },
        InputPlan::Apply(sender) => {
            let result = dispatch_host_operation(
                host,
                shared,
                access,
                "terminal-write",
                json!({ "attachId": input.attach_id, "data": input.data }),
                Value::Null,
            )
            .await;
            let code = match &result {
                Ok(value) => host_code(value).to_string(),
                Err(_) => "failed".to_string(),
            };
            let host_down = matches!(&result, Err(message) if host::is_unavailable(message));
            let outcome = match code.as_str() {
                "ok" => {
                    if let Some(entry) = lock(&shared.terminals).streams.get_mut(&input.attach_id) {
                        entry.last_seq = input.seq;
                        entry.bytes_in += input_length;
                    }
                    (200, json!({ "applied": true, "seq": input.seq }))
                }
                "resized" => {
                    request_close(shared, &input.attach_id, "resized");
                    (409, error_body("conflict", RESIZED_MESSAGE))
                }
                "gone" => {
                    request_close(shared, &input.attach_id, "exited");
                    (410, error_body("gone", GONE_MESSAGE))
                }
                _ => {
                    eprintln!(
                        "remote terminal input failed ({}): {}",
                        access.name,
                        result.err().unwrap_or(code)
                    );
                    request_close(shared, &input.attach_id, "input-failed");
                    let status = if host_down { 503 } else { 502 };
                    (status, error_body("unavailable", UNAVAILABLE_MESSAGE))
                }
            };
            if let Some(entry) = lock(&shared.terminals).streams.get_mut(&input.attach_id) {
                entry.applying = None;
            }
            let _ = sender.send(Some(outcome.clone()));
            outcome
        }
    };
    let _ = send_json(stream, status, Some(&payload), false).await;
}

async fn write_frame<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    name: &str,
    payload: &Value,
) -> std::io::Result<()> {
    writer
        .write_all(format!("event: {name}\ndata: {payload}\n\n").as_bytes())
        .await
}

async fn handle_stream<H: HostEmit>(
    mut stream: TcpStream,
    shared: Arc<Shared>,
    host: H,
    access: Access,
    record: TerminalRecord,
) {
    let attach_id = uuid_v4();
    let (control, mut receiver) = mpsc::unbounded_channel::<StreamControl>();
    let mut bus = shared.bus.subscribe();
    let limited = {
        let mut hub = lock(&shared.terminals);
        let mine = hub
            .streams
            .values()
            .filter(|entry| entry.device_id == access.id)
            .count();
        if mine >= TERMINAL_STREAMS_PER_DEVICE || hub.streams.len() >= TERMINAL_STREAMS_TOTAL {
            true
        } else {
            hub.streams.insert(
                attach_id.clone(),
                StreamEntry {
                    device_id: access.id.clone(),
                    device_name: access.name.clone(),
                    session_id: record.id.clone(),
                    machine_id: record.machine_id.clone(),
                    control,
                    attached: false,
                    closing: None,
                    last_seq: 0,
                    applying: None,
                    bytes_in: 0,
                    bytes_out: 0,
                    pending: 0,
                    paused_since: None,
                    opened_at: Instant::now(),
                },
            );
            false
        }
    };
    if limited {
        let _ = send_error(
            &mut stream,
            429,
            "rate-limited",
            "Too many live terminal views are open",
            false,
        )
        .await;
        return;
    }
    let attached = dispatch_host_operation(
        &host,
        &shared,
        &access,
        "terminal-attach",
        json!({ "attachId": attach_id, "sessionId": record.id }),
        Value::Null,
    )
    .await;
    let (cols, rows) = match &attached {
        Ok(result) if host_code(result) == "ok" => (
            result.get("cols").and_then(Value::as_u64).unwrap_or(80),
            result.get("rows").and_then(Value::as_u64).unwrap_or(24),
        ),
        other => {
            lock(&shared.terminals).streams.remove(&attach_id);
            match other {
                Ok(result) => {
                    let code = host_code(result);
                    if code == "failed" {
                        eprintln!("remote terminal attach failed ({}): {code}", access.name);
                    }
                    send_host_failure(&mut stream, code, UNAVAILABLE_MESSAGE, false).await;
                }
                Err(message) => {
                    eprintln!("remote terminal attach failed ({}): {message}", access.name);
                    send_host_failure(&mut stream, "failed", message, false).await;
                }
            }
            return;
        }
    };
    let closing = {
        let mut hub = lock(&shared.terminals);
        match hub.streams.get_mut(&attach_id) {
            Some(entry) => {
                entry.attached = true;
                entry.closing
            }
            None => {
                drop(hub);
                send_detach(&shared, &host, &access, &attach_id);
                Some("access-removed")
            }
        }
    };
    if let Some(reason) = closing {
        finish_stream(&shared, &host, &attach_id, reason);
        let _ = match reason {
            "server-stopped" => {
                send_error(&mut stream, 503, "unavailable", "The host is stopping", false).await
            }
            _ => send_error(&mut stream, 403, "forbidden", NOT_AVAILABLE_MESSAGE, false).await,
        };
        return;
    }
    eprintln!(
        "remote terminal attach opened: {} ({}) session {} on {}",
        access.name, access.id, record.id, record.machine_id
    );
    let (mut reader, mut writer) = stream.into_split();
    let head = format!(
        "HTTP/1.1 200 OK\r\n{}Content-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-store, no-transform\r\nConnection: keep-alive\r\nX-Accel-Buffering: no\r\n\r\n",
        security_headers()
    );
    let hello = json!({ "attachId": attach_id, "cols": cols, "rows": rows });
    let opened = writer.write_all(head.as_bytes()).await.is_ok()
        && write_frame(&mut writer, "hello", &hello).await.is_ok();
    if !opened {
        finish_stream(&shared, &host, &attach_id, "write-failed");
        return;
    }
    let mut heartbeat = tokio::time::interval_at(
        tokio::time::Instant::now() + STREAM_HEARTBEAT,
        STREAM_HEARTBEAT,
    );
    let mut read_buffer = [0u8; 1];
    let mut closed_frame = true;
    let reason: &str;
    loop {
        tokio::select! {
            _ = reader.read(&mut read_buffer) => {
                reason = "client-closed";
                closed_frame = false;
                break;
            }
            message = receiver.recv() => {
                match message {
                    Some(StreamControl::Output(data)) => {
                        let length = data.len();
                        if write_frame(&mut writer, "output", &json!({ "d": data })).await.is_err() {
                            reason = "write-failed";
                            closed_frame = false;
                            break;
                        }
                        written(&shared, &host, &attach_id, length);
                    }
                    Some(StreamControl::Exit(end)) => {
                        let _ = write_frame(&mut writer, "exit", &end).await;
                        reason = if end.get("disconnected").and_then(Value::as_bool) == Some(true) {
                            "disconnected"
                        } else {
                            "exited"
                        };
                        break;
                    }
                    Some(StreamControl::Close(why)) => {
                        reason = why;
                        break;
                    }
                    None => {
                        reason = "server-stopped";
                        break;
                    }
                }
            }
            event = bus.recv() => {
                match event {
                    Ok(BusMessage::Stop) | Err(broadcast::error::RecvError::Closed) => {
                        reason = "server-stopped";
                        break;
                    }
                    _ => {}
                }
            }
            _ = heartbeat.tick() => {
                let stalled = lock(&shared.terminals)
                    .streams
                    .get(&attach_id)
                    .and_then(|entry| entry.paused_since)
                    .is_some_and(|since| since.elapsed() > STREAM_STALLED);
                if stalled {
                    reason = "stalled";
                    break;
                }
                if writer.write_all(b": ping\n\n").await.is_err() {
                    reason = "write-failed";
                    closed_frame = false;
                    break;
                }
            }
        }
    }
    if closed_frame {
        let _ = write_frame(&mut writer, "closed", &json!({ "reason": reason })).await;
    }
    let _ = writer.flush().await;
    finish_stream(&shared, &host, &attach_id, reason);
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::test_support::{exchange, raw_request, read_until, temp_dir, FakeHost};
    use tokio::net::TcpListener;

    fn record_value(id: &str, machine: &str, kind: &str) -> Value {
        json!({
            "id": id,
            "machineId": machine,
            "agentKind": kind,
            "row": { "id": id, "title": format!("title {id}") },
        })
    }

    struct Fixture {
        shared: Arc<Shared>,
        access: Access,
        directory: PathBuf,
    }

    fn fixture(name: &str) -> Fixture {
        let directory = temp_dir(name);
        let shared = Shared::open(&directory).unwrap();
        let (device, _token) = lock(&shared.devices)
            .add("Phone", "control", Some("100.64.0.9"))
            .unwrap();
        lock(&shared.devices).set_terminal(&device.id, true).unwrap();
        lock(&shared.settings).terminal_machines = vec!["machine-1".to_string()];
        terminals::sync_records(
            &shared,
            &[
                record_value("terminal-one", "machine-1", "shell"),
                record_value("terminal-two", "machine-2", "shell"),
                record_value("terminal-agent", "machine-1", "claude"),
            ],
        );
        let access = Access {
            id: device.id,
            name: device.name,
            permission: "control".to_string(),
            identity: false,
        };
        Fixture {
            shared,
            access,
            directory,
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.directory);
        }
    }

    async fn serve(shared: &Arc<Shared>, host: &FakeHost, access: &Access) -> SocketAddr {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let shared = Arc::clone(shared);
        let host = host.clone();
        let access = access.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let shared = Arc::clone(&shared);
                let host = host.clone();
                let access = access.clone();
                tokio::spawn(async move {
                    let request = read_request(&mut socket).await.unwrap();
                    let (path, query) = split_target(&request.target);
                    terminals::handle(socket, &request, path, query, shared, host, access).await;
                });
            }
        });
        address
    }

    fn attach_ok(operation: &str, _params: &Value) -> Result<Value, String> {
        match operation {
            "terminal-attach" => Ok(json!({ "ok": true, "cols": 100, "rows": 30 })),
            _ => Ok(json!({ "ok": true })),
        }
    }

    async fn open_stream(
        address: SocketAddr,
        session: &str,
    ) -> (TcpStream, String, String) {
        let mut client = TcpStream::connect(address).await.unwrap();
        let raw = raw_request("GET", &format!("/api/terminals/{session}/stream"), "");
        client.write_all(raw.as_bytes()).await.unwrap();
        let mut buffer = String::new();
        read_until(&mut client, &mut buffer, "event: hello\ndata: ").await;
        read_until(&mut client, &mut buffer, "}\n\n").await;
        let start = buffer.find("\"attachId\":\"").unwrap() + 12;
        let attach_id = buffer[start..start + 36].to_string();
        (client, buffer, attach_id)
    }

    #[test]
    fn terminal_access_needs_a_paired_control_device_an_allowed_machine_and_a_shell() {
        let device = |permission: &str, terminal: Option<bool>| DeviceRecord {
            id: "dev".to_string(),
            name: "Phone".to_string(),
            permission: permission.to_string(),
            created_at: String::new(),
            last_seen_at: None,
            client_address: None,
            token_hash: String::new(),
            terminal,
        };
        let record = TerminalRecord {
            id: "terminal-a".into(),
            machine_id: "m1".into(),
            agent_kind: "shell".into(),
            row: json!({}),
        };
        let machines = vec!["m1".to_string()];
        let allowed = device("control", Some(true));
        assert!(record_allowed(false, Some(&allowed), Some(&record), &machines));
        assert!(!record_allowed(true, Some(&allowed), Some(&record), &machines));
        assert!(!record_allowed(false, None, Some(&record), &machines));
        assert!(!record_allowed(false, Some(&device("view", Some(true))), Some(&record), &machines));
        assert!(!record_allowed(false, Some(&device("control", None)), Some(&record), &machines));
        assert!(!record_allowed(false, Some(&allowed), None, &machines));
        assert!(!record_allowed(false, Some(&allowed), Some(&record), &[]));
        let agent = TerminalRecord {
            agent_kind: "claude".into(),
            ..record.clone()
        };
        assert!(!record_allowed(false, Some(&allowed), Some(&agent), &machines));
        let local = TerminalRecord {
            machine_id: String::new(),
            ..record
        };
        assert!(!record_allowed(false, Some(&allowed), Some(&local), &["".to_string()]));
    }

    #[test]
    fn route_and_attach_ids_are_strictly_shaped() {
        assert!(is_route_id("terminal-abc-123"));
        assert!(!is_route_id("terminal-"));
        assert!(!is_route_id("session-1"));
        assert!(!is_route_id("terminal-a/b"));
        assert!(is_attach_id("0b1c2d3e-0000-4000-8000-0123456789ab"));
        assert!(!is_attach_id("0B1C2D3E-0000-4000-8000-0123456789ab"));
        assert!(!is_attach_id("not-a-uuid"));
    }

    #[test]
    fn screen_lines_are_bounded() {
        assert_eq!(parse_screen_lines(""), Ok(200));
        assert_eq!(parse_screen_lines("lines=0"), Ok(0));
        assert_eq!(parse_screen_lines("lines=500"), Ok(500));
        assert!(parse_screen_lines("lines=501").is_err());
        assert!(parse_screen_lines("lines=-1").is_err());
        assert!(parse_screen_lines("lines=12345").is_err());
        assert!(parse_screen_lines("rows=10").is_err());
    }

    #[test]
    fn the_input_budget_limits_requests_and_characters_per_second() {
        let mut rates = HashMap::new();
        for _ in 0..TERMINAL_INPUT_REQUESTS_PER_SECOND {
            assert!(take_budget(&mut rates, "k", 1));
        }
        assert!(!take_budget(&mut rates, "k", 1));
        let mut rates = HashMap::new();
        assert!(take_budget(&mut rates, "k", TERMINAL_INPUT_CHARS_PER_SECOND));
        assert!(!take_budget(&mut rates, "k", 1));
        assert!(take_budget(&mut rates, "other", 1));
    }

    #[tokio::test]
    async fn the_list_is_limited_to_devices_with_terminal_access_and_allowed_shell_machines() {
        let fixture = fixture("list");
        let host = FakeHost::new(&fixture.shared, attach_ok);
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let (status, body) = exchange(address, raw_request("GET", "/api/terminals", "")).await;
        assert_eq!(status, 200);
        let sessions = body["sessions"].as_array().unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["id"], json!("terminal-one"));

        lock(&fixture.shared.devices)
            .set_terminal(&fixture.access.id, false)
            .unwrap();
        let (status, body) = exchange(address, raw_request("GET", "/api/terminals", "")).await;
        assert_eq!(status, 403);
        assert_eq!(body["error"]["message"], json!("This device has no terminal access"));

        let (status, _) = exchange(address, raw_request("POST", "/api/terminals", "{}")).await;
        assert_eq!(status, 405);
    }

    #[tokio::test]
    async fn an_owner_identity_never_gets_terminal_access() {
        let fixture = fixture("identity");
        let host = FakeHost::new(&fixture.shared, attach_ok);
        let mut access = fixture.access.clone();
        access.identity = true;
        let address = serve(&fixture.shared, &host, &access).await;
        let (status, _) = exchange(address, raw_request("GET", "/api/terminals", "")).await;
        assert_eq!(status, 403);
        let (status, _) = exchange(address, raw_request("GET", "/api/terminals/terminal-one/screen", "")).await;
        assert_eq!(status, 403);
        assert_eq!(host.count_of("terminal-read"), 0);
    }

    #[tokio::test]
    async fn terminals_outside_the_allowed_machines_are_forbidden_and_unknown_routes_are_not_found() {
        let fixture = fixture("forbidden");
        let host = FakeHost::new(&fixture.shared, attach_ok);
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        for session in ["terminal-two", "terminal-agent", "terminal-missing"] {
            let (status, _) = exchange(
                address,
                raw_request("GET", &format!("/api/terminals/{session}/screen"), ""),
            )
            .await;
            assert_eq!(status, 403, "{session}");
        }
        let (status, _) = exchange(address, raw_request("GET", "/api/terminals/not-a-terminal/screen", "")).await;
        assert_eq!(status, 404);
        let (status, _) = exchange(address, raw_request("GET", "/api/terminals/terminal-one/other", "")).await;
        assert_eq!(status, 404);
        let (status, _) = exchange(address, raw_request("POST", "/api/terminals/terminal-one/screen", "{}")).await;
        assert_eq!(status, 405);
        assert!(host.calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn the_screen_is_read_through_the_host_and_failures_map_to_status_codes() {
        let fixture = fixture("screen");
        let mode = Arc::new(StdMutex::new("ok".to_string()));
        let handler_mode = Arc::clone(&mode);
        let host = FakeHost::new(&fixture.shared, move |operation, params| {
            assert_eq!(operation, "terminal-read");
            assert_eq!(params["params"]["sessionId"], json!("terminal-one"));
            match handler_mode.lock().unwrap().as_str() {
                "ok" => Ok(json!({ "ok": true, "text": "hello", "complete": true })),
                "not-open" => Ok(json!({ "ok": false, "code": "not-open" })),
                "gone" => Ok(json!({ "ok": false, "code": "gone" })),
                "failed" => Ok(json!({ "ok": false, "code": "failed" })),
                _ => Err("The host did not answer".to_string()),
            }
        });
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let target = "/api/terminals/terminal-one/screen?lines=50";
        let (status, body) = exchange(address, raw_request("GET", target, "")).await;
        assert_eq!(status, 200);
        assert_eq!(body["screen"]["text"], json!("hello"));
        assert_eq!(body["screen"]["complete"], json!(true));
        assert_eq!(host.calls.lock().unwrap()[0].1["params"]["lines"], json!(50));
        for (name, expected) in [("not-open", 409), ("gone", 410), ("failed", 502), ("down", 502)] {
            *mode.lock().unwrap() = name.to_string();
            let (status, _) = exchange(address, raw_request("GET", target, "")).await;
            assert_eq!(status, expected, "{name}");
        }
        let (status, body) = exchange(
            address,
            raw_request("GET", "/api/terminals/terminal-one/screen?lines=9999", ""),
        )
        .await;
        assert_eq!(status, 400);
        assert_eq!(body["error"]["message"], json!("lines must be 0 to 500"));
    }

    #[tokio::test]
    async fn a_live_view_streams_output_and_exit_then_detaches_from_the_host() {
        let fixture = fixture("stream");
        let host = FakeHost::new(&fixture.shared, attach_ok);
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let (mut client, mut buffer, attach_id) = open_stream(address, "terminal-one").await;
        assert!(buffer.contains("\"cols\":100"));
        assert!(buffer.contains("\"rows\":30"));
        assert!(buffer.starts_with("HTTP/1.1 200 OK"));
        assert!(buffer.contains("text/event-stream"));

        terminals::push_output(&fixture.shared, &host, &attach_id, "hi\r\n".to_string()).unwrap();
        read_until(&mut client, &mut buffer, "event: output\ndata: {\"d\":\"hi\\r\\n\"}\n\n").await;

        terminals::push_exit(&fixture.shared, &attach_id, json!({ "exitCode": 3 })).unwrap();
        read_until(&mut client, &mut buffer, "event: exit\ndata: {\"exitCode\":3}").await;
        read_until(&mut client, &mut buffer, "event: closed\ndata: {\"reason\":\"exited\"}").await;

        let detached = host.wait_for_call("terminal-detach").await;
        assert_eq!(detached["attachId"], json!(attach_id));
        assert!(lock(&fixture.shared.terminals).streams.is_empty());
        assert!(terminals::push_output(&fixture.shared, &host, &attach_id, "late".into()).is_err());
    }

    #[tokio::test]
    async fn a_disconnecting_client_detaches_and_frees_its_slot() {
        let fixture = fixture("disconnect");
        let host = FakeHost::new(&fixture.shared, attach_ok);
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let (client, _buffer, _attach_id) = open_stream(address, "terminal-one").await;
        assert_eq!(lock(&fixture.shared.terminals).streams.len(), 1);
        drop(client);
        host.wait_for_call("terminal-detach").await;
        assert!(lock(&fixture.shared.terminals).streams.is_empty());
    }

    #[tokio::test]
    async fn live_views_are_limited_per_device() {
        let fixture = fixture("limit");
        let host = FakeHost::new(&fixture.shared, attach_ok);
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let first = open_stream(address, "terminal-one").await;
        let second = open_stream(address, "terminal-one").await;
        let (status, body) = exchange(address, raw_request("GET", "/api/terminals/terminal-one/stream", "")).await;
        assert_eq!(status, 429);
        assert_eq!(body["error"]["code"], json!("rate-limited"));
        drop(first);
        drop(second);
    }

    #[tokio::test]
    async fn attach_failures_map_to_status_codes_without_leaving_a_stream() {
        let fixture = fixture("attach-failure");
        let mode = Arc::new(StdMutex::new("not-open".to_string()));
        let handler_mode = Arc::clone(&mode);
        let host = FakeHost::new(&fixture.shared, move |_operation, _params| {
            Ok(json!({ "ok": false, "code": handler_mode.lock().unwrap().clone() }))
        });
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        for (code, expected) in [("not-open", 409), ("gone", 410), ("failed", 502)] {
            *mode.lock().unwrap() = code.to_string();
            let (status, _) = exchange(address, raw_request("GET", "/api/terminals/terminal-one/stream", "")).await;
            assert_eq!(status, expected, "{code}");
            assert!(lock(&fixture.shared.terminals).streams.is_empty());
        }
    }

    #[tokio::test]
    async fn input_is_applied_in_order_and_deduplicated() {
        let fixture = fixture("input");
        let host = FakeHost::new(&fixture.shared, attach_ok);
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let (client, _buffer, attach_id) = open_stream(address, "terminal-one").await;
        let send = |seq: u64, data: &str| {
            raw_request(
                "POST",
                "/api/terminals/terminal-one/input",
                &json!({ "attachId": attach_id, "seq": seq, "data": data }).to_string(),
            )
        };
        let (status, body) = exchange(address, send(1, "ls\r")).await;
        assert_eq!((status, body), (200, json!({ "applied": true, "seq": 1 })));
        let (status, body) = exchange(address, send(1, "ls\r")).await;
        assert_eq!((status, body), (200, json!({ "applied": false, "seq": 1 })));
        let writes: Vec<Value> = host
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, _)| name == "terminal-write")
            .map(|(_, call)| call["params"].clone())
            .collect();
        assert_eq!(writes.len(), 1);
        assert_eq!(writes[0]["data"], json!("ls\r"));
        let (status, body) = exchange(address, send(3, "gap")).await;
        assert_eq!(status, 409);
        assert_eq!(body["error"]["message"], json!("Input arrived out of order; attach again"));
        let (status, _) = exchange(address, send(2, "after-close")).await;
        assert_eq!(status, 409);
        drop(client);
    }

    #[tokio::test]
    async fn input_is_rejected_without_a_matching_live_view_or_a_browser_origin() {
        let fixture = fixture("input-reject");
        let host = FakeHost::new(&fixture.shared, attach_ok);
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let unknown = json!({ "attachId": uuid_v4(), "seq": 1, "data": "x" }).to_string();
        let (status, _) = exchange(address, raw_request("POST", "/api/terminals/terminal-one/input", &unknown)).await;
        assert_eq!(status, 409);
        let (status, body) = exchange(
            address,
            raw_request("POST", "/api/terminals/terminal-one/input", "{\"seq\":1}"),
        )
        .await;
        assert_eq!(status, 400);
        assert_eq!(body["error"]["message"], json!("An input needs attachId, seq and data"));
        let without_origin = "POST /api/terminals/terminal-one/input HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".to_string();
        let (status, _) = exchange(address, without_origin).await;
        assert_eq!(status, 403);
        assert_eq!(host.count_of("terminal-write"), 0);
    }

    #[tokio::test]
    async fn input_failures_from_the_host_close_the_live_view() {
        let fixture = fixture("input-failure");
        let mode = Arc::new(StdMutex::new("resized".to_string()));
        let handler_mode = Arc::clone(&mode);
        let host = FakeHost::new(&fixture.shared, move |operation, _params| {
            if operation == "terminal-attach" {
                return Ok(json!({ "ok": true, "cols": 80, "rows": 24 }));
            }
            if operation == "terminal-write" {
                return Ok(json!({ "ok": false, "code": handler_mode.lock().unwrap().clone() }));
            }
            Ok(json!({ "ok": true }))
        });
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        for (code, expected, reason) in [("resized", 409, "resized"), ("gone", 410, "exited"), ("failed", 502, "input-failed")] {
            *mode.lock().unwrap() = code.to_string();
            let (mut client, mut buffer, attach_id) = open_stream(address, "terminal-one").await;
            let body = json!({ "attachId": attach_id, "seq": 1, "data": "x" }).to_string();
            let (status, _) = exchange(address, raw_request("POST", "/api/terminals/terminal-one/input", &body)).await;
            assert_eq!(status, expected, "{code}");
            read_until(&mut client, &mut buffer, &format!("\"reason\":\"{reason}\"")).await;
        }
    }

    #[tokio::test]
    async fn removing_access_closes_the_live_view() {
        let fixture = fixture("revalidate");
        let host = FakeHost::new(&fixture.shared, attach_ok);
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let (mut client, mut buffer, _attach_id) = open_stream(address, "terminal-one").await;
        lock(&fixture.shared.settings).terminal_machines.clear();
        terminals::notify_changed(&fixture.shared, None);
        read_until(&mut client, &mut buffer, "event: closed\ndata: {\"reason\":\"access-removed\"}").await;
        host.wait_for_call("terminal-detach").await;
    }

    #[tokio::test]
    async fn a_terminal_that_disappears_from_the_snapshot_closes_its_live_view() {
        let fixture = fixture("snapshot");
        let host = FakeHost::new(&fixture.shared, attach_ok);
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let (mut client, mut buffer, _attach_id) = open_stream(address, "terminal-one").await;
        terminals::sync_records(&fixture.shared, &[record_value("terminal-two", "machine-1", "shell")]);
        read_until(&mut client, &mut buffer, "\"reason\":\"access-removed\"").await;
    }

    #[tokio::test]
    async fn a_stopping_server_closes_live_views() {
        let fixture = fixture("stop");
        let host = FakeHost::new(&fixture.shared, attach_ok);
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let (mut client, mut buffer, _attach_id) = open_stream(address, "terminal-one").await;
        let _ = fixture.shared.bus.send(BusMessage::Stop);
        read_until(&mut client, &mut buffer, "\"reason\":\"server-stopped\"").await;
    }

    #[tokio::test]
    async fn a_slow_reader_pauses_the_source_and_resumes_after_draining() {
        let fixture = fixture("backpressure");
        let host = FakeHost::new(&fixture.shared, attach_ok);
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let (mut client, mut buffer, attach_id) = open_stream(address, "terminal-one").await;
        let chunk = "x".repeat(STREAM_PAUSE_HIGH / 2 + 1);
        terminals::push_output(&fixture.shared, &host, &attach_id, chunk.clone()).unwrap();
        terminals::push_output(&fixture.shared, &host, &attach_id, chunk).unwrap();
        host.wait_for_call("terminal-pause").await;
        let mut sink = vec![0u8; 64 * 1024];
        while host.count_of("terminal-resume") == 0 {
            tokio::time::timeout(Duration::from_secs(10), client.read(&mut sink))
                .await
                .expect("the stream stopped before the source resumed")
                .unwrap();
        }
        buffer.clear();
        assert_eq!(host.count_of("terminal-pause"), 1);
    }

    #[tokio::test]
    async fn the_snapshot_ignores_malformed_records_and_only_notifies_on_change() {
        let fixture = fixture("sync");
        let mut events = fixture.shared.bus.subscribe();
        let same = [
            record_value("terminal-one", "machine-1", "shell"),
            record_value("terminal-two", "machine-2", "shell"),
            record_value("terminal-agent", "machine-1", "claude"),
        ];
        terminals::sync_records(&fixture.shared, &same);
        assert!(events.try_recv().is_err());
        let mut mismatched = record_value("terminal-x", "machine-1", "shell");
        mismatched["row"]["id"] = json!("other");
        terminals::sync_records(
            &fixture.shared,
            &[
                mismatched,
                json!({ "id": "session-1", "machineId": "machine-1", "row": { "id": "session-1" } }),
                json!({ "id": "terminal-y", "machineId": "bad machine", "row": { "id": "terminal-y" } }),
                record_value("terminal-z", "machine-1", "shell"),
            ],
        );
        assert!(matches!(events.recv().await, Ok(BusMessage::Terminals(None))));
        assert_eq!(lock(&fixture.shared.terminals).records.len(), 1);
    }
}
