use super::io::{self, Fault};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

pub(super) const SETTINGS: &str = "agent-control-settings.json";
pub(super) const PROJECT_SETTINGS: &str = "project-settings.json";
pub(super) const COMMAND_RULES: &str = "command-rules.json";
pub(super) const DESKTOP_STATE: &str = "agent-control-desktop-state.json";
pub(super) const OMP_SESSIONS: &str = "omp-rpc-sessions.json";
pub(super) const ACP_SESSIONS: &str = "antigravity-acp-sessions.json";
pub(super) const TERMINAL_SESSIONS: &str = "terminal-sessions.json";
pub(super) const SESSION_METADATA: &str = "agent-control-sessions.json";
pub(super) const WATCHES: &str = "watches";
pub(super) const REMOTE_ACCESS: &str = "remote-access.json";
pub(super) const REMOTE_DEVICES: &str = "remote-devices.json";
pub(super) const REMOTE_PUSH: &str = "remote-push.json";
pub(super) const REMOTE_RECEIPTS: &str = "remote-operation-receipts.jsonl";
pub(super) const MESH_STORE: &str = "doriterm-mesh.json";
pub(super) const MESH_LEDGER: &str = "doriterm-mesh-ledger.json";
pub(super) const ARTIFACTS: &str = "artifacts";
pub(super) const SEARCH_INDEX: &str = "productivity.sqlite";
pub(super) const AGENT_HOOKS: &str = "agent-hooks";
pub(super) const AUTOMATIONS: &str = "automations";

const NATIVE_PREFERENCES: &str = "preferences.json";
const NATIVE_SESSIONS: &str = "sessions.json";
const NATIVE_PARALLEL: &str = "parallel-groups.json";
const NATIVE_WATCHES: &str = "watch-state.json";
const ONBOARDING_FILE: &str = "onboarding.json";
const ENVIRONMENT_FILE: &str = "environment-state.json";
const APP_UPDATE_FILE: &str = "app-update-state.json";
const WATCH_CONFIG: &str = "config.json";
const PATH_LIMIT: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Status {
    Absent,
    Imported,
    Kept,
    Skipped,
    Failed,
    Unsupported,
}

impl Status {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Status::Absent => "absent",
            Status::Imported => "imported",
            Status::Kept => "kept",
            Status::Skipped => "skipped",
            Status::Failed => "failed",
            Status::Unsupported => "unsupported",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Outcome {
    pub status: Status,
    pub files: u64,
    pub bytes: u64,
    pub added: u64,
    pub existing: u64,
    pub dropped: u64,
    pub missing: u64,
    pub count: u64,
    pub reason: Option<&'static str>,
    pub error: Option<String>,
}

impl Outcome {
    fn with(status: Status, reason: Option<&'static str>) -> Self {
        Self {
            status,
            files: 0,
            bytes: 0,
            added: 0,
            existing: 0,
            dropped: 0,
            missing: 0,
            count: 0,
            reason,
            error: None,
        }
    }

    pub(super) fn absent() -> Self {
        Self::with(Status::Absent, None)
    }

    pub(super) fn imported(files: u64, bytes: u64) -> Self {
        Self {
            files,
            bytes,
            ..Self::with(Status::Imported, None)
        }
    }

    pub(super) fn kept(reason: &'static str) -> Self {
        Self::with(Status::Kept, Some(reason))
    }

    pub(super) fn skipped(reason: &'static str) -> Self {
        Self::with(Status::Skipped, Some(reason))
    }

    pub(super) fn unsupported(reason: &'static str) -> Self {
        Self::with(Status::Unsupported, Some(reason))
    }

    pub(super) fn failed(error: String) -> Self {
        Self {
            error: Some(error),
            ..Self::with(Status::Failed, None)
        }
    }

    pub(super) fn from_fault(fault: Fault) -> Self {
        match fault {
            Fault::Skip(reason) => Self::skipped(reason),
            Fault::Fail(error) => Self::failed(error),
        }
    }

    pub(super) fn to_value(&self, at_ms: u64) -> Value {
        let mut map = Map::new();
        map.insert("status".into(), json!(self.status.as_str()));
        map.insert("atMs".into(), json!(at_ms));
        for (key, value) in [
            ("files", self.files),
            ("bytes", self.bytes),
            ("added", self.added),
            ("existing", self.existing),
            ("dropped", self.dropped),
            ("missing", self.missing),
            ("count", self.count),
        ] {
            if value > 0 {
                map.insert(key.into(), json!(value));
            }
        }
        if let Some(reason) = self.reason {
            map.insert("reason".into(), json!(reason));
        }
        if let Some(error) = &self.error {
            map.insert("error".into(), json!(error));
        }
        Value::Object(map)
    }
}

#[derive(Default)]
struct Tally {
    added: u64,
    existing: u64,
    dropped: u64,
    missing: u64,
}

impl Tally {
    fn finish(&self, written: Option<u64>, empty_reason: &'static str) -> Outcome {
        let mut outcome = match written {
            Some(bytes) => Outcome::imported(1, bytes),
            None if self.existing > 0 => Outcome::kept("native-exists"),
            None => Outcome::skipped(empty_reason),
        };
        outcome.added = self.added;
        outcome.existing = self.existing;
        outcome.dropped = self.dropped;
        outcome.missing = self.missing;
        outcome
    }
}

fn token(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(byte),
        })
}

fn prefixed_uuid(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(uuid)
}

fn absolute_path(value: &str) -> bool {
    value.starts_with('/') && value.len() <= PATH_LIMIT && !value.contains('\0')
}

fn text_of<'a>(object: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    object.get(key).and_then(Value::as_str)
}

fn titled(object: &Map<String, Value>) -> bool {
    text_of(object, "title").is_some_and(|title| !title.trim().is_empty())
}

fn record_id(value: &Value) -> Option<&str> {
    value.get("id").and_then(Value::as_str)
}

fn merge_by_id(records: &mut Vec<Value>, incoming: Vec<Value>, tally: &mut Tally) {
    let mut known: HashSet<String> = records
        .iter()
        .filter_map(|record| record_id(record).map(str::to_string))
        .collect();
    for record in incoming {
        let Some(id) = record_id(&record).map(str::to_string) else {
            tally.dropped += 1;
            continue;
        };
        if known.insert(id) {
            records.push(record);
            tally.added += 1;
        } else {
            tally.existing += 1;
        }
    }
}

fn serialize(value: &Value, pretty: bool) -> Result<String, Fault> {
    let text = if pretty {
        serde_json::to_string_pretty(value).map(|text| format!("{text}\n"))
    } else {
        serde_json::to_string(value)
    };
    text.map_err(|error| Fault::Fail(format!("encode: {error}")))
}

fn source_list<'a>(document: &'a Value, key: &str) -> &'a [Value] {
    document
        .get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn copy_document(
    legacy: &Path,
    target: &Path,
    source: &str,
    destination: &str,
) -> Result<Outcome, Fault> {
    let destination = target.join(destination);
    let Some(text) = io::read_source_text(&legacy.join(source))? else {
        return Ok(Outcome::absent());
    };
    if io::present(&destination) {
        return Ok(Outcome::kept("native-exists"));
    }
    let value: Value = serde_json::from_str(&text).map_err(|_| Fault::Skip("invalid-source"))?;
    if !value.is_object() {
        return Err(Fault::Skip("invalid-source"));
    }
    if io::create_new(&destination, text.as_bytes())? {
        Ok(Outcome::imported(1, text.len() as u64))
    } else {
        Ok(Outcome::kept("native-exists"))
    }
}

pub(super) fn preferences(legacy: &Path, target: &Path) -> Result<Outcome, Fault> {
    copy_document(legacy, target, SETTINGS, NATIVE_PREFERENCES)
}

pub(super) fn project_settings(legacy: &Path, target: &Path) -> Result<Outcome, Fault> {
    copy_document(legacy, target, PROJECT_SETTINGS, PROJECT_SETTINGS)
}

pub(super) fn command_rules(legacy: &Path, target: &Path) -> Result<Outcome, Fault> {
    copy_document(legacy, target, COMMAND_RULES, COMMAND_RULES)
}

pub(super) fn remote_access(legacy: &Path, target: &Path) -> Result<Outcome, Fault> {
    copy_document(legacy, target, REMOTE_ACCESS, REMOTE_ACCESS)
}

pub(super) fn remote_devices(legacy: &Path, target: &Path) -> Result<Outcome, Fault> {
    copy_document(legacy, target, REMOTE_DEVICES, REMOTE_DEVICES)
}

pub(super) fn remote_push(legacy: &Path, target: &Path) -> Result<Outcome, Fault> {
    copy_document(legacy, target, REMOTE_PUSH, REMOTE_PUSH)
}

pub(super) fn desktop_state(legacy: &Path, target: &Path) -> Result<Outcome, Fault> {
    let Some(state) = io::read_source_json(&legacy.join(DESKTOP_STATE))? else {
        return Ok(Outcome::absent());
    };
    let Some(state) = state.as_object() else {
        return Err(Fault::Skip("invalid-source"));
    };
    let mut documents = Vec::new();
    if state.get("onboarded").and_then(Value::as_bool) == Some(true) {
        documents.push((ONBOARDING_FILE, json!({"onboarded": true})));
    }
    if state.get("environmentReady").and_then(Value::as_bool) == Some(true) {
        documents.push((ENVIRONMENT_FILE, json!({"environmentReady": true})));
    }
    if let Some(version) = text_of(state, "announcedAppVersion")
        .filter(|version| !version.is_empty() && version.len() <= 64)
    {
        documents.push((APP_UPDATE_FILE, json!({"announcedAppVersion": version})));
    }
    if documents.is_empty() {
        return Ok(Outcome::skipped("empty"));
    }
    let (mut files, mut bytes) = (0, 0);
    for (name, value) in documents {
        let text = serialize(&value, false)?;
        if io::create_new(&target.join(name), text.as_bytes())? {
            files += 1;
            bytes += text.len() as u64;
        }
    }
    Ok(if files > 0 {
        Outcome::imported(files, bytes)
    } else {
        Outcome::kept("native-exists")
    })
}

fn omp_record(raw: &Value) -> Option<Value> {
    let object = raw.as_object()?;
    let id = text_of(object, "id").filter(|id| prefixed_uuid(id, "omp-"))?;
    let workspace = text_of(object, "workspace").filter(|path| absolute_path(path))?;
    let created_at = text_of(object, "createdAt")?;
    if !titled(object) {
        return None;
    }
    let mut record = Map::new();
    record.insert("id".into(), json!(id));
    record.insert("title".into(), object["title"].clone());
    record.insert("workspace".into(), json!(workspace));
    if let Some(parent) = text_of(object, "parentId").filter(|id| prefixed_uuid(id, "omp-")) {
        record.insert("parentId".into(), json!(parent));
    }
    if let Some(file) = text_of(object, "sessionFile").filter(|path| absolute_path(path)) {
        record.insert("sessionFile".into(), json!(file));
    }
    if let Some(omp) = text_of(object, "ompSessionId").filter(|value| token(value)) {
        record.insert("ompSessionId".into(), json!(omp));
    }
    if let Some(updated) = text_of(object, "updatedAt")
        .and_then(io::iso_ms)
        .or_else(|| io::iso_ms(created_at))
    {
        record.insert("updatedAtMs".into(), json!(updated));
    }
    for key in ["launch", "worktree"] {
        if let Some(value) = object.get(key).filter(|value| value.is_object()) {
            record.insert(key.into(), value.clone());
        }
    }
    Some(Value::Object(record))
}

fn convert(
    entries: &[Value],
    tally: &mut Tally,
    mut accept: impl FnMut(&Value) -> Option<Value>,
) -> Vec<Value> {
    let mut converted = Vec::new();
    for entry in entries {
        match accept(entry) {
            Some(record) => converted.push(record),
            None => tally.dropped += 1,
        }
    }
    converted
}

pub(super) fn omp_sessions(legacy: &Path, target: &Path) -> Result<Outcome, Fault> {
    let Some(source) = io::read_source_json(&legacy.join(OMP_SESSIONS))? else {
        return Ok(Outcome::absent());
    };
    let mut tally = Tally::default();
    let incoming = convert(source_list(&source, "sessions"), &mut tally, omp_record);
    let path = target.join(NATIVE_SESSIONS);
    let current = io::read_target_json(&path)?;
    let existed = current.is_some();
    let mut records = match current {
        None => Vec::new(),
        Some(Value::Array(records)) => records,
        Some(_) => return Err(io::unreadable_target(&path)),
    };
    merge_by_id(&mut records, incoming, &mut tally);
    if tally.added == 0 {
        return Ok(tally.finish(None, "empty"));
    }
    let text = serialize(&Value::Array(records), false)?;
    io::store(&path, existed, text.as_bytes())?;
    Ok(tally.finish(Some(text.len() as u64), "empty"))
}

fn acp_record(raw: &Value) -> Option<Value> {
    let object = raw.as_object()?;
    let valid = text_of(object, "id").is_some_and(|id| prefixed_uuid(id, "agy-"))
        && titled(object)
        && text_of(object, "workspace").is_some_and(absolute_path)
        && text_of(object, "createdAt").is_some();
    valid.then(|| raw.clone())
}

fn terminal_record(raw: &Value) -> Option<Value> {
    let object = raw.as_object()?;
    let remote = text_of(object, "machineId").is_some_and(token);
    let workspace = text_of(object, "workspace")?;
    let workspace_valid = if remote {
        !workspace.trim().is_empty()
    } else {
        workspace.starts_with('/')
    };
    let valid = text_of(object, "id").is_some_and(|id| id.starts_with("terminal-"))
        && titled(object)
        && workspace_valid
        && text_of(object, "createdAt").is_some();
    if !valid {
        return None;
    }
    let mut record = object.clone();
    if !remote {
        record.remove("coreId");
        record.remove("terminalAddress");
    }
    Some(Value::Object(record))
}

fn merge_session_document(
    source: &Path,
    path: &Path,
    accept: fn(&Value) -> Option<Value>,
) -> Result<Outcome, Fault> {
    let Some(document) = io::read_source_json(source)? else {
        return Ok(Outcome::absent());
    };
    let mut tally = Tally::default();
    let incoming = convert(source_list(&document, "sessions"), &mut tally, accept);
    let current = io::read_target_json(path)?;
    let existed = current.is_some();
    let mut container = match current {
        None => {
            let mut container = Map::new();
            container.insert("sessions".into(), Value::Array(Vec::new()));
            container
        }
        Some(Value::Object(container))
            if container.get("sessions").is_some_and(Value::is_array) =>
        {
            container
        }
        Some(_) => return Err(io::unreadable_target(path)),
    };
    let Some(Value::Array(records)) = container.get_mut("sessions") else {
        return Err(io::unreadable_target(path));
    };
    merge_by_id(records, incoming, &mut tally);
    if tally.added == 0 {
        return Ok(tally.finish(None, "empty"));
    }
    let text = serialize(&Value::Object(container), true)?;
    io::store(path, existed, text.as_bytes())?;
    Ok(tally.finish(Some(text.len() as u64), "empty"))
}

pub(super) fn antigravity_sessions(legacy: &Path, target: &Path) -> Result<Outcome, Fault> {
    merge_session_document(
        &legacy.join(ACP_SESSIONS),
        &target.join(ACP_SESSIONS),
        acp_record,
    )
}

pub(super) fn terminal_sessions(legacy: &Path, target: &Path) -> Result<Outcome, Fault> {
    merge_session_document(
        &legacy.join(TERMINAL_SESSIONS),
        &target.join(TERMINAL_SESSIONS),
        terminal_record,
    )
}

fn collect_ids(
    path: &Path,
    list: impl Fn(&Value) -> Option<&Vec<Value>>,
    ids: &mut HashSet<String>,
) -> Result<(), Fault> {
    let Some(document) = io::read_target_json(path)? else {
        return Ok(());
    };
    let Some(records) = list(&document) else {
        return Err(io::unreadable_target(path));
    };
    ids.extend(
        records
            .iter()
            .filter_map(|record| record_id(record).map(str::to_string)),
    );
    Ok(())
}

fn native_session_ids(target: &Path) -> Result<HashSet<String>, Fault> {
    let mut ids = HashSet::new();
    collect_ids(&target.join(NATIVE_SESSIONS), Value::as_array, &mut ids)?;
    for name in [ACP_SESSIONS, TERMINAL_SESSIONS] {
        collect_ids(
            &target.join(name),
            |document| document.get("sessions").and_then(Value::as_array),
            &mut ids,
        )?;
    }
    Ok(ids)
}

fn attempt_sessions(group: &Map<String, Value>) -> Option<Vec<&str>> {
    let attempts = group.get("attempts")?.as_array()?;
    let mut sessions = Vec::new();
    for attempt in attempts {
        let state = attempt.get("state")?;
        if let Some(session) = state.get("sessionId").and_then(Value::as_str) {
            sessions.push(session);
        }
    }
    Some(sessions)
}

pub(super) fn parallel_groups(legacy: &Path, target: &Path) -> Result<Outcome, Fault> {
    let Some(metadata) = io::read_source_json(&legacy.join(SESSION_METADATA))? else {
        return Ok(Outcome::absent());
    };
    let groups: Vec<&Value> = metadata
        .get("parallelGroups")
        .and_then(Value::as_object)
        .map(|groups| groups.values().collect())
        .unwrap_or_default();
    if groups.is_empty() {
        return Ok(Outcome::skipped("empty"));
    }
    let known = native_session_ids(target)?;
    let mut tally = Tally::default();
    let mut incoming = Vec::new();
    for raw in groups {
        let Some(group) = raw.as_object() else {
            tally.dropped += 1;
            continue;
        };
        let id_valid = text_of(group, "id").is_some_and(|id| !id.is_empty() && id.len() <= 128);
        let Some(sessions) = attempt_sessions(group).filter(|_| id_valid) else {
            tally.dropped += 1;
            continue;
        };
        if sessions.iter().all(|session| known.contains(*session)) {
            incoming.push(raw.clone());
        } else {
            tally.missing += 1;
        }
    }
    let path = target.join(NATIVE_PARALLEL);
    let current = io::read_target_json(&path)?;
    let existed = current.is_some();
    let mut container = match current {
        None => {
            let mut container = Map::new();
            container.insert("groups".into(), Value::Array(Vec::new()));
            container
        }
        Some(Value::Object(container)) if container.get("groups").is_some_and(Value::is_array) => {
            container
        }
        Some(_) => return Err(io::unreadable_target(&path)),
    };
    let Some(Value::Array(records)) = container.get_mut("groups") else {
        return Err(io::unreadable_target(&path));
    };
    merge_by_id(records, incoming, &mut tally);
    let empty_reason = if tally.missing > 0 {
        "missing-sessions"
    } else {
        "empty"
    };
    if tally.added == 0 {
        return Ok(tally.finish(None, empty_reason));
    }
    let text = serialize(&Value::Object(container), false)?;
    io::store(&path, existed, text.as_bytes())?;
    Ok(tally.finish(Some(text.len() as u64), empty_reason))
}

fn github_name(part: &str) -> bool {
    let mut bytes = part.bytes();
    bytes
        .next()
        .is_some_and(|first| first.is_ascii_alphanumeric())
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn watch_record_name(name: &str) -> Option<&str> {
    let stem = name.strip_suffix(".json")?;
    (stem.len() == 36
        && stem
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) || byte == b'-'))
    .then_some(stem)
}

fn watch_record_valid(record: &Value, id: &str) -> bool {
    let Some(watch) = record.get("watch").and_then(Value::as_object) else {
        return false;
    };
    let repository_valid = text_of(watch, "repo").is_some_and(|repo| {
        let parts: Vec<&str> = repo.split('/').collect();
        parts.len() == 2 && parts.iter().all(|part| github_name(part))
    });
    let number_valid = watch
        .get("number")
        .and_then(Value::as_f64)
        .is_some_and(|number| {
            number.fract() == 0.0 && number > 0.0 && number <= 9_007_199_254_740_991.0
        });
    record.get("version").and_then(Value::as_f64) == Some(1.0)
        && text_of(watch, "id") == Some(id)
        && repository_valid
        && number_valid
        && record.get("findings").is_some_and(Value::is_array)
        && watch.get("mutes").is_some_and(Value::is_array)
        && watch.get("notes").is_some_and(Value::is_array)
}

fn watch_id(record: &Value) -> Option<&str> {
    record.get("watch")?.get("id")?.as_str()
}

pub(super) fn watches(legacy: &Path, target: &Path) -> Result<Outcome, Fault> {
    let directory = legacy.join(WATCHES);
    if !directory.is_dir() {
        return Ok(Outcome::absent());
    }
    let config = match io::read_source_json(&directory.join(WATCH_CONFIG)) {
        Ok(config) => config.filter(Value::is_object),
        Err(Fault::Skip(_)) => None,
        Err(fault) => return Err(fault),
    };
    let entries = fs::read_dir(&directory)
        .map_err(|error| Fault::Fail(format!("read {}: {error}", directory.display())))?;
    let mut names: Vec<String> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| watch_record_name(name).is_some())
        .collect();
    names.sort();
    let mut tally = Tally::default();
    let mut incoming = Vec::new();
    for name in &names {
        let id = watch_record_name(name).unwrap_or_default();
        match io::read_source_json(&directory.join(name)) {
            Ok(Some(record)) if watch_record_valid(&record, id) => incoming.push(record),
            Ok(None) => {}
            Ok(Some(_)) | Err(Fault::Skip(_)) => tally.dropped += 1,
            Err(fault) => return Err(fault),
        }
    }
    let path = target.join(NATIVE_WATCHES);
    match io::read_target_json(&path)? {
        None => {
            if incoming.is_empty() && config.is_none() {
                return Ok(tally.finish(None, "empty"));
            }
            let config = config.unwrap_or_else(|| json!({}));
            let mut state = Map::new();
            state.insert(
                "enabled".into(),
                json!(config.get("enabled") != Some(&Value::Bool(false))),
            );
            if let Some(cadence) = config
                .get("digestCadence")
                .filter(|value| value.is_string())
            {
                state.insert("digestCadence".into(), cadence.clone());
            }
            if let Some(last) = config
                .get("lastDigestAt")
                .and_then(Value::as_str)
                .filter(|value| io::iso_ms(value).is_some())
            {
                state.insert("lastDigestAt".into(), json!(last));
            }
            tally.added = incoming.len() as u64;
            state.insert("records".into(), Value::Array(incoming));
            let text = serialize(&Value::Object(state), false)?;
            io::store(&path, false, text.as_bytes())?;
            Ok(tally.finish(Some(text.len() as u64), "empty"))
        }
        Some(Value::Object(mut state)) => {
            let mut known: HashSet<String> = HashSet::new();
            match state.get("recordFiles") {
                None => {}
                Some(Value::Array(files)) => known.extend(
                    files
                        .iter()
                        .filter_map(Value::as_str)
                        .filter_map(watch_record_name)
                        .map(str::to_string),
                ),
                Some(_) => return Err(io::unreadable_target(&path)),
            }
            let records = match state
                .entry("records")
                .or_insert_with(|| Value::Array(Vec::new()))
            {
                Value::Array(records) => records,
                _ => return Err(io::unreadable_target(&path)),
            };
            known.extend(records.iter().filter_map(watch_id).map(str::to_string));
            for record in incoming {
                let id = watch_id(&record).unwrap_or_default().to_string();
                if known.insert(id) {
                    records.push(record);
                    tally.added += 1;
                } else {
                    tally.existing += 1;
                }
            }
            let settings_kept = config.is_some().then_some("native-settings-kept");
            if tally.added == 0 {
                let mut outcome = tally.finish(None, "empty");
                if settings_kept.is_some() {
                    outcome.status = Status::Kept;
                    outcome.reason = Some("native-exists");
                }
                return Ok(outcome);
            }
            let text = serialize(&Value::Object(state), false)?;
            io::store(&path, true, text.as_bytes())?;
            let mut outcome = tally.finish(Some(text.len() as u64), "empty");
            outcome.reason = settings_kept;
            Ok(outcome)
        }
        Some(_) => Err(io::unreadable_target(&path)),
    }
}

fn receipt_key(line: &str) -> Option<String> {
    let value: Value = serde_json::from_str(line).ok()?;
    let row = value.as_object()?;
    let key = text_of(row, "key").filter(|key| !key.is_empty())?;
    let at = row.get("at")?.as_f64()?;
    if !at.is_finite() || at < 0.0 {
        return None;
    }
    let outcome = row.get("outcome")?.as_object()?;
    let state = text_of(outcome, "state")?;
    let valid = text_of(outcome, "operationId").is_some()
        && (state == "completed" || state == "failed")
        && text_of(outcome, "at").is_some();
    valid.then(|| key.to_string())
}

pub(super) fn remote_receipts(legacy: &Path, target: &Path) -> Result<Outcome, Fault> {
    let Some(text) = io::read_source_text(&legacy.join(REMOTE_RECEIPTS))? else {
        return Ok(Outcome::absent());
    };
    let mut tally = Tally::default();
    let mut order: Vec<String> = Vec::new();
    let mut latest: HashMap<String, &str> = HashMap::new();
    for line in text.lines().map(str::trim).filter(|line| !line.is_empty()) {
        let Some(key) = receipt_key(line) else {
            tally.dropped += 1;
            continue;
        };
        if latest.insert(key.clone(), line).is_none() {
            order.push(key);
        }
    }
    let path = target.join(REMOTE_RECEIPTS);
    let current = io::read_target_text(&path)?;
    let known: HashSet<String> = current
        .as_deref()
        .unwrap_or_default()
        .lines()
        .filter_map(receipt_key)
        .collect();
    let mut content = current.clone().unwrap_or_default();
    if !content.is_empty() && !content.ends_with('\n') {
        content.push('\n');
    }
    for key in &order {
        if known.contains(key) {
            tally.existing += 1;
            continue;
        }
        content.push_str(latest[key]);
        content.push('\n');
        tally.added += 1;
    }
    if tally.added == 0 {
        return Ok(tally.finish(None, "empty"));
    }
    io::store(&path, current.is_some(), content.as_bytes())?;
    Ok(tally.finish(Some(content.len() as u64), "empty"))
}

fn optional_text(object: &Map<String, Value>, key: &str) -> bool {
    object.get(key).map_or(true, Value::is_string)
}

fn mesh_machine_valid(value: &Value) -> bool {
    value.as_object().is_some_and(|machine| {
        [
            "id",
            "hostId",
            "name",
            "noiseStaticPub",
            "relayUrl",
            "addedAt",
        ]
        .iter()
        .all(|key| machine.get(*key).is_some_and(Value::is_string))
            && optional_text(machine, "signPub")
            && optional_text(machine, "lastConnectedAt")
    })
}

fn mesh_device_valid(value: &Value) -> bool {
    value.as_object().is_some_and(|device| {
        ["id", "name", "publicKey", "pairedAt"]
            .iter()
            .all(|key| device.get(*key).is_some_and(Value::is_string))
            && optional_text(device, "lastSeenAt")
    })
}

fn listed(object: &Map<String, Value>, key: &str, valid: fn(&Value) -> bool) -> bool {
    match object.get(key) {
        None => true,
        Some(Value::Array(items)) => items.iter().all(valid),
        Some(_) => false,
    }
}

fn mesh_store_valid(value: &Value) -> bool {
    value.as_object().is_some_and(|store| {
        store.get("version").and_then(Value::as_f64) == Some(1.0)
            && ["deviceSecretKey", "hostSignSecret", "hostNoiseSecret"]
                .iter()
                .all(|key| store.get(*key).is_some_and(Value::is_string))
            && listed(store, "machines", mesh_machine_valid)
            && listed(store, "pairedDevices", mesh_device_valid)
    })
}

fn mesh_ledger_valid(value: &Value) -> bool {
    value.as_object().is_some_and(|ledger| {
        ledger.get("version").and_then(Value::as_f64) == Some(1.0)
            && ledger
                .get("records")
                .and_then(Value::as_array)
                .is_some_and(|records| {
                    records.iter().all(|record| {
                        record.get("body").is_some_and(Value::is_string)
                            && record.get("sig").is_some_and(Value::is_string)
                    })
                })
    })
}

pub(super) fn mesh(legacy: &Path, target: &Path) -> Result<Outcome, Fault> {
    let store_path = target.join(MESH_STORE);
    let Some(text) = io::read_source_text(&legacy.join(MESH_STORE))? else {
        return Ok(Outcome::absent());
    };
    if io::present(&store_path) {
        return Ok(Outcome::skipped("native-identity"));
    }
    let value: Value = serde_json::from_str(&text).map_err(|_| Fault::Skip("invalid-source"))?;
    if !mesh_store_valid(&value) {
        return Err(Fault::Skip("invalid-source"));
    }
    let (mut files, mut bytes) = (0, 0);
    let mut note = None;
    match io::read_source_text(&legacy.join(MESH_LEDGER)) {
        Ok(Some(ledger)) => {
            let valid = serde_json::from_str::<Value>(&ledger)
                .is_ok_and(|parsed| mesh_ledger_valid(&parsed));
            if !valid {
                note = Some("ledger-invalid");
            } else if io::create_new(&target.join(MESH_LEDGER), ledger.as_bytes())? {
                files += 1;
                bytes += ledger.len() as u64;
            } else {
                note = Some("ledger-kept");
            }
        }
        Ok(None) => {}
        Err(Fault::Skip(_)) => note = Some("ledger-invalid"),
        Err(fault) => return Err(fault),
    }
    if !io::create_new(&store_path, text.as_bytes())? {
        return Ok(Outcome::skipped("native-identity"));
    }
    let mut outcome = Outcome::imported(files + 1, bytes + text.len() as u64);
    outcome.reason = note;
    Ok(outcome)
}

pub(super) fn gjc_sessions(legacy: &Path, _target: &Path) -> Result<Outcome, Fault> {
    let Some(metadata) = io::read_source_json(&legacy.join(SESSION_METADATA))? else {
        return Ok(Outcome::absent());
    };
    let Some(metadata) = metadata.as_object() else {
        return Err(Fault::Skip("invalid-source"));
    };
    let mut sessions: HashSet<&str> = HashSet::new();
    for key in [
        "aliases",
        "workspaces",
        "ownership",
        "unread",
        "worktrees",
        "workLinks",
    ] {
        if let Some(entries) = metadata.get(key).and_then(Value::as_object) {
            sessions.extend(entries.keys().map(String::as_str));
        }
    }
    if let Some(hidden) = metadata.get("hidden").and_then(Value::as_array) {
        sessions.extend(hidden.iter().filter_map(Value::as_str));
    }
    if sessions.is_empty() {
        return Ok(Outcome::skipped("empty"));
    }
    let mut outcome = Outcome::unsupported("no-gjc-runtime");
    outcome.count = sessions.len() as u64;
    Ok(outcome)
}

fn occupied(path: &Path) -> bool {
    if path.is_dir() {
        return fs::read_dir(path).is_ok_and(|mut entries| entries.next().is_some());
    }
    path.is_file()
}

fn informational(path: &Path, reason: &'static str) -> Result<Outcome, Fault> {
    Ok(if occupied(path) {
        Outcome::unsupported(reason)
    } else {
        Outcome::absent()
    })
}

pub(super) fn artifacts(legacy: &Path, _target: &Path) -> Result<Outcome, Fault> {
    informational(&legacy.join(ARTIFACTS), "no-gjc-runtime")
}

pub(super) fn search_index(legacy: &Path, _target: &Path) -> Result<Outcome, Fault> {
    informational(&legacy.join(SEARCH_INDEX), "rebuilt-from-transcripts")
}

pub(super) fn agent_hooks(legacy: &Path, _target: &Path) -> Result<Outcome, Fault> {
    informational(&legacy.join(AGENT_HOOKS), "regenerated")
}

pub(super) fn automations(legacy: &Path, _target: &Path) -> Result<Outcome, Fault> {
    informational(&legacy.join(AUTOMATIONS), "not-rescheduled")
}
