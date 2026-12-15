use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::Path;

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Receipt {
    pub key: String,
    pub outcome: Value,
    pub at_ms: u64,
}

fn parse_receipt(line: &str) -> Option<Receipt> {
    let value: Value = serde_json::from_str(line).ok()?;
    let row = value.as_object()?;
    let key = row.get("key")?.as_str()?;
    if key.is_empty() {
        return None;
    }
    let at = row.get("at")?.as_f64()?;
    if !at.is_finite() || at < 0.0 {
        return None;
    }
    let body = row.get("outcome")?.as_object()?;
    let operation_id = body.get("operationId")?.as_str()?;
    let state = body.get("state")?.as_str()?;
    if state != "completed" && state != "failed" {
        return None;
    }
    let outcome_at = body.get("at")?.as_str()?;
    let mut outcome = Map::new();
    outcome.insert("operationId".into(), json!(operation_id));
    outcome.insert("state".into(), json!(state));
    outcome.insert("at".into(), json!(outcome_at));
    if let Some(result) = body.get("result") {
        outcome.insert("result".into(), result.clone());
    }
    if let Some(message) = body.get("message").and_then(Value::as_str) {
        outcome.insert("message".into(), json!(message));
    }
    Some(Receipt {
        key: key.to_string(),
        outcome: Value::Object(outcome),
        at_ms: at as u64,
    })
}

fn encode(receipt: &Receipt) -> String {
    format!(
        "{}\n",
        json!({ "key": receipt.key, "outcome": receipt.outcome, "at": receipt.at_ms })
    )
}

pub(super) fn load(path: &Path) -> Vec<Receipt> {
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let mut order: Vec<String> = Vec::new();
    let mut by_key: HashMap<String, Receipt> = HashMap::new();
    for line in raw.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let Some(receipt) = parse_receipt(line) else {
            continue;
        };
        if !by_key.contains_key(&receipt.key) {
            order.push(receipt.key.clone());
        }
        by_key.insert(receipt.key.clone(), receipt);
    }
    order
        .into_iter()
        .filter_map(|key| by_key.remove(&key))
        .collect()
}

fn open_private(path: &Path, append: bool) -> std::io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.create(true).write(true);
    if append {
        options.append(true);
    } else {
        options.truncate(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

pub(super) fn append(path: &Path, receipt: &Receipt) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("create receipt directory: {error}"))?;
    }
    let mut file =
        open_private(path, true).map_err(|error| format!("open receipt file: {error}"))?;
    file.write_all(encode(receipt).as_bytes())
        .map_err(|error| format!("write receipt: {error}"))
}

pub(super) fn compact(path: &Path, receipts: &[Receipt]) -> Result<(), String> {
    let temporary = path.with_extension(format!("jsonl.tmp-{}", std::process::id()));
    let result = (|| -> Result<(), String> {
        let mut file = open_private(&temporary, false)
            .map_err(|error| format!("open receipt temp file: {error}"))?;
        for receipt in receipts {
            file.write_all(encode(receipt).as_bytes())
                .map_err(|error| format!("write receipt temp file: {error}"))?;
        }
        drop(file);
        fs::rename(&temporary, path).map_err(|error| format!("replace receipt file: {error}"))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_file(name: &str) -> std::path::PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "peacock-receipts-{name}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&directory);
        fs::create_dir_all(&directory).unwrap();
        directory.join("remote-operation-receipts.jsonl")
    }

    fn receipt(key: &str, at_ms: u64) -> Receipt {
        Receipt {
            key: key.to_string(),
            outcome: json!({
                "operationId": "op-1",
                "state": "completed",
                "result": { "ok": true },
                "at": "2026-01-01T00:00:00.000Z",
            }),
            at_ms,
        }
    }

    #[test]
    fn appended_receipts_load_back_with_the_last_write_winning() {
        let path = temp_file("roundtrip");
        append(&path, &receipt("d:a", 10)).unwrap();
        append(&path, &receipt("d:b", 20)).unwrap();
        let mut replaced = receipt("d:a", 30);
        replaced.outcome["state"] = json!("failed");
        replaced.outcome["message"] = json!("boom");
        append(&path, &replaced).unwrap();
        let loaded = load(&path);
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].key, "d:a");
        assert_eq!(loaded[0].at_ms, 30);
        assert_eq!(loaded[0].outcome["state"], json!("failed"));
        assert_eq!(loaded[0].outcome["message"], json!("boom"));
        assert_eq!(loaded[1].key, "d:b");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn malformed_lines_are_skipped() {
        let path = temp_file("malformed");
        let good = encode(&receipt("d:ok", 5));
        let bad_state = r#"{"key":"d:x","at":1,"outcome":{"operationId":"o","state":"pending","at":"t"}}"#;
        let no_key = r#"{"key":"","at":1,"outcome":{"operationId":"o","state":"completed","at":"t"}}"#;
        let contents = format!("not json\n{good}\n{bad_state}\n{no_key}\n[1,2]\n");
        fs::write(&path, contents).unwrap();
        let loaded = load(&path);
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].key, "d:ok");
    }

    #[test]
    fn compaction_rewrites_only_the_given_receipts() {
        let path = temp_file("compact");
        append(&path, &receipt("d:a", 1)).unwrap();
        append(&path, &receipt("d:b", 2)).unwrap();
        compact(&path, &[receipt("d:b", 2)]).unwrap();
        let loaded = load(&path);
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].key, "d:b");
        let leftovers: Vec<_> = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(leftovers, vec!["remote-operation-receipts.jsonl".to_string()]);
    }

    #[test]
    fn finished_operations_survive_a_restart_but_not_past_their_lifetime() {
        let directory = std::env::temp_dir().join(format!(
            "peacock-receipts-restart-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&directory);
        fs::create_dir_all(&directory).unwrap();
        let shared = super::super::Shared::open(&directory).unwrap();
        let outcome = json!({
            "operationId": "op-1",
            "state": "completed",
            "result": { "sent": true },
            "at": "2026-01-01T00:00:00.000Z",
        });
        super::super::log_set(&shared, "device:op-1".into(), outcome.clone());
        let fresh = shared.receipt_snapshot().remove(0);
        shared.persist_receipt_blocking(&fresh);
        let path = directory.join("remote-operation-receipts.jsonl");
        let stale_at = super::super::now_ms() - 11 * 60 * 1000;
        append(&path, &receipt("device:stale", stale_at)).unwrap();
        drop(shared);

        let reopened = super::super::Shared::open(&directory).unwrap();
        assert_eq!(super::super::log_get(&reopened, "device:op-1"), Some(outcome));
        assert_eq!(super::super::log_get(&reopened, "device:stale"), None);
        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn the_receipt_file_is_compacted_after_many_appends() {
        let directory = std::env::temp_dir().join(format!(
            "peacock-receipts-compact-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&directory);
        fs::create_dir_all(&directory).unwrap();
        let shared = super::super::Shared::open(&directory).unwrap();
        let path = directory.join("remote-operation-receipts.jsonl");
        for round in 0..super::super::OPERATION_LOG_LIMIT {
            super::super::log_set(
                &shared,
                "device:same".into(),
                json!({ "operationId": "op", "state": "completed", "result": round, "at": "t" }),
            );
            let latest = shared.receipt_snapshot().remove(0);
            shared.persist_receipt_blocking(&latest);
            if round + 1 < super::super::OPERATION_LOG_LIMIT {
                assert_eq!(fs::read_to_string(&path).unwrap().lines().count(), round + 1);
            }
        }
        assert_eq!(fs::read_to_string(&path).unwrap().lines().count(), 1);
        assert_eq!(load(&path)[0].outcome["result"], json!(super::super::OPERATION_LOG_LIMIT - 1));
        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn a_missing_file_loads_as_empty() {
        assert!(load(&temp_file("missing")).is_empty());
    }
}
