use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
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
const FOLLOWER_MAX_ROWS: usize = 4_000;
const FOLLOWER_MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_PENDING_LINE_BYTES: usize = 8 * 1024 * 1024;

const TODO_REMINDER_TAG: &str = "[Themis todo 알림]";
const OLD_TODO_REMINDER_TAG: &str = "[Peacock todo 알림]";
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
    let sent = [TODO_REMINDER_TAG, OLD_TODO_REMINDER_TAG]
        .iter()
        .any(|tag| trimmed.strip_prefix(tag).and_then(|rest| rest.strip_prefix(' ')) == Some(TODO_REMINDER_BODY));
    if sent {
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

enum ParserDelta {
    Unchanged,
    Reset,
    Diff {
        upserts: Vec<Value>,
        removed_ids: Vec<String>,
    },
}

fn approx_value_bytes(value: &Value) -> usize {
    match value {
        Value::Null | Value::Bool(_) => 8,
        Value::Number(_) => 16,
        Value::String(s) => 24 + s.len(),
        Value::Array(items) => 24 + items.iter().map(approx_value_bytes).sum::<usize>(),
        Value::Object(map) => {
            48 + map
                .iter()
                .map(|(k, v)| 24 + k.len() + approx_value_bytes(v))
                .sum::<usize>()
        }
    }
}

fn is_live_row(item: &Value) -> bool {
    match item.get("kind").and_then(Value::as_str) {
        Some("tool") => matches!(
            item.get("status").and_then(Value::as_str),
            Some("running" | "pending" | "approval-required")
        ),
        Some("message" | "thought") => {
            item.get("streaming").and_then(Value::as_bool) == Some(true)
        }
        Some("question") => {
            item.get("answerable").and_then(Value::as_bool) == Some(true)
                || item.get("status").and_then(Value::as_str) == Some("pending")
        }
        _ => false,
    }
}

struct TranscriptRows {
    session_id: String,
    list: VecDeque<Value>,
    row_bytes: VecDeque<usize>,
    index: HashMap<String, usize>,
    popped_front: usize,
    total_bytes: usize,
    max_rows: usize,
    max_bytes: usize,
    dirty_upserts: HashSet<String>,
    dirty_removed: HashSet<String>,
    full_reset: bool,
}

impl TranscriptRows {
    fn new(session_id: String) -> Self {
        Self::with_limits(session_id, FOLLOWER_MAX_ROWS, FOLLOWER_MAX_BYTES)
    }

    fn unlimited(session_id: String) -> Self {
        Self::with_limits(session_id, usize::MAX, usize::MAX)
    }

    fn with_limits(session_id: String, max_rows: usize, max_bytes: usize) -> Self {
        Self {
            session_id,
            list: VecDeque::new(),
            row_bytes: VecDeque::new(),
            index: HashMap::new(),
            popped_front: 0,
            total_bytes: 0,
            max_rows,
            max_bytes,
            dirty_upserts: HashSet::new(),
            dirty_removed: HashSet::new(),
            full_reset: false,
        }
    }

    fn id(&self, part: &str) -> String {
        format!("{}:{part}", self.session_id)
    }

    fn id2(&self, part1: &str, part2: &str) -> String {
        format!("{}:{part1}:{part2}", self.session_id)
    }

    fn position(&self, id: &str) -> Option<usize> {
        self.index.get(id).and_then(|&pos| pos.checked_sub(self.popped_front))
    }

    fn has(&self, id: &str) -> bool {
        self.index.contains_key(id)
    }

    fn put(&mut self, item: Value) {
        let Some(id) = item.get("id").and_then(Value::as_str).map(str::to_string) else {
            return;
        };
        let bytes = approx_value_bytes(&item);
        if let Some(at) = self.position(&id) {
            if self.list[at] == item {
                return;
            }
            self.total_bytes = self.total_bytes.saturating_sub(self.row_bytes[at]) + bytes;
            self.list[at] = item;
            self.row_bytes[at] = bytes;
        } else {
            let pos = self.popped_front + self.list.len();
            self.index.insert(id.clone(), pos);
            self.list.push_back(item);
            self.row_bytes.push_back(bytes);
            self.total_bytes += bytes;
        }
        self.dirty_removed.remove(&id);
        self.dirty_upserts.insert(id);
        self.enforce_budget();
    }

    fn update<F: FnOnce(&mut Map<String, Value>)>(&mut self, id: &str, f: F) {
        let Some(at) = self.position(id) else {
            return;
        };
        let before = self.list[at].clone();
        if let Some(obj) = self.list[at].as_object_mut() {
            f(obj);
        }
        if self.list[at] == before {
            return;
        }
        let bytes = approx_value_bytes(&self.list[at]);
        self.total_bytes = self.total_bytes.saturating_sub(self.row_bytes[at]) + bytes;
        self.row_bytes[at] = bytes;
        self.dirty_removed.remove(id);
        self.dirty_upserts.insert(id.to_string());
        self.enforce_budget();
    }

    fn remove(&mut self, id: &str) {
        let Some(at) = self.position(id) else {
            return;
        };
        let removed_bytes = if at == 0 {
            self.list.pop_front();
            self.popped_front += 1;
            self.index.remove(id);
            self.row_bytes.pop_front().unwrap_or(0)
        } else if at + 1 == self.list.len() {
            self.list.pop_back();
            self.index.remove(id);
            self.row_bytes.pop_back().unwrap_or(0)
        } else {
            self.list.remove(at);
            let bytes = self.row_bytes.remove(at).unwrap_or(0);
            self.reindex();
            bytes
        };
        self.total_bytes = self.total_bytes.saturating_sub(removed_bytes);
        self.dirty_upserts.remove(id);
        self.dirty_removed.insert(id.to_string());
    }

    fn truncate(&mut self, len: usize) {
        while self.list.len() > len {
            if let Some(removed) = self.list.pop_back() {
                if let Some(bytes) = self.row_bytes.pop_back() {
                    self.total_bytes = self.total_bytes.saturating_sub(bytes);
                }
                if let Some(id) = removed.get("id").and_then(Value::as_str) {
                    self.index.remove(id);
                    self.dirty_upserts.remove(id);
                    self.dirty_removed.insert(id.to_string());
                }
            }
        }
    }

    fn clear(&mut self) {
        if !self.list.is_empty() {
            self.full_reset = true;
        }
        self.list.clear();
        self.row_bytes.clear();
        self.index.clear();
        self.popped_front = 0;
        self.total_bytes = 0;
        self.dirty_upserts.clear();
        self.dirty_removed.clear();
    }

    fn reindex(&mut self) {
        self.popped_front = 0;
        self.index.clear();
        for (at, item) in self.list.iter().enumerate() {
            if let Some(item_id) = item.get("id").and_then(Value::as_str) {
                self.index.insert(item_id.to_string(), at);
            }
        }
    }

    fn enforce_budget(&mut self) {
        while self.list.len() > 1
            && (self.list.len() > self.max_rows || self.total_bytes > self.max_bytes)
        {
            if !is_live_row(&self.list[0]) {
                if let Some(removed) = self.list.pop_front() {
                    if let Some(bytes) = self.row_bytes.pop_front() {
                        self.total_bytes = self.total_bytes.saturating_sub(bytes);
                    }
                    self.popped_front += 1;
                    if let Some(id) = removed.get("id").and_then(Value::as_str) {
                        self.index.remove(id);
                        self.dirty_upserts.remove(id);
                        self.dirty_removed.insert(id.to_string());
                    }
                }
                continue;
            }
            let mut drop_indices = Vec::new();
            let mut rem_rows = self.list.len();
            let mut rem_bytes = self.total_bytes;
            for i in 0..self.list.len().saturating_sub(1) {
                if rem_rows <= self.max_rows && rem_bytes <= self.max_bytes {
                    break;
                }
                if !is_live_row(&self.list[i]) {
                    drop_indices.push(i);
                    rem_rows -= 1;
                    rem_bytes = rem_bytes.saturating_sub(self.row_bytes[i]);
                }
            }
            if drop_indices.is_empty() {
                break;
            }
            let drop_set: HashSet<usize> = drop_indices.into_iter().collect();
            let mut new_list = VecDeque::with_capacity(self.list.len() - drop_set.len());
            let mut new_bytes = VecDeque::with_capacity(self.row_bytes.len() - drop_set.len());
            let mut new_total = 0usize;
            for (idx, (item, bytes)) in self.list.drain(..).zip(self.row_bytes.drain(..)).enumerate() {
                if drop_set.contains(&idx) {
                    if let Some(id) = item.get("id").and_then(Value::as_str) {
                        self.dirty_upserts.remove(id);
                        self.dirty_removed.insert(id.to_string());
                    }
                } else {
                    new_total += bytes;
                    new_list.push_back(item);
                    new_bytes.push_back(bytes);
                }
            }
            self.list = new_list;
            self.row_bytes = new_bytes;
            self.total_bytes = new_total;
            self.reindex();
            break;
        }
    }

    fn take_delta(&mut self) -> ParserDelta {
        if self.full_reset {
            self.full_reset = false;
            self.dirty_upserts.clear();
            self.dirty_removed.clear();
            return ParserDelta::Reset;
        }
        if self.dirty_upserts.is_empty() && self.dirty_removed.is_empty() {
            return ParserDelta::Unchanged;
        }
        let dirty_upserts = std::mem::take(&mut self.dirty_upserts);
        let mut indices: Vec<usize> = dirty_upserts
            .into_iter()
            .filter_map(|id| self.position(&id))
            .collect();
        indices.sort_unstable();
        indices.dedup();
        let upserts: Vec<Value> = indices.into_iter().map(|i| self.list[i].clone()).collect();
        let removed_ids: Vec<String> = self
            .dirty_removed
            .drain()
            .filter(|id| !self.index.contains_key(id))
            .collect();
        if upserts.is_empty() && removed_ids.is_empty() {
            ParserDelta::Unchanged
        } else {
            ParserDelta::Diff {
                upserts,
                removed_ids,
            }
        }
    }

    fn items(&self) -> Vec<Value> {
        self.list.iter().cloned().collect()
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
    cwd_dirty: bool,
}

impl ClaudeTranscriptParser {
    pub(crate) fn new(session_id: String) -> Self {
        Self::with_rows(TranscriptRows::new(session_id))
    }

    fn new_unbounded(session_id: String) -> Self {
        Self::with_rows(TranscriptRows::unlimited(session_id))
    }

    fn with_rows(rows: TranscriptRows) -> Self {
        Self {
            rows,
            pending: HashMap::new(),
            last_prompt: None,
            compacted_tokens: 0.0,
            cwd: None,
            cwd_dirty: false,
        }
    }

    pub(crate) fn cwd(&self) -> Option<&str> {
        self.cwd.as_deref()
    }

    fn take_cwd_changed(&mut self) -> bool {
        std::mem::take(&mut self.cwd_dirty)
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
                if self.cwd.as_deref() != Some(cwd) {
                    self.cwd = Some(cwd.to_string());
                    self.cwd_dirty = true;
                }
            }
        }
        self.fold(&entry);
    }

    pub(crate) fn items(&self) -> Vec<Value> {
        self.rows.items()
    }

    fn take_delta(&mut self) -> ParserDelta {
        self.rows.take_delta()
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
    branch_reset: bool,
    entries: usize,
    file_leaf: Option<Option<String>>,
    last_self_selected: Option<String>,
    leaf_override: Option<LeafOverride>,
    current: Option<String>,
    previous: Option<String>,
}

impl OmpTranscriptParser {
    pub(crate) fn new(session_id: String) -> Self {
        Self::with_rows(TranscriptRows::new(session_id))
    }

    fn new_unbounded(session_id: String) -> Self {
        Self::with_rows(TranscriptRows::unlimited(session_id))
    }

    fn with_rows(rows: TranscriptRows) -> Self {
        Self {
            rows,
            pending: HashMap::new(),
            parents: HashMap::new(),
            children: HashMap::new(),
            row_entry: HashMap::new(),
            branched: false,
            branch_reset: false,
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
        self.branch_reset = true;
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

    fn active_path(&self) -> Option<HashSet<String>> {
        let leaf = self.active_leaf();
        let override_active = self
            .leaf_override
            .as_ref()
            .is_some_and(|ov| ov.at == self.entries);
        if (!self.branched && !override_active) || leaf.is_none() {
            return None;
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
        Some(path)
    }

    pub(crate) fn items(&self) -> Vec<Value> {
        let all = self.rows.items();
        let Some(path) = self.active_path() else {
            return all;
        };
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

    fn take_delta(&mut self) -> ParserDelta {
        let delta = self.rows.take_delta();
        if self.branch_reset {
            self.branch_reset = false;
            return ParserDelta::Reset;
        }
        if let ParserDelta::Diff { ref removed_ids, .. } = delta {
            for id in removed_ids {
                self.row_entry.remove(id);
            }
        }
        let Some(path) = self.active_path() else {
            return delta;
        };
        match delta {
            ParserDelta::Unchanged => ParserDelta::Unchanged,
            ParserDelta::Reset => ParserDelta::Reset,
            ParserDelta::Diff {
                upserts,
                removed_ids,
            } => {
                let filtered_upserts: Vec<Value> = upserts
                    .into_iter()
                    .filter(|item| {
                        let Some(item_id) = item.get("id").and_then(Value::as_str) else {
                            return true;
                        };
                        match self.row_entry.get(item_id) {
                            None => true,
                            Some(entry_id) => path.contains(entry_id),
                        }
                    })
                    .collect();
                if filtered_upserts.is_empty() && removed_ids.is_empty() {
                    ParserDelta::Unchanged
                } else {
                    ParserDelta::Diff {
                        upserts: filtered_upserts,
                        removed_ids,
                    }
                }
            }
        }
    }

    fn link(&mut self, id: &str, parent_id: Option<&Value>, active_leaf_id: Option<&Value>) {
        let prev_leaf = self.active_leaf();
        let was_branched = self.branched;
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
        let next_leaf = self.active_leaf();
        if self.branched && (was_branched != self.branched || prev_leaf != next_leaf) {
            let extended = matches!(
                (&prev_leaf, &next_leaf),
                (Some(Some(prev)), Some(Some(next)))
                    if self.parents.get(next).and_then(|p| p.as_deref()) == Some(prev.as_str())
            );
            if !extended && prev_leaf.is_some() {
                self.branch_reset = true;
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

const CODEX_SHELL_TOOLS: [&str; 6] = [
    "exec_command",
    "shell",
    "shell_command",
    "local_shell",
    "container.exec",
    "unified_exec",
];

fn codex_line_may_hold_row(line: &str) -> bool {
    let Some(rest) = line.strip_prefix("{\"timestamp\":\"") else {
        return true;
    };
    let Some(end) = rest.find('"') else {
        return true;
    };
    let Some(mut rest) = rest[end + 1..].strip_prefix(',') else {
        return true;
    };
    if let Some(ordinal) = rest.strip_prefix("\"ordinal\":") {
        let digits = ordinal.bytes().take_while(u8::is_ascii_digit).count();
        match ordinal[digits..].strip_prefix(',') {
            Some(after) if digits > 0 => rest = after,
            _ => return true,
        }
    }
    let Some(kind) = rest.strip_prefix("\"type\":\"") else {
        return true;
    };
    match kind.find('"') {
        Some(end) => matches!(&kind[..end], "response_item" | "event_msg" | "compacted"),
        None => true,
    }
}

fn codex_shell_script(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(items)) => {
            let parts: Vec<&str> = items.iter().filter_map(Value::as_str).collect();
            let flag = parts.get(1).is_some_and(|flag| {
                flag.strip_prefix('-')
                    .and_then(|rest| rest.strip_suffix('c'))
                    .is_some_and(|middle| middle.bytes().all(|byte| byte.is_ascii_lowercase()))
            });
            if parts.len() >= 3 && flag {
                parts[2].to_string()
            } else {
                parts.join(" ")
            }
        }
        _ => String::new(),
    }
}

fn codex_patch_files(patch: &str) -> Vec<String> {
    let mut files: Vec<String> = patch
        .lines()
        .filter_map(|line| {
            ["*** Add File: ", "*** Update File: ", "*** Delete File: "]
                .iter()
                .find_map(|prefix| line.strip_prefix(prefix))
        })
        .map(|path| path.trim().to_string())
        .filter(|path| !path.is_empty())
        .collect();
    files.sort();
    files
}

fn codex_files_input(mut input: Map<String, Value>, files: Vec<String>) -> Map<String, Value> {
    if let Some(first) = files.first() {
        input.insert("file_path".into(), Value::String(first.clone()));
        input.insert("files".into(), json!(files));
    }
    input
}

fn codex_input(key: &str, value: String) -> Map<String, Value> {
    let mut input = Map::new();
    input.insert(key.to_string(), Value::String(value));
    input
}

fn codex_output_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(_)) => result_text(value),
        Some(Value::Object(body)) => match body.get("content") {
            Some(Value::String(text)) => text.clone(),
            content => result_text(content.or_else(|| body.get("body"))),
        },
        _ => String::new(),
    }
}

fn codex_item_status(value: Option<&Value>) -> &'static str {
    match value.and_then(Value::as_str) {
        Some("failed") => "failed",
        Some("declined") => "denied",
        Some("in_progress") | Some("inProgress") => "running",
        _ => "completed",
    }
}

fn codex_refused(text: &str) -> bool {
    let lowered = take_chars(text, 500).to_lowercase();
    ["rejected by ", "denied by ", "declined by "].iter().any(|verb| {
        lowered.contains(&format!("{verb}user")) || lowered.contains(&format!("{verb}the user"))
    }) || lowered.contains("the user declined this tool call")
}

fn codex_pictures(count: usize) -> String {
    match count {
        0 => String::new(),
        1 => "[image]".to_string(),
        many => format!("[{many} images]"),
    }
}

fn codex_stamp(timestamp: Option<&Value>) -> &str {
    timestamp.and_then(Value::as_str).unwrap_or("undefined")
}

struct CodexWrapper {
    call_id: String,
    input: String,
    timestamp: Option<Value>,
    nested: bool,
}

pub(crate) struct CodexTranscriptParser {
    session_id: String,
    rows: TranscriptRows,
    pending: Vec<String>,
    wrappers: Vec<CodexWrapper>,
    prompts: Vec<String>,
    saw_items: bool,
    context_tokens: u64,
}

impl CodexTranscriptParser {
    pub(crate) fn new(session_id: String) -> Self {
        Self {
            rows: TranscriptRows::new(session_id.clone()),
            session_id,
            pending: Vec::new(),
            wrappers: Vec::new(),
            prompts: Vec::new(),
            saw_items: false,
            context_tokens: 0,
        }
    }

    #[cfg(test)]
    pub(crate) fn write(&mut self, text: &str) {
        for line in text.split('\n') {
            self.feed_line(line);
        }
    }

    pub(crate) fn feed_line(&mut self, line: &str) {
        let line = line.trim_end_matches(['\n', '\r']);
        if line.trim().is_empty() || !codex_line_may_hold_row(line) {
            return;
        }
        let Ok(Value::Object(entry)) = serde_json::from_str::<Value>(line) else {
            return;
        };
        self.fold(&entry);
    }

    pub(crate) fn items(&self) -> Vec<Value> {
        self.rows.items()
    }

    fn take_delta(&mut self) -> ParserDelta {
        self.rows.take_delta()
    }

    fn fold(&mut self, entry: &Map<String, Value>) {
        let empty = Map::new();
        let payload = as_object(entry.get("payload")).unwrap_or(&empty);
        let timestamp = entry.get("timestamp");
        match entry.get("type").and_then(Value::as_str) {
            Some("event_msg") => self.event(payload, timestamp),
            Some("response_item") => self.response(payload, timestamp),
            Some("compacted") => {
                let id = self.rows.id(&format!("compact-{}", codex_stamp(timestamp)));
                self.rows.put(json!({
                    "id": id,
                    "kind": "compaction",
                    "sessionId": self.session_id,
                    "tokensBefore": self.context_tokens,
                    "summary": payload.get("message").and_then(Value::as_str).unwrap_or(""),
                    "createdAt": clock_label(timestamp),
                }));
                self.context_tokens = 0;
            }
            _ => {}
        }
    }

    fn put_tool(
        &mut self,
        id: String,
        name: &str,
        input: &Map<String, Value>,
        timestamp: Option<&Value>,
        status: &str,
        output: &str,
    ) {
        let description = match input.get("files").and_then(Value::as_array) {
            Some(files) => take_chars(&files.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "), 120),
            None => tool_summary(name, input),
        };
        let mut row = tool_row(&self.session_id, id, name, input, description, timestamp);
        row["status"] = json!(status);
        if !output.is_empty() {
            row["output"] = json!(bounded(output, MAX_TOOL_TEXT));
        }
        self.rows.put(row);
    }

    fn add_wrapper(&mut self, wrapper: CodexWrapper, status: &str, output: &str) {
        let id = self.rows.id(&call_id_part(&wrapper.call_id));
        let input = codex_input("code", wrapper.input);
        self.put_tool(id.clone(), "exec", &input, wrapper.timestamp.as_ref(), status, output);
        self.rows.update(&id, |row| {
            row.insert("description".into(), json!("exec"));
        });
    }

    fn settle(&mut self) {
        for call_id in std::mem::take(&mut self.pending) {
            let id = self.rows.id(&call_id_part(&call_id));
            self.rows.update(&id, |row| {
                if row.get("status").and_then(Value::as_str) == Some("running") {
                    row.insert("status".into(), json!("cancelled"));
                }
            });
        }
        for wrapper in std::mem::take(&mut self.wrappers) {
            if !wrapper.nested {
                self.add_wrapper(wrapper, "cancelled", "");
            }
        }
    }

    fn push_prompt(&mut self, key: &str, text: String, timestamp: Option<&Value>) {
        if text.is_empty() {
            return;
        }
        let id = self.rows.id(key);
        if !self.rows.has(&id) {
            self.prompts.push(id.clone());
        }
        self.rows.put(message_row(&self.session_id, id, "user", text, timestamp));
    }

    fn put_item(
        &mut self,
        call_id: &str,
        name: &str,
        input: Map<String, Value>,
        status: &str,
        output: &str,
        timestamp: Option<&Value>,
    ) {
        let id = self.rows.id(&call_id_part(call_id));
        if self.rows.has(&id) {
            self.rows.update(&id, |row| {
                row.insert("status".into(), json!(status));
                if !output.is_empty() {
                    row.insert("output".into(), json!(bounded(output, MAX_TOOL_TEXT)));
                }
            });
            return;
        }
        for wrapper in &mut self.wrappers {
            wrapper.nested = true;
        }
        self.put_tool(id, name, &input, timestamp, status, output);
    }

    fn roll_back(&mut self, turns: u64) {
        if turns == 0 || self.prompts.is_empty() {
            return;
        }
        let from = self.prompts[self.prompts.len().saturating_sub(turns as usize)].clone();
        let Some(at) = self.rows.position(&from) else {
            return;
        };
        self.rows.truncate(at);
        let rows = &self.rows;
        self.prompts.retain(|id| rows.has(id));
        self.pending.clear();
        self.wrappers.clear();
    }

    fn completed(&mut self, item: &Map<String, Value>, timestamp: Option<&Value>) {
        self.saw_items = true;
        let id = item.get("id").and_then(Value::as_str);
        let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
        if kind == "UserMessage" {
            let content: &[Value] = item.get("content").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
            let part_type = |part: &Value| part.get("type").and_then(Value::as_str).unwrap_or("").to_string();
            let text = content
                .iter()
                .filter(|part| part_type(part) == "text")
                .filter_map(|part| part.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n");
            let pictures = content
                .iter()
                .filter(|part| matches!(part_type(part).as_str(), "image" | "local_image"))
                .count();
            let shown = if text.trim().is_empty() { codex_pictures(pictures) } else { text };
            let key = id.map(str::to_string).unwrap_or_else(|| format!("user-{}", codex_stamp(timestamp)));
            self.push_prompt(&key, shown, timestamp);
            return;
        }
        let Some(id) = id.filter(|id| !id.is_empty()) else {
            return;
        };
        let text = |key: &str| item.get(key).and_then(Value::as_str).unwrap_or("");
        let status = codex_item_status(item.get("status"));
        match kind {
            "CommandExecution" => {
                let input = codex_input("command", codex_shell_script(item.get("command")));
                self.put_item(id, "Bash", input, status, text("aggregated_output"), timestamp);
            }
            "FileChange" => {
                let mut files: Vec<String> = as_object(item.get("changes"))
                    .map(|changes| changes.keys().cloned().collect())
                    .unwrap_or_default();
                files.sort();
                self.put_item(id, "Edit", codex_files_input(Map::new(), files), status, text("stderr"), timestamp);
            }
            "McpToolCall" => {
                let output = as_object(item.get("error"))
                    .and_then(|error| error.get("message"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| codex_output_text(item.get("result")));
                let name = format!("mcp__{}__{}", text("server"), text("tool"));
                let input = as_object(item.get("arguments")).cloned().unwrap_or_default();
                self.put_item(id, &name, input, status, &output, timestamp);
            }
            "ImageView" => {
                let input = codex_input("path", text("path").to_string());
                self.put_item(id, "view_image", input, "completed", "", timestamp);
            }
            "WebSearch" => {
                let input = codex_input("description", text("query").to_string());
                self.put_item(id, "web_search", input, "completed", "", timestamp);
            }
            _ => {}
        }
    }

    fn event(&mut self, payload: &Map<String, Value>, timestamp: Option<&Value>) {
        match payload.get("type").and_then(Value::as_str) {
            Some("item_completed") => {
                if let Some(item) = as_object(payload.get("item")) {
                    self.completed(item, timestamp);
                }
            }
            Some("user_message") => {
                if self.saw_items {
                    return;
                }
                let count = |key: &str| payload.get(key).and_then(Value::as_array).map(Vec::len).unwrap_or(0);
                let pictures = count("images") + count("local_images");
                let text = payload.get("message").and_then(Value::as_str).unwrap_or("").to_string();
                let shown = if text.trim().is_empty() { codex_pictures(pictures) } else { text };
                let mut key = format!("user-{}", codex_stamp(timestamp));
                let mut index = 2;
                while self.rows.has(&self.rows.id(&key)) {
                    key = format!("user-{}-{index}", codex_stamp(timestamp));
                    index += 1;
                }
                self.push_prompt(&key, shown, timestamp);
            }
            Some("task_started") | Some("task_complete") => self.settle(),
            Some("turn_aborted") => {
                self.settle();
                let reason = payload.get("reason").and_then(Value::as_str).unwrap_or("interrupted");
                let content = if reason == "interrupted" {
                    "[Request interrupted by user]"
                } else {
                    reason
                };
                let turn = payload.get("turn_id").and_then(Value::as_str).unwrap_or(codex_stamp(timestamp));
                let id = self.rows.id(&format!("abort-{turn}"));
                self.rows.put(notice_row(&self.session_id, id, "작업 취소됨", content.to_string(), "warning", timestamp));
            }
            Some("error") => {
                let message = payload.get("message").and_then(Value::as_str).unwrap_or("").trim();
                if !message.is_empty() {
                    let id = self.rows.id(&format!("error-{}", codex_stamp(timestamp)));
                    let content = bounded(message, MAX_TOOL_TEXT);
                    self.rows.put(notice_row(&self.session_id, id, "Codex 오류", content, "warning", timestamp));
                }
            }
            Some("token_count") => {
                if let Some(total) = payload
                    .get("info")
                    .and_then(|info| info.get("last_token_usage"))
                    .and_then(|usage| usage.get("total_tokens"))
                    .and_then(Value::as_u64)
                {
                    self.context_tokens = total;
                }
            }
            Some("thread_rolled_back") => {
                self.roll_back(payload.get("num_turns").and_then(Value::as_u64).unwrap_or(0));
            }
            _ => {}
        }
    }

    fn function_call(&mut self, payload: &Map<String, Value>, timestamp: Option<&Value>) {
        let call_id = payload.get("call_id").and_then(Value::as_str).unwrap_or("");
        let name = payload.get("name").and_then(Value::as_str).unwrap_or("");
        if call_id.is_empty() || name.is_empty() {
            return;
        }
        let kind = payload.get("type").and_then(Value::as_str).unwrap_or("");
        let custom = kind == "custom_tool_call";
        let raw = first_str(&[payload.get("arguments"), payload.get("input")]).unwrap_or("");
        if custom && name == "exec" {
            self.wrappers.retain(|wrapper| wrapper.call_id != call_id);
            self.wrappers.push(CodexWrapper {
                call_id: call_id.to_string(),
                input: raw.to_string(),
                timestamp: timestamp.cloned(),
                nested: false,
            });
            return;
        }
        let args = if custom {
            Map::new()
        } else {
            serde_json::from_str::<Value>(raw)
                .ok()
                .and_then(|value| value.as_object().cloned())
                .unwrap_or_default()
        };
        let id = self.rows.id(&call_id_part(call_id));
        if self.rows.has(&id) {
            return;
        }
        if CODEX_SHELL_TOOLS.contains(&name) {
            let command = args.get("cmd").filter(|value| !value.is_null()).or_else(|| args.get("command"));
            let mut input = codex_input("command", codex_shell_script(command));
            if let Some(justification) = args.get("justification").and_then(Value::as_str).filter(|text| !text.is_empty()) {
                input.insert("description".into(), json!(justification));
            }
            self.put_tool(id, "Bash", &input, timestamp, "running", "");
        } else if name == "apply_patch" {
            let patch = first_str(&[args.get("input"), args.get("patch")])
                .unwrap_or(if custom { raw } else { "" })
                .to_string();
            let files = codex_patch_files(&patch);
            let input = codex_files_input(codex_input("command", patch), files);
            self.put_tool(id, "Edit", &input, timestamp, "running", "");
        } else {
            let namespace = payload.get("namespace").and_then(Value::as_str).unwrap_or("");
            let shown = if !namespace.is_empty() && !name.starts_with("mcp__") {
                format!("{}__{name}", namespace.strip_suffix("__").unwrap_or(namespace))
            } else {
                name.to_string()
            };
            let input = if custom { codex_input("input", raw.to_string()) } else { args };
            self.put_tool(id, &shown, &input, timestamp, "running", "");
        }
        self.pending.push(call_id.to_string());
    }

    fn call_output(&mut self, payload: &Map<String, Value>) {
        let call_id = payload.get("call_id").and_then(Value::as_str).unwrap_or("");
        if call_id.is_empty() {
            return;
        }
        let text = codex_output_text(payload.get("output"));
        if let Some(at) = self.wrappers.iter().position(|wrapper| wrapper.call_id == call_id) {
            let wrapper = self.wrappers.remove(at);
            if !wrapper.nested {
                let status = if text.starts_with("Script failed") { "failed" } else { "completed" };
                self.add_wrapper(wrapper, status, &text);
            }
            return;
        }
        let id = self.rows.id(&call_id_part(call_id));
        if !self.rows.has(&id) {
            return;
        }
        self.pending.retain(|pending| pending != call_id);
        let refused = codex_refused(&text);
        let unsuccessful = payload
            .get("output")
            .and_then(|output| output.get("success"))
            .and_then(Value::as_bool)
            == Some(false);
        self.rows.update(&id, |row| {
            if row.get("status").and_then(Value::as_str) == Some("running") {
                let status = if refused {
                    "denied"
                } else if unsuccessful {
                    "failed"
                } else {
                    "completed"
                };
                row.insert("status".into(), json!(status));
            }
            let held = row.get("output").and_then(Value::as_str).is_some_and(|output| !output.is_empty());
            if !held && !text.is_empty() {
                row.insert("output".into(), json!(bounded(&text, MAX_TOOL_TEXT)));
            }
        });
    }

    fn response(&mut self, payload: &Map<String, Value>, timestamp: Option<&Value>) {
        let id = payload.get("id").and_then(Value::as_str);
        match payload.get("type").and_then(Value::as_str) {
            Some("message") => {
                if payload.get("role").and_then(Value::as_str) != Some("assistant") {
                    return;
                }
                let Some(content) = payload.get("content").and_then(Value::as_array) else {
                    return;
                };
                let text = content
                    .iter()
                    .filter(|part| part.get("type").and_then(Value::as_str) == Some("output_text"))
                    .filter_map(|part| part.get("text").and_then(Value::as_str))
                    .collect::<String>();
                if !text.is_empty() {
                    let key = id.map(str::to_string).unwrap_or_else(|| format!("assistant-{}", codex_stamp(timestamp)));
                    let row_id = self.rows.id(&key);
                    self.rows.put(message_row(&self.session_id, row_id, "assistant", text, timestamp));
                }
            }
            Some("reasoning") => {
                let text = payload
                    .get("summary")
                    .and_then(Value::as_array)
                    .map(|parts| {
                        parts
                            .iter()
                            .filter_map(|part| part.get("text").and_then(Value::as_str))
                            .collect::<Vec<_>>()
                            .join("\n\n")
                    })
                    .unwrap_or_default();
                if !text.trim().is_empty() {
                    let key = id.map(str::to_string).unwrap_or_else(|| format!("reasoning-{}", codex_stamp(timestamp)));
                    let row_id = self.rows.id(&key);
                    self.rows.put(thought_row(&self.session_id, row_id, text, timestamp));
                }
            }
            Some("function_call") | Some("custom_tool_call") => self.function_call(payload, timestamp),
            Some("function_call_output") | Some("custom_tool_call_output") => self.call_output(payload),
            Some("local_shell_call") => {
                if let Some(call_id) = first_str(&[payload.get("call_id"), payload.get("id")]).filter(|value| !value.is_empty()) {
                    let command = payload.get("action").and_then(|action| action.get("command"));
                    let input = codex_input("command", codex_shell_script(command));
                    let status = codex_item_status(payload.get("status"));
                    self.put_item(call_id, "Bash", input, status, "", timestamp);
                }
            }
            Some("web_search_call") => {
                let query = payload
                    .get("action")
                    .and_then(|action| action.get("query"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let input = codex_input("description", query.to_string());
                let key = id.map(str::to_string).unwrap_or_else(|| format!("search-{}", codex_stamp(timestamp)));
                self.put_item(&key, "web_search", input, "completed", "", timestamp);
            }
            _ => {}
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
    let mut parser = OmpTranscriptParser::new_unbounded(session_id.to_string());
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
    let mut parser = ClaudeTranscriptParser::new_unbounded(session_id.to_string());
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
    Codex(CodexTranscriptParser),
}

impl AnyParser {
    fn new(format: &str, session_id: String) -> Self {
        match format {
            "omp" => Self::Omp(OmpTranscriptParser::new(session_id)),
            "codex" => Self::Codex(CodexTranscriptParser::new(session_id)),
            _ => Self::Claude(ClaudeTranscriptParser::new(session_id)),
        }
    }

    fn feed_line(&mut self, line: &str) {
        match self {
            Self::Claude(parser) => parser.feed_line(line),
            Self::Omp(parser) => parser.feed_line(line),
            Self::Codex(parser) => parser.feed_line(line),
        }
    }

    fn cwd(&self) -> Option<&str> {
        match self {
            Self::Claude(parser) => parser.cwd(),
            Self::Omp(_) | Self::Codex(_) => None,
        }
    }

    fn take_cwd_changed(&mut self) -> bool {
        match self {
            Self::Claude(parser) => parser.take_cwd_changed(),
            Self::Omp(_) | Self::Codex(_) => false,
        }
    }

    fn take_delta(&mut self) -> ParserDelta {
        match self {
            Self::Claude(parser) => parser.take_delta(),
            Self::Omp(parser) => parser.take_delta(),
            Self::Codex(parser) => parser.take_delta(),
        }
    }

    fn items(&self) -> Vec<Value> {
        match self {
            Self::Claude(parser) => parser.items(),
            Self::Omp(parser) => parser.items(),
            Self::Codex(parser) => parser.items(),
        }
    }
}

struct StoredFollower {
    location_key: String,
    identity: Option<String>,
    offset: u64,
    torn: bool,
    pending_line: Vec<u8>,
    version: u64,
    revision: Option<String>,
    parser: AnyParser,
}

impl StoredFollower {
    fn new(format: &str, session_id: String) -> Self {
        Self {
            location_key: String::new(),
            identity: None,
            offset: 0,
            torn: false,
            pending_line: Vec::new(),
            version: 0,
            revision: None,
            parser: AnyParser::new(format, session_id),
        }
    }
}

struct RegistryEntry {
    follower: Arc<Mutex<StoredFollower>>,
    touched: u64,
}

#[derive(Default)]
struct FollowerRegistry {
    followers: HashMap<String, RegistryEntry>,
    clock: u64,
}

impl FollowerRegistry {
    fn touch(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }

    fn prune(&mut self) -> Vec<Arc<Mutex<StoredFollower>>> {
        let mut evicted = Vec::new();
        while self.followers.len() > MAX_STORED_FOLLOWERS {
            let oldest = self
                .followers
                .iter()
                .min_by_key(|(_, entry)| entry.touched)
                .map(|(key, _)| key.clone());
            if let Some(key) = oldest {
                if let Some(removed) = self.followers.remove(&key) {
                    evicted.push(removed.follower);
                }
            } else {
                break;
            }
        }
        evicted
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
    let since_revision = request
        .get("sinceRevision")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let resolved = crate::terminal::resolve_allowed_transcript_file(home, request)?;
    let Some((canonical, shown, size, identity)) = resolved else {
        let removed_arc = {
            let mut reg = FOLLOWERS.lock().map_err(|_| "follower lock poisoned".to_string())?;
            reg.followers.remove(session_id).map(|entry| entry.follower)
        };
        let removed = removed_arc.is_some();
        drop(removed_arc);
        return Ok(json!({
            "missing": true,
            "changed": removed,
            "items": [],
        }));
    };
    let location_key = format!("{format}:{shown}");
    let (follower_arc, evicted) = {
        let mut reg = FOLLOWERS.lock().map_err(|_| "follower lock poisoned".to_string())?;
        let touched = reg.touch();
        let entry = reg
            .followers
            .entry(session_id.to_string())
            .or_insert_with(|| RegistryEntry {
                follower: Arc::new(Mutex::new(StoredFollower::new(format, session_id.to_string()))),
                touched,
            });
        entry.touched = touched;
        let arc = Arc::clone(&entry.follower);
        let evicted = reg.prune();
        (arc, evicted)
    };
    drop(evicted);

    let mut follower_guard = follower_arc
        .lock()
        .map_err(|_| "session follower lock poisoned".to_string())?;
    let follower = &mut *follower_guard;
    let prev_revision = follower.revision.clone();
    let moved = follower.location_key != location_key;
    let mut reset = false;
    if moved || follower.identity.as_deref() != Some(identity.as_str()) || size < follower.offset {
        follower.location_key = location_key.clone();
        follower.identity = Some(identity.clone());
        follower.offset = size.saturating_sub(initial_bytes);
        follower.torn = follower.offset > 0;
        follower.pending_line.clear();
        follower.parser = AnyParser::new(format, session_id.to_string());
        reset = true;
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
            follower.offset += read as u64;
            if !buf.ends_with(b"\n") {
                if !follower.torn {
                    if follower.pending_line.len().saturating_add(buf.len()) > MAX_PENDING_LINE_BYTES {
                        follower.pending_line.clear();
                        follower.torn = true;
                    } else {
                        follower.pending_line.extend_from_slice(&buf);
                    }
                }
                break;
            }
            if follower.torn {
                follower.torn = false;
                follower.pending_line.clear();
                continue;
            }
            if !follower.pending_line.is_empty() {
                if follower.pending_line.len().saturating_add(buf.len()) > MAX_PENDING_LINE_BYTES {
                    follower.pending_line.clear();
                    continue;
                }
                follower.pending_line.extend_from_slice(&buf);
                let line = String::from_utf8_lossy(&follower.pending_line);
                follower.parser.feed_line(&line);
                follower.pending_line.clear();
            } else {
                let line = String::from_utf8_lossy(&buf);
                follower.parser.feed_line(&line);
            }
        }
    }
    let delta = follower.parser.take_delta();
    let cwd_changed = follower.parser.take_cwd_changed();
    let content_changed = reset || cwd_changed || !matches!(delta, ParserDelta::Unchanged);
    if content_changed || follower.revision.is_none() {
        follower.version += 1;
        follower.revision = Some(format!("{location_key}:{identity}:{}", follower.version));
    }
    let revision_matches = since_revision.is_some()
        && prev_revision.is_some()
        && since_revision == prev_revision.as_deref();
    let revision_mismatch = since_revision.is_some() && !revision_matches;
    let revision = follower.revision.clone().unwrap_or_default();
    let result = if !content_changed && !revision_mismatch {
        json!({
            "changed": false,
            "revision": revision,
        })
    } else if !reset && revision_matches {
        match delta {
            ParserDelta::Diff {
                upserts,
                removed_ids,
            } => {
                let mut value = json!({
                    "changed": true,
                    "revision": revision,
                    "delta": true,
                    "upserts": upserts,
                    "removedIds": removed_ids,
                });
                if cwd_changed {
                    if let Some(cwd) = follower.parser.cwd() {
                        value["cwd"] = Value::String(cwd.to_string());
                    }
                }
                value
            }
            ParserDelta::Unchanged => {
                let mut value = json!({
                    "changed": true,
                    "revision": revision,
                    "delta": true,
                    "upserts": [],
                    "removedIds": [],
                });
                if let Some(cwd) = follower.parser.cwd() {
                    value["cwd"] = Value::String(cwd.to_string());
                }
                value
            }
            ParserDelta::Reset => {
                let mut value = json!({
                    "changed": true,
                    "revision": revision,
                    "items": follower.parser.items(),
                });
                if let Some(cwd) = follower.parser.cwd() {
                    value["cwd"] = Value::String(cwd.to_string());
                }
                value
            }
        }
    } else {
        let mut value = json!({
            "changed": true,
            "revision": revision,
            "items": follower.parser.items(),
        });
        if let Some(cwd) = follower.parser.cwd() {
            value["cwd"] = Value::String(cwd.to_string());
        }
        value
    };
    Ok(result)
}

pub(crate) fn forget_terminal_transcript(session_id: &str) {
    let removed = FOLLOWERS
        .lock()
        .ok()
        .and_then(|mut reg| reg.followers.remove(session_id));
    drop(removed);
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
    identity: Option<String>,
    offset: u64,
    len: u64,
    modified_nanos: u128,
    pending_line: Vec<u8>,
    parser: OmpTranscriptParser,
    items: Vec<Value>,
}

struct OmpCacheEntry {
    session: Arc<Mutex<CachedOmpSession>>,
    touched: u64,
}

#[derive(Default)]
struct OmpSessionCache {
    entries: HashMap<(PathBuf, String), OmpCacheEntry>,
    clock: u64,
}

impl OmpSessionCache {
    fn touch(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }

    fn prune(&mut self) -> Vec<Arc<Mutex<CachedOmpSession>>> {
        let mut evicted = Vec::new();
        while self.entries.len() > MAX_CACHED_OMP_SESSIONS {
            let oldest = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.touched)
                .map(|(key, _)| key.clone());
            if let Some(key) = oldest {
                if let Some(removed) = self.entries.remove(&key) {
                    evicted.push(removed.session);
                }
            } else {
                break;
            }
        }
        evicted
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

#[cfg(unix)]
fn file_identity(meta: &fs::Metadata) -> String {
    format!("{}:{}", meta.dev(), meta.ino())
}

#[cfg(not(unix))]
fn file_identity(meta: &fs::Metadata) -> String {
    meta.created()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos().to_string())
        .unwrap_or_default()
}

fn read_omp_lines_from(
    path: &Path,
    start_offset: u64,
    target_len: u64,
    pending_line: &mut Vec<u8>,
    parser: &mut OmpTranscriptParser,
) -> Result<u64, String> {
    let mut offset = start_offset;
    if target_len <= offset {
        return Ok(offset);
    }
    let mut file = File::open(path).map_err(|error| format!("read omp session file: {error}"))?;
    if offset > 0 {
        file.seek(SeekFrom::Start(offset))
            .map_err(|error| format!("seek omp session file: {error}"))?;
    }
    let to_read = target_len - offset;
    let mut reader = BufReader::with_capacity(64 * 1024, file.take(to_read));
    let mut buf = Vec::with_capacity(4096);
    loop {
        buf.clear();
        let read = reader
            .read_until(b'\n', &mut buf)
            .map_err(|error| format!("read omp session file: {error}"))?;
        if read == 0 {
            break;
        }
        offset += read as u64;
        if buf.ends_with(b"\n") {
            if !pending_line.is_empty() {
                if pending_line.len().saturating_add(buf.len()) <= MAX_PENDING_LINE_BYTES {
                    pending_line.extend_from_slice(&buf);
                    let line = String::from_utf8_lossy(pending_line);
                    parser.feed_line(&line);
                }
                pending_line.clear();
            } else {
                let line = String::from_utf8_lossy(&buf);
                parser.feed_line(&line);
            }
        } else {
            if pending_line.len().saturating_add(buf.len()) <= MAX_PENDING_LINE_BYTES {
                pending_line.extend_from_slice(&buf);
                let candidate = String::from_utf8_lossy(pending_line);
                if serde_json::from_str::<Value>(candidate.trim())
                    .ok()
                    .is_some_and(|value| value.is_object())
                {
                    parser.feed_line(&candidate);
                    pending_line.clear();
                }
            } else {
                pending_line.clear();
            }
            break;
        }
    }
    Ok(offset)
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
    let identity = file_identity(&info);
    let cache_key = (resolved.clone(), session_id.to_string());
    let (entry_arc, evicted) = {
        let mut cache = OMP_SESSION_CACHE
            .lock()
            .map_err(|_| "omp session cache lock poisoned".to_string())?;
        let touched = cache.touch();
        let entry = cache.entries.entry(cache_key).or_insert_with(|| OmpCacheEntry {
            session: Arc::new(Mutex::new(CachedOmpSession {
                identity: None,
                offset: 0,
                len: 0,
                modified_nanos: 0,
                pending_line: Vec::new(),
                parser: OmpTranscriptParser::new_unbounded(session_id.to_string()),
                items: Vec::new(),
            })),
            touched,
        });
        entry.touched = touched;
        let arc = Arc::clone(&entry.session);
        let evicted = cache.prune();
        (arc, evicted)
    };
    drop(evicted);

    let mut guard = entry_arc
        .lock()
        .map_err(|_| "omp session entry lock poisoned".to_string())?;
    let entry = &mut *guard;
    let same_identity = entry.identity.as_deref() == Some(identity.as_str());
    if same_identity && entry.len == len && entry.modified_nanos == mod_nanos {
        return select_transcript_page(&entry.items, before_id, around_id);
    }
    if same_identity && len > entry.len && entry.offset <= len {
        match read_omp_lines_from(
            &resolved,
            entry.offset,
            len,
            &mut entry.pending_line,
            &mut entry.parser,
        ) {
            Ok(next_offset) => {
                entry.offset = next_offset;
                entry.len = len;
                entry.modified_nanos = mod_nanos;
                entry.items = entry.parser.items();
                return select_transcript_page(&entry.items, before_id, around_id);
            }
            Err(error) => {
                entry.identity = None;
                return Err(error);
            }
        }
    }
    let mut parser = OmpTranscriptParser::new_unbounded(session_id.to_string());
    let mut pending_line = Vec::new();
    let next_offset = read_omp_lines_from(&resolved, 0, len, &mut pending_line, &mut parser)?;
    let items = parser.items();
    let page = select_transcript_page(&items, before_id, around_id)?;
    entry.identity = Some(identity);
    entry.offset = next_offset;
    entry.len = len;
    entry.modified_nanos = mod_nanos;
    entry.pending_line = pending_line;
    entry.parser = parser;
    entry.items = items;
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
        let home = std::env::temp_dir().join(format!("themis-te-{}-{stamp}", std::process::id()));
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
        let root = std::env::temp_dir().join(format!("themis-page-{}-{stamp}", std::process::id()));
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

    fn codex(kind: &str, payload: Value) -> String {
        line(json!({"timestamp": AT, "type": kind, "payload": payload}))
    }

    fn codex_event(payload: Value) -> String {
        codex("event_msg", payload)
    }

    fn codex_response(payload: Value) -> String {
        codex("response_item", payload)
    }

    fn codex_item(item: Value) -> String {
        codex_event(json!({"type": "item_completed", "item": item}))
    }

    fn codex_line(kind: &str, payload: &str) -> String {
        format!("{{\"timestamp\":\"{AT}\",\"type\":\"{kind}\",\"payload\":{payload}}}\n")
    }

    fn codex_said(role: &str, text: &str, id: Option<&str>) -> String {
        let part = if role == "assistant" { "output_text" } else { "input_text" };
        let mut payload = json!({"type": "message", "role": role, "content": [{"type": part, "text": text}]});
        if let Some(id) = id {
            payload["id"] = json!(id);
        }
        codex_response(payload)
    }

    fn codex_user(id: &str, text: &str) -> String {
        codex_item(json!({"type": "UserMessage", "id": id, "content": [{"type": "text", "text": text, "text_elements": []}]}))
    }

    fn codex_call(call_id: &str, name: &str, args: Value) -> String {
        codex_response(json!({"type": "function_call", "call_id": call_id, "name": name, "arguments": args.to_string()}))
    }

    fn codex_output(call_id: &str, value: &str) -> String {
        codex_response(json!({"type": "function_call_output", "call_id": call_id, "output": value}))
    }

    fn codex_custom(call_id: &str, input: &str) -> String {
        codex_response(json!({"type": "custom_tool_call", "call_id": call_id, "name": "exec", "input": input}))
    }

    fn codex_custom_output(call_id: &str, text: &str) -> String {
        codex_response(json!({"type": "custom_tool_call_output", "call_id": call_id, "output": [{"type": "input_text", "text": text}]}))
    }

    fn codex_command(id: &str, script: &str, status: &str, output: &str) -> String {
        let exit = if status == "completed" { 0 } else { 1 };
        codex_item(json!({"type": "CommandExecution", "id": id, "command": ["/bin/zsh", "-lc", script], "aggregated_output": output, "exit_code": exit, "status": status}))
    }

    fn codex_turns() -> String {
        [
            codex_line("session_meta", &json!({"id": "thread-1", "cwd": "/work/demo", "base_instructions": {"text": "SYSTEM-SECRET"}}).to_string()),
            codex_line("event_msg", &json!({"type": "task_started", "turn_id": "turn-1"}).to_string()),
            codex_said("developer", "DEVELOPER-SECRET", None),
            codex_said("user", "# AGENTS.md instructions for /work/demo\nAGENTS-SECRET", None),
            codex_said("user", "<environment_context>ENV-SECRET</environment_context>", None),
            codex("turn_context", json!({"turn_id": "turn-1", "cwd": "/work/demo"})),
            codex("world_state", json!({"full": true, "state": {"note": "STATE-SECRET"}})),
            codex_said("user", "List the files", None),
            codex_user("u1", "List the files"),
            codex_response(json!({"type": "reasoning", "id": "rs_1", "summary": [{"type": "summary_text", "text": "Plan the listing."}], "encrypted_content": "CIPHER-SECRET"})),
            codex_item(json!({"type": "Reasoning", "id": "rs_1", "summary_text": ["Plan the listing."], "raw_content": []})),
            codex_said("assistant", "Running ls.", Some("msg_1")),
            codex_item(json!({"type": "AgentMessage", "id": "msg_1", "content": [{"type": "Text", "text": "Running ls."}]})),
            codex_custom("call_1", "const r = await tools.exec_command({ cmd: \"ls\" })"),
            codex_command("exec-1", "ls", "completed", "a.txt\n"),
            codex_custom_output("call_1", "Script completed\nOutput:\na.txt"),
            codex_custom("call_2", "text(1 + 1)"),
            codex_custom_output("call_2", "2"),
            codex_call("call_3", "exec_command", json!({"cmd": "cat a.txt"})),
            codex_output("call_3", "hello"),
            codex_item(json!({"type": "FileChange", "id": "exec-2", "changes": {"/work/demo/a.txt": {"type": "update"}}, "status": "completed"})),
            codex_item(json!({"type": "McpToolCall", "id": "exec-3", "server": "docs", "tool": "search", "arguments": {"q": "x"}, "result": {"content": [{"type": "text", "text": "found"}]}, "status": "completed"})),
            codex_said("assistant", "Two files.", Some("msg_2")),
            codex_event(json!({"type": "token_count", "info": {"last_token_usage": {"total_tokens": 41234}}})),
            codex_event(json!({"type": "task_complete", "turn_id": "turn-1", "last_agent_message": "Two files."})),
            codex("compacted", json!({"message": "Summary of work", "replacement_history": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "HISTORY-SECRET"}]}]})),
            codex_event(json!({"type": "task_started", "turn_id": "turn-2"})),
            codex_user("u2", "Delete it"),
            codex_call("call_4", "exec_command", json!({"cmd": "rm a.txt"})),
            codex_event(json!({"type": "turn_aborted", "turn_id": "turn-2", "reason": "interrupted"})),
        ]
        .concat()
    }

    #[test]
    fn codex_parser_matches_the_typescript_rows() {
        let mut parser = CodexTranscriptParser::new("terminal-test".into());
        parser.write(&codex_turns());
        let items = parser.items();
        let pairs: Vec<(String, String)> = items
            .iter()
            .map(|item| (item["id"].as_str().unwrap().to_string(), item["kind"].as_str().unwrap().to_string()))
            .collect();
        let expected: Vec<(String, String)> = [
            ("u1", "message"),
            ("rs_1", "thought"),
            ("msg_1", "message"),
            ("exec-1", "tool"),
            ("call_2", "tool"),
            ("call_3", "tool"),
            ("exec-2", "tool"),
            ("exec-3", "tool"),
            ("msg_2", "message"),
            ("compact-2026-11-24T06:23:32.153Z", "compaction"),
            ("u2", "message"),
            ("call_4", "tool"),
            ("abort-turn-2", "notice"),
        ]
        .iter()
        .map(|(id, kind)| (format!("terminal-test:{id}"), kind.to_string()))
        .collect();
        assert_eq!(pairs, expected);
        assert_eq!(items[0]["content"], json!("List the files"));
        assert_eq!(items[1]["content"], json!("Plan the listing."));
        assert_eq!(items[2]["content"], json!("Running ls."));
        assert_eq!(items[3]["name"], json!("bash"));
        assert_eq!(items[3]["description"], json!("ls"));
        assert_eq!(items[3]["status"], json!("completed"));
        assert_eq!(items[3]["output"], json!("a.txt\n"));
        assert_eq!(items[3]["command"], json!("{\n  \"command\": \"ls\"\n}"));
        assert_eq!(items[4]["name"], json!("exec"));
        assert_eq!(items[4]["output"], json!("2"));
        assert_eq!(items[5]["description"], json!("cat a.txt"));
        assert_eq!(items[5]["status"], json!("completed"));
        assert_eq!(items[5]["output"], json!("hello"));
        assert_eq!(items[6]["name"], json!("edit"));
        assert_eq!(items[6]["targetPath"], json!("/work/demo/a.txt"));
        assert_eq!(items[7]["name"], json!("mcp__docs__search"));
        assert_eq!(items[7]["output"], json!("found"));
        assert_eq!(items[9]["tokensBefore"], json!(41234));
        assert_eq!(items[9]["summary"], json!("Summary of work"));
        assert_eq!(items[11]["status"], json!("cancelled"));
        assert_eq!(items[12]["title"], json!("작업 취소됨"));
        assert_eq!(items[12]["content"], json!("[Request interrupted by user]"));
        assert!(!serde_json::to_string(&items).unwrap().contains("SECRET"));
    }

    #[test]
    fn codex_parser_reads_plain_user_events_rollbacks_and_declines() {
        let mut parser = CodexTranscriptParser::new("s".into());
        parser.write(&[
            codex_said("user", "<environment_context>ENV-SECRET</environment_context>", None),
            codex_event(json!({"type": "user_message", "message": "first"})),
            codex_said("assistant", "one", Some("m1")),
            codex_event(json!({"type": "user_message", "message": "second"})),
            codex_said("assistant", "two", Some("m2")),
            codex_event(json!({"type": "thread_rolled_back", "num_turns": 1})),
            codex_event(json!({"type": "error", "message": "usage limit reached"})),
        ]
        .concat());
        let items = parser.items();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["content"], json!("first"));
        assert_eq!(items[1]["id"], json!("s:m1"));
        assert_eq!(items[2]["title"], json!("Codex 오류"));
        assert_eq!(items[2]["content"], json!("usage limit reached"));

        let mut commands = CodexTranscriptParser::new("s".into());
        commands.write(&[
            codex_command("exec-9", "rm x", "declined", ""),
            codex_command("exec-10", "false", "failed", "boom"),
            codex_item(json!({"type": "UserMessage", "id": "p1", "content": [{"type": "local_image", "path": "/tmp/a.png"}]})),
        ]
        .concat());
        let items = commands.items();
        assert_eq!(items[0]["status"], json!("denied"));
        assert_eq!(items[1]["status"], json!("failed"));
        assert_eq!(items[1]["output"], json!("boom"));
        assert_eq!(items[2]["content"], json!("[image]"));
    }

    #[test]
    fn sync_terminal_transcript_incremental_delta_partial_lines_and_non_display_skip() {
        use std::io::Write;

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        let home = std::env::temp_dir().join(format!("themis-te-delta-{}-{stamp}", std::process::id()));
        let folder = home.join(".claude").join("projects").join("-work");
        fs::create_dir_all(&folder).unwrap();
        let file = folder.join("delta.jsonl");
        let first = claude_prompt("u1", None, json!("hello"));
        fs::write(&file, &first).unwrap();

        let r1 = sync_terminal_transcript(
            &home,
            &json!({"sessionId": "te-delta-1", "format": "claude", "path": file}),
        )
        .unwrap();
        assert_eq!(r1["changed"], json!(true));
        assert!(r1.get("delta").is_none());
        assert_eq!(r1["items"].as_array().unwrap().len(), 1);
        let rev1 = r1["revision"].as_str().unwrap().to_string();

        {
            let mut f = fs::OpenOptions::new().append(true).open(&file).unwrap();
            f.write_all(line(json!({"type": "progress", "pct": 42})).as_bytes()).unwrap();
        }
        let r2 = sync_terminal_transcript(
            &home,
            &json!({"sessionId": "te-delta-1", "format": "claude", "path": file, "sinceRevision": rev1}),
        )
        .unwrap();
        assert_eq!(r2["changed"], json!(false));
        assert_eq!(r2["revision"], json!(rev1));
        assert!(r2.get("items").is_none());
        assert!(r2.get("upserts").is_none());

        {
            let mut f = fs::OpenOptions::new().append(true).open(&file).unwrap();
            f.write_all(claude_answer("a1", "u1", json!([{"type": "text", "text": "world"}])).as_bytes())
                .unwrap();
        }
        let r3 = sync_terminal_transcript(
            &home,
            &json!({"sessionId": "te-delta-1", "format": "claude", "path": file, "sinceRevision": rev1}),
        )
        .unwrap();
        assert_eq!(r3["changed"], json!(true));
        assert_eq!(r3["delta"], json!(true));
        assert!(r3.get("items").is_none());
        assert_eq!(r3["upserts"].as_array().unwrap().len(), 1);
        assert_eq!(r3["upserts"][0]["content"], json!("world"));
        assert_eq!(r3["removedIds"], json!([]));
        let rev2 = r3["revision"].as_str().unwrap().to_string();
        assert_ne!(rev2, rev1);

        let full_next = claude_answer("a2", "a1", json!([{"type": "text", "text": "split line"}]));
        let split_at = full_next.len() / 2;
        {
            let mut f = fs::OpenOptions::new().append(true).open(&file).unwrap();
            f.write_all(&full_next.as_bytes()[..split_at]).unwrap();
        }
        let r4 = sync_terminal_transcript(
            &home,
            &json!({"sessionId": "te-delta-1", "format": "claude", "path": file, "sinceRevision": rev2}),
        )
        .unwrap();
        assert_eq!(r4["changed"], json!(false));
        let r4_repeat = sync_terminal_transcript(
            &home,
            &json!({"sessionId": "te-delta-1", "format": "claude", "path": file, "sinceRevision": rev2}),
        )
        .unwrap();
        assert_eq!(r4_repeat["changed"], json!(false));

        {
            let mut f = fs::OpenOptions::new().append(true).open(&file).unwrap();
            f.write_all(&full_next.as_bytes()[split_at..]).unwrap();
        }
        let r5 = sync_terminal_transcript(
            &home,
            &json!({"sessionId": "te-delta-1", "format": "claude", "path": file, "sinceRevision": rev2}),
        )
        .unwrap();
        assert_eq!(r5["changed"], json!(true));
        assert_eq!(r5["delta"], json!(true));
        assert_eq!(r5["upserts"].as_array().unwrap().len(), 1);
        assert_eq!(r5["upserts"][0]["content"], json!("split line"));
        let rev3 = r5["revision"].as_str().unwrap().to_string();

        let r_stale = sync_terminal_transcript(
            &home,
            &json!({"sessionId": "te-delta-1", "format": "claude", "path": file, "sinceRevision": "stale-rev"}),
        )
        .unwrap();
        assert_eq!(r_stale["changed"], json!(true));
        assert!(r_stale.get("delta").is_none());
        assert_eq!(r_stale["items"].as_array().unwrap().len(), 3);

        {
            let mut f = fs::OpenOptions::new().append(true).open(&file).unwrap();
            f.write_all(
                claude_prompt(
                    "c1",
                    Some("a2"),
                    json!("<command-name>/clear</command-name>"),
                )
                .as_bytes(),
            )
            .unwrap();
        }
        let r_clear = sync_terminal_transcript(
            &home,
            &json!({"sessionId": "te-delta-1", "format": "claude", "path": file, "sinceRevision": rev3}),
        )
        .unwrap();
        assert_eq!(r_clear["changed"], json!(true));
        assert!(r_clear.get("delta").is_none());
        assert_eq!(r_clear["items"].as_array().unwrap().len(), 0);

        forget_terminal_transcript("te-delta-1");
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn transcript_rows_enforces_budget_and_preserves_live_items() {
        let mut rows = TranscriptRows::with_limits("s".into(), 3, usize::MAX);
        let input = Map::new();
        rows.put(tool_row("s", "s:t1".into(), "Bash", &input, "ls".into(), None));
        rows.put(message_row("s", "s:m1".into(), "user", "one".into(), None));
        rows.put(message_row("s", "s:m2".into(), "assistant", "two".into(), None));
        rows.put(message_row("s", "s:m3".into(), "user", "three".into(), None));
        rows.put(message_row("s", "s:m4".into(), "assistant", "four".into(), None));

        let items = rows.items();
        let ids: Vec<&str> = items.iter().map(|item| item["id"].as_str().unwrap()).collect();
        assert_eq!(ids, vec!["s:t1", "s:m3", "s:m4"]);
        assert!(rows.has("s:t1"));
        assert!(!rows.has("s:m1"));
        assert!(!rows.has("s:m2"));
        assert_eq!(rows.position("s:t1"), Some(0));
        assert_eq!(rows.position("s:m3"), Some(1));
        assert_eq!(rows.position("s:m4"), Some(2));

        match rows.take_delta() {
            ParserDelta::Diff {
                upserts,
                removed_ids,
            } => {
                assert_eq!(upserts.len(), 3);
                assert!(removed_ids.contains(&"s:m1".to_string()));
                assert!(removed_ids.contains(&"s:m2".to_string()));
            }
            _ => panic!("expected diff delta"),
        }

        let mut byte_rows = TranscriptRows::with_limits("s".into(), 100, 900);
        let body = "x".repeat(250);
        for i in 0..5 {
            byte_rows.put(message_row(
                "s",
                format!("s:b{i}"),
                "assistant",
                body.clone(),
                None,
            ));
        }
        assert!(byte_rows.items().len() <= 2);
        assert!(byte_rows.total_bytes <= 900);
    }

    #[test]
    fn omp_session_page_incrementally_parses_appends_and_resets_on_truncate() {
        use std::io::Write;

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        let root = std::env::temp_dir().join(format!("themis-omp-inc-{}-{stamp}", std::process::id()));
        let folder = root.join("sessions").join("-w");
        fs::create_dir_all(&folder).unwrap();
        let file = folder.join("inc.jsonl");

        let turn1 = format!(
            "{}{}",
            omp_entry("u1", None, json!({"role": "user", "content": "q1"})),
            omp_entry("a1", Some("u1"), json!({"role": "assistant", "content": [{"type": "text", "text": "ans1"}]})),
        );
        let turn2 = format!(
            "{}{}",
            omp_entry("u2", Some("a1"), json!({"role": "user", "content": "q2"})),
            omp_entry("a2", Some("u2"), json!({"role": "assistant", "content": [{"type": "text", "text": "ans2"}]})),
        );
        fs::write(&file, format!("{turn1}{turn2}")).unwrap();

        let p1 = parse_omp_session_page(&root, &file, "s-inc", None, None).unwrap();
        assert_eq!(p1["items"].as_array().unwrap().len(), 4);
        assert_eq!(p1["lastId"], json!("s-inc:a2:0"));

        let turn3 = format!(
            "{}{}",
            omp_entry("u3", Some("a2"), json!({"role": "user", "content": "q3"})),
            omp_entry("a3", Some("u3"), json!({"role": "assistant", "content": [{"type": "text", "text": "ans3"}]})),
        );
        {
            let mut f = fs::OpenOptions::new().append(true).open(&file).unwrap();
            f.write_all(turn3.as_bytes()).unwrap();
        }
        let p2 = parse_omp_session_page(&root, &file, "s-inc", None, None).unwrap();
        assert_eq!(p2["items"].as_array().unwrap().len(), 6);
        assert_eq!(p2["lastId"], json!("s-inc:a3:0"));

        fs::write(&file, &turn1).unwrap();
        let p3 = parse_omp_session_page(&root, &file, "s-inc", None, None).unwrap();
        assert_eq!(p3["items"].as_array().unwrap().len(), 2);
        assert_eq!(p3["lastId"], json!("s-inc:a1:0"));

        let _ = fs::remove_dir_all(root);
    }
}
