use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) const MAX_TOOL_TEXT: usize = 12_000;
const NOTICE_MAX_CHARS: usize = 4_000;
const TRANSCRIPT_MAX_BYTES: u64 = 64 * 1024 * 1024;
const DEFAULT_INITIAL_BYTES: u64 = 16 * 1024 * 1024;
const MAX_STORED_FOLLOWERS: usize = 32;
const MAX_CACHED_OMP_SESSIONS: usize = 6;
const PAGE_REQUEST_LIMIT: usize = 20;
const SOFT_ITEM_LIMIT: usize = 1_000;
const REQUEST_PREVIEW_LIMIT: usize = 240;

const TODO_REMINDER_TAG: &str = "[Peacock todo 알림]";
const TODO_REMINDER_BODY: &str = "todo 목록이 한동안 갱신되지 않았습니다. 끝낸 항목은 완료로, 지금 하는 항목은 진행 중으로 표시해 todo를 다시 보내 주세요. 다음 도구 호출과 같은 스텝에서 해도 됩니다.";
const TODO_REMINDER_TITLE: &str = "todo 알림";

fn bounded(text: &str, max: usize) -> String {
    let mut chars = text.chars();
    let prefix: String = chars.by_ref().take(max).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

fn cap_notice(text: &str) -> String {
    bounded(text, NOTICE_MAX_CHARS)
}

fn take_chars(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

fn as_object(value: Option<&Value>) -> Option<&Map<String, Value>> {
    value.and_then(Value::as_object)
}

fn first_str<'a>(values: &[Option<&'a Value>]) -> Option<&'a str> {
    values.iter().find_map(|value| value.and_then(Value::as_str))
}

fn label(value: Option<&Value>) -> Option<&str> {
    let text = value.and_then(Value::as_str)?.trim();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn result_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(items)) => {
            let mut out = String::new();
            for item in items {
                if let Some(text) = item.as_object().and_then(|map| map.get("text")).and_then(Value::as_str) {
                    out.push_str(text);
                }
            }
            out
        }
        _ => String::new(),
    }
}

fn todo_reminder_body(text: &str) -> Option<&'static str> {
    let trimmed = text.trim();
    let expected = format!("{TODO_REMINDER_TAG} {TODO_REMINDER_BODY}");
    if trimmed == expected {
        Some(TODO_REMINDER_BODY)
    } else {
        None
    }
}

fn parse_iso_epoch_secs(text: &str) -> Option<i64> {
    let s = text.trim();
    if s.len() < 19 {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes[4] != b'-' || bytes[7] != b'-' || (bytes[10] != b'T' && bytes[10] != b' ') || bytes[13] != b':' || bytes[16] != b':' {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: i64 = s[5..7].parse().ok()?;
    let day: i64 = s[8..10].parse().ok()?;
    let hour: i64 = s[11..13].parse().ok()?;
    let minute: i64 = s[14..16].parse().ok()?;
    let second: i64 = s[17..19].parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let mut rest = &s[19..];
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits = after_dot.bytes().take_while(u8::is_ascii_digit).count();
        rest = &after_dot[digits..];
    }
    let tz_offset: i64 = if rest.is_empty() || rest == "Z" || rest == "z" {
        0
    } else if rest.len() >= 6 && (rest.starts_with('+') || rest.starts_with('-')) {
        let sign = if rest.starts_with('+') { 1 } else { -1 };
        let tz_h: i64 = rest[1..3].parse().ok()?;
        let tz_m: i64 = if rest.as_bytes()[3] == b':' {
            rest[4..6].parse().ok()?
        } else {
            rest[3..5].parse().ok()?
        };
        sign * (tz_h * 3600 + tz_m * 60)
    } else {
        return None;
    };
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * m + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some(days * 86400 + hour * 3600 + minute * 60 + second - tz_offset)
}

fn epoch_secs_from_timestamp(timestamp: Option<&Value>) -> i64 {
    if let Some(value) = timestamp {
        if let Some(text) = value.as_str() {
            if let Some(secs) = parse_iso_epoch_secs(text) {
                return secs;
            }
        } else if let Some(ms) = value.as_f64() {
            if ms.is_finite() {
                return (ms / 1000.0).floor() as i64;
            }
        }
    }
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(unix)]
fn clock_label(timestamp: Option<&Value>) -> String {
    let secs = epoch_secs_from_timestamp(timestamp) as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    let converted = unsafe { libc::localtime_r(&secs, &mut tm) };
    if converted.is_null() {
        return "00:00".to_string();
    }
    format!("{:02}:{:02}", tm.tm_hour, tm.tm_min)
}

#[cfg(not(unix))]
fn clock_label(timestamp: Option<&Value>) -> String {
    let secs = epoch_secs_from_timestamp(timestamp).rem_euclid(86_400);
    format!("{:02}:{:02}", secs / 3600, (secs % 3600) / 60)
}

fn strip_terminal_controls(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        let code = ch as u32;
        if code != 0x1b {
            if code == 0x09 || code == 0x0a || (code >= 0x20 && code != 0x7f) {
                out.push(ch);
            }
            i += 1;
            continue;
        }
        let kind = chars.get(i + 1).copied();
        if matches!(kind, Some(']' | 'P' | 'X' | '^' | '_')) {
            i += 2;
            while i < chars.len() && chars[i] as u32 != 0x07 && chars[i] as u32 != 0x1b {
                i += 1;
            }
            if i < chars.len() && chars[i] as u32 == 0x07 {
                i += 1;
            } else if chars.get(i + 1) == Some(&'\\') {
                i += 2;
            }
        } else if kind == Some('[') {
            i += 2;
            while i < chars.len() {
                let c = chars[i] as u32;
                if (0x40..=0x7e).contains(&c) {
                    break;
                }
                i += 1;
            }
            i += 1;
        } else {
            i += 2;
        }
    }
    out
}

fn valid_paste_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn unwrap_pastes(text: &str) -> String {
    const PREFIX: &str = "<pasted_content id=\"";
    let mut out = String::with_capacity(text.len());
    let mut pos = 0;
    let mut changed = false;
    while let Some(rel) = text[pos..].find(PREFIX) {
        let start = pos + rel;
        let id_start = start + PREFIX.len();
        let Some(quote_rel) = text[id_start..].find('"') else {
            break;
        };
        let id_end = id_start + quote_rel;
        let id = &text[id_start..id_end];
        let after_quote = &text[id_end + 1..];
        let body_offset = if after_quote.starts_with(">\r\n") {
            Some(3)
        } else if after_quote.starts_with(">\n") {
            Some(2)
        } else {
            None
        };
        if valid_paste_id(id) {
            if let Some(off) = body_offset {
                let body_start = id_end + 1 + off;
                let close_lf = format!("\n</pasted_content id=\"{id}\">");
                let close_crlf = format!("\r\n</pasted_content id=\"{id}\">");
                let found_crlf = text[body_start..].find(&close_crlf);
                let found_lf = text[body_start..].find(&close_lf);
                let matched = match (found_crlf, found_lf) {
                    (Some(a), Some(b)) if a <= b => Some((a, close_crlf.len())),
                    (Some(a), None) => Some((a, close_crlf.len())),
                    (_, Some(b)) => Some((b, close_lf.len())),
                    (None, None) => None,
                };
                if let Some((body_len, close_len)) = matched {
                    out.push_str(&text[pos..start]);
                    out.push_str(&text[body_start..body_start + body_len]);
                    pos = body_start + body_len + close_len;
                    changed = true;
                    continue;
                }
            }
        }
        out.push_str(&text[pos..id_start]);
        pos = id_start;
    }
    if !changed {
        return text.to_string();
    }
    out.push_str(&text[pos..]);
    out.trim_matches('\n').to_string()
}

fn tagged_streams(content: &str, tag: &str) -> Option<Vec<String>> {
    let open_stdout = format!("<{tag}-stdout>");
    let open_stderr = format!("<{tag}-stderr>");
    let close_stdout = format!("</{tag}-stdout>");
    let close_stderr = format!("</{tag}-stderr>");
    let mut streams = Vec::new();
    let mut at = 0usize;
    loop {
        while let Some(ch) = content[at..].chars().next() {
            if ch.is_whitespace() {
                at += ch.len_utf8();
            } else {
                break;
            }
        }
        if at == content.len() {
            break;
        }
        let (open, close) = if content[at..].starts_with(&open_stdout) {
            (&open_stdout, &close_stdout)
        } else if content[at..].starts_with(&open_stderr) {
            (&open_stderr, &close_stderr)
        } else {
            return None;
        };
        let start = at + open.len();
        let mut search = start;
        let mut found_end = None;
        let mut next_pos = 0;
        while let Some(rel) = content[search..].find(close.as_str()) {
            let end = search + rel;
            let mut next = end + close.len();
            while let Some(ch) = content[next..].chars().next() {
                if ch.is_whitespace() {
                    next += ch.len_utf8();
                } else {
                    break;
                }
            }
            if next == content.len()
                || content[next..].starts_with(&open_stdout)
                || content[next..].starts_with(&open_stderr)
            {
                found_end = Some(end);
                next_pos = next;
                break;
            }
            search = end + close.len();
        }
        let end = found_end?;
        streams.push(strip_terminal_controls(&content[start..end]));
        at = next_pos;
    }
    if streams.is_empty() {
        None
    } else {
        Some(streams)
    }
}

fn streams_text(streams: &[String]) -> String {
    let joined = streams
        .iter()
        .map(|text| text.trim())
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    cap_notice(&joined)
}

fn extract_tag_inner<'a>(text: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let start = text.find(open)? + open.len();
    let end = text[start..].find(close)? + start;
    Some(&text[start..end])
}

fn slash_command_echo(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if !trimmed.starts_with("<command-") {
        return None;
    }
    let raw_name = extract_tag_inner(trimmed, "<command-name>", "</command-name>")?.trim();
    if !raw_name.starts_with('/') || raw_name.len() < 2 {
        return None;
    }
    let valid = raw_name[1..]
        .chars()
        .all(|c| c.is_alphanumeric() || matches!(c, '_' | ':' | '.' | '-'));
    if !valid {
        return None;
    }
    let args = extract_tag_inner(trimmed, "<command-args>", "</command-args>")
        .map(str::trim)
        .filter(|value| !value.is_empty());
    Some(match args {
        Some(args) => format!("{raw_name} {args}"),
        None => raw_name.to_string(),
    })
}

fn is_claude_clear_command(content: &str) -> bool {
    let mut rest = content.trim();
    let Some(after_open) = rest.strip_prefix("<command-name>") else {
        return false;
    };
    let Some(end) = after_open.find("</command-name>") else {
        return false;
    };
    if after_open[..end].trim() != "/clear" {
        return false;
    }
    rest = after_open[end + "</command-name>".len()..].trim_start();
    if let Some(after_msg) = rest.strip_prefix("<command-message>clear</command-message>") {
        rest = after_msg.trim_start();
    }
    if let Some(after_args) = rest.strip_prefix("<command-args>") {
        let Some(end_args) = after_args.find("</command-args>") else {
            return false;
        };
        if !after_args[..end_args].trim().is_empty() {
            return false;
        }
        rest = after_args[end_args + "</command-args>".len()..].trim_start();
    }
    rest.is_empty()
}

fn tool_summary(name: &str, input: &Map<String, Value>) -> String {
    if name == "task" {
        let titles: Vec<&str> = match input.get("tasks").and_then(Value::as_array) {
            Some(items) => items
                .iter()
                .filter_map(|item| {
                    let obj = item.as_object()?;
                    label(obj.get("task_summary")).or_else(|| label(obj.get("description")))
                })
                .collect(),
            None => label(input.get("task_summary"))
                .or_else(|| label(input.get("description")))
                .into_iter()
                .collect(),
        };
        if !titles.is_empty() {
            return take_chars(&titles.join(" · "), 120);
        }
    }
    let said = if input.get("code").and_then(Value::as_str).is_some() {
        label(input.get("summary"))
    } else if input.get("command").and_then(Value::as_str).is_some()
        || input.get("prompt").and_then(Value::as_str).is_some()
    {
        label(input.get("description"))
    } else {
        None
    };
    if let Some(text) = said {
        return take_chars(text, 120);
    }
    for key in [
        "command",
        "file_path",
        "notebook_path",
        "path",
        "pattern",
        "description",
        "url",
    ] {
        if let Some(text) = input.get(key).and_then(Value::as_str) {
            return take_chars(text, 120);
        }
    }
    name.to_string()
}

fn call_id_part(call_id: &str) -> String {
    call_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn card_tool_name(name: &str) -> &str {
    match name {
        "Bash" => "bash",
        "Read" => "read",
        "Write" => "write",
        "Edit" | "MultiEdit" => "edit",
        other => other,
    }
}

struct TranscriptRows {
    session_id: String,
    list: Vec<Value>,
    index: HashMap<String, usize>,
}

impl TranscriptRows {
    fn new(session_id: String) -> Self {
        Self {
            session_id,
            list: Vec::new(),
            index: HashMap::new(),
        }
    }

    fn id(&self, part: &str) -> String {
        format!("{}:{part}", self.session_id)
    }

    fn id2(&self, part1: &str, part2: &str) -> String {
        format!("{}:{part1}:{part2}", self.session_id)
    }

    fn has(&self, id: &str) -> bool {
        self.index.contains_key(id)
    }

    fn put(&mut self, item: Value) {
        let Some(id) = item.get("id").and_then(Value::as_str).map(str::to_string) else {
            return;
        };
        if let Some(&at) = self.index.get(&id) {
            self.list[at] = item;
        } else {
            let at = self.list.len();
            self.index.insert(id, at);
            self.list.push(item);
        }
    }

    fn update<F: FnOnce(&mut Map<String, Value>)>(&mut self, id: &str, f: F) {
        if let Some(&at) = self.index.get(id) {
            if let Some(obj) = self.list[at].as_object_mut() {
                f(obj);
            }
        }
    }

    fn remove(&mut self, id: &str) {
        if !self.index.contains_key(id) {
            return;
        }
        self.list
            .retain(|item| item.get("id").and_then(Value::as_str) != Some(id));
        self.index.clear();
        for (at, item) in self.list.iter().enumerate() {
            if let Some(item_id) = item.get("id").and_then(Value::as_str) {
                self.index.insert(item_id.to_string(), at);
            }
        }
    }

    fn clear(&mut self) {
        self.list.clear();
        self.index.clear();
    }

    fn items(&self) -> Vec<Value> {
        self.list.clone()
    }
}

fn message_row(session_id: &str, id: String, role: &str, content: String, timestamp: Option<&Value>) -> Value {
    json!({
        "id": id,
        "kind": "message",
        "sessionId": session_id,
        "role": role,
        "content": content,
        "createdAt": clock_label(timestamp),
        "streaming": false,
    })
}

fn thought_row(session_id: &str, id: String, content: String, timestamp: Option<&Value>) -> Value {
    json!({
        "id": id,
        "kind": "thought",
        "sessionId": session_id,
        "content": content,
        "createdAt": clock_label(timestamp),
        "streaming": false,
    })
}

fn notice_row(
    session_id: &str,
    id: String,
    title: &str,
    content: String,
    tone: &str,
    timestamp: Option<&Value>,
) -> Value {
    json!({
        "id": id,
        "kind": "notice",
        "sessionId": session_id,
        "title": title,
        "content": content,
        "tone": tone,
        "createdAt": clock_label(timestamp),
    })
}

fn system_row(
    session_id: &str,
    id: String,
    title: &str,
    content: String,
    source_type: &str,
    timestamp: Option<&Value>,
) -> Value {
    json!({
        "id": id,
        "kind": "system",
        "sessionId": session_id,
        "title": title,
        "content": content,
        "sourceType": source_type,
        "createdAt": clock_label(timestamp),
    })
}

fn tool_row(
    session_id: &str,
    id: String,
    name: &str,
    input: &Map<String, Value>,
    description: String,
    timestamp: Option<&Value>,
) -> Value {
    let target = first_str(&[
        input.get("file_path"),
        input.get("notebook_path"),
        input.get("path"),
    ]);
    let command = serde_json::to_string_pretty(&Value::Object(input.clone()))
        .ok()
        .map(|text| bounded(&text, MAX_TOOL_TEXT));
    let mut row = Map::new();
    row.insert("id".into(), Value::String(id));
    row.insert("kind".into(), Value::String("tool".into()));
    row.insert("sessionId".into(), Value::String(session_id.to_string()));
    row.insert("name".into(), Value::String(card_tool_name(name).to_string()));
    row.insert("description".into(), Value::String(description));
    if let Some(cmd) = command {
        if !cmd.is_empty() {
            row.insert("command".into(), Value::String(cmd));
        }
    }
    row.insert("status".into(), Value::String("running".into()));
    row.insert("createdAt".into(), Value::String(clock_label(timestamp)));
    if let Some(path) = target {
        row.insert("targetPath".into(), Value::String(path.to_string()));
    }
    Value::Object(row)
}

fn is_claude_command_entry(text: &str) -> bool {
    text.starts_with("<command-")
        || text.starts_with("<local-command")
        || text.starts_with("<task-")
        || text.starts_with("<bash-")
}

fn is_interrupted_text(trimmed: &str) -> bool {
    trimmed == "[Request interrupted by user]"
        || trimmed == "[Request interrupted by user for tool use]"
}

fn is_rejected_text(text: &str) -> bool {
    const PREFIX: &str = "The user doesn't want to proceed with this tool use";
    if !text.starts_with(PREFIX) {
        return false;
    }
    match text[PREFIX.len()..].chars().next() {
        None => true,
        Some(ch) => !ch.is_alphanumeric() && ch != '_',
    }
}

fn extract_bash_input(content: &str) -> Option<&str> {
    let trimmed = content.trim();
    trimmed
        .strip_prefix("<bash-input>")?
        .strip_suffix("</bash-input>")
}

struct LastPrompt {
    id: String,
    parent: Option<String>,
    answered: bool,
}

pub(crate) struct ClaudeTranscriptParser {
    rows: TranscriptRows,
    pending: HashMap<String, String>,
    last_prompt: Option<LastPrompt>,
    compacted_tokens: f64,
    cwd: Option<String>,
}

impl ClaudeTranscriptParser {
    pub(crate) fn new(session_id: String) -> Self {
        Self {
            rows: TranscriptRows::new(session_id),
            pending: HashMap::new(),
            last_prompt: None,
            compacted_tokens: 0.0,
            cwd: None,
        }
    }

    pub(crate) fn cwd(&self) -> Option<&str> {
        self.cwd.as_deref()
    }

    #[cfg(test)]
    pub(crate) fn write(&mut self, text: &str) {
        for line in text.split('\n') {
            self.feed_line(line);
        }
    }

    pub(crate) fn feed_line(&mut self, line: &str) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        if let Some(kind) = crate::agent_core::top_level_json_type(trimmed) {
            if !matches!(kind, "user" | "assistant" | "system" | "attachment") {
                return;
            }
            if kind == "attachment" && !trimmed.contains("\"queued_command\"") {
                return;
            }
        }
        let Ok(Value::Object(entry)) = serde_json::from_str::<Value>(trimmed) else {
            return;
        };
        if entry.get("isSidechain").and_then(Value::as_bool) != Some(true) {
            if let Some(cwd) = entry.get("cwd").and_then(Value::as_str).filter(|cwd| !cwd.is_empty()) {
                self.cwd = Some(cwd.to_string());
            }
        }
        self.fold(&entry);
    }

    pub(crate) fn items(&self) -> Vec<Value> {
        self.rows.items()
    }

    fn settle_pending(&mut self, status: &str) {
        let ids: Vec<String> = self.pending.values().cloned().collect();
        for id in ids {
            self.rows.update(&id, |tool| {
                tool.insert("status".into(), Value::String(status.to_string()));
            });
        }
        self.pending.clear();
    }

    fn push_prompt(&mut self, entry: &Map<String, Value>, text: String, queued: bool) {
        if !queued {
            self.settle_pending("cancelled");
        }
        let parent = entry.get("parentUuid").and_then(Value::as_str).map(str::to_string);
        if let (Some(last), Some(parent_str)) = (&self.last_prompt, &parent) {
            if !last.answered && last.parent.as_deref() == Some(parent_str.as_str()) {
                let remove_id = last.id.clone();
                self.rows.remove(&remove_id);
            }
        }
        let uuid = entry.get("uuid").and_then(Value::as_str).unwrap_or("");
        let id = self.rows.id(uuid);
        let row = message_row(&self.rows.session_id, id.clone(), "user", text, entry.get("timestamp"));
        self.rows.put(row);
        self.last_prompt = Some(LastPrompt {
            id,
            parent,
            answered: false,
        });
    }

    fn resolve_tool(&mut self, block: &Map<String, Value>) {
        let Some(call_id) = block.get("tool_use_id").and_then(Value::as_str) else {
            return;
        };
        let id = self
            .pending
            .get(call_id)
            .cloned()
            .unwrap_or_else(|| self.rows.id(&call_id_part(call_id)));
        if !self.rows.has(&id) {
            return;
        }
        self.pending.remove(call_id);
        let text = result_text(block.get("content"));
        let status = if block.get("is_error").and_then(Value::as_bool) == Some(true) {
            if is_rejected_text(&text) {
                "denied"
            } else {
                "failed"
            }
        } else {
            "completed"
        };
        self.rows.update(&id, |tool| {
            tool.insert("status".into(), Value::String(status.to_string()));
            if !text.is_empty() {
                tool.insert("output".into(), Value::String(bounded(&text, MAX_TOOL_TEXT)));
            }
        });
    }

    fn fold(&mut self, entry: &Map<String, Value>) {
        if entry.get("isSidechain").and_then(Value::as_bool) == Some(true)
            || entry.get("isMeta").and_then(Value::as_bool) == Some(true)
        {
            return;
        }
        let Some(uuid) = entry.get("uuid").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            return;
        };
        let entry_type = entry.get("type").and_then(Value::as_str).unwrap_or("");
        let message = as_object(entry.get("message"));
        let content = message.and_then(|m| m.get("content"));
        let ts = entry.get("timestamp");

        if entry_type == "user"
            && entry.get("isCompactSummary").and_then(Value::as_bool) != Some(true)
            && message.and_then(|m| m.get("role")).and_then(Value::as_str) == Some("user")
            && content.and_then(Value::as_str).is_some_and(is_claude_clear_command)
        {
            self.rows.clear();
            self.pending.clear();
            self.last_prompt = None;
            return;
        }

        if entry_type == "system" {
            let subtype = entry.get("subtype").and_then(Value::as_str).unwrap_or("");
            if subtype == "compact_boundary" {
                let tokens = as_object(entry.get("compactMetadata"))
                    .and_then(|m| m.get("preTokens"))
                    .and_then(Value::as_f64)
                    .filter(|value| value.is_finite())
                    .unwrap_or(0.0);
                self.compacted_tokens = tokens;
                return;
            }
            let text = if subtype == "local_command" {
                entry
                    .get("content")
                    .and_then(Value::as_str)
                    .and_then(|raw| tagged_streams(raw, "local-command"))
                    .map(|streams| streams_text(&streams))
                    .unwrap_or_default()
            } else if subtype == "informational" {
                entry
                    .get("content")
                    .and_then(Value::as_str)
                    .map(|raw| cap_notice(strip_terminal_controls(raw).trim()))
                    .unwrap_or_default()
            } else {
                String::new()
            };
            if !text.is_empty() {
                let row = system_row(
                    &self.rows.session_id,
                    self.rows.id(uuid),
                    "Claude Code",
                    text,
                    subtype,
                    ts,
                );
                self.rows.put(row);
            }
            return;
        }

        if entry.get("isCompactSummary").and_then(Value::as_bool) == Some(true) {
            let summary = match content {
                Some(Value::String(text)) => text.clone(),
                Some(Value::Array(items)) => items
                    .iter()
                    .map(|item| {
                        let Some(obj) = item.as_object() else {
                            return String::new();
                        };
                        if obj.get("type").and_then(Value::as_str) == Some("text") {
                            obj.get("text").and_then(Value::as_str).unwrap_or("").to_string()
                        } else {
                            String::new()
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n"),
                _ => String::new(),
            };
            let tokens = if self.compacted_tokens.fract() == 0.0 && self.compacted_tokens >= 0.0 {
                json!(self.compacted_tokens as u64)
            } else {
                json!(self.compacted_tokens)
            };
            let row = json!({
                "id": self.rows.id(uuid),
                "kind": "compaction",
                "sessionId": self.rows.session_id,
                "tokensBefore": tokens,
                "summary": summary,
                "createdAt": clock_label(ts),
            });
            self.rows.put(row);
            self.compacted_tokens = 0.0;
            return;
        }

        if entry_type == "attachment" {
            let Some(queued) = as_object(entry.get("attachment")) else {
                return;
            };
            if queued.get("type").and_then(Value::as_str) != Some("queued_command") {
                return;
            }
            if let Some(mode) = queued.get("commandMode") {
                if !mode.is_null() && mode.as_str() != Some("prompt") {
                    return;
                }
            }
            if let Some(origin_kind) = as_object(queued.get("origin")).and_then(|o| o.get("kind")) {
                if !origin_kind.is_null() && origin_kind.as_str() != Some("human") {
                    return;
                }
            }
            let prompt = queued
                .get("prompt")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if !prompt.is_empty() && !is_claude_command_entry(prompt) {
                self.push_prompt(entry, unwrap_pastes(prompt), true);
            }
            return;
        }

        if entry_type == "user" {
            if let Some(text) = content.and_then(Value::as_str) {
                if let Some(command) = slash_command_echo(text) {
                    self.push_prompt(entry, command, false);
                    return;
                }
                let own = !entry.contains_key("origin") && !entry.contains_key("permissionMode");
                if let Some(shell) = extract_bash_input(text) {
                    self.push_prompt(entry, format!("!{shell}"), false);
                    return;
                }
                let printed = tagged_streams(text, "local-command")
                    .or_else(|| if own { tagged_streams(text, "bash") } else { None });
                if let Some(streams) = printed {
                    let notice = streams_text(&streams);
                    if !notice.is_empty() {
                        let row = system_row(
                            &self.rows.session_id,
                            self.rows.id(uuid),
                            "Claude Code",
                            notice,
                            "local-command",
                            ts,
                        );
                        self.rows.put(row);
                    }
                    return;
                }
                if is_claude_command_entry(text.trim_start()) {
                    return;
                }
                if is_interrupted_text(text.trim()) {
                    self.settle_pending("cancelled");
                    let row = notice_row(
                        &self.rows.session_id,
                        self.rows.id(uuid),
                        "작업 취소됨",
                        text.trim().to_string(),
                        "warning",
                        ts,
                    );
                    self.rows.put(row);
                    return;
                }
                self.push_prompt(entry, unwrap_pastes(text), false);
                return;
            }
            if let Some(items) = content.and_then(Value::as_array) {
                let mut said = Vec::new();
                let mut pictures = 0usize;
                let mut interrupted: Option<String> = None;
                for value in items {
                    let Some(block) = value.as_object() else {
                        continue;
                    };
                    match block.get("type").and_then(Value::as_str) {
                        Some("tool_result") => self.resolve_tool(block),
                        Some("image") => pictures += 1,
                        Some("text") => {
                            if let Some(text) = block.get("text").and_then(Value::as_str) {
                                if is_interrupted_text(text.trim()) {
                                    interrupted = Some(text.trim().to_string());
                                } else if !is_claude_command_entry(text.trim()) {
                                    said.push(text);
                                }
                            }
                        }
                        _ => {}
                    }
                }
                if let Some(reason) = interrupted {
                    self.settle_pending("cancelled");
                    let row = notice_row(
                        &self.rows.session_id,
                        self.rows.id(uuid),
                        "작업 취소됨",
                        reason,
                        "warning",
                        ts,
                    );
                    self.rows.put(row);
                }
                let prompt = said.join("\n");
                if !prompt.trim().is_empty() {
                    self.push_prompt(entry, unwrap_pastes(&prompt), false);
                } else if pictures > 0 {
                    let text = if pictures == 1 {
                        "[image]".to_string()
                    } else {
                        format!("[{pictures} images]")
                    };
                    self.push_prompt(entry, text, false);
                }
                return;
            }
        }

        if entry_type == "assistant" {
            if let Some(items) = content.and_then(Value::as_array) {
                if let Some(last) = &mut self.last_prompt {
                    last.answered = true;
                }
                for (index, value) in items.iter().enumerate() {
                    let Some(block) = value.as_object() else {
                        continue;
                    };
                    let idx_str = index.to_string();
                    match block.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            if let Some(text) = block.get("text").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                                let row = message_row(
                                    &self.rows.session_id,
                                    self.rows.id2(uuid, &idx_str),
                                    "assistant",
                                    text.to_string(),
                                    ts,
                                );
                                self.rows.put(row);
                            }
                        }
                        Some("thinking") => {
                            let thinking = block
                                .get("thinking")
                                .and_then(Value::as_str)
                                .or_else(|| block.get("text").and_then(Value::as_str))
                                .unwrap_or("");
                            if !thinking.trim().is_empty() {
                                let row = thought_row(
                                    &self.rows.session_id,
                                    self.rows.id2(uuid, &idx_str),
                                    thinking.to_string(),
                                    ts,
                                );
                                self.rows.put(row);
                            }
                        }
                        Some("tool_use") => {
                            let Some(name) = block.get("name").and_then(Value::as_str) else {
                                continue;
                            };
                            let empty = Map::new();
                            let input = block.get("input").and_then(Value::as_object).unwrap_or(&empty);
                            let call_id = block
                                .get("id")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty());
                            let id = match call_id {
                                Some(cid) => self.rows.id(&call_id_part(cid)),
                                None => self.rows.id2(uuid, &idx_str),
                            };
                            if self.rows.has(&id) {
                                continue;
                            }
                            let row = tool_row(
                                &self.rows.session_id,
                                id.clone(),
                                name,
                                input,
                                tool_summary(name, input),
                                ts,
                            );
                            self.rows.put(row);
                            if let Some(cid) = call_id {
                                self.pending.insert(cid.to_string(), id);
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
    }
}

struct OmpResult {
    id: String,
    text: String,
    error: bool,
    details: Map<String, Value>,
}

fn pi_message(entry: &Map<String, Value>) -> Option<Map<String, Value>> {
    if entry.get("type").and_then(Value::as_str) != Some("message") {
        return None;
    }
    if entry.get("display").and_then(Value::as_bool) == Some(false) {
        return None;
    }
    let message = entry.get("message")?.as_object()?;
    if message.get("display").and_then(Value::as_bool) == Some(false) {
        return None;
    }
    let raw: Vec<Value> = match message.get("content") {
        Some(Value::String(text)) => vec![json!({"type": "text", "text": text})],
        Some(Value::Array(items)) => items.clone(),
        _ => Vec::new(),
    };
    let content: Vec<Value> = raw
        .into_iter()
        .map(|value| {
            let Some(mut block) = value.as_object().cloned() else {
                return Value::Object(Map::new());
            };
            match block.get("type").and_then(Value::as_str) {
                Some("toolCall") => {
                    if let Some(name) = first_str(&[block.get("toolName"), block.get("name")]).map(str::to_string) {
                        block.insert("name".into(), Value::String(name));
                    }
                    if let Some(id) = first_str(&[block.get("toolCallId"), block.get("id"), block.get("callId")]).map(str::to_string) {
                        block.insert("id".into(), Value::String(id));
                    }
                    let args = block
                        .get("toolInput")
                        .or_else(|| block.get("input"))
                        .or_else(|| block.get("arguments"))
                        .cloned();
                    if let Some(args) = args {
                        block.insert("arguments".into(), args);
                    }
                }
                Some("toolResult") => {
                    if let Some(id) = first_str(&[block.get("toolCallId"), block.get("callId"), block.get("id")]).map(str::to_string) {
                        block.insert("toolCallId".into(), Value::String(id));
                    }
                    let out = block
                        .get("output")
                        .or_else(|| block.get("content"))
                        .or_else(|| block.get("result"))
                        .cloned();
                    if let Some(out) = out {
                        block.insert("content".into(), out);
                    }
                }
                _ => {}
            }
            Value::Object(block)
        })
        .collect();
    let mut normalized = message.clone();
    if let Some(id) = first_str(&[message.get("toolCallId"), message.get("callId")]).map(str::to_string) {
        normalized.insert("toolCallId".into(), Value::String(id));
    }
    normalized.insert("content".into(), Value::Array(content));
    Some(normalized)
}

fn pi_results(message: &Map<String, Value>) -> Vec<OmpResult> {
    let mut out = Vec::new();
    let mut push_block = |block: &Map<String, Value>| {
        let Some(id) = block.get("toolCallId").and_then(Value::as_str) else {
            return;
        };
        let details = block
            .get("details")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        out.push(OmpResult {
            id: id.to_string(),
            text: result_text(block.get("content")),
            error: block.get("isError").and_then(Value::as_bool) == Some(true),
            details,
        });
    };
    if message.get("role").and_then(Value::as_str) == Some("toolResult") {
        push_block(message);
    } else if let Some(items) = message.get("content").and_then(Value::as_array) {
        for item in items {
            if let Some(block) = item.as_object() {
                if block.get("type").and_then(Value::as_str) == Some("toolResult") {
                    push_block(block);
                }
            }
        }
    }
    out
}

fn pi_notice(entry: &Map<String, Value>) -> Option<(String, String)> {
    if entry.get("type").and_then(Value::as_str) != Some("custom_message") {
        return None;
    }
    if entry.get("display").and_then(Value::as_bool) == Some(false) {
        return None;
    }
    let content = entry.get("content").and_then(Value::as_str)?;
    let custom_type = entry.get("customType").and_then(Value::as_str);
    let attribution = entry.get("attribution").and_then(Value::as_str);
    if matches!(attribution, None | Some("agent"))
        && matches!(custom_type, Some("irc:incoming" | "irc:autoreply" | "irc:relay"))
    {
        return None;
    }
    let trimmed = content.trim();
    let stripped = trimmed
        .strip_prefix("<system-notice>")
        .map(str::trim_start)
        .unwrap_or(trimmed);
    let stripped = stripped
        .strip_suffix("</system-notice>")
        .map(str::trim_end)
        .unwrap_or(stripped)
        .trim();
    if stripped.is_empty() {
        return None;
    }
    Some((
        stripped.to_string(),
        custom_type.unwrap_or("custom_message").to_string(),
    ))
}

fn skill_name(entry: &Map<String, Value>) -> Option<&str> {
    as_object(entry.get("details"))?
        .get("name")?
        .as_str()
        .map(str::trim)
        .filter(|name| !name.is_empty())
}

fn skill_request(entry: &Map<String, Value>, name: &str) -> Option<String> {
    if entry.get("attribution").and_then(Value::as_str) == Some("agent") {
        return None;
    }
    let details = as_object(entry.get("details"))?;
    let typed = details.get("prompt").and_then(Value::as_str).map(str::trim);
    if let Some(prompt) = typed.filter(|prompt| prompt.starts_with("/skill:")) {
        return Some(prompt.to_string());
    }
    let args = details.get("args").and_then(Value::as_str).map(str::trim).unwrap_or("");
    Some(if args.is_empty() {
        format!("/skill:{name}")
    } else {
        format!("/skill:{name} {args}")
    })
}

fn row_usage(entry: &Map<String, Value>, message: &Map<String, Value>) -> Option<Value> {
    let usage = as_object(message.get("usage")).or_else(|| as_object(entry.get("usage")))?;
    let count = |key: &str| -> f64 {
        usage
            .get(key)
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite())
            .unwrap_or(0.0)
    };
    let fresh = count("input") + count("output") + count("cacheWrite");
    let total = if fresh > 0.0 {
        fresh
    } else {
        count("totalTokens")
    };
    if total <= 0.0 {
        return None;
    }
    let mut result = Map::new();
    if total.fract() == 0.0 && total >= 0.0 {
        result.insert("tokens".into(), json!(total as u64));
    } else {
        result.insert("tokens".into(), json!(total));
    }
    if let Some(cost) = as_object(usage.get("cost"))
        .and_then(|c| c.get("total"))
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value > 0.0)
    {
        result.insert("costUsd".into(), json!(cost));
    }
    Some(Value::Object(result))
}

struct LeafOverride {
    leaf: Option<String>,
    at: usize,
}

pub(crate) struct OmpTranscriptParser {
    rows: TranscriptRows,
    pending: HashMap<String, String>,
    parents: HashMap<String, Option<String>>,
    children: HashMap<Option<String>, usize>,
    row_entry: HashMap<String, String>,
    branched: bool,
    entries: usize,
    file_leaf: Option<Option<String>>,
    last_self_selected: Option<String>,
    leaf_override: Option<LeafOverride>,
    current: Option<String>,
    previous: Option<String>,
}

impl OmpTranscriptParser {
    pub(crate) fn new(session_id: String) -> Self {
        Self {
            rows: TranscriptRows::new(session_id),
            pending: HashMap::new(),
            parents: HashMap::new(),
            children: HashMap::new(),
            row_entry: HashMap::new(),
            branched: false,
            entries: 0,
            file_leaf: None,
            last_self_selected: None,
            leaf_override: None,
            current: None,
            previous: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn write(&mut self, text: &str) {
        for line in text.split('\n') {
            self.feed_line(line);
        }
    }

    #[cfg(test)]
    pub(crate) fn set_leaf(&mut self, leaf: Option<Option<String>>) {
        self.leaf_override = leaf.map(|value| LeafOverride {
            leaf: value,
            at: self.entries,
        });
    }

    pub(crate) fn feed_line(&mut self, line: &str) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        if let Some(kind) = crate::agent_core::top_level_json_type(trimmed) {
            if !matches!(kind, "message" | "compaction" | "custom" | "custom_message") {
                if trimmed.contains("\"id\":\"") {
                    if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(trimmed) {
                        if let Some(id) = obj.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            self.link(id, obj.get("parentId"), obj.get("activeLeafId"));
                        }
                    }
                }
                return;
            }
        }
        let Ok(Value::Object(entry)) = serde_json::from_str::<Value>(trimmed) else {
            return;
        };
        self.fold(&entry);
    }

    pub(crate) fn items(&self) -> Vec<Value> {
        let all = self.rows.items();
        let leaf = self.active_leaf();
        let override_active = self
            .leaf_override
            .as_ref()
            .is_some_and(|ov| ov.at == self.entries);
        if (!self.branched && !override_active) || leaf.is_none() {
            return all;
        }
        let mut path = HashSet::new();
        let mut cursor = leaf.flatten();
        while let Some(id) = cursor {
            if !path.insert(id.clone()) {
                break;
            }
            match self.parents.get(&id) {
                Some(parent) => cursor = parent.clone(),
                None => break,
            }
        }
        all.into_iter()
            .filter(|item| {
                let Some(item_id) = item.get("id").and_then(Value::as_str) else {
                    return true;
                };
                match self.row_entry.get(item_id) {
                    None => true,
                    Some(entry_id) => path.contains(entry_id),
                }
            })
            .collect()
    }

    fn link(&mut self, id: &str, parent_id: Option<&Value>, active_leaf_id: Option<&Value>) {
        self.entries += 1;
        if !self.parents.contains_key(id) {
            let parent = match parent_id {
                Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
                None => self.previous.clone(),
                _ => None,
            };
            self.parents.insert(id.to_string(), parent.clone());
            let siblings = self.children.entry(parent).or_insert(0);
            *siblings += 1;
            if *siblings > 1 {
                self.branched = true;
            }
        }
        self.previous = Some(id.to_string());
        match active_leaf_id {
            Some(Value::String(leaf)) => self.file_leaf = Some(Some(leaf.clone())),
            Some(Value::Null) => self.file_leaf = Some(None),
            _ => {
                self.file_leaf = Some(Some(id.to_string()));
                self.last_self_selected = Some(id.to_string());
            }
        }
    }

    fn active_leaf(&self) -> Option<Option<String>> {
        if let Some(ov) = &self.leaf_override {
            if ov.at == self.entries {
                return Some(ov.leaf.clone());
            }
        }
        if let Some(Some(leaf)) = &self.file_leaf {
            if !self.parents.contains_key(leaf) {
                return self.last_self_selected.clone().map(Some);
            }
        }
        self.file_leaf.clone()
    }

    fn put_row(&mut self, item: Value) {
        let item_id = item.get("id").and_then(Value::as_str).map(str::to_string);
        self.rows.put(item);
        if let (Some(entry_id), Some(id)) = (&self.current, item_id) {
            self.row_entry.entry(id).or_insert_with(|| entry_id.clone());
        }
    }

    fn apply_results(&mut self, message: &Map<String, Value>) {
        for result in pi_results(message) {
            let id = self
                .pending
                .get(&result.id)
                .cloned()
                .unwrap_or_else(|| self.rows.id(&call_id_part(&result.id)));
            if !self.rows.has(&id) {
                continue;
            }
            self.pending.remove(&result.id);
            let status = if result.error { "failed" } else { "completed" };
            let wall = result
                .details
                .get("wallTimeMs")
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite())
                .map(|v| v.round() as i64);
            let diff = result
                .details
                .get("diff")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(|s| bounded(s, MAX_TOOL_TEXT));
            let target = result
                .details
                .get("path")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            self.rows.update(&id, |tool| {
                tool.insert("status".into(), Value::String(status.to_string()));
                if !result.text.is_empty() {
                    tool.insert(
                        "output".into(),
                        Value::String(bounded(&result.text, MAX_TOOL_TEXT)),
                    );
                }
                if let Some(ms) = wall {
                    tool.insert("durationMs".into(), json!(ms));
                }
                if let Some(diff_text) = diff {
                    tool.insert("diff".into(), Value::String(diff_text));
                    if let Some(path) = target {
                        tool.insert("targetPath".into(), Value::String(path));
                    }
                }
            });
        }
    }

    fn cancel_pending(&mut self) {
        let ids: Vec<String> = self.pending.values().cloned().collect();
        for id in ids {
            self.rows.update(&id, |tool| {
                tool.insert("status".into(), Value::String("cancelled".into()));
            });
        }
        self.pending.clear();
    }

    fn fold(&mut self, entry: &Map<String, Value>) {
        if entry.get("type").and_then(Value::as_str) == Some("custom")
            && entry.get("customType").and_then(Value::as_str) == Some("context_clear")
        {
            self.rows.clear();
            self.pending.clear();
            return;
        }
        let Some(entry_id) = entry.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            return;
        };
        self.link(entry_id, entry.get("parentId"), entry.get("activeLeafId"));
        self.current = Some(entry_id.to_string());
        let ts = entry.get("timestamp");

        if let Some((text, source)) = pi_notice(entry) {
            let skill = if source == "skill-prompt" { skill_name(entry) } else { None };
            if let Some(request) = skill.and_then(|name| skill_request(entry, name)) {
                self.cancel_pending();
                let row = message_row(
                    &self.rows.session_id,
                    self.rows.id2(entry_id, "request"),
                    "user",
                    request,
                    ts,
                );
                self.put_row(row);
            }
            let mut row = system_row(
                &self.rows.session_id,
                self.rows.id(entry_id),
                "omp",
                text,
                &source,
                ts,
            );
            if let (Some(name), Some(obj)) = (skill, row.as_object_mut()) {
                obj.insert("skillName".into(), Value::String(name.to_string()));
            }
            self.put_row(row);
            return;
        }

        if entry.get("type").and_then(Value::as_str) == Some("compaction") {
            let summary = entry
                .get("summary")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if !summary.is_empty() {
                let tokens = entry
                    .get("tokensBefore")
                    .and_then(Value::as_f64)
                    .filter(|v| v.is_finite())
                    .unwrap_or(0.0);
                let tokens_val = if tokens.fract() == 0.0 && tokens >= 0.0 {
                    json!(tokens as u64)
                } else {
                    json!(tokens)
                };
                self.put_row(json!({
                    "id": self.rows.id(entry_id),
                    "kind": "compaction",
                    "sessionId": self.rows.session_id,
                    "tokensBefore": tokens_val,
                    "summary": summary,
                    "createdAt": clock_label(ts),
                }));
            }
            return;
        }

        let Some(message) = pi_message(entry) else {
            return;
        };
        let role = message.get("role").and_then(Value::as_str).unwrap_or("");

        if role == "bashExecution" {
            if let Some(command) = message.get("command").and_then(Value::as_str) {
                let exit_code = message.get("exitCode").and_then(Value::as_i64);
                let mut input = Map::new();
                input.insert("command".into(), Value::String(command.to_string()));
                let mut tool = tool_row(
                    &self.rows.session_id,
                    self.rows.id(entry_id),
                    "bash",
                    &input,
                    take_chars(command, 120),
                    ts,
                );
                let status = if message.get("cancelled").and_then(Value::as_bool) == Some(true) {
                    "cancelled"
                } else if exit_code.is_some_and(|code| code != 0) {
                    "failed"
                } else {
                    "completed"
                };
                if let Some(obj) = tool.as_object_mut() {
                    obj.insert("status".into(), Value::String(status.to_string()));
                    if let Some(output) = message.get("output").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                        obj.insert("output".into(), Value::String(bounded(output, MAX_TOOL_TEXT)));
                    }
                    let user_shell = if message.get("excludeFromContext").and_then(Value::as_bool) == Some(true) {
                        json!({"excludedFromContext": true})
                    } else {
                        json!({})
                    };
                    obj.insert("userShell".into(), user_shell);
                }
                self.put_row(tool);
            }
            return;
        }

        if role != "assistant" {
            self.apply_results(&message);
        }

        if role == "user" {
            let blocks = message
                .get("content")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let mut texts = Vec::new();
            let mut pictures = 0usize;
            for value in blocks {
                let Some(block) = value.as_object() else {
                    continue;
                };
                match block.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        if let Some(text) = block.get("text").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            texts.push(text);
                        }
                    }
                    Some("image") => pictures += 1,
                    _ => {}
                }
            }
            let prompt = texts.join("\n");
            if pictures == 0 {
                if let Some(reminder) = todo_reminder_body(&prompt) {
                    let row = notice_row(
                        &self.rows.session_id,
                        self.rows.id(entry_id),
                        TODO_REMINDER_TITLE,
                        reminder.to_string(),
                        "neutral",
                        ts,
                    );
                    self.put_row(row);
                    return;
                }
            }
            self.cancel_pending();
            if !prompt.is_empty() {
                let mut row = message_row(
                    &self.rows.session_id,
                    self.rows.id(entry_id),
                    "user",
                    prompt,
                    ts,
                );
                if pictures > 0 {
                    if let Some(obj) = row.as_object_mut() {
                        obj.insert("imageCount".into(), json!(pictures));
                    }
                }
                self.put_row(row);
            } else if pictures > 0 {
                let text = if pictures == 1 {
                    "[image]".to_string()
                } else {
                    format!("[{pictures} images]")
                };
                let row = message_row(
                    &self.rows.session_id,
                    self.rows.id(entry_id),
                    "user",
                    text,
                    ts,
                );
                self.put_row(row);
            }
            return;
        }

        if role == "assistant" {
            if let Some(blocks) = message.get("content").and_then(Value::as_array) {
                let mut usage_row: Option<String> = None;
                for (index, value) in blocks.iter().enumerate() {
                    let Some(block) = value.as_object() else {
                        continue;
                    };
                    let idx_str = index.to_string();
                    match block.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            if let Some(text) = block.get("text").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                                let id = self.rows.id2(entry_id, &idx_str);
                                let row = message_row(
                                    &self.rows.session_id,
                                    id.clone(),
                                    "assistant",
                                    text.to_string(),
                                    ts,
                                );
                                self.put_row(row);
                                if usage_row.is_none() {
                                    usage_row = Some(id);
                                }
                            }
                        }
                        Some("thinking") => {
                            let thinking = [block.get("thinking"), block.get("text"), block.get("summary")]
                                .into_iter()
                                .map(result_text)
                                .find(|text| !text.trim().is_empty())
                                .unwrap_or_default();
                            if !thinking.is_empty() {
                                let id = self.rows.id2(entry_id, &idx_str);
                                let row = thought_row(
                                    &self.rows.session_id,
                                    id.clone(),
                                    thinking,
                                    ts,
                                );
                                self.put_row(row);
                                if usage_row.is_none() {
                                    usage_row = Some(id);
                                }
                            }
                        }
                        Some("toolCall") => {
                            let Some(name) = block.get("name").and_then(Value::as_str) else {
                                continue;
                            };
                            let empty = Map::new();
                            let input = block
                                .get("arguments")
                                .and_then(Value::as_object)
                                .unwrap_or(&empty);
                            let call_id = block
                                .get("id")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty());
                            let id = match call_id {
                                Some(cid) => self.rows.id(&call_id_part(cid)),
                                None => self.rows.id2(entry_id, &idx_str),
                            };
                            if self.rows.has(&id) {
                                continue;
                            }
                            let summary = block
                                .get("intent")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .map(|s| take_chars(s, 120))
                                .unwrap_or_else(|| tool_summary(name, input));
                            let row = tool_row(
                                &self.rows.session_id,
                                id.clone(),
                                name,
                                input,
                                summary,
                                ts,
                            );
                            self.put_row(row);
                            if usage_row.is_none() {
                                usage_row = Some(id.clone());
                            }
                            if let Some(cid) = call_id {
                                self.pending.insert(cid.to_string(), id);
                            }
                        }
                        _ => {}
                    }
                }
                if let (Some(usage), Some(row_id)) = (row_usage(entry, &message), usage_row) {
                    self.rows.update(&row_id, |row| {
                        row.insert("usage".into(), usage);
                    });
                }
                self.apply_results(&message);
                match message.get("stopReason").and_then(Value::as_str) {
                    Some("error") => {
                        if let Some(error_msg) = message.get("errorMessage").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            let row = notice_row(
                                &self.rows.session_id,
                                self.rows.id2(entry_id, "error"),
                                "작업 실패",
                                error_msg.to_string(),
                                "warning",
                                ts,
                            );
                            self.put_row(row);
                        }
                    }
                    Some("aborted") => {
                        self.cancel_pending();
                        let reason = message
                            .get("errorMessage")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let row = notice_row(
                            &self.rows.session_id,
                            self.rows.id2(entry_id, "aborted"),
                            "작업 취소됨",
                            reason,
                            "warning",
                            ts,
                        );
                        self.put_row(row);
                    }
                    _ => {}
                }
            }
        }
    }
}

fn inside(root: &Path, candidate: &Path) -> bool {
    candidate != root && candidate.starts_with(root)
}

fn resolve_jsonl_inside(root: &Path, path: &Path, what: &str, folder: &str) -> Result<PathBuf, String> {
    let root = fs::canonicalize(root).map_err(|error| format!("{folder} unavailable: {error}"))?;
    let resolved = fs::canonicalize(path).map_err(|error| format!("{what} unavailable: {error}"))?;
    if !inside(&root, &resolved) || resolved.extension().and_then(|value| value.to_str()) != Some("jsonl") {
        return Err(format!("{what} is outside the {folder}"));
    }
    let info = fs::metadata(&resolved).map_err(|error| format!("read {what} metadata: {error}"))?;
    if !info.is_file() || info.len() > TRANSCRIPT_MAX_BYTES {
        return Err(format!("{what} is too large to read"));
    }
    Ok(resolved)
}

pub(crate) fn parse_omp_session_file(agent_dir: &Path, path: &Path, session_id: &str) -> Result<Vec<Value>, String> {
    let resolved = resolve_jsonl_inside(agent_dir, path, "omp session file", "omp agent folder")?;
    let file = File::open(&resolved).map_err(|error| format!("read omp session file: {error}"))?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut parser = OmpTranscriptParser::new(session_id.to_string());
    let mut buf = Vec::with_capacity(4096);
    loop {
        buf.clear();
        let read = reader
            .read_until(b'\n', &mut buf)
            .map_err(|error| format!("read omp session file: {error}"))?;
        if read == 0 {
            break;
        }
        let line = String::from_utf8_lossy(&buf);
        parser.feed_line(&line);
    }
    Ok(parser.items())
}

pub(crate) fn parse_claude_transcript_file(projects: &Path, path: &Path, session_id: &str) -> Result<Vec<Value>, String> {
    let resolved = resolve_jsonl_inside(projects, path, "Claude transcript", "Claude projects folder")?;
    let file = File::open(&resolved).map_err(|error| format!("read Claude transcript: {error}"))?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut parser = ClaudeTranscriptParser::new(session_id.to_string());
    let mut buf = Vec::with_capacity(4096);
    loop {
        buf.clear();
        let read = reader
            .read_until(b'\n', &mut buf)
            .map_err(|error| format!("read Claude transcript: {error}"))?;
        if read == 0 {
            break;
        }
        let line = String::from_utf8_lossy(&buf);
        parser.feed_line(&line);
    }
    Ok(parser.items())
}

enum AnyParser {
    Claude(ClaudeTranscriptParser),
    Omp(OmpTranscriptParser),
}

impl AnyParser {
    fn new(format: &str, session_id: String) -> Self {
        if format == "omp" {
            Self::Omp(OmpTranscriptParser::new(session_id))
        } else {
            Self::Claude(ClaudeTranscriptParser::new(session_id))
        }
    }

    fn feed_line(&mut self, line: &str) {
        match self {
            Self::Claude(parser) => parser.feed_line(line),
            Self::Omp(parser) => parser.feed_line(line),
        }
    }

    fn cwd(&self) -> Option<&str> {
        match self {
            Self::Claude(parser) => parser.cwd(),
            Self::Omp(_) => None,
        }
    }

    fn items(&self) -> Vec<Value> {
        match self {
            Self::Claude(parser) => parser.items(),
            Self::Omp(parser) => parser.items(),
        }
    }
}

struct StoredFollower {
    location_key: String,
    identity: Option<String>,
    offset: u64,
    torn: bool,
    parser: AnyParser,
    touched: u64,
}

#[derive(Default)]
struct FollowerRegistry {
    followers: HashMap<String, StoredFollower>,
    clock: u64,
}

impl FollowerRegistry {
    fn touch(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }

    fn prune(&mut self) {
        while self.followers.len() > MAX_STORED_FOLLOWERS {
            let oldest = self
                .followers
                .iter()
                .min_by_key(|(_, value)| value.touched)
                .map(|(key, _)| key.clone());
            if let Some(key) = oldest {
                self.followers.remove(&key);
            } else {
                break;
            }
        }
    }
}

static FOLLOWERS: LazyLock<Mutex<FollowerRegistry>> =
    LazyLock::new(|| Mutex::new(FollowerRegistry::default()));

pub(crate) fn sync_terminal_transcript(home: &Path, request: &Value) -> Result<Value, String> {
    let session_id = request
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "sessionId is required".to_string())?;
    let format = request
        .get("format")
        .and_then(Value::as_str)
        .unwrap_or("claude");
    let initial_bytes = request
        .get("initialBytes")
        .and_then(Value::as_u64)
        .unwrap_or(DEFAULT_INITIAL_BYTES)
        .min(TRANSCRIPT_MAX_BYTES);
    let resolved = crate::terminal::resolve_allowed_transcript_file(home, request)?;
    let Some((canonical, shown, size, identity)) = resolved else {
        let mut reg = FOLLOWERS.lock().map_err(|_| "follower lock poisoned".to_string())?;
        let removed = reg.followers.remove(session_id).is_some();
        return Ok(json!({
            "missing": true,
            "changed": removed,
            "items": [],
        }));
    };
    let location_key = format!("{format}:{shown}");
    let mut reg = FOLLOWERS.lock().map_err(|_| "follower lock poisoned".to_string())?;
    let touched = reg.touch();
    let follower = reg
        .followers
        .entry(session_id.to_string())
        .or_insert_with(|| StoredFollower {
            location_key: String::new(),
            identity: None,
            offset: 0,
            torn: false,
            parser: AnyParser::new(format, session_id.to_string()),
            touched,
        });
    follower.touched = touched;
    let moved = follower.location_key != location_key;
    let mut changed = false;
    if moved || follower.identity.as_deref() != Some(identity.as_str()) || size < follower.offset {
        follower.location_key = location_key.clone();
        follower.identity = Some(identity.clone());
        follower.offset = size.saturating_sub(initial_bytes);
        follower.torn = follower.offset > 0;
        follower.parser = AnyParser::new(format, session_id.to_string());
        changed = true;
    }
    if size > follower.offset {
        let mut file = File::open(&canonical).map_err(|error| format!("open transcript: {error}"))?;
        file.seek(SeekFrom::Start(follower.offset))
            .map_err(|error| format!("seek transcript: {error}"))?;
        let to_read = size - follower.offset;
        let mut reader = BufReader::with_capacity(64 * 1024, file.take(to_read));
        let mut buf = Vec::with_capacity(4096);
        loop {
            buf.clear();
            let read = reader
                .read_until(b'\n', &mut buf)
                .map_err(|error| format!("read transcript: {error}"))?;
            if read == 0 {
                break;
            }
            if !buf.ends_with(b"\n") {
                break;
            }
            follower.offset += read as u64;
            if follower.torn {
                follower.torn = false;
                continue;
            }
            let line = String::from_utf8_lossy(&buf);
            follower.parser.feed_line(&line);
            changed = true;
        }
    }
    let revision = format!("{location_key}:{identity}:{}", follower.offset);
    let result = if changed {
        let mut value = json!({
            "changed": true,
            "revision": revision,
            "items": follower.parser.items(),
        });
        if let Some(cwd) = follower.parser.cwd() {
            value["cwd"] = Value::String(cwd.to_string());
        }
        value
    } else {
        json!({
            "changed": false,
            "revision": revision,
        })
    };
    reg.prune();
    Ok(result)
}

pub(crate) fn forget_terminal_transcript(session_id: &str) {
    if let Ok(mut reg) = FOLLOWERS.lock() {
        reg.followers.remove(session_id);
    }
}

fn home_directory() -> Result<PathBuf, String> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "home directory unavailable".to_string())
}

fn strip_local_tag_blocks(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    const TAGS: [(&str, &str); 3] = [
        ("<local-attachments>", "</local-attachments>"),
        ("<local-files>", "</local-files>"),
        ("<local-images>", "</local-images>"),
    ];
    while !rest.is_empty() {
        let mut earliest: Option<(usize, &str, &str)> = None;
        for &(open, close) in &TAGS {
            if let Some(pos) = rest.find(open) {
                if earliest.map_or(true, |(best, _, _)| pos < best) {
                    earliest = Some((pos, open, close));
                }
            }
        }
        let Some((pos, open, close)) = earliest else {
            out.push_str(rest);
            break;
        };
        out.push_str(&rest[..pos]);
        let after_open = &rest[pos + open.len()..];
        if let Some(end_pos) = after_open.find(close) {
            rest = &after_open[end_pos + close.len()..];
        } else {
            out.push_str(open);
            rest = after_open;
        }
    }
    out
}

fn truncate_request_preview(text: &str) -> String {
    let mut chars = text.char_indices();
    let mut end_of_prefix = 0usize;
    let mut count = 0usize;
    while let Some((byte_idx, _)) = chars.next() {
        if count == REQUEST_PREVIEW_LIMIT - 1 {
            end_of_prefix = byte_idx;
        }
        if count == REQUEST_PREVIEW_LIMIT {
            return format!("{}…", &text[..end_of_prefix]);
        }
        count += 1;
    }
    text.to_string()
}

fn is_user_request(item: &Value) -> bool {
    item.get("kind").and_then(Value::as_str) == Some("message")
        && item.get("role").and_then(Value::as_str) == Some("user")
}

fn request_summary(item: &Value) -> Value {
    let raw = item.get("content").and_then(Value::as_str).unwrap_or("");
    let cleaned = strip_local_tag_blocks(raw)
        .replace("Use the read tool on these local paths when their contents are needed.", "")
        .replace("Use the read tool on these local files when their contents are needed.", "")
        .replace(
            "The user attached these images. You MUST inspect every image with the read tool before responding.",
            "",
        );
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let preview = truncate_request_preview(&collapsed);
    json!({
        "id": item.get("id").and_then(Value::as_str).unwrap_or(""),
        "text": preview,
        "createdAt": item.get("createdAt").and_then(Value::as_str).unwrap_or(""),
    })
}

fn request_blocks(items: &[Value]) -> Vec<(usize, usize)> {
    let mut blocks: Vec<(usize, usize)> = Vec::new();
    for (index, item) in items.iter().enumerate() {
        if !is_user_request(item) {
            continue;
        }
        if let Some(prev) = blocks.last_mut() {
            prev.1 = index;
        }
        blocks.push((index, items.len()));
    }
    blocks
}

fn range_for_blocks(
    blocks: &[(usize, usize)],
    first_block: usize,
    end_block: usize,
    item_count: usize,
) -> (usize, usize) {
    if first_block == end_block {
        if first_block == 0 {
            return (0, blocks[0].0);
        }
        let boundary = if first_block < blocks.len() {
            blocks[first_block].0
        } else {
            item_count
        };
        return (boundary, boundary);
    }
    let start = if first_block == 0 { 0 } else { blocks[first_block].0 };
    let end = blocks[end_block - 1].1;
    (start, end)
}

fn trim_to_soft_limit(
    item_count: usize,
    blocks: &[(usize, usize)],
    first_block: usize,
    end_block: usize,
    protected_block: Option<usize>,
) -> (usize, usize) {
    let mut first = first_block;
    let mut end = end_block;
    let mut range = range_for_blocks(blocks, first, end, item_count);
    while range.1.saturating_sub(range.0) > SOFT_ITEM_LIMIT && end.saturating_sub(first) > 1 {
        if protected_block == Some(first) {
            end -= 1;
        } else {
            first += 1;
        }
        range = range_for_blocks(blocks, first, end, item_count);
    }
    range
}

fn page_from_range(items: &[Value], start: usize, end: usize) -> Value {
    let page_items: Vec<Value> = items[start..end].to_vec();
    let requests: Vec<Value> = items
        .iter()
        .filter(|item| is_user_request(item))
        .map(request_summary)
        .collect();
    let mut map = Map::new();
    if let (Some(first), Some(last)) = (
        page_items.first().and_then(|v| v.get("id")).and_then(Value::as_str),
        page_items.last().and_then(|v| v.get("id")).and_then(Value::as_str),
    ) {
        map.insert("firstId".into(), json!(first));
        map.insert("lastId".into(), json!(last));
    }
    map.insert("items".into(), Value::Array(page_items));
    map.insert("hasMoreBefore".into(), json!(start > 0));
    map.insert("hasMoreAfter".into(), json!(end < items.len()));
    map.insert("requests".into(), Value::Array(requests));
    Value::Object(map)
}

pub(crate) fn select_transcript_page(
    items: &[Value],
    before_id: Option<&str>,
    around_id: Option<&str>,
) -> Result<Value, String> {
    if before_id.is_some() && around_id.is_some() {
        return Err("Transcript page request cannot use both beforeId and aroundId".into());
    }
    let blocks = request_blocks(items);
    let cursor_id = before_id.or(around_id);
    let cursor_index = if let Some(cid) = cursor_id {
        match items
            .iter()
            .position(|item| item.get("id").and_then(Value::as_str) == Some(cid))
        {
            Some(idx) => Some(idx),
            None => return Err(format!("Transcript page anchor not found: {cid}")),
        }
    } else {
        None
    };
    if items.is_empty() {
        return Ok(page_from_range(items, 0, 0));
    }
    if blocks.is_empty() {
        if let Some(idx) = before_id.and(cursor_index) {
            return Ok(page_from_range(items, 0, idx));
        }
        return Ok(page_from_range(items, 0, items.len()));
    }
    if let Some(idx) = before_id.and(cursor_index) {
        let anchor_block = blocks
            .iter()
            .position(|&(start, end)| idx >= start && idx < end);
        let Some(anchor) = anchor_block else {
            return Ok(page_from_range(items, 0, idx));
        };
        let end_block = anchor;
        let first_block = end_block.saturating_sub(PAGE_REQUEST_LIMIT);
        let (start, end) = trim_to_soft_limit(items.len(), &blocks, first_block, end_block, None);
        return Ok(page_from_range(items, start, end));
    }
    if let Some(idx) = around_id.and(cursor_index) {
        let target_block = blocks
            .iter()
            .position(|&(start, end)| idx >= start && idx < end);
        let Some(target) = target_block else {
            let end_block = blocks.len().min(PAGE_REQUEST_LIMIT);
            let (start, end) = trim_to_soft_limit(items.len(), &blocks, 0, end_block, Some(0));
            return Ok(page_from_range(items, start, end));
        };
        let preceding = PAGE_REQUEST_LIMIT / 2;
        let first_initial = target.saturating_sub(preceding);
        let end_block = (first_initial + PAGE_REQUEST_LIMIT).min(blocks.len());
        let first_block = end_block.saturating_sub(PAGE_REQUEST_LIMIT);
        let (start, end) =
            trim_to_soft_limit(items.len(), &blocks, first_block, end_block, Some(target));
        return Ok(page_from_range(items, start, end));
    }
    let end_block = blocks.len();
    let first_block = end_block.saturating_sub(PAGE_REQUEST_LIMIT);
    let (start, end) = trim_to_soft_limit(items.len(), &blocks, first_block, end_block, None);
    Ok(page_from_range(items, start, end))
}

struct CachedOmpSession {
    len: u64,
    modified_nanos: u128,
    items: Vec<Value>,
    touched: u64,
}

#[derive(Default)]
struct OmpSessionCache {
    entries: HashMap<(PathBuf, String), CachedOmpSession>,
    clock: u64,
}

impl OmpSessionCache {
    fn touch(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }

    fn prune(&mut self) {
        while self.entries.len() > MAX_CACHED_OMP_SESSIONS {
            let oldest = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.touched)
                .map(|(key, _)| key.clone());
            if let Some(key) = oldest {
                self.entries.remove(&key);
            } else {
                break;
            }
        }
    }
}

static OMP_SESSION_CACHE: LazyLock<Mutex<OmpSessionCache>> =
    LazyLock::new(|| Mutex::new(OmpSessionCache::default()));

fn modified_nanos(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0)
}

pub(crate) fn parse_omp_session_page(
    agent_dir: &Path,
    path: &Path,
    session_id: &str,
    before_id: Option<&str>,
    around_id: Option<&str>,
) -> Result<Value, String> {
    let resolved = resolve_jsonl_inside(agent_dir, path, "omp session file", "omp agent folder")?;
    let info = fs::metadata(&resolved).map_err(|error| format!("read omp session metadata: {error}"))?;
    let len = info.len();
    let mod_nanos = modified_nanos(&info);
    let cache_key = (resolved.clone(), session_id.to_string());
    if let Ok(mut cache) = OMP_SESSION_CACHE.lock() {
        let touched = cache.touch();
        if let Some(entry) = cache.entries.get_mut(&cache_key) {
            if entry.len == len && entry.modified_nanos == mod_nanos {
                entry.touched = touched;
                return select_transcript_page(&entry.items, before_id, around_id);
            }
        }
    }
    let file = File::open(&resolved).map_err(|error| format!("read omp session file: {error}"))?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut parser = OmpTranscriptParser::new(session_id.to_string());
    let mut buf = Vec::with_capacity(4096);
    loop {
        buf.clear();
        let read = reader
            .read_until(b'\n', &mut buf)
            .map_err(|error| format!("read omp session file: {error}"))?;
        if read == 0 {
            break;
        }
        let line = String::from_utf8_lossy(&buf);
        parser.feed_line(&line);
    }
    let items = parser.items();
    let page = select_transcript_page(&items, before_id, around_id)?;
    if let Ok(mut cache) = OMP_SESSION_CACHE.lock() {
        let touched = cache.touch();
        cache.entries.insert(
            cache_key,
            CachedOmpSession {
                len,
                modified_nanos: mod_nanos,
                items,
                touched,
            },
        );
        cache.prune();
    }
    Ok(page)
}

#[tauri::command]
pub async fn native_omp_session_items(path: String, session_id: String) -> Result<Value, String> {
    let home = home_directory()?;
    let items = tokio::task::spawn_blocking(move || {
        parse_omp_session_file(&home.join(".omp").join("agent"), Path::new(&path), &session_id)
    })
    .await
    .map_err(|error| format!("omp session parse failed: {error}"))??;
    Ok(Value::Array(items))
}

#[tauri::command]
pub async fn native_omp_session_page(
    path: String,
    session_id: String,
    before_id: Option<String>,
    around_id: Option<String>,
) -> Result<Value, String> {
    let home = home_directory()?;
    tokio::task::spawn_blocking(move || {
        parse_omp_session_page(
            &home.join(".omp").join("agent"),
            Path::new(&path),
            &session_id,
            before_id.as_deref(),
            around_id.as_deref(),
        )
    })
    .await
    .map_err(|error| format!("omp session page parse failed: {error}"))?
}

#[tauri::command]
pub async fn native_claude_transcript_items(path: String, session_id: String) -> Result<Value, String> {
    let home = home_directory()?;
    let items = tokio::task::spawn_blocking(move || {
        parse_claude_transcript_file(&home.join(".claude").join("projects"), Path::new(&path), &session_id)
    })
    .await
    .map_err(|error| format!("Claude transcript parse failed: {error}"))??;
    Ok(Value::Array(items))
}

#[tauri::command]
pub async fn native_terminal_transcript_sync(request: Value) -> Result<Value, String> {
    let home = home_directory()?;
    tokio::task::spawn_blocking(move || sync_terminal_transcript(&home, &request))
        .await
        .map_err(|error| format!("terminal transcript sync failed: {error}"))?
}

#[tauri::command]
pub async fn native_terminal_transcript_forget(session_id: String) -> Result<(), String> {
    forget_terminal_transcript(&session_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-11-24T06:23:32.153Z";

    fn line(value: Value) -> String {
        format!("{value}\n")
    }

    fn claude_prompt(uuid: &str, parent: Option<&str>, content: Value) -> String {
        line(json!({
            "parentUuid": parent,
            "isSidechain": false,
            "type": "user",
            "message": {"role": "user", "content": content},
            "uuid": uuid,
            "timestamp": AT,
            "permissionMode": "default",
            "origin": {"kind": "human"}
        }))
    }

    fn claude_answer(uuid: &str, parent: &str, content: Value) -> String {
        line(json!({
            "parentUuid": parent,
            "isSidechain": false,
            "type": "assistant",
            "message": {"role": "assistant", "content": content},
            "uuid": uuid,
            "timestamp": AT
        }))
    }

    fn claude_result(uuid: &str, parent: &str, call_id: &str, content: Value, is_error: bool) -> String {
        line(json!({
            "parentUuid": parent,
            "isSidechain": false,
            "type": "user",
            "message": {"role": "user", "content": [{"tool_use_id": call_id, "type": "tool_result", "content": content, "is_error": is_error}]},
            "uuid": uuid,
            "timestamp": AT
        }))
    }

    fn omp_entry(id: &str, parent: Option<&str>, message: Value) -> String {
        line(json!({
            "type": "message",
            "id": id,
            "parentId": parent,
            "timestamp": AT,
            "message": message
        }))
    }

    #[test]
    fn claude_parser_matches_turn_ids_tools_clear_compaction_and_pastes() {
        let mut parser = ClaudeTranscriptParser::new("terminal-test".into());
        let turn = format!(
            "{}{}{}{}{}{}{}{}",
            claude_prompt("u1", None, json!("List the files")),
            line(json!({"type": "progress", "pct": 1})),
            line(json!({"parentUuid": "u1", "type": "attachment", "attachment": {"type": "prompt_snapshot"}, "uuid": "att1", "timestamp": AT})),
            claude_answer("a1", "u1", json!([{"type": "thinking", "thinking": "I should run ls."}])),
            claude_answer("a2", "a1", json!([{"type": "text", "text": "Running ls."}])),
            claude_answer("a3", "a2", json!([{"type": "tool_use", "id": "toolu_1", "name": "Bash", "input": {"command": "ls", "description": "List files"}}])),
            claude_result("r1", "a3", "toolu_1", json!("a.txt\nb.txt"), false),
            claude_answer("a4", "r1", json!([{"type": "text", "text": "Two files."}])),
        );
        parser.write(&turn);
        let items = parser.items();
        let pairs: Vec<(&str, &str)> = items
            .iter()
            .map(|item| (item["id"].as_str().unwrap(), item["kind"].as_str().unwrap()))
            .collect();
        assert_eq!(
            pairs,
            vec![
                ("terminal-test:u1", "message"),
                ("terminal-test:a1:0", "thought"),
                ("terminal-test:a2:0", "message"),
                ("terminal-test:toolu_1", "tool"),
                ("terminal-test:a4:0", "message"),
            ]
        );
        assert_eq!(items[3]["name"], json!("bash"));
        assert_eq!(items[3]["description"], json!("List files"));
        assert_eq!(items[3]["status"], json!("completed"));
        assert_eq!(items[3]["output"], json!("a.txt\nb.txt"));

        parser.write(&format!(
            "{}{}{}{}",
            claude_prompt("c1", Some("a4"), json!("<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>")),
            claude_prompt("u2", Some("c1"), json!("<pasted_content id=\"p1\">\nline one\nline two\n</pasted_content id=\"p1\">")),
            claude_prompt("u3", Some("u2"), json!([{"type": "image", "source": {"type": "base64", "data": "abc"}}])),
            line(json!({"parentUuid": "u3", "type": "system", "subtype": "compact_boundary", "compactMetadata": {"preTokens": 41234}, "uuid": "b1", "timestamp": AT})),
        ));
        parser.write(&line(json!({
            "parentUuid": "b1",
            "isSidechain": false,
            "isCompactSummary": true,
            "type": "user",
            "message": {"role": "user", "content": "Summary text"},
            "uuid": "s1",
            "timestamp": AT
        })));
        let after = parser.items();
        assert_eq!(after.len(), 3);
        assert_eq!(after[0]["content"], json!("line one\nline two"));
        assert_eq!(after[1]["content"], json!("[image]"));
        assert_eq!(after[2]["kind"], json!("compaction"));
        assert_eq!(after[2]["tokensBefore"], json!(41234));
    }

    #[test]
    fn claude_parser_handles_slash_queued_denied_interrupted_and_resend() {
        let mut parser = ClaudeTranscriptParser::new("s".into());
        parser.write(&format!(
            "{}{}{}{}{}{}{}{}",
            claude_prompt("c1", None, json!("<command-name>/model</command-name>\n<command-args>sonnet</command-args>")),
            line(json!({"parentUuid": "c1", "type": "system", "subtype": "local_command", "content": "<local-command-stdout>Set model to sonnet</local-command-stdout>", "uuid": "c2", "timestamp": AT})),
            claude_prompt("u1", Some("root"), json!("first try")),
            claude_prompt("u2", Some("root"), json!("second try")),
            claude_answer("a1", "u2", json!([{"type": "tool_use", "id": "t1", "name": "Read", "input": {"file_path": "/a.txt"}}])),
            claude_result("r1", "a1", "t1", json!("The user doesn't want to proceed with this tool use."), true),
            claude_answer("a2", "r1", json!([{"type": "tool_use", "id": "t2", "name": "Bash", "input": {"command": "sleep 9"}}])),
            claude_prompt("i1", Some("a2"), json!([{"type": "text", "text": "[Request interrupted by user for tool use]"}])),
        ));
        let items = parser.items();
        assert_eq!(items[0]["content"], json!("/model sonnet"));
        assert_eq!(items[1]["kind"], json!("system"));
        assert_eq!(items[1]["content"], json!("Set model to sonnet"));
        assert_eq!(items[2]["id"], json!("s:u2"));
        assert_eq!(items[3]["status"], json!("denied"));
        assert_eq!(items[4]["status"], json!("cancelled"));
        assert_eq!(items[5]["kind"], json!("notice"));
    }

    #[test]
    fn omp_parser_matches_usage_tools_branches_todo_reminder_and_bash() {
        let mut parser = OmpTranscriptParser::new("terminal-omp".into());
        let transcript = format!(
            "{}{}{}{}{}{}{}",
            line(json!({"type": "model_change", "id": "m0", "parentId": null, "timestamp": AT})),
            omp_entry("e1", Some("m0"), json!({"role": "user", "content": [{"type": "text", "text": "Read"}, {"type": "image", "data": "x"}]})),
            omp_entry("e2", Some("e1"), json!({
                "role": "assistant",
                "content": [
                    {"type": "thinking", "thinking": "", "summary": "Plan"},
                    {"type": "text", "text": "Reading."},
                    {"type": "toolCall", "id": "call_1|fc_1", "name": "read", "arguments": {"path": "README.md"}, "intent": "Read README"}
                ],
                "usage": {"input": 100, "output": 50, "cacheWrite": 0, "cost": {"total": 0.02}},
                "stopReason": "toolUse"
            })),
            omp_entry("e3", Some("e2"), json!({"role": "user", "content": [{"type": "text", "text": format!("{TODO_REMINDER_TAG} {TODO_REMINDER_BODY}")}]})),
            omp_entry("e4", Some("e3"), json!({"role": "toolResult", "toolCallId": "call_1|fc_1", "content": [{"type": "text", "text": "# Demo"}], "details": {"wallTimeMs": 31.6, "diff": "-1\n+2", "path": "README.md"}})),
            omp_entry("b1", Some("e4"), json!({"role": "bashExecution", "command": "echo hi", "output": "hi\n", "exitCode": 0, "cancelled": false})),
            line(json!({"type": "custom_message", "customType": "async-result", "content": "<system-notice>Job finished</system-notice>", "display": true, "id": "n1", "parentId": "b1", "timestamp": AT})),
        );
        parser.write(&transcript);
        let items = parser.items();
        assert_eq!(items[0]["imageCount"], json!(1));
        assert_eq!(items[1]["kind"], json!("thought"));
        assert_eq!(items[1]["usage"], json!({"tokens": 150, "costUsd": 0.02}));
        assert!(items[2].get("usage").is_none());
        assert_eq!(items[3]["id"], json!("terminal-omp:call_1_fc_1"));
        assert_eq!(items[3]["status"], json!("completed"));
        assert_eq!(items[3]["durationMs"], json!(32));
        assert_eq!(items[3]["diff"], json!("-1\n+2"));
        assert_eq!(items[4]["kind"], json!("notice"));
        assert_eq!(items[4]["title"], json!(TODO_REMINDER_TITLE));
        assert_eq!(items[5]["name"], json!("bash"));
        assert_eq!(items[5]["userShell"], json!({}));
        assert_eq!(items[6]["kind"], json!("system"));
        assert_eq!(items[6]["content"], json!("Job finished"));

        let mut branched = OmpTranscriptParser::new("b".into());
        branched.write(&format!(
            "{}{}{}{}{}{}",
            line(json!({"type": "custom", "customType": "x", "id": "c0", "parentId": null, "timestamp": AT})),
            omp_entry("u1", Some("c0"), json!({"role": "user", "content": "old q"})),
            omp_entry("a1", Some("u1"), json!({"role": "assistant", "content": [{"type": "text", "text": "old a"}]})),
            omp_entry("u2", Some("c0"), json!({"role": "user", "content": "new q"})),
            omp_entry("a2", Some("u2"), json!({"role": "assistant", "content": [{"type": "text", "text": "new a"}]})),
            line(json!({"type": "model_usage", "id": "mu", "parentId": "a2", "activeLeafId": "a2", "timestamp": AT})),
        ));
        let new_items = branched.items();
        let new_ids: Vec<&str> = new_items.iter().map(|i| i["id"].as_str().unwrap()).collect();
        assert_eq!(new_ids, vec!["b:u2", "b:a2:0"]);
        branched.set_leaf(Some(Some("a1".into())));
        let old_items = branched.items();
        let old_ids: Vec<&str> = old_items.iter().map(|i| i["id"].as_str().unwrap()).collect();
        assert_eq!(old_ids, vec!["b:u1", "b:a1:0"]);
    }

    #[test]
    fn omp_skill_prompt_reads_as_user_request_and_named_skill_card() {
        let mut parser = OmpTranscriptParser::new("s".into());
        parser.write(&format!(
            "{}{}{}{}",
            omp_entry("u0", None, json!({"role": "user", "content": "first"})),
            line(json!({
                "type": "custom_message", "customType": "skill-prompt", "display": true,
                "content": "[IMPORTANT: User invoked the \"lanes\" skill]\n# Lanes",
                "details": {"name": "lanes", "args": "fix it", "prompt": "/skill:lanes fix it"},
                "attribution": "user", "id": "k1", "parentId": "u0", "timestamp": AT
            })),
            line(json!({
                "type": "custom_message", "customType": "skill-prompt", "display": true,
                "content": "# Auto",
                "details": {"name": "auto"},
                "attribution": "agent", "id": "k2", "parentId": "k1", "timestamp": AT
            })),
            omp_entry("a1", Some("k2"), json!({"role": "assistant", "content": [{"type": "text", "text": "ok"}]})),
        ));
        let items = parser.items();
        let ids: Vec<&str> = items.iter().map(|i| i["id"].as_str().unwrap()).collect();
        assert_eq!(ids, vec!["s:u0", "s:k1:request", "s:k1", "s:k2", "s:a1:0"]);
        assert_eq!(items[1]["role"], json!("user"));
        assert_eq!(items[1]["content"], json!("/skill:lanes fix it"));
        assert_eq!(items[2]["sourceType"], json!("skill-prompt"));
        assert_eq!(items[2]["skillName"], json!("lanes"));
        assert_eq!(items[3]["skillName"], json!("auto"));
    }

    #[test]
    fn sync_terminal_transcript_streams_incrementally_in_rust() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        let home = std::env::temp_dir().join(format!("peacock-te-{}-{stamp}", std::process::id()));
        let folder = home.join(".claude").join("projects").join("-work");
        fs::create_dir_all(&folder).unwrap();
        let file = folder.join("s.jsonl");
        let first = claude_prompt("u1", None, json!("hello"));
        fs::write(&file, &first).unwrap();

        let req = json!({"sessionId": "te-1", "format": "claude", "path": file});
        let r1 = sync_terminal_transcript(&home, &req).unwrap();
        assert_eq!(r1["changed"], json!(true));
        assert_eq!(r1["items"].as_array().unwrap().len(), 1);
        assert_eq!(r1["items"][0]["content"], json!("hello"));

        let r2 = sync_terminal_transcript(&home, &req).unwrap();
        assert_eq!(r2["changed"], json!(false));
        assert!(r2.get("items").is_none());

        let second = claude_answer("a1", "u1", json!([{"type": "text", "text": "world"}]));
        fs::write(&file, format!("{first}{second}")).unwrap();
        let r3 = sync_terminal_transcript(&home, &req).unwrap();
        assert_eq!(r3["changed"], json!(true));
        assert_eq!(r3["items"].as_array().unwrap().len(), 2);
        assert_eq!(r3["items"][1]["content"], json!("world"));
        assert!(r3.get("cwd").is_none());

        let moved = line(json!({
            "parentUuid": "a1", "isSidechain": false, "type": "user", "cwd": "/work/app-297",
            "message": {"role": "user", "content": "next"}, "uuid": "u2", "timestamp": AT
        }));
        let side = line(json!({
            "parentUuid": "u2", "isSidechain": true, "type": "user", "cwd": "/elsewhere",
            "message": {"role": "user", "content": "side"}, "uuid": "s1", "timestamp": AT
        }));
        fs::write(&file, format!("{first}{second}{moved}{side}")).unwrap();
        let r4 = sync_terminal_transcript(&home, &req).unwrap();
        assert_eq!(r4["cwd"], json!("/work/app-297"));

        forget_terminal_transcript("te-1");
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn omp_session_page_paginates_tail_and_before_with_request_summaries() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        let root = std::env::temp_dir().join(format!("peacock-page-{}-{stamp}", std::process::id()));
        let folder = root.join("sessions").join("-w");
        fs::create_dir_all(&folder).unwrap();
        let file = folder.join("big.jsonl");
        let mut content = String::new();
        let mut parent: Option<String> = None;
        for turn in 1..=25 {
            let uid = format!("u{turn}");
            let aid = format!("a{turn}");
            let prompt = if turn == 25 {
                "<local-files>\n/tmp/a.txt\n</local-files>\nUse the read tool on these local files when their contents are needed.\n  final   question  "
                    .to_string()
            } else {
                format!("question {turn}")
            };
            content.push_str(&omp_entry(
                &uid,
                parent.as_deref(),
                json!({"role": "user", "content": prompt}),
            ));
            content.push_str(&omp_entry(
                &aid,
                Some(&uid),
                json!({"role": "assistant", "content": [{"type": "text", "text": format!("answer {turn}")}]}),
            ));
            parent = Some(aid);
        }
        fs::write(&file, content).unwrap();

        let latest = parse_omp_session_page(&root, &file, "s1", None, None).unwrap();
        assert_eq!(latest["hasMoreBefore"], json!(true));
        assert_eq!(latest["hasMoreAfter"], json!(false));
        assert_eq!(latest["items"].as_array().unwrap().len(), 40);
        assert_eq!(latest["firstId"], json!("s1:u6"));
        assert_eq!(latest["lastId"], json!("s1:a25:0"));
        let requests = latest["requests"].as_array().unwrap();
        assert_eq!(requests.len(), 25);
        assert_eq!(requests[24]["text"], json!("final question"));

        let older = parse_omp_session_page(&root, &file, "s1", Some("s1:u6"), None).unwrap();
        assert_eq!(older["hasMoreBefore"], json!(false));
        assert_eq!(older["hasMoreAfter"], json!(true));
        assert_eq!(older["items"].as_array().unwrap().len(), 10);
        assert_eq!(older["firstId"], json!("s1:u1"));
        assert_eq!(older["lastId"], json!("s1:a5:0"));

        let around = parse_omp_session_page(&root, &file, "s1", None, Some("s1:u10")).unwrap();
        assert_eq!(around["hasMoreBefore"], json!(false));
        assert_eq!(around["hasMoreAfter"], json!(true));
        assert_eq!(around["firstId"], json!("s1:u1"));
        assert_eq!(around["lastId"], json!("s1:a20:0"));

        let _ = fs::remove_dir_all(root);
    }
}
