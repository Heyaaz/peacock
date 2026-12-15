use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD};
use base64::Engine;
use serde::Serialize;
use serde_json::{Map, Value};

pub const MAX_LINE_BYTES: usize = 80 * 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

pub struct LineFramer {
    buffer: Vec<u8>,
    max: usize,
    discarding: bool,
}

impl LineFramer {
    pub fn new(max: usize) -> Self {
        Self {
            buffer: Vec::new(),
            max,
            discarding: false,
        }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Vec<Vec<u8>> {
        let mut lines = Vec::new();
        let mut start = 0usize;
        for index in 0..chunk.len() {
            if chunk[index] != b'\n' {
                continue;
            }
            let segment = &chunk[start..index];
            start = index + 1;
            if self.discarding {
                self.discarding = false;
                continue;
            }
            if self.buffer.len().saturating_add(segment.len()) > self.max {
                self.buffer.clear();
                continue;
            }
            self.buffer.extend_from_slice(segment);
            let line = std::mem::take(&mut self.buffer);
            if let Some(trimmed) = trim_ascii(&line) {
                lines.push(trimmed.to_vec());
            }
        }
        let tail = &chunk[start..];
        if !tail.is_empty() {
            if self.discarding {
                return lines;
            }
            if self.buffer.len().saturating_add(tail.len()) > self.max {
                self.buffer.clear();
                self.discarding = true;
            } else {
                self.buffer.extend_from_slice(tail);
            }
        }
        lines
    }
}

fn trim_ascii(bytes: &[u8]) -> Option<&[u8]> {
    let start = bytes
        .iter()
        .position(|byte| !byte.is_ascii_whitespace())
        .unwrap_or(bytes.len());
    let end = bytes
        .iter()
        .rposition(|byte| !byte.is_ascii_whitespace())
        .map(|index| index + 1)
        .unwrap_or(start);
    if start >= end {
        None
    } else {
        Some(&bytes[start..end])
    }
}

struct PendingChunks {
    chunk_id: String,
    count: u64,
    byte_length: usize,
    next: u64,
    parts: Vec<Vec<u8>>,
}

#[derive(Default)]
pub struct ChunkAssembler {
    pending: Option<PendingChunks>,
}

fn safe_integer(value: &Value) -> Option<u64> {
    let number = value.as_u64()?;
    if number > MAX_SAFE_INTEGER {
        None
    } else {
        Some(number)
    }
}

impl ChunkAssembler {
    pub fn push(&mut self, value: Value) -> Option<Value> {
        let object = value.as_object()?;
        let frame_type = object.get("type").and_then(Value::as_str);
        if frame_type != Some("rpc_chunk") {
            self.pending = None;
            return Some(value);
        }
        let chunk_id = object.get("chunkId").and_then(Value::as_str);
        let index = object.get("index").and_then(safe_integer);
        let count = object.get("count").and_then(safe_integer);
        let byte_length = object.get("byteLength").and_then(safe_integer);
        let data = object.get("data").and_then(Value::as_str);
        let valid = match (chunk_id, index, count, byte_length, data) {
            (Some(_), Some(index), Some(count), Some(byte_length), Some(_)) => {
                count >= 1
                    && index < count
                    && byte_length <= MAX_LINE_BYTES as u64
                    && byte_length <= usize::MAX as u64
            }
            _ => false,
        };
        if !valid {
            self.pending = None;
            return None;
        }
        let chunk_id = chunk_id.unwrap().to_string();
        let index = index.unwrap();
        let count = count.unwrap();
        let byte_length = byte_length.unwrap() as usize;
        let data = data.unwrap();
        if index == 0 {
            self.pending = Some(PendingChunks {
                chunk_id: chunk_id.clone(),
                count,
                byte_length,
                next: 0,
                parts: Vec::new(),
            });
        }
        let pending = match self.pending.as_mut() {
            Some(pending)
                if pending.chunk_id == chunk_id
                    && pending.count == count
                    && pending.byte_length == byte_length
                    && pending.next == index =>
            {
                pending
            }
            _ => {
                self.pending = None;
                return None;
            }
        };
        let decoded = STANDARD
            .decode(data)
            .or_else(|_| STANDARD_NO_PAD.decode(data));
        let decoded = match decoded {
            Ok(decoded) => decoded,
            Err(_) => {
                self.pending = None;
                return None;
            }
        };
        pending.parts.push(decoded);
        pending.next += 1;
        if pending.next < pending.count {
            return None;
        }
        let pending = self.pending.take()?;
        let total: usize = pending.parts.iter().map(Vec::len).sum();
        if total != pending.byte_length {
            return None;
        }
        let mut bytes = Vec::with_capacity(total);
        for part in pending.parts {
            bytes.extend_from_slice(&part);
        }
        let text = String::from_utf8(bytes).ok()?;
        let parsed: Value = serde_json::from_str(&text).ok()?;
        if parsed.is_object() {
            Some(parsed)
        } else {
            None
        }
    }
}

pub struct FrameDecoder {
    lines: LineFramer,
    assembler: ChunkAssembler,
}

impl FrameDecoder {
    pub fn new() -> Self {
        Self {
            lines: LineFramer::new(MAX_LINE_BYTES),
            assembler: ChunkAssembler::default(),
        }
    }

    pub fn feed(&mut self, chunk: &[u8]) -> Vec<Value> {
        let mut frames = Vec::new();
        for line in self.lines.push(chunk) {
            let text = match std::str::from_utf8(&line) {
                Ok(text) => text,
                Err(_) => continue,
            };
            let value: Value = match serde_json::from_str(text) {
                Ok(value) => value,
                Err(_) => continue,
            };
            if !value.is_object() {
                continue;
            }
            let Some(frame) = self.assembler.push(value) else {
                continue;
            };
            let valid = frame
                .as_object()
                .and_then(|object| object.get("type"))
                .and_then(Value::as_str)
                .is_some();
            if valid {
                frames.push(frame);
            }
        }
        frames
    }
}

impl Default for FrameDecoder {
    fn default() -> Self {
        Self::new()
    }
}

pub fn build_prompt(id: &str, message: &str, streaming_behavior: Option<&str>) -> Value {
    let mut object = Map::new();
    object.insert("type".into(), Value::String("prompt".into()));
    object.insert("message".into(), Value::String(message.into()));
    object.insert("id".into(), Value::String(id.into()));
    if let Some(behavior) = streaming_behavior.filter(|value| {
        matches!(*value, "steer" | "followUp")
    }) {
        object.insert(
            "streamingBehavior".into(),
            Value::String(behavior.to_string()),
        );
    }
    Value::Object(object)
}

pub fn build_abort(id: &str) -> Value {
    let mut object = Map::new();
    object.insert("type".into(), Value::String("abort".into()));
    object.insert("id".into(), Value::String(id.into()));
    Value::Object(object)
}

pub fn build_extension_ui_response(
    id: &str,
    value: Option<&str>,
    confirmed: Option<bool>,
    cancelled: bool,
) -> Value {
    let mut object = Map::new();
    object.insert("type".into(), Value::String("extension_ui_response".into()));
    object.insert("id".into(), Value::String(id.into()));
    if let Some(value) = value {
        object.insert("value".into(), Value::String(value.into()));
    }
    if let Some(confirmed) = confirmed {
        object.insert("confirmed".into(), Value::Bool(confirmed));
    }
    if cancelled {
        object.insert("cancelled".into(), Value::Bool(true));
    }
    Value::Object(object)
}

#[derive(Serialize)]
pub struct ErrorPayload {
    pub code: &'static str,
    pub message: String,
    pub stderr_tail: String,
}

pub fn error_json(code: &'static str, message: impl Into<String>, stderr_tail: &str) -> String {
    serde_json::to_string(&ErrorPayload {
        code,
        message: message.into(),
        stderr_tail: stderr_tail.to_string(),
    })
    .unwrap_or_else(|_| format!("{code}: {}", message_placeholder()))
}

fn message_placeholder() -> &'static str {
    "native error"
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn chunk(id: &str, index: u64, count: u64, byte_length: usize, data: &str) -> Value {
        json!({
            "type": "rpc_chunk",
            "chunkId": id,
            "index": index,
            "count": count,
            "byteLength": byte_length,
            "data": data
        })
    }

    fn base64(bytes: &[u8]) -> String {
        STANDARD.encode(bytes)
    }

    #[test]
    fn line_framer_splits_partial_and_multiple_lines() {
        let mut framer = LineFramer::new(1024);
        let first = framer.push(b"{\"type\":\"a\"}\n{\"ty");
        assert_eq!(first, vec![b"{\"type\":\"a\"}".to_vec()]);
        let lines = framer.push(b"pe\":\"b\"}\n\n  {\"type\":\"c\"}  \n");
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0], b"{\"type\":\"b\"}");
        assert_eq!(lines[1], b"{\"type\":\"c\"}");
    }

    #[test]
    fn line_framer_drops_overlong_line_and_recovers() {
        let mut framer = LineFramer::new(16);
        let lines = framer.push(b"12345678901234567");
        assert!(lines.is_empty());
        let lines = framer.push(b"89\n{\"type\":\"ok\"}\n");
        assert_eq!(lines, vec![b"{\"type\":\"ok\"}".to_vec()]);
    }

    #[test]
    fn line_framer_rejects_overlong_complete_line_without_losing_following() {
        let mut framer = LineFramer::new(16);
        let lines = framer.push(b"12345678901234567\n{\"type\":\"ok\"}\n");
        assert_eq!(lines, vec![b"{\"type\":\"ok\"}".to_vec()]);
    }

    #[test]
    fn frame_decoder_ignores_invalid_lines_and_non_objects() {
        let mut decoder = FrameDecoder::new();
        let frames = decoder.feed(
            b"not json\n[1,2]\n{\"no_type\":true}\n{\"type\":\"ready\",\"protocolVersion\":1}\n",
        );
        assert_eq!(frames, vec![json!({"type":"ready","protocolVersion":1})]);
    }

    #[test]
    fn reassembles_chunks_split_across_byte_chunks() {
        let inner = json!({"type":"message_update","id":"m1","text":"hello"}).to_string();
        let bytes = inner.as_bytes();
        let first = base64(&bytes[..bytes.len() / 2]);
        let second = base64(&bytes[bytes.len() / 2..]);
        let line1 = chunk("c1", 0, 2, bytes.len(), &first).to_string() + "\n";
        let line2 = chunk("c1", 1, 2, bytes.len(), &second).to_string() + "\n";
        let mut decoder = FrameDecoder::new();
        let split = line1.len() / 2;
        let mut frames = decoder.feed(&line1.as_bytes()[..split]);
        assert!(frames.is_empty());
        frames.extend(decoder.feed(&line1.as_bytes()[split..]));
        assert!(frames.is_empty());
        frames.extend(decoder.feed(line2.as_bytes()));
        assert_eq!(
            frames,
            vec![json!({"type":"message_update","id":"m1","text":"hello"})]
        );
    }

    #[test]
    fn interruption_resets_pending_chunks_and_emits_frame() {
        let inner = b"{\"type\":\"x\"}";
        let mut assembler = ChunkAssembler::default();
        assert!(assembler
            .push(chunk("c1", 0, 2, inner.len(), &base64(inner)))
            .is_none());
        let direct = json!({"type":"response","id":"g1","success":true});
        assert_eq!(assembler.push(direct.clone()), Some(direct));
        assert!(assembler
            .push(chunk("c1", 1, 2, inner.len(), &base64(inner)))
            .is_none());
    }

    #[test]
    fn restarting_chunk_sequence_uses_new_sequence() {
        let mut assembler = ChunkAssembler::default();
        let inner = b"{\"type\":\"x\"}";
        let half = inner.len() / 2;
        assert!(assembler
            .push(chunk("c1", 0, 2, inner.len(), &base64(&inner[..half])))
            .is_none());
        assert!(assembler
            .push(chunk("c1", 0, 2, inner.len(), &base64(&inner[..half])))
            .is_none());
        let frame = assembler.push(chunk("c1", 1, 2, inner.len(), &base64(&inner[half..])));
        assert_eq!(frame, Some(json!({"type":"x"})));
    }

    #[test]
    fn rejects_bad_chunk_metadata_and_byte_length_mismatch() {
        let inner = b"{\"type\":\"x\"}";
        let mut assembler = ChunkAssembler::default();
        assert!(assembler
            .push(chunk("c1", 1, 2, inner.len(), &base64(inner)))
            .is_none());
        let mut assembler = ChunkAssembler::default();
        assert!(assembler
            .push(chunk("c1", 0, 1, inner.len() + 1, &base64(inner)))
            .is_none());
        let mut assembler = ChunkAssembler::default();
        let bad = json!({
            "type": "rpc_chunk",
            "chunkId": 1,
            "index": 0,
            "count": 1,
            "byteLength": inner.len(),
            "data": base64(inner)
        });
        assert!(assembler.push(bad).is_none());
        let mut assembler = ChunkAssembler::default();
        assert!(assembler
            .push(chunk("c1", 0, 1, inner.len(), "!!!not-base64"))
            .is_none());
    }

    #[test]
    fn chunked_content_must_be_json_object() {
        let mut assembler = ChunkAssembler::default();
        let arr = b"[1]";
        assert!(assembler
            .push(chunk("c1", 0, 1, arr.len(), &base64(arr)))
            .is_none());
    }

    #[test]
    fn builds_outgoing_frames() {
        assert_eq!(
            build_prompt("g1", "hi", None),
            json!({"type":"prompt","message":"hi","id":"g1"})
        );
        assert_eq!(
            build_prompt("g1", "hi", Some("steer")),
            json!({"type":"prompt","message":"hi","id":"g1","streamingBehavior":"steer"})
        );
        assert_eq!(
            build_prompt("g1", "hi", Some("followUp")),
            json!({"type":"prompt","message":"hi","id":"g1","streamingBehavior":"followUp"})
        );
        assert_eq!(
            build_prompt("g1", "hi", Some("bogus")),
            json!({"type":"prompt","message":"hi","id":"g1"})
        );
        assert_eq!(build_abort("g2"), json!({"type":"abort","id":"g2"}));
        assert_eq!(
            build_extension_ui_response("e1", Some("yes"), None, false),
            json!({"type":"extension_ui_response","id":"e1","value":"yes"})
        );
        assert_eq!(
            build_extension_ui_response("e1", None, Some(false), false),
            json!({"type":"extension_ui_response","id":"e1","confirmed":false})
        );
        assert_eq!(
            build_extension_ui_response("e1", None, None, true),
            json!({"type":"extension_ui_response","id":"e1","cancelled":true})
        );
    }
}
