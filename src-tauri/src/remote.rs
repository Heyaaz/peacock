use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::Sha256;
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::Command;
use tokio::sync::{broadcast, oneshot, watch, Mutex as AsyncMutex};
use tokio::task::JoinHandle;

mod host;
pub(crate) mod push;
mod receipts;
#[cfg(test)]
mod test_support;
mod terminals;

const REMOTE_DEFAULT_PORT: u16 = 8791;
const REMOTE_MIN_PORT: u16 = 1024;
const REMOTE_MAX_PORT: u16 = 65535;
const REMOTE_PROTOCOL_VERSION: u64 = 1;
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const HEADER_LIMIT: usize = 100;
const REQUEST_READ_TIMEOUT: Duration = Duration::from_secs(15);
const EVENT_BUFFER_LIMIT: usize = 1000;
const OPERATION_LOG_LIMIT: usize = 256;
const OPERATION_LOG_TTL: Duration = Duration::from_secs(10 * 60);
const STREAM_HEARTBEAT: Duration = Duration::from_secs(15);
const STREAM_RETRY_MS: u64 = 3000;
const HOST_OPERATION_TIMEOUT: Duration = Duration::from_secs(30);
const TAILSCALE_TTL: Duration = Duration::from_secs(30);
const IDENTITY_TTL: Duration = Duration::from_secs(30);
const MAX_DEVICES: usize = 24;
const PAIRING_TTL_MS: u64 = 5 * 60 * 1000;
const PAIRING_ATTEMPT_WINDOW_MS: u64 = 5 * 60 * 1000;
const MAX_ATTEMPTS_PER_ADDRESS: usize = 8;
const MAX_ATTEMPTS_TOTAL: usize = 40;
const PAIRING_ALPHABET: &[u8; 31] = b"23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const PAIRING_LENGTH: usize = 8;
const DEVICE_TOKEN_PATTERN_LEN: usize = 43;
const MAX_TERMINAL_MACHINES: usize = 64;
const REMOTE_ASSET_PREFIX: &str = "web/";
const REMOTE_INDEX_KEY: &str = "web/index.web.html";

const REMOTE_UNSUPPORTED_CLIENT: &str = "원격 웹 클라이언트가 아직 빌드되지 않았습니다 (npm run build:web).";
const TAILSCALE_MISSING_DETAIL: &str = "Tailscale이 설치되어 있지 않습니다.";
const TAILSCALE_UNKNOWN_DETAIL: &str = "Tailscale 상태를 확인할 수 없습니다.";
const TAILSCALE_READ_FAILED_DETAIL: &str = "Tailscale 상태를 확인하지 못했습니다.";

fn lock<T>(mutex: &StdMutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn random_bytes(length: usize) -> Result<Vec<u8>, String> {
    let mut buffer = vec![0u8; length];
    getrandom::getrandom(&mut buffer).map_err(|error| format!("secure random unavailable: {error}"))?;
    Ok(buffer)
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push_str(&format!("{byte:02x}"));
    }
    output
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut difference = 0u8;
    for (a, b) in left.iter().zip(right.iter()) {
        difference |= a ^ b;
    }
    difference == 0
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn iso8601(ms: u64) -> String {
    let total_seconds = (ms / 1000) as i64;
    let millis = ms % 1000;
    let days = total_seconds.div_euclid(86_400);
    let seconds_of_day = total_seconds.rem_euclid(86_400);
    let hour = seconds_of_day / 3600;
    let minute = (seconds_of_day % 3600) / 60;
    let second = seconds_of_day % 60;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    if month <= 2 {
        year += 1;
    }
    format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z"
    )
}

fn uuid_v4() -> String {
    let bytes = random_bytes(16).unwrap_or_else(|_| {
        let fallback = now_ms().to_be_bytes();
        let mut value = [0u8; 16];
        for index in 0..8 {
            value[index] = fallback[index];
            value[index + 8] = fallback[index] ^ 0x5a;
        }
        value.to_vec()
    });
    let mut value = [0u8; 16];
    for (index, byte) in bytes.iter().take(16).enumerate() {
        value[index] = *byte;
    }
    value[6] = (value[6] & 0x0f) | 0x40;
    value[8] = (value[8] & 0x3f) | 0x80;
    let hex = hex_encode(&value);
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteSettings {
    enabled: bool,
    port: u16,
    #[serde(default)]
    terminal_machines: Vec<String>,
}

impl Default for RemoteSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            port: REMOTE_DEFAULT_PORT,
            terminal_machines: Vec::new(),
        }
    }
}

fn valid_terminal_machine_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

fn parse_terminal_machines(value: Option<&Value>) -> Vec<String> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut seen = Vec::new();
    for item in items {
        let Some(text) = item.as_str() else {
            continue;
        };
        if !valid_terminal_machine_id(text) || seen.iter().any(|existing| existing == text) {
            continue;
        }
        seen.push(text.to_string());
        if seen.len() >= MAX_TERMINAL_MACHINES {
            break;
        }
    }
    seen
}

fn parse_remote_port(value: Option<&Value>) -> Option<u16> {
    let port = match value {
        Some(Value::Number(number)) => number.as_u64().and_then(|value| u16::try_from(value).ok()),
        Some(Value::String(text)) => text.trim().parse::<u16>().ok(),
        _ => None,
    }?;
    if !(REMOTE_MIN_PORT..=REMOTE_MAX_PORT).contains(&port) {
        return None;
    }
    Some(port)
}

fn parse_settings(value: &Value) -> RemoteSettings {
    RemoteSettings {
        enabled: value.get("enabled").and_then(Value::as_bool).unwrap_or(false),
        port: parse_remote_port(value.get("port")).unwrap_or(REMOTE_DEFAULT_PORT),
        terminal_machines: parse_terminal_machines(value.get("terminalMachines")),
    }
}

fn load_settings(path: &Path) -> RemoteSettings {
    match fs::read_to_string(path) {
        Ok(text) => serde_json::from_str::<Value>(&text)
            .ok()
            .map(|value| parse_settings(&value))
            .unwrap_or_default(),
        Err(_) => RemoteSettings::default(),
    }
}

fn write_private_file(path: &Path, contents: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("create directory: {error}"))?;
    }
    let temporary = path.with_extension("tmp");
    {
        let mut options = fs::OpenOptions::new();
        options.create(true).truncate(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        use std::io::Write;
        let mut file = options
            .open(&temporary)
            .map_err(|error| format!("write temp file: {error}"))?;
        file.write_all(contents.as_bytes())
            .map_err(|error| format!("write temp file: {error}"))?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&temporary, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&temporary, path).map_err(|error| format!("replace {}: {error}", path.display()))?;
    Ok(())
}

fn save_settings(path: &Path, settings: &RemoteSettings) -> Result<(), String> {
    let payload = serde_json::to_string_pretty(settings)
        .map_err(|error| format!("encode settings: {error}"))?;
    write_private_file(path, &format!("{payload}\n"))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceRecord {
    id: String,
    name: String,
    permission: String,
    created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_seen_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    client_address: Option<String>,
    token_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    terminal: Option<bool>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeviceSummary {
    id: String,
    name: String,
    permission: String,
    created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_seen_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    client_address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    terminal: Option<bool>,
}

impl DeviceRecord {
    fn summary(&self) -> DeviceSummary {
        DeviceSummary {
            id: self.id.clone(),
            name: self.name.clone(),
            permission: self.permission.clone(),
            created_at: self.created_at.clone(),
            last_seen_at: self.last_seen_at.clone(),
            client_address: self.client_address.clone(),
            terminal: if self.permission == "control" && self.terminal == Some(true) {
                Some(true)
            } else {
                None
            },
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PairingSummary {
    code: String,
    permission: String,
    expires_at: String,
}

struct PendingPairing {
    code: String,
    permission: String,
    expires_at: u64,
}

#[derive(Serialize)]
struct DeviceFile {
    version: u32,
    secret: String,
    devices: Vec<DeviceRecord>,
}

struct DeviceStore {
    file_path: PathBuf,
    secret: String,
    devices: Vec<DeviceRecord>,
    pending: Option<PendingPairing>,
    attempts: HashMap<String, Vec<u64>>,
}

#[derive(Debug)]
enum PairingFailure {
    Unknown,
    Expired,
    RateLimited,
}

impl DeviceStore {
    fn placeholder() -> Self {
        Self {
            file_path: PathBuf::new(),
            secret: String::new(),
            devices: Vec::new(),
            pending: None,
            attempts: HashMap::new(),
        }
    }

    fn load(file_path: &Path) -> Result<Self, String> {
        let mut secret = String::new();
        let mut devices = Vec::new();
        if let Ok(text) = fs::read_to_string(file_path) {
            if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
                if let Some(candidate) = parsed.get("secret").and_then(Value::as_str) {
                    if is_hex_hash(candidate) {
                        secret = candidate.to_string();
                    }
                }
                if let Some(items) = parsed.get("devices").and_then(Value::as_array) {
                    for item in items {
                        let Some(object) = item.as_object() else {
                            continue;
                        };
                        let Some(id) = object.get("id").and_then(Value::as_str) else {
                            continue;
                        };
                        let Some(name) = object.get("name").and_then(Value::as_str) else {
                            continue;
                        };
                        let Some(permission) = object.get("permission").and_then(Value::as_str) else {
                            continue;
                        };
                        if permission != "view" && permission != "control" {
                            continue;
                        }
                        let Some(created_at) = object.get("createdAt").and_then(Value::as_str) else {
                            continue;
                        };
                        let Some(token_hash) = object.get("tokenHash").and_then(Value::as_str) else {
                            continue;
                        };
                        if !is_hex_hash(token_hash) {
                            continue;
                        }
                        let terminal = if permission == "control"
                            && object.get("terminal").and_then(Value::as_bool) == Some(true)
                        {
                            Some(true)
                        } else {
                            None
                        };
                        devices.push(DeviceRecord {
                            id: id.to_string(),
                            name: name.to_string(),
                            permission: permission.to_string(),
                            created_at: created_at.to_string(),
                            last_seen_at: object
                                .get("lastSeenAt")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            client_address: object
                                .get("clientAddress")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            token_hash: token_hash.to_string(),
                            terminal,
                        });
                    }
                }
            }
        }
        if secret.is_empty() {
            secret = hex_encode(&random_bytes(32)?);
        }
        Ok(Self {
            file_path: file_path.to_path_buf(),
            secret,
            devices,
            pending: None,
            attempts: HashMap::new(),
        })
    }

    fn list(&self) -> Vec<DeviceSummary> {
        self.devices.iter().map(DeviceRecord::summary).collect()
    }

    fn get(&self, device_id: &str) -> Option<&DeviceRecord> {
        self.devices.iter().find(|device| device.id == device_id)
    }

    fn hash_token(&self, token: &str) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(self.secret.as_bytes())
            .expect("hmac accepts any key length");
        mac.update(token.as_bytes());
        hex_encode(&mac.finalize().into_bytes())
    }

    fn persist(&self) -> Result<(), String> {
        let payload = DeviceFile {
            version: 1,
            secret: self.secret.clone(),
            devices: self.devices.clone(),
        };
        let text = serde_json::to_string_pretty(&payload)
            .map_err(|error| format!("encode devices: {error}"))?;
        write_private_file(&self.file_path, &format!("{text}\n"))
    }

    fn authenticate(&mut self, token: &str, address: Option<&str>) -> Option<DeviceRecord> {
        if token.len() != DEVICE_TOKEN_PATTERN_LEN
            || !token
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
        {
            return None;
        }
        let hash = self.hash_token(token);
        let mut matched = None;
        for device in &self.devices {
            if constant_time_eq(device.token_hash.as_bytes(), hash.as_bytes()) {
                matched = Some(device.id.clone());
                break;
            }
        }
        let device_id = matched?;
        let position = self.devices.iter().position(|device| device.id == device_id)?;
        {
            let device = &mut self.devices[position];
            device.last_seen_at = Some(iso8601(now_ms()));
            if let Some(address) = address {
                if device.client_address.as_deref() != Some(address) {
                    device.client_address = Some(address.to_string());
                }
            }
        }
        let _ = self.persist();
        self.devices.get(position).cloned()
    }

    fn add(
        &mut self,
        name: &str,
        permission: &str,
        client_address: Option<&str>,
    ) -> Result<(DeviceSummary, String), String> {
        if !valid_device_name(name) {
            return Err("Device name is invalid".into());
        }
        if self.devices.len() >= MAX_DEVICES {
            return Err("Too many paired devices; remove one first".into());
        }
        let token = URL_SAFE_NO_PAD.encode(random_bytes(32)?);
        let hash = self.hash_token(&token);
        let record = DeviceRecord {
            id: uuid_v4(),
            name: name.trim().to_string(),
            permission: permission.to_string(),
            created_at: iso8601(now_ms()),
            last_seen_at: None,
            client_address: client_address.map(str::to_string),
            token_hash: hash,
            terminal: None,
        };
        let summary = record.summary();
        self.devices.push(record);
        self.persist()?;
        Ok((summary, token))
    }

    fn set_permission(&mut self, device_id: &str, permission: &str) -> Result<(), String> {
        let device = self
            .devices
            .iter_mut()
            .find(|device| device.id == device_id)
            .ok_or_else(|| "Unknown device".to_string())?;
        device.permission = permission.to_string();
        if permission != "control" {
            device.terminal = None;
        }
        self.persist()
    }

    fn set_terminal(&mut self, device_id: &str, enabled: bool) -> Result<(), String> {
        let device = self
            .devices
            .iter_mut()
            .find(|device| device.id == device_id)
            .ok_or_else(|| "Unknown device".to_string())?;
        if enabled && device.permission != "control" {
            return Err("Only a control device can be given terminal access".into());
        }
        if enabled {
            device.terminal = Some(true);
        } else {
            device.terminal = None;
        }
        self.persist()
    }

    fn revoke(&mut self, device_id: &str) -> Result<bool, String> {
        let before = self.devices.len();
        self.devices.retain(|device| device.id != device_id);
        if self.devices.len() != before {
            self.persist()?;
            return Ok(true);
        }
        Ok(false)
    }

    fn remove(&mut self, device_id: &str) -> Result<bool, String> {
        self.revoke(device_id)
    }

    fn issue_pairing_code(&mut self, permission: &str) -> Result<PairingSummary, String> {
        let bytes = random_bytes(PAIRING_LENGTH)?;
        let mut code = String::with_capacity(PAIRING_LENGTH);
        for index in 0..PAIRING_LENGTH {
            code.push(PAIRING_ALPHABET[bytes[index] as usize % PAIRING_ALPHABET.len()] as char);
        }
        let expires_at = now_ms() + PAIRING_TTL_MS;
        self.pending = Some(PendingPairing {
            code: code.clone(),
            permission: permission.to_string(),
            expires_at,
        });
        Ok(PairingSummary {
            code,
            permission: permission.to_string(),
            expires_at: iso8601(expires_at),
        })
    }

    fn current_pairing(&mut self) -> Option<PairingSummary> {
        let pending = self.pending.as_ref()?;
        if pending.expires_at <= now_ms() {
            self.pending = None;
            return None;
        }
        Some(PairingSummary {
            code: pending.code.clone(),
            permission: pending.permission.clone(),
            expires_at: iso8601(pending.expires_at),
        })
    }

    fn clear_pairing(&mut self) {
        self.pending = None;
    }

    fn accept_attempt(&mut self, address: &str) -> bool {
        let now = now_ms();
        let mut total = 0usize;
        self.attempts.retain(|_, times| {
            times.retain(|value| now.saturating_sub(*value) < PAIRING_ATTEMPT_WINDOW_MS);
            let keep = !times.is_empty();
            if keep {
                total += times.len();
            }
            keep
        });
        let for_address = self.attempts.get(address).map(Vec::len).unwrap_or(0);
        if for_address >= MAX_ATTEMPTS_PER_ADDRESS || total >= MAX_ATTEMPTS_TOTAL {
            return false;
        }
        self.attempts
            .entry(address.to_string())
            .or_default()
            .push(now);
        true
    }

    fn consume_pairing_code(
        &mut self,
        code: &str,
        client_address: &str,
    ) -> Result<String, PairingFailure> {
        let normalized = normalize_pairing_code(code);
        if !self.accept_attempt(client_address) {
            return Err(PairingFailure::RateLimited);
        }
        let Some(pending) = self.pending.as_ref() else {
            return Err(PairingFailure::Expired);
        };
        if pending.expires_at <= now_ms() {
            self.pending = None;
            return Err(PairingFailure::Expired);
        }
        if normalized.len() != PAIRING_LENGTH
            || !constant_time_eq(normalized.as_bytes(), pending.code.as_bytes())
        {
            return Err(PairingFailure::Unknown);
        }
        let permission = self
            .pending
            .take()
            .map(|pending| pending.permission)
            .unwrap_or_else(|| "view".to_string());
        Ok(permission)
    }
}

fn is_hex_hash(value: &str) -> bool {
    value.len() == 64 && value.chars().all(|ch| ch.is_ascii_hexdigit())
}

fn valid_device_name(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 60 {
        return false;
    }
    !value.chars().any(|ch| {
        let code = ch as u32;
        ch.is_control()
            || code == 0x00ad
            || code == 0x061c
            || (0x200b..=0x200f).contains(&code)
            || (0x202a..=0x202e).contains(&code)
            || (0x2060..=0x2064).contains(&code)
            || (0x2066..=0x206f).contains(&code)
            || code == 0xfeff
            || code == 0xe0001
            || (0xe0020..=0xe007f).contains(&code)
    })
}

fn normalize_pairing_code(value: &str) -> String {
    value
        .chars()
        .filter(|ch| !ch.is_whitespace() && *ch != '-')
        .map(|ch| ch.to_ascii_uppercase())
        .collect()
}

fn valid_device_id(value: &str) -> bool {
    let mut chars = value.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    value.len() <= 64
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
}

fn valid_permission(value: &str) -> bool {
    value == "view" || value == "control"
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct TailscaleSummary {
    installed: bool,
    connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    backend_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dns_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ipv4: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    serve_enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    serve_target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    serve_origin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<String>,
}

struct CommandResult {
    stdout: String,
    stderr: String,
    code: i32,
}

fn resolve_tailscale_binary() -> Option<PathBuf> {
    let mut directories: Vec<PathBuf> = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        directories.extend(std::env::split_paths(&path));
    }
    if let Some(path) = crate::login_shell_path() {
        directories.extend(std::env::split_paths(std::ffi::OsStr::new(&path)));
    }
    let home = std::env::var_os("HOME").map(PathBuf::from);
    directories.extend(crate::runtime_directories(home.as_deref()));
    directories.push(PathBuf::from("/usr/bin"));
    directories.push(PathBuf::from("/Applications/Tailscale.app/Contents/MacOS"));
    for directory in directories {
        let candidate = directory.join("tailscale");
        if crate::is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    for candidate in [
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/tailscale",
    ] {
        let path = Path::new(candidate);
        if crate::is_executable_file(path) {
            return Some(path.to_path_buf());
        }
    }
    None
}

fn tailscale_binary() -> String {
    if let Ok(value) = std::env::var("THEMIS_TAILSCALE_BIN").or_else(|_| std::env::var("PEACOCK_TAILSCALE_BIN")) {
        if !value.trim().is_empty() {
            return value;
        }
    }
    resolve_tailscale_binary()
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|| "tailscale".to_string())
}

async fn run_tailscale(args: &[&str]) -> CommandResult {
    let mut command = Command::new(tailscale_binary());
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    match tokio::time::timeout(Duration::from_secs(10), command.output()).await {
        Ok(Ok(output)) => CommandResult {
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
            code: output.status.code().unwrap_or(1),
        },
        Ok(Err(error)) => CommandResult {
            stdout: String::new(),
            stderr: error.to_string(),
            code: 1,
        },
        Err(_) => CommandResult {
            stdout: String::new(),
            stderr: "tailscale command timed out".into(),
            code: 1,
        },
    }
}

async fn run_tailscale_json(args: &[&str]) -> Option<Value> {
    let result = run_tailscale(args).await;
    if result.code != 0 {
        return None;
    }
    serde_json::from_str::<Value>(&result.stdout).ok()
}

#[derive(Clone, Debug)]
struct TailscaleStatusFields {
    backend_state: Option<String>,
    dns_name: Option<String>,
    ipv4: Option<String>,
}

fn parse_tailscale_status(value: Option<&Value>) -> TailscaleStatusFields {
    let Some(root) = value.and_then(Value::as_object) else {
        return TailscaleStatusFields {
            backend_state: None,
            dns_name: None,
            ipv4: None,
        };
    };
    let backend_state = root
        .get("BackendState")
        .and_then(Value::as_str)
        .map(str::to_string);
    let self_object = root.get("Self").and_then(Value::as_object);
    let addresses = self_object
        .and_then(|object| object.get("TailscaleIPs"))
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let ipv4 = addresses
        .iter()
        .find(|address| {
            address
                .split('.')
                .count()
                == 4
                && address.split('.').all(|part| part.parse::<u8>().is_ok())
        })
        .cloned();
    let dns_name = self_object
        .and_then(|object| object.get("DNSName"))
        .and_then(Value::as_str)
        .map(|name| name.trim_end_matches('.').to_string())
        .filter(|name| !name.is_empty());
    TailscaleStatusFields {
        backend_state,
        dns_name,
        ipv4,
    }
}

fn owner_login_from_status(value: Option<&Value>) -> Option<String> {
    let root = value?.as_object()?;
    if root.get("BackendState").and_then(Value::as_str) != Some("Running") {
        return None;
    }
    let user_id = root
        .get("Self")
        .and_then(Value::as_object)
        .and_then(|object| object.get("UserID"))
        .and_then(|value| match value {
            Value::Number(number) => Some(number.to_string()),
            Value::String(text) => Some(text.clone()),
            _ => None,
        })?;
    let login = root
        .get("User")
        .and_then(Value::as_object)
        .and_then(|users| users.get(&user_id))
        .and_then(Value::as_object)
        .and_then(|user| user.get("LoginName"))
        .and_then(Value::as_str)?
        .trim();
    if login.is_empty() {
        None
    } else {
        Some(login.to_string())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ServeEntry {
    origin: String,
    path: String,
    proxy: String,
}

fn parse_serve_status(value: Option<&Value>) -> Vec<ServeEntry> {
    let Some(web) = value
        .and_then(Value::as_object)
        .and_then(|object| object.get("Web"))
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };
    let mut entries = Vec::new();
    for (origin, host_config) in web {
        let Some(handlers) = host_config
            .as_object()
            .and_then(|object| object.get("Handlers"))
            .and_then(Value::as_object)
        else {
            continue;
        };
        for (path, handler) in handlers {
            let proxy = handler
                .as_object()
                .and_then(|object| object.get("Proxy"))
                .and_then(Value::as_str)
                .unwrap_or("");
            entries.push(ServeEntry {
                origin: origin.clone(),
                path: path.clone(),
                proxy: proxy.to_string(),
            });
        }
    }
    entries
}

fn serve_target_for(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

fn serving_port(entries: &[ServeEntry], port: u16) -> Option<&ServeEntry> {
    let target = serve_target_for(port);
    entries.iter().find(|entry| {
        entry.proxy.trim_end_matches('/') == target
    })
}

async fn fetch_tailscale_summary(port: u16) -> TailscaleSummary {
    let version = run_tailscale(&["version"]).await;
    if version.code != 0 {
        let missing = version.stderr.to_lowercase().contains("not found")
            || version.stderr.to_lowercase().contains("no such file");
        let detail = if missing {
            TAILSCALE_MISSING_DETAIL.to_string()
        } else if !version.stderr.trim().is_empty() {
            version.stderr.trim().to_string()
        } else {
            TAILSCALE_UNKNOWN_DETAIL.to_string()
        };
        return TailscaleSummary {
            installed: false,
            connected: false,
            serve_enabled: false,
            detail: Some(detail),
            ..Default::default()
        };
    }
    let version_text = version
        .stdout
        .lines()
        .next()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string);
    let status_value = run_tailscale_json(&["status", "--json"]).await;
    let status = parse_tailscale_status(status_value.as_ref());
    let connected = status.backend_state.as_deref() == Some("Running");
    let serve_value = run_tailscale_json(&["serve", "status", "--json"]).await;
    let entries = parse_serve_status(serve_value.as_ref());
    let mapping = serving_port(&entries, port);
    let detail = if connected {
        None
    } else if let Some(state) = status.backend_state.as_deref() {
        Some(format!("Tailscale이 연결되어 있지 않습니다 ({state})."))
    } else {
        Some("Tailscale 상태를 읽을 수 없습니다.".to_string())
    };
    TailscaleSummary {
        installed: true,
        connected,
        backend_state: status.backend_state,
        dns_name: status.dns_name,
        ipv4: status.ipv4,
        version: version_text,
        serve_enabled: mapping.is_some(),
        serve_target: mapping.map(|entry| entry.proxy.clone()),
        serve_origin: mapping.map(|entry| {
            format!(
                "https://{}",
                entry.origin.split(':').next().unwrap_or(&entry.origin)
            )
        }),
        detail,
    }
}

async fn owner_identity(shared: &Arc<Shared>) -> Option<String> {
    {
        let runtime = lock(&shared.runtime);
        if let Some(cache) = runtime.identity_cache.as_ref() {
            if cache.0.elapsed() < IDENTITY_TTL {
                return cache.1.clone();
            }
        }
    }
    let status = run_tailscale_json(&["status", "--json"]).await;
    let login = owner_login_from_status(status.as_ref());
    let mut runtime = lock(&shared.runtime);
    runtime.identity_cache = Some((Instant::now(), login.clone()));
    login
}

struct TailscaleCache {
    at: Instant,
    port: u16,
    summary: TailscaleSummary,
}

struct ServerHandle {
    port: u16,
    shutdown: watch::Sender<bool>,
    task: JoinHandle<()>,
    running: Arc<AtomicBool>,
}

struct Runtime {
    server: Option<ServerHandle>,
    serve_managed_port: Option<u16>,
    last_error: String,
    last_tailscale: TailscaleSummary,
    tailscale_cache: Option<TailscaleCache>,
    identity_cache: Option<(Instant, Option<String>)>,
    applied_once: bool,
}

impl Default for Runtime {
    fn default() -> Self {
        Self {
            server: None,
            serve_managed_port: None,
            last_error: String::new(),
            last_tailscale: TailscaleSummary::default(),
            tailscale_cache: None,
            identity_cache: None,
            applied_once: false,
        }
    }
}

#[derive(Clone, Default)]
struct Config {
    workspace: String,
    version: String,
}

struct EventBus {
    sequence: u64,
    buffer: VecDeque<(u64, String)>,
}

impl Default for EventBus {
    fn default() -> Self {
        Self {
            sequence: 0,
            buffer: VecDeque::new(),
        }
    }
}

struct OperationEntry {
    outcome: Value,
    at: Instant,
    at_ms: u64,
}

struct OperationStore {
    entries: HashMap<String, OperationEntry>,
    order: VecDeque<String>,
    inflight: HashMap<String, watch::Receiver<Option<Value>>>,
}

impl Default for OperationStore {
    fn default() -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
            inflight: HashMap::new(),
        }
    }
}

#[derive(Clone)]
enum BusMessage {
    Frame { seq: u64, data: String },
    Revoke(String),
    Terminals(Option<String>),
    Stop,
}

pub struct Shared {
    settings: StdMutex<RemoteSettings>,
    devices: StdMutex<DeviceStore>,
    runtime: StdMutex<Runtime>,
    events: StdMutex<EventBus>,
    operations: StdMutex<OperationStore>,
    receipt_appends: StdMutex<usize>,
    terminals: StdMutex<terminals::TerminalHub>,
    waiters: StdMutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>,
    host: StdMutex<host::HostLink>,
    host_phase: watch::Sender<host::HostPhase>,
    bus: broadcast::Sender<BusMessage>,
    apply_lock: AsyncMutex<()>,
    tailscale_lock: AsyncMutex<()>,
    config: StdMutex<Config>,
    data_dir: StdMutex<Option<PathBuf>>,
    init_lock: StdMutex<()>,
    instance: String,
}

impl Shared {
    fn placeholder() -> Arc<Self> {
        let (bus, _receiver) = broadcast::channel(1024);
        Arc::new(Self {
            settings: StdMutex::new(RemoteSettings::default()),
            devices: StdMutex::new(DeviceStore::placeholder()),
            runtime: StdMutex::new(Runtime::default()),
            events: StdMutex::new(EventBus::default()),
            operations: StdMutex::new(OperationStore::default()),
            receipt_appends: StdMutex::new(0),
            terminals: StdMutex::new(terminals::TerminalHub::default()),
            waiters: StdMutex::new(HashMap::new()),
            host: StdMutex::new(host::HostLink::default()),
            host_phase: watch::channel(host::HostPhase::Starting).0,
            bus,
            apply_lock: AsyncMutex::new(()),
            tailscale_lock: AsyncMutex::new(()),
            config: StdMutex::new(Config::default()),
            data_dir: StdMutex::new(None),
            init_lock: StdMutex::new(()),
            instance: uuid_v4(),
        })
    }

    #[cfg(test)]
    fn open(directory: &Path) -> Result<Arc<Self>, String> {
        let shared = Self::placeholder();
        let settings = load_settings(&directory.join("remote-access.json"));
        let devices = DeviceStore::load(&directory.join("remote-devices.json"))?;
        *lock(&shared.settings) = settings;
        *lock(&shared.devices) = devices;
        *lock(&shared.data_dir) = Some(directory.to_path_buf());
        shared.restore_receipts(directory);
        shared.host_signal("test-host", true);
        Ok(shared)
    }

    fn ensure_initialized(&self, app: &AppHandle) -> Result<(), String> {
        let _guard = lock(&self.init_lock);
        if lock(&self.data_dir).is_some() {
            return Ok(());
        }
        let directory = crate::native_app_data(app)?;
        fs::create_dir_all(&directory)
            .map_err(|error| format!("create app data directory: {error}"))?;
        let settings = load_settings(&directory.join("remote-access.json"));
        let devices = DeviceStore::load(&directory.join("remote-devices.json"))?;
        *lock(&self.settings) = settings;
        *lock(&self.devices) = devices;
        self.restore_receipts(&directory);
        *lock(&self.data_dir) = Some(directory);
        Ok(())
    }

    fn receipts_path(&self) -> Option<PathBuf> {
        lock(&self.data_dir)
            .as_ref()
            .map(|directory| directory.join("remote-operation-receipts.jsonl"))
    }

    fn restore_receipts(&self, directory: &Path) {
        let mut stored = receipts::load(&directory.join("remote-operation-receipts.jsonl"));
        stored.sort_by_key(|receipt| receipt.at_ms);
        let now = now_ms();
        let ttl_ms = OPERATION_LOG_TTL.as_millis() as u64;
        let mut operations = lock(&self.operations);
        for receipt in stored {
            let age = now.saturating_sub(receipt.at_ms);
            if age > ttl_ms {
                continue;
            }
            let at = Instant::now()
                .checked_sub(Duration::from_millis(age))
                .unwrap_or_else(Instant::now);
            if !operations.entries.contains_key(&receipt.key) {
                operations.order.push_back(receipt.key.clone());
            } else {
                operations.order.retain(|value| value != &receipt.key);
                operations.order.push_back(receipt.key.clone());
            }
            operations.entries.insert(
                receipt.key,
                OperationEntry {
                    outcome: receipt.outcome,
                    at,
                    at_ms: receipt.at_ms,
                },
            );
        }
        while operations.entries.len() > OPERATION_LOG_LIMIT {
            let Some(oldest) = operations.order.pop_front() else {
                break;
            };
            operations.entries.remove(&oldest);
        }
    }

    fn receipt_snapshot(&self) -> Vec<receipts::Receipt> {
        let operations = lock(&self.operations);
        operations
            .order
            .iter()
            .filter_map(|key| {
                let entry = operations.entries.get(key)?;
                if entry.at.elapsed() > OPERATION_LOG_TTL {
                    return None;
                }
                Some(receipts::Receipt {
                    key: key.clone(),
                    outcome: entry.outcome.clone(),
                    at_ms: entry.at_ms,
                })
            })
            .collect()
    }

    fn persist_receipt_blocking(&self, receipt: &receipts::Receipt) {
        let Some(path) = self.receipts_path() else {
            return;
        };
        let mut appends = lock(&self.receipt_appends);
        if let Err(error) = receipts::append(&path, receipt) {
            eprintln!("remote operation receipt was not saved: {error}");
            return;
        }
        *appends += 1;
        if *appends < OPERATION_LOG_LIMIT {
            return;
        }
        *appends = 0;
        if let Err(error) = receipts::compact(&path, &self.receipt_snapshot()) {
            eprintln!("remote operation receipts could not be compacted: {error}");
        }
    }

    fn settings_path(&self) -> Result<PathBuf, String> {
        lock(&self.data_dir)
            .as_ref()
            .map(|directory| directory.join("remote-access.json"))
            .ok_or_else(|| "remote storage is not initialized".to_string())
    }

    fn save_settings(&self, settings: RemoteSettings) -> Result<(), String> {
        let path = self.settings_path()?;
        save_settings(&path, &settings)?;
        *lock(&self.settings) = settings;
        Ok(())
    }
}

pub struct RemoteState {
    shared: Arc<Shared>,
}

impl Default for RemoteState {
    fn default() -> Self {
        Self {
            shared: Shared::placeholder(),
        }
    }
}

impl Drop for Shared {
    fn drop(&mut self) {
        if let Ok(runtime) = self.runtime.get_mut() {
            if let Some(server) = runtime.server.as_ref() {
                let _ = server.shutdown.send(true);
            }
        }
    }
}

fn permission_for(operation: &str) -> Option<&'static str> {
    match operation {
        "state" | "history-sessions" | "transcript" | "transcript-page"
        | "transcript-changes" | "transcript-revision" | "context" | "queued" | "goal"
        | "subagents" | "git-status" | "diff" | "artifact" | "usage" | "pending-questions"
        | "session-config" | "workspace-files" | "session-files" | "search" | "delegations"
        | "agents" => Some("view"),
        "send-message" | "steer" | "queue-follow-up" | "flush-follow-ups"
        | "suggest-next-input" | "cancel-run" | "resolve-tool-call" | "answer-question"
        | "mark-read" | "session-roots" | "create-session" | "rename-session"
        | "set-session-config" | "session-file" | "set-auto-wake" | "answer-trust" => Some("control"),
        _ => None,
    }
}

fn is_read_operation(operation: &str) -> bool {
    matches!(
        operation,
        "state"
            | "history-sessions"
            | "transcript"
            | "transcript-page"
            | "transcript-changes"
            | "transcript-revision"
            | "context"
            | "queued"
            | "goal"
            | "subagents"
            | "git-status"
            | "diff"
            | "artifact"
            | "usage"
            | "pending-questions"
            | "session-roots"
            | "session-config"
            | "workspace-files"
            | "session-files"
            | "session-file"
            | "search"
            | "delegations"
            | "agents"
    )
}

fn permission_allows(permission: &str, operation: &str) -> bool {
    permission == "control" || permission_for(operation) == Some("view")
}

fn valid_operation_id(value: &str) -> bool {
    let length = value.len();
    if !(8..=128).contains(&length) {
        return false;
    }
    let mut chars = value.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | ':' | '-'))
}

fn required_id(value: Option<&str>, label: &str) -> Result<String, String> {
    let Some(raw) = value else {
        return Err(format!("{label} must be a bounded non-empty string"));
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || raw.len() > 512 || raw.chars().any(|ch| (ch as u32) <= 31 || ch == '\u{7f}') {
        return Err(format!("{label} must be a bounded non-empty string"));
    }
    if trimmed.len() > 256 {
        return Err(format!("{label} is invalid"));
    }
    let mut chars = trimmed.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphanumeric() => {}
        _ => return Err(format!("{label} is invalid")),
    }
    if !chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | ':' | '-')) {
        return Err(format!("{label} is invalid"));
    }
    Ok(trimmed.to_string())
}

fn session_route(leaf: &str) -> Option<&'static str> {
    match leaf {
        "transcript" => Some("transcript"),
        "transcript-page" => Some("transcript-page"),
        "transcript-changes" => Some("transcript-changes"),
        "transcript-revision" => Some("transcript-revision"),
        "context" => Some("context"),
        "queued" => Some("queued"),
        "goal" => Some("goal"),
        "subagents" => Some("subagents"),
        "git-status" => Some("git-status"),
        "diff" => Some("diff"),
        "messages" => Some("send-message"),
        "steer" => Some("steer"),
        "follow-ups" => Some("queue-follow-up"),
        "follow-ups/flush" => Some("flush-follow-ups"),
        "suggestion" => Some("suggest-next-input"),
        "cancel" => Some("cancel-run"),
        "read" => Some("mark-read"),
        "rename" => Some("rename-session"),
        "config-options" => Some("session-config"),
        "config" => Some("set-session-config"),
        "workspace-files" => Some("workspace-files"),
        "files" => Some("session-files"),
        "file" => Some("session-file"),
        "auto-wake" => Some("set-auto-wake"),
        "trust" => Some("answer-trust"),
        _ => None,
    }
}

struct MatchedRoute {
    operation: &'static str,
    params: Map<String, Value>,
}

fn percent_decode(input: &str, plus_as_space: bool) -> Option<String> {
    let bytes = input.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                if index + 2 >= bytes.len() {
                    return None;
                }
                let high = (bytes[index + 1] as char).to_digit(16)?;
                let low = (bytes[index + 2] as char).to_digit(16)?;
                output.push(((high << 4) | low) as u8);
                index += 3;
            }
            b'+' if plus_as_space => {
                output.push(b' ');
                index += 1;
            }
            value => {
                output.push(value);
                index += 1;
            }
        }
    }
    String::from_utf8(output).ok()
}

fn match_operation_route(pathname: &str) -> Option<MatchedRoute> {
    let mut params = Map::new();
    let exact = match pathname {
        "/api/history-sessions" => Some("history-sessions"),
        "/api/usage" => Some("usage"),
        "/api/sessions" => Some("create-session"),
        "/api/session-roots" => Some("session-roots"),
        "/api/search" => Some("search"),
        "/api/delegations" => Some("delegations"),
        "/api/agents" => Some("agents"),
        _ => None,
    };
    if let Some(operation) = exact {
        return Some(MatchedRoute { operation, params });
    }
    let segments: Vec<&str> = pathname.trim_start_matches('/').split('/').collect();
    if segments.len() >= 4 && segments[0] == "api" && segments[1] == "sessions" {
        let session_id = percent_decode(segments[2], false)?;
        params.insert("sessionId".into(), Value::String(session_id));
        if segments.len() == 4 && segments[3] == "questions" {
            return Some(MatchedRoute {
                operation: "pending-questions",
                params,
            });
        }
        if segments.len() == 6
            && segments[3] == "questions"
            && segments[5] == "answer"
        {
            let gate_id = percent_decode(segments[4], false)?;
            params.insert("gateId".into(), Value::String(gate_id));
            return Some(MatchedRoute {
                operation: "answer-question",
                params,
            });
        }
        if segments.len() == 5 && segments[3] == "artifacts" {
            let artifact_id = percent_decode(segments[4], false)?;
            params.insert("artifactId".into(), Value::String(artifact_id));
            return Some(MatchedRoute {
                operation: "artifact",
                params,
            });
        }
        if segments.len() >= 4 {
            let leaf = segments[3..].join("/");
            if let Some(operation) = session_route(&leaf) {
                return Some(MatchedRoute { operation, params });
            }
        }
    }
    if segments.len() == 4
        && segments[0] == "api"
        && segments[1] == "tool-calls"
        && segments[3] == "decision"
    {
        let tool_id = percent_decode(segments[2], false)?;
        params.insert("toolId".into(), Value::String(tool_id));
        return Some(MatchedRoute {
            operation: "resolve-tool-call",
            params,
        });
    }
    None
}

fn parse_query(query: &str) -> Result<Vec<(String, String)>, String> {
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let mut values = Vec::new();
    for part in query.split('&') {
        let (key, value) = match part.split_once('=') {
            Some((key, value)) => (key, value),
            None => (part, ""),
        };
        let key = percent_decode(key, true).ok_or_else(|| "Bad query".to_string())?;
        let value = percent_decode(value, true).ok_or_else(|| "Bad query".to_string())?;
        values.push((key, value));
    }
    Ok(values)
}

fn single_query(values: &[(String, String)], allowed: &[&str]) -> Result<HashMap<String, String>, String> {
    let mut result = HashMap::new();
    for (key, value) in values {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("Unknown query parameter: {key}"));
        }
        if result.contains_key(key) {
            return Err(format!("{key} may only be specified once"));
        }
        result.insert(key.clone(), value.clone());
    }
    Ok(result)
}

fn validate_transcript_anchor(value: &str, label: &str) -> Result<(), String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || value.len() > 512
        || value.chars().any(|ch| (ch as u32) <= 31 || ch == '\u{7f}')
    {
        return Err(format!("{label} must be a bounded non-empty string"));
    }
    if trimmed != value || value.len() > 256 {
        return Err(format!("{label} is invalid"));
    }
    Ok(())
}

fn apply_query_params(
    operation: &str,
    params: &mut Map<String, Value>,
    query: &str,
) -> Result<(), String> {
    let values = parse_query(query)?;
    if operation == "transcript-page" {
        let single = single_query(&values, &["beforeId", "aroundId"])?;
        if let Some(before) = single.get("beforeId") {
            validate_transcript_anchor(before, "beforeId")?;
            params.insert("beforeId".into(), Value::String(before.clone()));
        }
        if let Some(around) = single.get("aroundId") {
            validate_transcript_anchor(around, "aroundId")?;
            params.insert("aroundId".into(), Value::String(around.clone()));
        }
        if params.contains_key("beforeId") && params.contains_key("aroundId") {
            return Err("beforeId and aroundId cannot be used together".into());
        }
        return Ok(());
    }
    if operation == "session-files" || operation == "session-file" {
        let single = single_query(&values, &["path"])?;
        if let Some(path) = single.get("path") {
            params.insert("path".into(), Value::String(path.clone()));
        }
        return Ok(());
    }
    if operation == "search" {
        let single = single_query(&values, &["q", "scope", "limit"])?;
        let query = single.get("q").map(|value| value.trim()).unwrap_or("");
        if query.is_empty() {
            return Err("A search needs words".into());
        }
        if query.chars().count() > 200 {
            return Err("The search is too long".into());
        }
        let scope = single.get("scope").map(String::as_str).unwrap_or("");
        if scope != "transcripts" && scope != "sessions" {
            return Err("Search scope is invalid".into());
        }
        let most = if scope == "transcripts" { 40 } else { 20 };
        let asked = match single.get("limit") {
            Some(text) => text
                .parse::<i64>()
                .map_err(|_| "Search limit is invalid".to_string())?,
            None => most,
        };
        if asked < 1 {
            return Err("Search limit is invalid".into());
        }
        params.insert("query".into(), Value::String(query.to_string()));
        params.insert("scope".into(), Value::String(scope.to_string()));
        params.insert("limit".into(), Value::Number(Number::from(asked.min(most))));
        return Ok(());
    }
    if matches!(operation, "workspace-files" | "delegations" | "agents") {
        single_query(&values, &[])?;
    }
    Ok(())
}

use serde_json::Number;

fn validate_route_params(params: &Map<String, Value>) -> Result<(), String> {
    for (key, label) in [
        ("sessionId", "Session ID"),
        ("toolId", "Tool call ID"),
        ("artifactId", "Artifact ID"),
        ("gateId", "Question ID"),
    ] {
        if let Some(value) = params.get(key) {
            required_id(value.as_str(), label)?;
        }
    }
    if params.contains_key("beforeId") && params.contains_key("aroundId") {
        return Err("beforeId and aroundId cannot be used together".into());
    }
    Ok(())
}

#[derive(Clone)]
struct Access {
    id: String,
    name: String,
    permission: String,
    identity: bool,
}

#[derive(Serialize)]
struct RemoteIdentity {
    id: String,
    name: String,
    permission: String,
    via: &'static str,
}

impl Access {
    fn identity(&self) -> RemoteIdentity {
        RemoteIdentity {
            id: self.id.clone(),
            name: self.name.clone(),
            permission: self.permission.clone(),
            via: if self.identity { "tailscale" } else { "device" },
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteAccessStateOut {
    enabled: bool,
    running: bool,
    port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    base_url: Option<String>,
    tailscale: TailscaleSummary,
    devices: Vec<DeviceSummary>,
    pairing: Option<PairingSummary>,
    terminal_machines: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn describe(error: impl std::fmt::Display) -> String {
    let message = error.to_string();
    let trimmed = message.trim();
    if trimmed.is_empty() {
        "Unknown failure".into()
    } else {
        trimmed.to_string()
    }
}

fn remote_index_available(app: &AppHandle) -> bool {
    app.asset_resolver()
        .get(REMOTE_INDEX_KEY.to_string())
        .is_some()
}

fn server_running(shared: &Arc<Shared>) -> Option<u16> {
    let runtime = lock(&shared.runtime);
    runtime
        .server
        .as_ref()
        .filter(|server| server.running.load(Ordering::SeqCst))
        .map(|server| server.port)
}

async fn stop_server(shared: &Arc<Shared>) {
    let handle = {
        let mut runtime = lock(&shared.runtime);
        runtime.server.take()
    };
    let _ = shared.bus.send(BusMessage::Stop);
    if let Some(server) = handle {
        let _ = server.shutdown.send(true);
        let _ = tokio::time::timeout(Duration::from_secs(2), server.task).await;
    }
}

async fn read_tailscale(
    shared: &Arc<Shared>,
    port: u16,
    fresh: bool,
) -> Result<TailscaleSummary, String> {
    if !fresh {
        let runtime = lock(&shared.runtime);
        if let Some(cache) = runtime.tailscale_cache.as_ref() {
            if cache.port == port && cache.at.elapsed() < TAILSCALE_TTL {
                return Ok(cache.summary.clone());
            }
        }
    }
    let started = Instant::now();
    let _guard = shared.tailscale_lock.lock().await;
    {
        let runtime = lock(&shared.runtime);
        if let Some(cache) = runtime.tailscale_cache.as_ref() {
            if cache.port == port && (cache.at >= started || (!fresh && cache.at.elapsed() < TAILSCALE_TTL)) {
                return Ok(cache.summary.clone());
            }
        }
    }
    let summary = fetch_tailscale_summary(port).await;
    let mut runtime = lock(&shared.runtime);
    runtime.tailscale_cache = Some(TailscaleCache {
        at: Instant::now(),
        port,
        summary: summary.clone(),
    });
    runtime.last_tailscale = summary.clone();
    Ok(summary)
}

async fn serve_entries() -> Vec<ServeEntry> {
    let value = run_tailscale_json(&["serve", "status", "--json"]).await;
    parse_serve_status(value.as_ref())
}

async fn disable_managed_serve(shared: &Arc<Shared>, port: u16) -> bool {
    let entries = serve_entries().await;
    let ours = serve_target_for(port);
    let foreign = entries
        .iter()
        .any(|entry| entry.proxy.trim_end_matches('/') != ours);
    let result = if foreign {
        CommandResult {
            stdout: String::new(),
            stderr: "다른 Serve 설정이 함께 있어 자동으로 해제하지 않았습니다.".into(),
            code: 1,
        }
    } else {
        let removed = run_tailscale(&["serve", "--https=443", "off"]).await;
        if removed.code == 0 {
            removed
        } else {
            run_tailscale(&["serve", "reset"]).await
        }
    };
    if result.code == 0 {
        let mut runtime = lock(&shared.runtime);
        if runtime.serve_managed_port == Some(port) {
            runtime.serve_managed_port = None;
        }
        runtime.last_error.clear();
        true
    } else {
        let message = if result.stderr.trim().is_empty() {
            "Tailscale Serve 매핑을 해제하지 못했습니다.".to_string()
        } else {
            result.stderr.trim().to_string()
        };
        lock(&shared.runtime).last_error = message;
        false
    }
}

async fn ensure_serve(app: &AppHandle, shared: &Arc<Shared>, port: u16) {
    let summary = match read_tailscale(shared, port, true).await {
        Ok(summary) => summary,
        Err(_) => return,
    };
    if !summary.installed || !summary.connected || summary.serve_enabled {
        return;
    }
    let before = lock(&shared.settings).clone();
    if !before.enabled || before.port != port {
        return;
    }
    let target = serve_target_for(port);
    let result = run_tailscale(&["serve", "--bg", "--https=443", &target]).await;
    if result.code == 0 {
        lock(&shared.runtime).serve_managed_port = Some(port);
        let latest = lock(&shared.settings).clone();
        if !latest.enabled || latest.port != port {
            disable_managed_serve(shared, port).await;
            return;
        }
        if let Ok(updated) = read_tailscale(shared, port, true).await {
            lock(&shared.runtime).last_tailscale = updated;
        }
        let _ = app;
    } else {
        let message = if result.stderr.trim().is_empty() {
            "Tailscale Serve 설정에 실패했습니다.".to_string()
        } else {
            result.stderr.trim().to_string()
        };
        lock(&shared.runtime).last_error = message;
    }
}

async fn start_server(
    app: AppHandle,
    shared: Arc<Shared>,
    port: u16,
) -> Result<ServerHandle, String> {
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|error| format!("bind 127.0.0.1:{port}: {error}"))?;
    let actual_port = listener
        .local_addr()
        .map_err(|error| format!("read listener address: {error}"))?
        .port();
    let (shutdown, mut shutdown_rx) = watch::channel(false);
    let running = Arc::new(AtomicBool::new(true));
    let task_running = Arc::clone(&running);
    let task_shared = Arc::clone(&shared);
    let task_app = app.clone();
    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        break;
                    }
                }
                accepted = listener.accept() => {
                    match accepted {
                        Ok((stream, peer)) => {
                            let shared = Arc::clone(&task_shared);
                            let app = task_app.clone();
                            tokio::spawn(async move {
                                handle_connection(stream, peer, shared, app).await;
                            });
                        }
                        Err(_) => {
                            tokio::time::sleep(Duration::from_millis(50)).await;
                        }
                    }
                }
            }
        }
        task_running.store(false, Ordering::SeqCst);
    });
    Ok(ServerHandle {
        port: actual_port,
        shutdown,
        task,
        running,
    })
}

async fn apply_now(app: &AppHandle, shared: &Arc<Shared>) {
    let _guard = shared.apply_lock.lock().await;
    let settings = lock(&shared.settings).clone();
    if !settings.enabled {
        stop_server(shared).await;
        let managed = lock(&shared.runtime).serve_managed_port;
        if let Some(port) = managed {
            disable_managed_serve(shared, port).await;
        } else {
            lock(&shared.runtime).last_error.clear();
        }
        return;
    }
    let mut cleanup_blocked = false;
    let mut cleanup_error = String::new();
    let managed = lock(&shared.runtime).serve_managed_port;
    if let Some(old_port) = managed {
        if old_port != settings.port && !disable_managed_serve(shared, old_port).await {
            cleanup_blocked = true;
            cleanup_error = lock(&shared.runtime).last_error.clone();
        }
    }
    let running_same = lock(&shared.runtime)
        .server
        .as_ref()
        .is_some_and(|server| server.running.load(Ordering::SeqCst) && server.port == settings.port);
    if !running_same {
        stop_server(shared).await;
        let desired = lock(&shared.settings).clone();
        if !desired.enabled || desired.port != settings.port {
            return;
        }
        match start_server(app.clone(), Arc::clone(shared), settings.port).await {
            Ok(handle) => {
                let mut runtime = lock(&shared.runtime);
                runtime.server = Some(handle);
                runtime.last_error.clear();
            }
            Err(error) => {
                let mut runtime = lock(&shared.runtime);
                runtime.server = None;
                runtime.last_error = describe(error);
            }
        }
    }
    if cleanup_blocked {
        lock(&shared.runtime).last_error = cleanup_error;
    }
    let last_error = lock(&shared.runtime).last_error.clone();
    if !cleanup_blocked && last_error.is_empty() {
        ensure_serve(app, shared, settings.port).await;
    }
}

async fn build_state(
    app: &AppHandle,
    shared: &Arc<Shared>,
    fresh: bool,
) -> RemoteAccessStateOut {
    let settings = lock(&shared.settings).clone();
    let tailscale = match read_tailscale(shared, settings.port, fresh).await {
        Ok(summary) => summary,
        Err(_) => TailscaleSummary {
            installed: false,
            connected: false,
            serve_enabled: false,
            detail: Some(TAILSCALE_READ_FAILED_DETAIL.to_string()),
            ..Default::default()
        },
    };
    let missing_client = settings.enabled && !remote_index_available(app);
    let last_error = lock(&shared.runtime).last_error.clone();
    let error = if missing_client {
        REMOTE_UNSUPPORTED_CLIENT.to_string()
    } else {
        last_error
    };
    let base_url = if tailscale.serve_enabled {
        tailscale
            .serve_origin
            .as_ref()
            .map(|origin| format!("{origin}/"))
    } else {
        tailscale
            .dns_name
            .as_ref()
            .map(|name| format!("https://{name}/"))
    };
    let running_port = server_running(shared);
    let (devices_list, pairing) = {
        let mut devices = lock(&shared.devices);
        let pairing = devices.current_pairing();
        let summaries = devices.list();
        (summaries, pairing)
    };
    RemoteAccessStateOut {
        enabled: settings.enabled,
        running: running_port.is_some(),
        port: running_port.unwrap_or(settings.port),
        base_url,
        tailscale,
        devices: devices_list,
        pairing,
        terminal_machines: settings.terminal_machines,
        error: if error.is_empty() { None } else { Some(error) },
    }
}

async fn apply_first_time(app: &AppHandle, shared: &Arc<Shared>) {
    let should_apply = {
        let mut runtime = lock(&shared.runtime);
        if runtime.applied_once {
            false
        } else {
            runtime.applied_once = true;
            lock(&shared.settings).enabled
        }
    };
    if should_apply {
        apply_now(app, shared).await;
    }
}

pub fn stop(app: &AppHandle) {
    let Some(state) = app.try_state::<RemoteState>() else {
        return;
    };
    let shared = Arc::clone(&state.shared);
    tauri::async_runtime::block_on(stop_server(&shared));
}

pub fn start_if_enabled(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = tauri::Manager::state::<RemoteState>(&app);
        let shared = Arc::clone(&state.shared);
        if let Err(error) = shared.ensure_initialized(&app) {
            eprintln!("remote access could not start: {error}");
            return;
        }
        {
            let mut config = lock(&shared.config);
            if config.version.is_empty() {
                config.version = app.package_info().version.to_string();
            }
        }
        apply_first_time(&app, &shared).await;
    });
}

async fn state_value(app: &AppHandle, shared: &Arc<Shared>, fresh: bool) -> Result<Value, String> {
    shared.ensure_initialized(app)?;
    apply_first_time(app, shared).await;
    let state = build_state(app, shared, fresh).await;
    serde_json::to_value(state).map_err(|error| describe(error))
}

#[tauri::command]
pub async fn native_remote_state(
    app: AppHandle,
    state: State<'_, RemoteState>,
) -> Result<Value, String> {
    state_value(&app, &state.shared, false).await
}

#[tauri::command]
pub async fn native_remote_refresh(
    app: AppHandle,
    state: State<'_, RemoteState>,
) -> Result<Value, String> {
    state_value(&app, &state.shared, true).await
}

#[tauri::command]
pub fn native_remote_configure(
    state: State<'_, RemoteState>,
    workspace: String,
    version: String,
) -> Result<(), String> {
    let mut config = lock(&state.shared.config);
    config.workspace = workspace.chars().take(4096).collect();
    config.version = version.chars().take(128).collect();
    Ok(())
}

#[tauri::command]
pub async fn native_remote_set_enabled(
    app: AppHandle,
    state: State<'_, RemoteState>,
    enabled: bool,
) -> Result<Value, String> {
    let shared = &state.shared;
    shared.ensure_initialized(&app)?;
    let previous = lock(&shared.settings).clone();
    if previous.enabled == enabled {
        return state_value(&app, shared, true).await;
    }
    let mut next = previous;
    next.enabled = enabled;
    shared.save_settings(next)?;
    lock(&shared.runtime).applied_once = true;
    apply_now(&app, shared).await;
    state_value(&app, shared, true).await
}

#[tauri::command]
pub async fn native_remote_set_port(
    app: AppHandle,
    state: State<'_, RemoteState>,
    port: i64,
) -> Result<Value, String> {
    let shared = &state.shared;
    shared.ensure_initialized(&app)?;
    if !(REMOTE_MIN_PORT as i64..=REMOTE_MAX_PORT as i64).contains(&port) {
        return Err("Port must be between 1024 and 65535".into());
    }
    let parsed = port as u16;
    let previous = lock(&shared.settings).clone();
    if previous.port == parsed {
        return state_value(&app, shared, true).await;
    }
    let mut next = previous;
    next.port = parsed;
    shared.save_settings(next)?;
    lock(&shared.runtime).applied_once = true;
    apply_now(&app, shared).await;
    state_value(&app, shared, true).await
}

#[tauri::command]
pub async fn native_remote_issue_pairing_code(
    app: AppHandle,
    state: State<'_, RemoteState>,
    permission: String,
) -> Result<Value, String> {
    let shared = &state.shared;
    shared.ensure_initialized(&app)?;
    if !valid_permission(&permission) {
        return Err("Permission must be view or control".into());
    }
    if !lock(&shared.settings).enabled {
        return Err("Turn remote access on first".into());
    }
    lock(&shared.devices).issue_pairing_code(&permission)?;
    state_value(&app, shared, false).await
}

#[tauri::command]
pub async fn native_remote_clear_pairing_code(
    app: AppHandle,
    state: State<'_, RemoteState>,
) -> Result<Value, String> {
    let shared = &state.shared;
    shared.ensure_initialized(&app)?;
    lock(&shared.devices).clear_pairing();
    state_value(&app, shared, false).await
}

#[tauri::command]
pub async fn native_remote_set_device_permission(
    app: AppHandle,
    state: State<'_, RemoteState>,
    device_id: String,
    permission: String,
) -> Result<Value, String> {
    let shared = &state.shared;
    shared.ensure_initialized(&app)?;
    if !valid_device_id(&device_id) {
        return Err("Device ID is invalid".into());
    }
    if !valid_permission(&permission) {
        return Err("Permission must be view or control".into());
    }
    lock(&shared.devices).set_permission(&device_id, &permission)?;
    terminals::revalidate(shared, Some(&device_id));
    terminals::notify_changed(shared, Some(device_id));
    state_value(&app, shared, false).await
}

#[tauri::command]
pub async fn native_remote_revoke_device(
    app: AppHandle,
    state: State<'_, RemoteState>,
    device_id: String,
) -> Result<Value, String> {
    let shared = &state.shared;
    shared.ensure_initialized(&app)?;
    if !valid_device_id(&device_id) {
        return Err("Device ID is invalid".into());
    }
    if lock(&shared.devices).revoke(&device_id)? {
        terminals::revalidate(shared, Some(&device_id));
        let _ = shared.bus.send(BusMessage::Revoke(device_id));
    }
    state_value(&app, shared, false).await
}

#[tauri::command]
pub async fn native_remote_forget_device(
    app: AppHandle,
    state: State<'_, RemoteState>,
    device_id: String,
) -> Result<Value, String> {
    let shared = &state.shared;
    shared.ensure_initialized(&app)?;
    if !valid_device_id(&device_id) {
        return Err("Device ID is invalid".into());
    }
    if lock(&shared.devices).remove(&device_id)? {
        terminals::revalidate(shared, Some(&device_id));
        let _ = shared.bus.send(BusMessage::Revoke(device_id));
    }
    state_value(&app, shared, false).await
}

#[tauri::command]
pub async fn native_remote_set_device_terminal(
    app: AppHandle,
    state: State<'_, RemoteState>,
    device_id: String,
    enabled: bool,
) -> Result<Value, String> {
    let shared = &state.shared;
    shared.ensure_initialized(&app)?;
    if !valid_device_id(&device_id) {
        return Err("Device ID is invalid".into());
    }
    lock(&shared.devices).set_terminal(&device_id, enabled)?;
    terminals::revalidate(shared, Some(&device_id));
    terminals::notify_changed(shared, Some(device_id));
    state_value(&app, shared, false).await
}

#[tauri::command]
pub async fn native_remote_set_terminal_machine(
    app: AppHandle,
    state: State<'_, RemoteState>,
    machine_id: String,
    allowed: bool,
) -> Result<Value, String> {
    let shared = &state.shared;
    shared.ensure_initialized(&app)?;
    if !valid_terminal_machine_id(&machine_id) {
        return Err("Machine ID is invalid".into());
    }
    let previous = lock(&shared.settings).clone();
    let mut machines: Vec<String> = previous
        .terminal_machines
        .into_iter()
        .filter(|id| id != &machine_id)
        .collect();
    if allowed {
        machines.push(machine_id);
        if machines.len() > MAX_TERMINAL_MACHINES {
            machines.remove(0);
        }
    }
    let next = RemoteSettings {
        enabled: previous.enabled,
        port: previous.port,
        terminal_machines: machines,
    };
    shared.save_settings(next)?;
    terminals::notify_changed(shared, None);
    state_value(&app, shared, false).await
}

#[tauri::command]
pub fn native_remote_terminals_sync(
    state: State<'_, RemoteState>,
    records: Vec<Value>,
) -> Result<(), String> {
    terminals::sync_records(&state.shared, &records);
    Ok(())
}

#[tauri::command]
pub fn native_remote_terminal_output(
    app: AppHandle,
    state: State<'_, RemoteState>,
    attach_id: String,
    data: String,
) -> Result<(), String> {
    terminals::push_output(&state.shared, &app, &attach_id, data)
}

#[tauri::command]
pub fn native_remote_terminal_exit(
    state: State<'_, RemoteState>,
    attach_id: String,
    exit_code: i64,
    signal: Option<i64>,
    disconnected: Option<bool>,
) -> Result<(), String> {
    let mut end = Map::new();
    end.insert("exitCode".into(), json!(exit_code));
    if let Some(signal) = signal {
        end.insert("signal".into(), json!(signal));
    }
    if disconnected == Some(true) {
        end.insert("disconnected".into(), json!(true));
    }
    terminals::push_exit(&state.shared, &attach_id, Value::Object(end))
}

const REMOTE_FILE_MAX_BYTES: u64 = 8 * 1024 * 1024;
const REMOTE_DIRECTORY_ENTRY_LIMIT: usize = 2000;
const REMOTE_PATH_NOT_AVAILABLE: &str = "This path is not available on remote devices";

fn blocked_remote_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        ".git"
            | ".hg"
            | ".svn"
            | ".ssh"
            | ".gnupg"
            | ".aws"
            | ".kube"
            | ".docker"
            | ".npmrc"
            | ".netrc"
            | ".pgpass"
            | ".pypirc"
            | ".git-credentials"
            | ".htpasswd"
            | "id_rsa"
            | "id_dsa"
            | "id_ecdsa"
            | "id_ed25519"
            | ".dev.vars"
            | ".yarnrc.yml"
            | "credentials.json"
    ) {
        return true;
    }
    if lower.starts_with(".env") || lower.ends_with(".tfvars.json") {
        return true;
    }
    match lower.rfind('.') {
        Some(index) if index > 0 => matches!(
            &lower[index..],
            ".pem" | ".key" | ".p12" | ".p8" | ".pfx" | ".keystore" | ".jks" | ".ppk" | ".tfvars"
        ),
        _ => false,
    }
}

fn blocked_remote_path(relative: &str) -> bool {
    relative
        .split('/')
        .any(|segment| !segment.is_empty() && blocked_remote_name(segment))
}

fn is_broad_remote_root(root: &Path) -> bool {
    let text = root.to_string_lossy();
    if matches!(
        text.as_ref(),
        "/" | "/Users"
            | "/home"
            | "/Volumes"
            | "/private"
            | "/tmp"
            | "/var"
            | "/opt"
            | "/usr"
            | "/System"
    ) {
        return true;
    }
    let parts: Vec<&str> = text.split('/').filter(|part| !part.is_empty()).collect();
    if parts.len() == 2 && matches!(parts[0], "Users" | "home") {
        return true;
    }
    if parts.len() == 3
        && matches!(parts[0], "Users" | "home")
        && matches!(
            parts[2],
            "Desktop" | "Documents" | "Downloads" | "Library" | "Movies" | "Music" | "Pictures"
        )
    {
        return true;
    }
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        if let Ok(home) = fs::canonicalize(home) {
            if root == home
                || ["Desktop", "Documents", "Downloads"]
                    .iter()
                    .any(|name| root == home.join(name))
            {
                return true;
            }
        }
    }
    false
}

fn file_identity(metadata: &fs::Metadata) -> (u64, u64) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        (metadata.dev(), metadata.ino())
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        (0, 0)
    }
}

fn session_remote_root(workspace: &str) -> Result<PathBuf, String> {
    let root = fs::canonicalize(workspace).map_err(|_| "This session's folder is missing".to_string())?;
    let info = fs::metadata(&root).map_err(|_| "This session's folder is missing".to_string())?;
    if !info.is_dir() {
        return Err("This session's folder is missing".into());
    }
    if is_broad_remote_root(&root) {
        return Err("This session works in a folder too broad to browse from a remote device".into());
    }
    Ok(root)
}

#[tauri::command]
pub fn native_remote_session_root(workspace: String) -> Result<String, String> {
    let root = session_remote_root(&workspace)?;
    Ok(root.to_string_lossy().into_owned())
}

fn remote_relative_path(value: &str) -> Result<String, String> {
    if value.is_empty() {
        return Ok(String::new());
    }
    if value.len() > 1024
        || value
            .chars()
            .any(|ch| matches!(ch, '\0' | '\r' | '\n' | '\\'))
        || value.starts_with('/')
        || (value.len() >= 2 && value.as_bytes()[1] == b':')
    {
        return Err("Path must be relative to the session folder".into());
    }
    let segments: Vec<&str> = value
        .split('/')
        .filter(|segment| !segment.is_empty() && *segment != ".")
        .collect();
    if segments.contains(&"..") {
        return Err("Path must stay inside the session folder".into());
    }
    Ok(segments.join("/"))
}

fn relative_under(root: &Path, target: &Path) -> Option<String> {
    target
        .strip_prefix(root)
        .ok()
        .map(|relative| relative.to_string_lossy().replace('\\', "/"))
}

#[tauri::command]
pub async fn native_remote_session_listing(workspace: String, path: String) -> Result<Value, String> {
    let root = session_remote_root(&workspace)?;
    let relative = remote_relative_path(&path)?;
    if blocked_remote_path(&relative) {
        return Err(REMOTE_PATH_NOT_AVAILABLE.into());
    }
    let requested = if relative.is_empty() {
        root.clone()
    } else {
        root.join(&relative)
    };
    let target = fs::canonicalize(&requested).map_err(|_| "Folder not found".to_string())?;
    if !target.starts_with(&root) {
        return Err(REMOTE_PATH_NOT_AVAILABLE.into());
    }
    let resolved_relative = relative_under(&root, &target).unwrap_or_default();
    if blocked_remote_path(&resolved_relative) {
        return Err(REMOTE_PATH_NOT_AVAILABLE.into());
    }
    let info = fs::metadata(&target).map_err(|_| "Folder not found".to_string())?;
    if !info.is_dir() {
        return Err("Not a folder".into());
    }
    let before_identity = file_identity(&info);
    let reading = fs::read_dir(&target).map_err(|_| "This folder cannot be read".to_string())?;
    let mut entries: Vec<(bool, String, Value)> = Vec::new();
    for entry in reading.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if blocked_remote_name(&name) {
            continue;
        }
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(_) => continue,
        };
        let kind = if file_type.is_dir() {
            Some("directory")
        } else if file_type.is_file() {
            Some("file")
        } else if file_type.is_symlink() {
            let resolved = fs::canonicalize(entry.path()).ok();
            resolved.and_then(|resolved| {
                if !resolved.starts_with(&root) {
                    return None;
                }
                let relative = relative_under(&root, &resolved).unwrap_or_default();
                if blocked_remote_path(&relative) {
                    return None;
                }
                let linked = fs::metadata(&resolved).ok()?;
                if linked.is_dir() {
                    Some("directory")
                } else if linked.is_file() {
                    Some("file")
                } else {
                    None
                }
            })
        } else {
            None
        };
        let Some(kind) = kind else {
            continue;
        };
        let entry_relative = if relative.is_empty() {
            name.clone()
        } else {
            format!("{relative}/{name}")
        };
        entries.push((
            kind == "file",
            name.clone(),
            json!({ "name": name, "path": entry_relative, "kind": kind }),
        ));
    }
    entries.sort_by(|left, right| {
        left.0
            .cmp(&right.0)
            .then_with(|| left.1.to_lowercase().cmp(&right.1.to_lowercase()))
    });
    let again = fs::canonicalize(&requested).map_err(|_| "Folder not found".to_string())?;
    let current = fs::metadata(&again).map_err(|_| "Folder not found".to_string())?;
    if again != target || file_identity(&current) != before_identity {
        return Err("The folder changed while it was being read".into());
    }
    let truncated = entries.len() > REMOTE_DIRECTORY_ENTRY_LIMIT;
    let items: Vec<Value> = entries
        .into_iter()
        .take(REMOTE_DIRECTORY_ENTRY_LIMIT)
        .map(|(_, _, value)| value)
        .collect();
    let mut value = json!({ "directory": relative, "entries": items });
    if truncated {
        value["truncated"] = Value::Bool(true);
    }
    Ok(value)
}

fn file_extension(name: &str) -> String {
    match name.rfind('.') {
        Some(index) if index > 0 => name[index..].to_ascii_lowercase(),
        _ => String::new(),
    }
}

#[tauri::command]
pub async fn native_remote_session_file(workspace: String, path: String) -> Result<Value, String> {
    let root = session_remote_root(&workspace)?;
    let relative = remote_relative_path(&path)?;
    if relative.is_empty() {
        return Err("Choose a file".into());
    }
    if blocked_remote_path(&relative) {
        return Err(REMOTE_PATH_NOT_AVAILABLE.into());
    }
    let target = fs::canonicalize(root.join(&relative)).map_err(|_| "File not found".to_string())?;
    if !target.starts_with(&root) || target == root {
        return Err(REMOTE_PATH_NOT_AVAILABLE.into());
    }
    let resolved_relative = relative_under(&root, &target).unwrap_or_default();
    if blocked_remote_path(&resolved_relative) {
        return Err(REMOTE_PATH_NOT_AVAILABLE.into());
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options
        .open(&target)
        .map_err(|_| "This file cannot be read".to_string())?;
    let info = file
        .metadata()
        .map_err(|_| "This file cannot be read".to_string())?;
    if !info.is_file() {
        return Err("Only regular files can be read from a remote device".into());
    }
    if info.len() > REMOTE_FILE_MAX_BYTES {
        return Err("This file is too large to read on a remote device".into());
    }
    let again = fs::canonicalize(&target)
        .map_err(|_| "The file changed while it was being read".to_string())?;
    let current = fs::metadata(&again)
        .map_err(|_| "The file changed while it was being read".to_string())?;
    if again != target || file_identity(&current) != file_identity(&info) {
        return Err("The file changed while it was being read".into());
    }
    let mut bytes = Vec::new();
    {
        use std::io::Read;
        let mut limited = file.take(REMOTE_FILE_MAX_BYTES + 1);
        limited
            .read_to_end(&mut bytes)
            .map_err(|_| "This file cannot be read".to_string())?;
    }
    if bytes.len() as u64 > REMOTE_FILE_MAX_BYTES {
        return Err("This file is too large to read on a remote device".into());
    }
    let name = relative.rsplit('/').next().unwrap_or(&relative).to_string();
    let extension = file_extension(&name);
    let size = bytes.len();
    let image = match extension.as_str() {
        ".png" => Some("image/png"),
        ".jpg" | ".jpeg" => Some("image/jpeg"),
        ".gif" => Some("image/gif"),
        ".webp" => Some("image/webp"),
        ".bmp" => Some("image/bmp"),
        ".ico" => Some("image/x-icon"),
        ".svg" => Some("image/svg+xml"),
        _ => None,
    };
    if let Some(mime_type) = image {
        return Ok(json!({
            "path": relative,
            "name": name,
            "size": size,
            "kind": "image",
            "mimeType": mime_type,
            "dataUrl": format!("data:{mime_type};base64,{}", STANDARD.encode(&bytes)),
        }));
    }
    let binary_prefix = bytes.iter().take(8192).any(|byte| *byte == 0);
    if extension == ".pdf" || binary_prefix {
        return Ok(json!({
            "path": relative,
            "name": name,
            "size": size,
            "kind": "binary",
        }));
    }
    let text = String::from_utf8_lossy(&bytes).into_owned();
    if matches!(extension.as_str(), ".md" | ".markdown" | ".mdx") {
        return Ok(json!({
            "path": relative,
            "name": name,
            "size": size,
            "kind": "markdown",
            "mimeType": "text/markdown",
            "text": text,
        }));
    }
    Ok(json!({
        "path": relative,
        "name": name,
        "size": size,
        "kind": "text",
        "mimeType": "text/plain",
        "text": text,
    }))
}

pub fn publish_event(shared: &Arc<Shared>, event: Value) -> u64 {
    let mut bus = lock(&shared.events);
    bus.sequence += 1;
    let seq = bus.sequence;
    let data = json!({ "seq": seq, "event": event }).to_string();
    bus.buffer.push_back((seq, data.clone()));
    while bus.buffer.len() > EVENT_BUFFER_LIMIT {
        bus.buffer.pop_front();
    }
    drop(bus);
    let _ = shared.bus.send(BusMessage::Frame { seq, data });
    seq
}

#[tauri::command]
pub fn native_remote_publish_event(
    state: State<'_, RemoteState>,
    event: Value,
) -> Result<(), String> {
    publish_event(&state.shared, event);
    Ok(())
}

#[tauri::command]
pub fn native_remote_operation_result(
    state: State<'_, RemoteState>,
    request_id: String,
    result: Option<Value>,
    error: Option<String>,
) -> Result<(), String> {
    let sender = lock(&state.shared.waiters).remove(&request_id);
    state.shared.release_request(&request_id);
    let Some(sender) = sender else {
        return Err("Unknown remote operation request".into());
    };
    let outcome = match error {
        Some(message) if !message.trim().is_empty() => Err(message),
        _ => Ok(result.unwrap_or(Value::Null)),
    };
    let _ = sender.send(outcome);
    Ok(())
}

#[tauri::command]
pub fn native_remote_host_state(
    state: State<'_, RemoteState>,
    generation: String,
    ready: bool,
) -> Result<(), String> {
    if !host::valid_generation(&generation) {
        return Err("Host generation is invalid".into());
    }
    state.shared.host_signal(&generation, ready);
    Ok(())
}

#[tauri::command]
pub fn native_remote_operation_ack(
    state: State<'_, RemoteState>,
    request_id: String,
    generation: String,
) -> Result<bool, String> {
    if !host::valid_generation(&generation) || request_id.is_empty() || request_id.len() > 128 {
        return Err("Remote operation acknowledgement is invalid".into());
    }
    Ok(state.shared.acknowledge(&request_id, &generation))
}

struct HttpRequest {
    method: String,
    target: String,
    headers: HashMap<String, Vec<String>>,
    body: Vec<u8>,
}

impl HttpRequest {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .get(name)
            .and_then(|values| values.first())
            .map(String::as_str)
    }

    fn has_header(&self, name: &str) -> bool {
        self.headers.contains_key(name)
    }
}

fn find_header_end(buffer: &[u8]) -> Option<usize> {
    buffer.windows(4).position(|window| window == b"\r\n\r\n")
}

type HttpInputError = (u16, &'static str, String);

struct RequestBody<'a> {
    stream: &'a mut TcpStream,
    buffer: Vec<u8>,
    offset: usize,
}

impl<'a> RequestBody<'a> {
    fn new(stream: &'a mut TcpStream, leftover: Vec<u8>) -> Self {
        Self {
            stream,
            buffer: leftover,
            offset: 0,
        }
    }

    fn available(&self) -> &[u8] {
        &self.buffer[self.offset..]
    }

    async fn fill(&mut self) -> Result<bool, HttpInputError> {
        if self.offset == self.buffer.len() {
            self.buffer.clear();
            self.offset = 0;
        } else if self.offset >= 8192 {
            self.buffer.drain(..self.offset);
            self.offset = 0;
        }
        let mut temp = [0u8; 8192];
        match tokio::time::timeout(REQUEST_READ_TIMEOUT, self.stream.read(&mut temp)).await {
            Ok(Ok(0)) => Ok(false),
            Ok(Ok(count)) => {
                self.buffer.extend_from_slice(&temp[..count]);
                Ok(true)
            }
            Ok(Err(_)) => Err((400, "invalid", "Request body could not be read".into())),
            Err(_) => Err((408, "timeout", "Request timed out".into())),
        }
    }

    async fn read_line(&mut self, limit: usize) -> Result<Vec<u8>, HttpInputError> {
        loop {
            if let Some(index) = self
                .available()
                .windows(2)
                .position(|window| window == b"\r\n")
            {
                if index > limit {
                    return Err((400, "invalid", "Request chunk line is too long".into()));
                }
                let line = self.available()[..index].to_vec();
                self.offset += index + 2;
                return Ok(line);
            }
            if self.available().len() > limit {
                return Err((400, "invalid", "Request chunk line is too long".into()));
            }
            if !self.fill().await? {
                return Err((400, "invalid", "Request body could not be read".into()));
            }
        }
    }

    async fn read_into(
        &mut self,
        output: &mut Vec<u8>,
        length: usize,
        limit: usize,
    ) -> Result<(), HttpInputError> {
        let mut remaining = length;
        while remaining > 0 {
            if self.available().is_empty() && !self.fill().await? {
                return Err((400, "invalid", "Request body could not be read".into()));
            }
            let take = remaining.min(self.available().len());
            if output.len().saturating_add(take) > limit {
                return Err((413, "invalid", "Request body is too large".into()));
            }
            output.extend_from_slice(&self.available()[..take]);
            self.offset += take;
            remaining -= take;
        }
        Ok(())
    }
}

async fn read_request(stream: &mut TcpStream) -> Result<HttpRequest, HttpInputError> {
    let mut buffer = Vec::with_capacity(4096);
    let mut temp = [0u8; 4096];
    let header_end = loop {
        if let Some(position) = find_header_end(&buffer) {
            if position > MAX_HEADER_BYTES {
                return Err((431, "invalid", "Request headers are too large".into()));
            }
            break position;
        }
        if buffer.len() > MAX_HEADER_BYTES {
            return Err((431, "invalid", "Request headers are too large".into()));
        }
        match tokio::time::timeout(REQUEST_READ_TIMEOUT, stream.read(&mut temp)).await {
            Ok(Ok(0)) => {
                return Err((400, "invalid", "Request headers could not be read".into()))
            }
            Ok(Ok(count)) => buffer.extend_from_slice(&temp[..count]),
            Ok(Err(_)) => {
                return Err((400, "invalid", "Request headers could not be read".into()))
            }
            Err(_) => return Err((408, "timeout", "Request timed out".into())),
        }
    };
    let head = String::from_utf8(buffer[..header_end].to_vec())
        .map_err(|_| (400, "invalid", "Request headers are invalid".to_string()))?;
    let mut lines = head.split("\r\n");
    let request_line = lines
        .next()
        .ok_or_else(|| (400, "invalid", "Request line is invalid".to_string()))?;
    let mut parts = request_line.split_whitespace();
    let method = parts
        .next()
        .ok_or_else(|| (400, "invalid", "Request line is invalid".to_string()))?
        .to_ascii_uppercase();
    let target = parts
        .next()
        .ok_or_else(|| (400, "invalid", "Request line is invalid".to_string()))?
        .to_string();
    let version = parts.next().unwrap_or("");
    if !version.starts_with("HTTP/1.") || parts.next().is_some() {
        return Err((400, "invalid", "Request line is invalid".into()));
    }
    if !target.starts_with('/') {
        return Err((400, "invalid", "Request target is invalid".into()));
    }
    let mut headers: HashMap<String, Vec<String>> = HashMap::new();
    let mut count = 0usize;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        count += 1;
        if count > HEADER_LIMIT {
            return Err((431, "invalid", "Too many headers".into()));
        }
        let Some((name, value)) = line.split_once(':') else {
            return Err((400, "invalid", "Request header is invalid".into()));
        };
        let name = name.trim().to_ascii_lowercase();
        if name.is_empty() || !name.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-') {
            return Err((400, "invalid", "Request header is invalid".into()));
        }
        headers
            .entry(name)
            .or_default()
            .push(value.trim().to_string());
    }
    let transfer_tokens = headers.get("transfer-encoding").map(|values| {
        values
            .iter()
            .flat_map(|value| value.split(','))
            .map(|token| token.trim().to_ascii_lowercase())
            .filter(|token| !token.is_empty())
            .collect::<Vec<String>>()
    });
    let leftover = buffer[header_end + 4..].to_vec();
    let mut reader = RequestBody::new(stream, leftover);
    if let Some(tokens) = transfer_tokens {
        if headers.contains_key("content-length") {
            return Err((
                400,
                "invalid",
                "Content-Length cannot accompany Transfer-Encoding".into(),
            ));
        }
        if tokens.len() != 1 || tokens[0] != "chunked" {
            return Err((400, "invalid", "Transfer-Encoding is not supported".into()));
        }
        let mut body = Vec::new();
        loop {
            let line = reader.read_line(1024).await?;
            let text = std::str::from_utf8(&line)
                .map_err(|_| (400, "invalid", "Request chunk header is invalid".to_string()))?;
            let size_text = text.split(';').next().unwrap_or("").trim();
            if size_text.is_empty() || !size_text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Err((400, "invalid", "Request chunk header is invalid".into()));
            }
            let size = usize::from_str_radix(size_text, 16)
                .map_err(|_| (400, "invalid", "Request chunk header is invalid".to_string()))?;
            if size == 0 {
                let mut trailers = 0usize;
                loop {
                    let trailer = reader.read_line(8192).await?;
                    if trailer.is_empty() {
                        break;
                    }
                    trailers += 1;
                    if trailers > HEADER_LIMIT {
                        return Err((431, "invalid", "Too many headers".into()));
                    }
                }
                break;
            }
            if body.len().saturating_add(size) > MAX_BODY_BYTES {
                return Err((413, "invalid", "Request body is too large".into()));
            }
            reader.read_into(&mut body, size, MAX_BODY_BYTES).await?;
            let ending = reader.read_line(16).await?;
            if !ending.is_empty() {
                return Err((400, "invalid", "Request chunk is invalid".into()));
            }
        }
        return Ok(HttpRequest {
            method,
            target,
            headers,
            body,
        });
    }
    let declared_length = match headers.get("content-length") {
        Some(values) => {
            if values.len() != 1 {
                return Err((400, "invalid", "Content-Length is invalid".into()));
            }
            values[0]
                .parse::<usize>()
                .map_err(|_| (400, "invalid", "Content-Length is invalid".to_string()))?
        }
        None => 0,
    };
    if declared_length > MAX_BODY_BYTES {
        return Err((413, "invalid", "Request body is too large".into()));
    }
    let mut body = Vec::with_capacity(declared_length.min(MAX_BODY_BYTES));
    reader
        .read_into(&mut body, declared_length, MAX_BODY_BYTES)
        .await?;
    Ok(HttpRequest {
        method,
        target,
        headers,
        body,
    })
}

fn status_text(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        410 => "Gone",
        413 => "Payload Too Large",
        421 => "Misdirected Request",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Error",
    }
}

fn security_headers() -> String {
    "X-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nCross-Origin-Resource-Policy: same-origin\r\nCross-Origin-Opener-Policy: same-origin\r\nPermissions-Policy: geolocation=(), camera=(), microphone=()\r\n".to_string()
}

const GZIP_MIN_BYTES: usize = 1024;

fn accepts_gzip(request: &HttpRequest) -> bool {
    request
        .header("accept-encoding")
        .map(|value| {
            value.split(',').any(|part| {
                let mut pieces = part.split(';').map(str::trim);
                let name = pieces.next().unwrap_or("");
                let refused = pieces.any(|piece| piece.replace(' ', "") == "q=0");
                name.eq_ignore_ascii_case("gzip") && !refused
            })
        })
        .unwrap_or(false)
}

fn compressible(content_type: &str) -> bool {
    let kind = content_type.split(';').next().unwrap_or("").trim();
    kind.starts_with("text/")
        || matches!(
            kind,
            "application/json"
                | "application/javascript"
                | "application/wasm"
                | "application/manifest+json"
                | "font/ttf"
                | "image/svg+xml"
        )
}

fn gzip(body: &[u8]) -> Option<Vec<u8>> {
    let mut encoder = flate2::write::GzEncoder::new(Vec::with_capacity(body.len() / 3), flate2::Compression::new(4));
    std::io::Write::write_all(&mut encoder, body).ok()?;
    let packed = encoder.finish().ok()?;
    (packed.len() < body.len()).then_some(packed)
}

async fn write_encoded<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    status: u16,
    content_type: &str,
    body: &[u8],
    cache_control: &str,
    extra_headers: &str,
    head_only: bool,
    accepts: bool,
) -> std::io::Result<()> {
    let packed = (accepts && !head_only && body.len() >= GZIP_MIN_BYTES && compressible(content_type))
        .then(|| gzip(body))
        .flatten();
    let headers = match packed {
        Some(_) => format!("{extra_headers}Content-Encoding: gzip\r\nVary: Accept-Encoding\r\n"),
        None => extra_headers.to_string(),
    };
    write_response(
        writer,
        status,
        Some(content_type),
        packed.as_deref().unwrap_or(body),
        Some(cache_control),
        &headers,
        head_only,
    )
    .await
}

async fn send_json_encoded<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    body: &Value,
    head_only: bool,
    accepts: bool,
) -> std::io::Result<()> {
    let payload = format!("{body}\n");
    write_encoded(
        writer,
        200,
        "application/json; charset=utf-8",
        payload.as_bytes(),
        "no-store",
        "",
        head_only,
        accepts,
    )
    .await
}

async fn write_response<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    status: u16,
    content_type: Option<&str>,
    body: &[u8],
    cache_control: Option<&str>,
    extra_headers: &str,
    head_only: bool,
) -> std::io::Result<()> {
    let mut head = format!("HTTP/1.1 {status} {}\r\n", status_text(status));
    head.push_str(&security_headers());
    if let Some(content_type) = content_type {
        head.push_str(&format!("Content-Type: {content_type}\r\n"));
    }
    if let Some(cache) = cache_control {
        head.push_str(&format!("Cache-Control: {cache}\r\n"));
    }
    head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    head.push_str(extra_headers);
    head.push_str("Connection: close\r\n\r\n");
    writer.write_all(head.as_bytes()).await?;
    if !head_only && !body.is_empty() {
        writer.write_all(body).await?;
    }
    writer.flush().await
}

async fn send_json<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    status: u16,
    body: Option<&Value>,
    head_only: bool,
) -> std::io::Result<()> {
    let payload = match body {
        Some(value) => format!("{}\n", value),
        None => String::new(),
    };
    write_response(
        writer,
        status,
        Some("application/json; charset=utf-8"),
        payload.as_bytes(),
        Some("no-store"),
        "",
        head_only,
    )
    .await
}

async fn send_error<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    status: u16,
    code: &str,
    message: &str,
    head_only: bool,
) -> std::io::Result<()> {
    send_json(
        writer,
        status,
        Some(&json!({ "error": { "code": code, "message": message } })),
        head_only,
    )
    .await
}

fn split_target(target: &str) -> (&str, &str) {
    match target.split_once('?') {
        Some((path, query)) => (path, query),
        None => (target, ""),
    }
}

fn hostname_of(host: &str) -> String {
    if let Some(rest) = host.strip_prefix('[') {
        return match rest.find(']') {
            Some(closing) => rest[..closing].to_ascii_lowercase(),
            None => host.to_ascii_lowercase(),
        };
    }
    match host.rfind(':') {
        Some(separator) => host[..separator].to_ascii_lowercase(),
        None => host.to_ascii_lowercase(),
    }
}

fn allowed_hosts(shared: &Arc<Shared>) -> Vec<String> {
    let mut hosts = vec![
        "127.0.0.1".to_string(),
        "localhost".to_string(),
        "::1".to_string(),
    ];
    if let Some(dns_name) = lock(&shared.runtime).last_tailscale.dns_name.clone() {
        hosts.push(dns_name.to_ascii_lowercase());
    }
    hosts
}

fn host_allowed(request: &HttpRequest, shared: &Arc<Shared>) -> bool {
    let Some(host) = request.header("host") else {
        return false;
    };
    if host.trim().is_empty() {
        return false;
    }
    let name = hostname_of(host.trim());
    allowed_hosts(shared)
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(&name))
}

fn allowed_origins(shared: &Arc<Shared>, port: u16) -> Vec<String> {
    let mut origins = vec![
        format!("http://127.0.0.1:{port}"),
        format!("http://localhost:{port}"),
        format!("http://[::1]:{port}"),
    ];
    if let Some(dns_name) = lock(&shared.runtime).last_tailscale.dns_name.clone() {
        origins.push(format!("https://{}", dns_name.to_ascii_lowercase()));
    }
    origins
}

fn parse_origin(origin: &str) -> Option<(String, String)> {
    let (scheme, rest) = if let Some(value) = origin.strip_prefix("http://") {
        ("http", value)
    } else if let Some(value) = origin.strip_prefix("https://") {
        ("https", value)
    } else {
        return None;
    };
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() {
        return None;
    }
    let host = hostname_of(authority);
    Some((format!("{scheme}://{}", authority.to_ascii_lowercase()), host))
}

fn origin_allowed(request: &HttpRequest, method: &str, shared: &Arc<Shared>, port: u16) -> bool {
    let Some(origin) = request.header("origin") else {
        return method == "GET" || method == "HEAD";
    };
    if origin.trim().is_empty() {
        return method == "GET" || method == "HEAD";
    }
    let Some((normalized, hostname)) = parse_origin(origin.trim()) else {
        return false;
    };
    if allowed_origins(shared, port)
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(&normalized))
    {
        return true;
    }
    allowed_hosts(shared)
        .iter()
        .any(|allowed| allowed.eq_ignore_ascii_case(&hostname))
}

fn peer_address(peer: SocketAddr) -> String {
    match peer.ip() {
        IpAddr::V4(address) => address.to_string(),
        IpAddr::V6(address) => match address.to_ipv4_mapped() {
            Some(mapped) => mapped.to_string(),
            None => address.to_string(),
        },
    }
}

fn is_loopback_address(address: &IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => address.is_loopback(),
        IpAddr::V6(address) => {
            address.is_loopback()
                || address
                    .to_ipv4_mapped()
                    .map(|mapped| mapped.is_loopback())
                    .unwrap_or(false)
        }
    }
}

fn is_tailnet_address(value: &str) -> bool {
    if let Ok(address) = value.trim().parse::<IpAddr>() {
        return match address {
            IpAddr::V4(address) => {
                let octets = address.octets();
                octets[0] == 100 && (64..=127).contains(&octets[1])
            }
            IpAddr::V6(address) => {
                let segments = address.segments();
                segments[0] == 0xfd7a && segments[1] == 0x115c && segments[2] == 0xa1e0
            }
        };
    }
    false
}

fn single_forwarded_address(request: &HttpRequest) -> Option<String> {
    let values = request.headers.get("x-forwarded-for")?;
    if values.len() != 1 {
        return None;
    }
    let text = values[0].trim();
    if text.is_empty() || text.contains(',') {
        return None;
    }
    Some(text.to_string())
}

fn reported_address(request: &HttpRequest, peer: SocketAddr) -> String {
    if let Some(forwarded) = single_forwarded_address(request) {
        if is_tailnet_address(&forwarded) {
            return forwarded;
        }
    }
    peer_address(peer)
}

fn header_single(request: &HttpRequest, name: &str) -> Option<String> {
    let value = request.header(name)?.trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

async fn owner_access(
    request: &HttpRequest,
    peer: SocketAddr,
    shared: &Arc<Shared>,
) -> Option<Access> {
    if !is_loopback_address(&peer.ip()) {
        return None;
    }
    if request.has_header("tailscale-funnel-request") {
        return None;
    }
    let login = header_single(request, "tailscale-user-login")?;
    let forwarded = single_forwarded_address(request)?;
    if !is_tailnet_address(&forwarded) {
        return None;
    }
    let identity = owner_identity(shared).await?;
    if !login.eq_ignore_ascii_case(&identity) {
        return None;
    }
    Some(Access {
        id: format!("tailscale:{}", login.to_ascii_lowercase()),
        name: format!("{login} · Tailscale"),
        permission: "control".to_string(),
        identity: true,
    })
}

async fn authorize(
    request: &HttpRequest,
    peer: SocketAddr,
    shared: &Arc<Shared>,
) -> Result<Access, (u16, &'static str, String)> {
    if let Some(header) = request.header("authorization") {
        if let Some(token) = header.strip_prefix("Bearer ") {
            let token = token.trim();
            let address = reported_address(request, peer);
            let device = lock(&shared.devices).authenticate(token, Some(&address));
            let Some(device) = device else {
                return Err((
                    401,
                    "revoked",
                    "This device is not authorized; pair it again".into(),
                ));
            };
            return Ok(Access {
                id: device.id,
                name: device.name,
                permission: device.permission,
                identity: false,
            });
        }
    }
    if let Some(access) = owner_access(request, peer, shared).await {
        return Ok(access);
    }
    Err((401, "unauthorized", "A device token is required".into()))
}

fn has_extension(path: &str) -> bool {
    let base = path.rsplit('/').next().unwrap_or(path);
    if let Some(index) = base.rfind('.') {
        let extension = &base[index + 1..];
        !extension.is_empty()
            && extension.len() <= 8
            && extension.chars().all(|ch| ch.is_ascii_alphanumeric())
    } else {
        false
    }
}

fn safe_asset_path(path: &str) -> bool {
    if path.is_empty() || path.len() > 1024 || path.contains('\\') {
        return false;
    }
    if path.split('/').any(|segment| segment == ".." || segment == "." || segment.is_empty()) {
        return false;
    }
    if path == "manifest.webmanifest" || path == "sw.js" || path == "favicon.ico" {
        return true;
    }
    if let Some(rest) = path.strip_prefix("assets/") {
        if rest.contains('/') {
            return false;
        }
        return has_extension(rest)
            && rest
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_'));
    }
    if let Some(rest) = path.strip_prefix("icons/") {
        if rest.contains('/') {
            return false;
        }
        return matches!(
            rest.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str(),
            "png" | "svg" | "ico" | "webp"
        ) && rest
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_'));
    }
    false
}

async fn serve_static(
    stream: &mut TcpStream,
    request: &HttpRequest,
    path: &str,
    app: &AppHandle,
) {
    let head_only = request.method == "HEAD";
    if request.method != "GET" && !head_only {
        let _ = send_error(
            stream,
            405,
            "invalid",
            "Only GET is supported here",
            false,
        )
        .await;
        return;
    }
    let Some(decoded) = percent_decode(path, false) else {
        let _ = send_error(stream, 400, "invalid", "Bad path", head_only).await;
        return;
    };
    if decoded.contains('\0') || decoded.contains('\\') {
        let _ = send_error(stream, 400, "invalid", "Bad path", head_only).await;
        return;
    }
    let resolver = app.asset_resolver();
    let index = resolver.get(REMOTE_INDEX_KEY.to_string());
    let Some(index) = index else {
        let _ = send_error(
            stream,
            404,
            "not-found",
            "The remote client is not built",
            head_only,
        )
        .await;
        return;
    };
    if has_extension(&decoded) {
        let relative = decoded.trim_start_matches('/');
        if !safe_asset_path(relative) {
            let _ = send_error(stream, 404, "not-found", "Unknown path", head_only).await;
            return;
        }
        let key = format!("{REMOTE_ASSET_PREFIX}{relative}");
        let Some(asset) = resolver.get(key) else {
            let _ = send_error(stream, 404, "not-found", "Unknown asset", head_only).await;
            return;
        };
        let immutable = relative.starts_with("assets/");
        let cache = if immutable {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        let csp = asset
            .csp_header()
            .map(|value| format!("Content-Security-Policy: {value}\r\n"))
            .unwrap_or_default();
        let _ = write_encoded(
            stream,
            200,
            asset.mime_type(),
            asset.bytes(),
            cache,
            &csp,
            head_only,
            accepts_gzip(request),
        )
        .await;
        return;
    }
    let csp = index
        .csp_header()
        .map(|value| format!("Content-Security-Policy: {value}\r\n"))
        .unwrap_or_default();
    let _ = write_encoded(
        stream,
        200,
        index.mime_type(),
        index.bytes(),
        "no-store",
        &csp,
        head_only,
        accepts_gzip(request),
    )
    .await;
}

fn parse_json_body(body: &[u8]) -> Result<Value, String> {
    if body.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice::<Value>(body).map_err(|_| "Request body must be JSON".to_string())
}

async fn handle_pair(
    stream: &mut TcpStream,
    request: &HttpRequest,
    peer: SocketAddr,
    shared: &Arc<Shared>,
) {
    if request.method != "POST" {
        let _ = send_error(stream, 405, "invalid", "Pairing uses POST", false).await;
        return;
    }
    let body = match parse_json_body(&request.body) {
        Ok(value) => value,
        Err(message) => {
            let _ = send_error(stream, 400, "invalid", &message, false).await;
            return;
        }
    };
    let address = reported_address(request, peer);
    let code = body
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or("");
    let name = body.get("deviceName").and_then(Value::as_str).unwrap_or("");
    let permission = lock(&shared.devices).consume_pairing_code(code, &address);
    let permission = match permission {
        Ok(permission) => permission,
        Err(PairingFailure::RateLimited) => {
            let _ = send_error(
                stream, 429, "rate-limited", "Too many pairing attempts; wait a moment", false,
            ).await;
            return;
        }
        Err(PairingFailure::Unknown) | Err(PairingFailure::Expired) => {
            let _ = send_error(
                stream, 401, "unauthorized", "The pairing code is not valid or has expired", false,
            ).await;
            return;
        }
    };
    if name.trim().is_empty() {
        let _ = send_error(stream, 400, "invalid", "A device name is required", false).await;
        return;
    }
    let created = lock(&shared.devices).add(name, &permission, Some(&address));
    match created {
        Ok((device, token)) => {
            let config = lock(&shared.config).clone();
            let response = json!({
                "deviceId": device.id.clone(),
                "token": token,
                "device": {
                    "id": device.id,
                    "name": device.name,
                    "permission": device.permission,
                    "via": "device",
                },
                "server": {
                    "version": config.version,
                    "workspace": config.workspace,
                    "protocol": REMOTE_PROTOCOL_VERSION,
                },
            });
            let _ = send_json(stream, 200, Some(&response), false).await;
        }
        Err(message) => {
            let _ = send_error(stream, 400, "invalid", &message, false).await;
        }
    }
}

pub(crate) trait HostEmit: Clone + Send + Sync + 'static {
    fn emit_host(&self, event: &str, payload: Value) -> Result<(), String>;
}

impl HostEmit for AppHandle {
    fn emit_host(&self, event: &str, payload: Value) -> Result<(), String> {
        self.emit_to("main", event, payload)
            .map_err(|error| error.to_string())
    }
}

async fn dispatch_host_operation<H: HostEmit>(
    app: &H,
    shared: &Arc<Shared>,
    access: &Access,
    operation: &str,
    params: Value,
    body: Value,
) -> Result<Value, String> {
    let generation = shared.await_host().await?;
    let request_id = format!("remote-{}", uuid_v4());
    let (sender, receiver) = oneshot::channel();
    lock(&shared.waiters).insert(request_id.clone(), sender);
    let acknowledgement = shared.expect_ack(&request_id);
    let config = lock(&shared.config).clone();
    let payload = json!({
        "requestId": request_id,
        "operation": operation,
        "params": params,
        "body": body,
        "access": {
            "id": access.id,
            "name": access.name,
            "permission": access.permission,
            "identity": access.identity,
        },
        "server": {
            "version": config.version,
            "workspace": config.workspace,
            "protocol": REMOTE_PROTOCOL_VERSION,
        },
    });
    if let Err(error) = app.emit_host("native:remote-operation", payload) {
        shared.forget_request(&request_id);
        return Err(format!("remote host unavailable: {error}"));
    }
    if let Err(message) = shared
        .await_ack(&request_id, acknowledgement, generation)
        .await
    {
        shared.forget_request(&request_id);
        return Err(message);
    }
    let outcome = match tokio::time::timeout(HOST_OPERATION_TIMEOUT, receiver).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) | Err(_) => Err("The host did not answer".into()),
    };
    shared.forget_request(&request_id);
    outcome
}

async fn persist_receipt(shared: &Arc<Shared>, key: &str) {
    let receipt = {
        let operations = lock(&shared.operations);
        operations.entries.get(key).map(|entry| receipts::Receipt {
            key: key.to_string(),
            outcome: entry.outcome.clone(),
            at_ms: entry.at_ms,
        })
    };
    let Some(receipt) = receipt else {
        return;
    };
    let shared = Arc::clone(shared);
    let _ = tokio::task::spawn_blocking(move || shared.persist_receipt_blocking(&receipt)).await;
}

fn log_get(shared: &Arc<Shared>, key: &str) -> Option<Value> {
    let mut operations = lock(&shared.operations);
    let expired = operations
        .entries
        .get(key)
        .map(|entry| entry.at.elapsed() > OPERATION_LOG_TTL)
        .unwrap_or(false);
    if expired {
        operations.entries.remove(key);
        operations.order.retain(|value| value != key);
        return None;
    }
    operations.entries.get(key).map(|entry| entry.outcome.clone())
}

fn log_set(shared: &Arc<Shared>, key: String, outcome: Value) {
    let mut operations = lock(&shared.operations);
    if !operations.entries.contains_key(&key) {
        operations.order.push_back(key.clone());
    }
    operations
        .entries
        .insert(key, OperationEntry {
            outcome,
            at: Instant::now(),
            at_ms: now_ms(),
        });
    while operations.entries.len() > OPERATION_LOG_LIMIT {
        let Some(oldest) = operations.order.pop_front() else {
            break;
        };
        operations.entries.remove(&oldest);
    }
    let expired: Vec<String> = operations
        .entries
        .iter()
        .filter(|(_, entry)| entry.at.elapsed() > OPERATION_LOG_TTL)
        .map(|(key, _)| key.clone())
        .collect();
    for key in expired {
        operations.entries.remove(&key);
        operations.order.retain(|value| value != &key);
    }
}

async fn run_read<H: HostEmit>(
    stream: &mut TcpStream,
    app: &H,
    shared: &Arc<Shared>,
    access: &Access,
    operation: &str,
    mut params: Map<String, Value>,
    head_only: bool,
    accepts: bool,
) {
    if let Err(message) = validate_route_params(&params) {
        let _ = send_error(stream, 400, "invalid", &message, head_only).await;
        return;
    }
    let params_value = Value::Object(std::mem::take(&mut params));
    match dispatch_host_operation(app, shared, access, operation, params_value, Value::Null).await {
        Ok(result) => {
            let _ = send_json_encoded(stream, &json!({ "result": result }), head_only, accepts).await;
        }
        Err(message) => {
            let _ = send_error(
                stream,
                host::failure_status(&message),
                "unavailable",
                &message,
                head_only,
            )
            .await;
        }
    }
}

async fn run_control<H: HostEmit>(
    stream: &mut TcpStream,
    app: &H,
    shared: &Arc<Shared>,
    access: &Access,
    operation: &str,
    mut params: Map<String, Value>,
    request: &HttpRequest,
) {
    let body = match parse_json_body(&request.body) {
        Ok(value) => value,
        Err(message) => {
            let _ = send_error(stream, 400, "invalid", &message, false).await;
            return;
        }
    };
    let operation_id = body
        .get("operationId")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !valid_operation_id(operation_id) {
        let _ = send_error(
            stream,
            400,
            "invalid",
            "A control request must carry an operation ID",
            false,
        )
        .await;
        return;
    }
    let key = format!("{}:{}", access.id, operation_id);
    if let Some(previous) = log_get(shared, &key) {
        let _ = send_json(stream, 200, Some(&previous), false).await;
        return;
    }
    let existing = {
        let operations = lock(&shared.operations);
        operations.inflight.get(&key).cloned()
    };
    if let Some(mut receiver) = existing {
        let outcome = match receiver.changed().await {
            Ok(()) => receiver.borrow().clone(),
            Err(_) => None,
        };
        match outcome {
            Some(value) => {
                let _ = send_json(stream, 200, Some(&value), false).await;
            }
            None => {
                let _ = send_error(
                    stream,
                    503,
                    "unavailable",
                    "The operation did not complete",
                    false,
                )
                .await;
            }
        }
        return;
    }
    let inflight_len = lock(&shared.operations).inflight.len();
    if inflight_len >= OPERATION_LOG_LIMIT {
        let _ = send_error(
            stream,
            503,
            "unavailable",
            "Too many control operations are in flight",
            false,
        )
        .await;
        return;
    }
    let (sender, receiver) = watch::channel(None);
    lock(&shared.operations)
        .inflight
        .insert(key.clone(), receiver);
    let params_value = Value::Object(std::mem::take(&mut params));
    let at = || iso8601(now_ms());
    let outcome = match dispatch_host_operation(app, shared, access, operation, params_value, body.clone()).await {
        Ok(result) => json!({
            "operationId": operation_id,
            "state": "completed",
            "result": result,
            "at": at(),
        }),
        Err(message) if host::is_unavailable(&message) => {
            lock(&shared.operations).inflight.remove(&key);
            drop(sender);
            let _ = send_error(stream, 503, "unavailable", &message, false).await;
            return;
        }
        Err(message) => json!({
            "operationId": operation_id,
            "state": "failed",
            "message": message,
            "at": at(),
        }),
    };
    log_set(shared, key.clone(), outcome.clone());
    persist_receipt(shared, &key).await;
    {
        let mut operations = lock(&shared.operations);
        operations.inflight.remove(&key);
    }
    let _ = sender.send(Some(outcome.clone()));
    let _ = send_json(stream, 200, Some(&outcome), false).await;
}

fn parse_since(query: &str) -> Option<u64> {
    let values = parse_query(query).ok()?;
    for (key, value) in values {
        if key == "since" {
            let digits: String = value.chars().take_while(|ch| ch.is_ascii_digit()).collect();
            if digits.is_empty() {
                return None;
            }
            return digits.parse::<u64>().ok();
        }
    }
    None
}

async fn write_sse_frame<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    event: &str,
    data: &str,
) -> std::io::Result<()> {
    let frame = format!("event: {event}\ndata: {data}\n\n");
    writer.write_all(frame.as_bytes()).await
}

async fn handle_events(
    stream: TcpStream,
    shared: Arc<Shared>,
    app: AppHandle,
    access: Access,
    query: &str,
) {
    let mut receiver = shared.bus.subscribe();
    let (sequence, oldest, replay, resync) = {
        let bus = lock(&shared.events);
        let sequence = bus.sequence;
        let oldest = bus.buffer.front().map(|(seq, _)| *seq).unwrap_or(sequence + 1);
        let since = parse_since(query);
        match since {
            Some(since) => {
                if since > sequence || since + 1 < oldest {
                    (sequence, oldest, Vec::new(), true)
                } else {
                    let frames: Vec<(u64, String)> = bus
                        .buffer
                        .iter()
                        .filter(|(seq, _)| *seq > since)
                        .cloned()
                        .collect();
                    (sequence, oldest, frames, false)
                }
            }
            None => (sequence, oldest, Vec::new(), false),
        }
    };
    let _ = oldest;
    let (mut reader, mut writer) = stream.into_split();
    let head = format!(
        "HTTP/1.1 200 OK\r\n{}Content-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-store, no-transform\r\nConnection: keep-alive\r\nX-Accel-Buffering: no\r\n\r\n",
        security_headers()
    );
    if writer.write_all(head.as_bytes()).await.is_err() {
        return;
    }
    if writer
        .write_all(format!("retry: {STREAM_RETRY_MS}\n\n").as_bytes())
        .await
        .is_err()
    {
        return;
    }
    let mut cursor = sequence;
    if resync {
        let notice = json!({
            "seq": sequence,
            "resync": true,
            "reason": "the event buffer no longer covers the requested position",
        });
        if write_sse_frame(&mut writer, "resync", &notice.to_string())
            .await
            .is_err()
        {
            return;
        }
    } else {
        for (seq, data) in replay {
            let frame = format!("id: {seq}\nevent: agent\ndata: {data}\n\n");
            if writer.write_all(frame.as_bytes()).await.is_err() {
                return;
            }
            cursor = seq;
        }
    }
    let config = lock(&shared.config).clone();
    let hello = json!({
        "seq": cursor,
        "instance": shared.instance,
        "device": access.identity(),
        "server": {
            "version": config.version,
            "workspace": config.workspace,
            "protocol": REMOTE_PROTOCOL_VERSION,
            "time": iso8601(now_ms()),
        },
    });
    if write_sse_frame(&mut writer, "hello", &hello.to_string())
        .await
        .is_err()
    {
        return;
    }
    let _ = app;
    let mut heartbeat = tokio::time::interval_at(
        tokio::time::Instant::now() + STREAM_HEARTBEAT,
        STREAM_HEARTBEAT,
    );
    let mut read_buffer = [0u8; 1];
    loop {
        tokio::select! {
            _ = reader.read(&mut read_buffer) => {
                break;
            }
            message = receiver.recv() => {
                match message {
                    Ok(BusMessage::Frame { seq, data }) => {
                        if seq > cursor {
                            let frame = format!("id: {seq}\nevent: agent\ndata: {data}\n\n");
                            if writer.write_all(frame.as_bytes()).await.is_err() {
                                break;
                            }
                            cursor = seq;
                        }
                    }
                    Ok(BusMessage::Revoke(device_id)) => {
                        if !access.identity && access.id == device_id {
                            let seq = lock(&shared.events).sequence;
                            let body = json!({ "seq": seq, "revoked": true, "reason": "device-revoked" });
                            let frame = format!("id: {seq}\nevent: revoked\ndata: {body}\n\n");
                            let _ = writer.write_all(frame.as_bytes()).await;
                            let _ = writer.flush().await;
                            break;
                        }
                    }
                    Ok(BusMessage::Terminals(target)) => {
                        let notify = match target {
                            Some(device_id) => !access.identity && access.id == device_id,
                            None => {
                                let device = if access.identity {
                                    None
                                } else {
                                    lock(&shared.devices).get(&access.id).cloned()
                                };
                                terminals::device_allowed(access.identity, device.as_ref())
                            }
                        };
                        if notify {
                            let seq = lock(&shared.events).sequence;
                            let frame = format!("id: {seq}\nevent: terminals\ndata: {{\"changed\":true}}\n\n");
                            if writer.write_all(frame.as_bytes()).await.is_err() {
                                break;
                            }
                        }
                    }
                    Ok(BusMessage::Stop) => {
                        break;
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let seq = lock(&shared.events).sequence;
                        let notice = json!({ "seq": seq, "resync": true, "reason": "the event buffer no longer covers the requested position" });
                        if write_sse_frame(&mut writer, "resync", &notice.to_string()).await.is_err() {
                            break;
                        }
                        cursor = seq;
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            _ = heartbeat.tick() => {
                if writer.write_all(b": ping\n\n").await.is_err() {
                    break;
                }
                if !access.identity && lock(&shared.devices).get(&access.id).is_none() {
                    break;
                }
            }
        }
    }
}

async fn handle_connection(
    mut stream: TcpStream,
    peer: SocketAddr,
    shared: Arc<Shared>,
    app: AppHandle,
) {
    let request = match read_request(&mut stream).await {
        Ok(request) => request,
        Err((status, code, message)) => {
            let _ = send_error(&mut stream, status, code, &message, false).await;
            return;
        }
    };
    let method = request.method.clone();
    let (path, query) = split_target(&request.target);
    if !host_allowed(&request, &shared) {
        let _ = send_error(&mut stream, 421, "invalid", "Unexpected host", false).await;
        return;
    }
    let port = server_running(&shared).unwrap_or_else(|| lock(&shared.settings).port);
    if !origin_allowed(&request, &method, &shared, port) {
        let _ = send_error(&mut stream, 403, "forbidden", "Unexpected origin", false).await;
        return;
    }
    if !path.starts_with("/api/") {
        serve_static(&mut stream, &request, path, &app).await;
        return;
    }
    if method == "OPTIONS" {
        let _ = write_response(
            &mut stream,
            204,
            None,
            &[],
            None,
            "Allow: GET, HEAD, POST\r\n",
            false,
        )
        .await;
        return;
    }
    if path == "/api/pair" {
        handle_pair(&mut stream, &request, peer, &shared).await;
        return;
    }
    let access = match authorize(&request, peer, &shared).await {
        Ok(access) => access,
        Err((status, code, message)) => {
            let _ = send_error(&mut stream, status, code, &message, method == "HEAD").await;
            return;
        }
    };
    if path == "/api/events" {
        if method != "GET" && method != "HEAD" {
            let _ = send_error(
                &mut stream,
                404,
                "not-found",
                "Unknown endpoint",
                method == "HEAD",
            )
            .await;
            return;
        }
        handle_events(stream, shared, app, access, query).await;
        return;
    }
    if path.starts_with("/api/push/") {
        push::handle(&mut stream, &request, path, &shared, &app, &access).await;
        return;
    }
    if path == "/api/terminals" || path.starts_with("/api/terminals/") {
        terminals::handle(stream, &request, path, query, shared, app, access).await;
        return;
    }
    if path == "/api/state" {
        if method != "GET" && method != "HEAD" {
            let _ = send_error(
                &mut stream,
                404,
                "not-found",
                "Unknown endpoint",
                method == "HEAD",
            )
            .await;
            return;
        }
        let head_only = method == "HEAD";
        match dispatch_host_operation(&app, &shared, &access, "state", json!({}), Value::Null).await {
            Ok(snapshot) => {
                let config = lock(&shared.config).clone();
                let body = json!({
                    "connection": snapshot.get("connection").cloned().unwrap_or(Value::Null),
                    "sessions": snapshot.get("sessions").cloned().unwrap_or(Value::Null),
                    "device": access.identity(),
                    "server": {
                        "version": config.version,
                        "time": iso8601(now_ms()),
                        "workspace": config.workspace,
                        "protocol": REMOTE_PROTOCOL_VERSION,
                    },
                });
                let _ = send_json_encoded(&mut stream, &body, head_only, accepts_gzip(&request)).await;
            }
            Err(message) => {
                let _ = send_error(
                    &mut stream,
                    host::failure_status(&message),
                    "unavailable",
                    &message,
                    head_only,
                )
                .await;
            }
        }
        return;
    }
    if let Some(operation_id) = path.strip_prefix("/api/operations/") {
        if method != "GET" && method != "HEAD" {
            let _ = send_error(
                &mut stream,
                405,
                "invalid",
                "Method is not supported for this endpoint",
                method == "HEAD",
            )
            .await;
            return;
        }
        let head_only = method == "HEAD";
        let Some(operation_id) = percent_decode(operation_id, false) else {
            let _ = send_error(&mut stream, 400, "invalid", "Operation ID is invalid", head_only).await;
            return;
        };
        if operation_id.contains('/') || !valid_operation_id(&operation_id) {
            let _ = send_error(&mut stream, 400, "invalid", "Operation ID is invalid", head_only).await;
            return;
        }
        let key = format!("{}:{}", access.id, operation_id);
        match log_get(&shared, &key) {
            Some(outcome) => {
                let _ = send_json(&mut stream, 200, Some(&outcome), head_only).await;
            }
            None => {
                let _ = send_error(
                    &mut stream,
                    404,
                    "not-found",
                    "No outcome recorded for that operation",
                    head_only,
                )
                .await;
            }
        }
        return;
    }
    let Some(mut route) = match_operation_route(path) else {
        let _ = send_error(
            &mut stream,
            404,
            "not-found",
            "Unknown endpoint",
            method == "HEAD",
        )
        .await;
        return;
    };
    if let Err(message) = apply_query_params(route.operation, &mut route.params, query) {
        let _ = send_error(&mut stream, 400, "invalid", &message, method == "HEAD").await;
        return;
    }
    if !permission_allows(&access.permission, route.operation) {
        let _ = send_error(
            &mut stream,
            403,
            "forbidden",
            "This device is view-only",
            method == "HEAD",
        )
        .await;
        return;
    }
    let head_only = method == "HEAD";
    let read_only = method == "GET" || head_only;
    if read_only != is_read_operation(route.operation) {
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
    if read_only {
        run_read(
            &mut stream,
            &app,
            &shared,
            &access,
            route.operation,
            route.params,
            head_only,
            accepts_gzip(&request),
        )
        .await;
    } else {
        run_control(
            &mut stream,
            &app,
            &shared,
            &access,
            route.operation,
            route.params,
            &request,
        )
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "themis-remote-{name}-{}-{}",
            now_ms(),
            uuid_v4()
        ));
        fs::create_dir_all(&directory).unwrap();
        directory
    }

    #[test]
    fn pairing_codes_are_single_use_and_guarded() {
        let directory = temp_dir("pairing");
        let mut store = DeviceStore::load(&directory.join("remote-devices.json")).unwrap();
        let pairing = store.issue_pairing_code("control").unwrap();
        assert_eq!(pairing.code.len(), 8);
        assert_eq!(
            store
                .consume_pairing_code(&pairing.code.to_lowercase(), "100.64.0.1")
                .unwrap(),
            "control"
        );
        assert!(matches!(
            store.consume_pairing_code(&pairing.code, "100.64.0.1"),
            Err(PairingFailure::Expired)
        ));
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn tokens_are_stored_only_as_hashes_with_private_permissions() {
        let directory = temp_dir("tokens");
        let path = directory.join("remote-devices.json");
        let mut store = DeviceStore::load(&path).unwrap();
        let (device, token) = store.add("iPhone", "view", Some("100.64.0.1")).unwrap();
        assert_eq!(token.len(), 43);
        let contents = fs::read_to_string(&path).unwrap();
        assert!(!contents.contains(&token));
        assert!(contents.contains(&device.id));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let mut reloaded = DeviceStore::load(&path).unwrap();
        assert!(reloaded.authenticate(&token, None).is_some());
        assert!(reloaded.authenticate(&"x".repeat(43), None).is_none());
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn authentication_persists_last_seen_at_without_an_address_change() {
        let directory = temp_dir("last-seen");
        let path = directory.join("remote-devices.json");
        let mut store = DeviceStore::load(&path).unwrap();
        let (_, token) = store.add("iPhone", "control", Some("100.64.0.1")).unwrap();
        assert_eq!(store.list()[0].last_seen_at, None);
        assert!(store.authenticate(&token, Some("100.64.0.1")).is_some());
        let reloaded = DeviceStore::load(&path).unwrap();
        assert!(reloaded.list()[0].last_seen_at.is_some());
        let _ = fs::remove_dir_all(directory);
    }

    #[tokio::test]
    async fn read_request_decodes_chunked_bodies() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            read_request(&mut stream).await.unwrap()
        });
        let mut client = TcpStream::connect(address).await.unwrap();
        client
            .write_all(
                b"POST /api/state HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n",
            )
            .await
            .unwrap();
        let request = server.await.unwrap();
        assert_eq!(request.method, "POST");
        assert_eq!(request.body, b"hello world");
    }

    #[tokio::test]
    async fn answers_are_compressed_only_when_that_is_asked_for_and_worth_it() {
        async fn answer(body: &[u8], content_type: &str, head_only: bool, accepts: bool) -> (String, Vec<u8>) {
            let mut raw = Vec::new();
            write_encoded(&mut raw, 200, content_type, body, "no-store", "X-Kept: 1\r\n", head_only, accepts).await.unwrap();
            let split = raw.windows(4).position(|part| part == b"\r\n\r\n").unwrap() + 4;
            (String::from_utf8(raw[..split].to_vec()).unwrap(), raw[split..].to_vec())
        }
        let body = "대화 ".repeat(2_000).into_bytes();
        let (head, packed) = answer(&body, "application/json; charset=utf-8", false, true).await;
        assert!(head.contains("Content-Encoding: gzip\r\nVary: Accept-Encoding\r\n"));
        assert!(head.contains("X-Kept: 1\r\n"));
        assert!(head.contains(&format!("Content-Length: {}\r\n", packed.len())));
        assert!(packed.len() < body.len() / 10);
        let mut unpacked = Vec::new();
        std::io::Read::read_to_end(&mut flate2::read::GzDecoder::new(&packed[..]), &mut unpacked).unwrap();
        assert_eq!(unpacked, body);
        for (content_type, head_only, accepts, sent) in [
            ("application/json", false, false, &body[..]),
            ("application/json", true, true, &body[..]),
            ("image/png", false, true, &body[..]),
            ("application/json", false, true, &body[..1_023]),
        ] {
            let (head, plain) = answer(sent, content_type, head_only, accepts).await;
            assert!(!head.contains("Content-Encoding"));
            assert_eq!(plain, if head_only { &[][..] } else { sent });
        }
    }

    #[test]
    fn pairing_attempts_are_rate_limited() {
        let directory = temp_dir("attempts");
        let mut store = DeviceStore::load(&directory.join("remote-devices.json")).unwrap();
        store.issue_pairing_code("view").unwrap();
        for _ in 0..MAX_ATTEMPTS_PER_ADDRESS {
            assert!(matches!(
                store.consume_pairing_code("AAAAAAAA", "100.64.0.1"),
                Err(PairingFailure::Unknown)
            ));
        }
        assert!(matches!(
            store.consume_pairing_code("AAAAAAAA", "100.64.0.1"),
            Err(PairingFailure::RateLimited)
        ));
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn tailscale_status_and_serve_parsing_match_contract() {
        let status = json!({
            "BackendState": "Running",
            "Version": "1.74.0",
            "Self": { "DNSName": "mac.tailnet.ts.net.", "TailscaleIPs": ["100.101.102.103", "fd7a::1"], "UserID": 1 },
            "UserID": 1,
            "User": { "1": { "LoginName": "owner@example.com" } }
        });
        let fields = parse_tailscale_status(Some(&status));
        assert_eq!(fields.backend_state.as_deref(), Some("Running"));
        assert_eq!(fields.dns_name.as_deref(), Some("mac.tailnet.ts.net"));
        assert_eq!(fields.ipv4.as_deref(), Some("100.101.102.103"));
        assert_eq!(owner_login_from_status(Some(&status)).as_deref(), Some("owner@example.com"));
        let serve = json!({
            "Web": {
                "mac.tailnet.ts.net:443": {
                    "Handlers": { "/": { "Proxy": "http://127.0.0.1:8791" } }
                }
            }
        });
        let entries = parse_serve_status(Some(&serve));
        assert_eq!(entries.len(), 1);
        assert!(serving_port(&entries, 8791).is_some());
        assert!(serving_port(&entries, 8792).is_none());
    }

    #[test]
    fn delegation_routes_are_read_by_viewers_and_switched_by_control_operations() {
        assert_eq!(permission_for("delegations"), Some("view"));
        assert_eq!(permission_for("set-auto-wake"), Some("control"));
        assert!(permission_allows("view", "delegations"));
        assert!(!permission_allows("view", "set-auto-wake"));
        assert!(is_read_operation("delegations"));
        assert!(!is_read_operation("set-auto-wake"));
        let listed = match_operation_route("/api/delegations").unwrap();
        assert_eq!(listed.operation, "delegations");
        let mut params = listed.params;
        assert!(apply_query_params(listed.operation, &mut params, "").is_ok());
        assert!(apply_query_params(listed.operation, &mut params, "x=1").is_err());
        let switched = match_operation_route("/api/sessions/terminal-a%2D1/auto-wake").unwrap();
        assert_eq!(switched.operation, "set-auto-wake");
        assert_eq!(switched.params.get("sessionId").and_then(Value::as_str), Some("terminal-a-1"));
    }

    #[test]
    fn viewers_may_read_the_agents_a_phone_can_start() {
        assert_eq!(permission_for("agents"), Some("view"));
        assert!(permission_allows("view", "agents"));
        assert!(!permission_allows("view", "create-session"));
        assert!(is_read_operation("agents"));
        let listed = match_operation_route("/api/agents").unwrap();
        assert_eq!(listed.operation, "agents");
        let mut params = listed.params;
        assert!(apply_query_params(listed.operation, &mut params, "").is_ok());
        assert!(apply_query_params(listed.operation, &mut params, "x=1").is_err());
    }

    #[test]
    fn only_a_controlling_device_may_answer_the_folder_trust_card() {
        assert_eq!(permission_for("answer-trust"), Some("control"));
        assert!(!permission_allows("view", "answer-trust"));
        assert!(permission_allows("control", "answer-trust"));
        assert!(!is_read_operation("answer-trust"));
        let route = match_operation_route("/api/sessions/terminal-a-1/trust").unwrap();
        assert_eq!(route.operation, "answer-trust");
        assert_eq!(route.params.get("sessionId").and_then(Value::as_str), Some("terminal-a-1"));
    }

    #[test]
    fn a_terminal_approval_id_survives_the_decision_route() {
        let route = match_operation_route("/api/tool-calls/terminal-a%3Acall_1/decision").unwrap();
        assert_eq!(route.operation, "resolve-tool-call");
        let tool_id = route.params.get("toolId").and_then(Value::as_str);
        assert_eq!(tool_id, Some("terminal-a:call_1"));
        assert!(validate_route_params(&route.params).is_ok());
    }

    #[test]
    fn operation_permissions_match_shared_contract() {
        assert_eq!(permission_for("state"), Some("view"));
        assert_eq!(permission_for("transcript-page"), Some("view"));
        assert_eq!(permission_for("send-message"), Some("control"));
        assert_eq!(permission_for("session-file"), Some("control"));
        assert_eq!(permission_for("delete-session"), None);
        assert!(permission_allows("view", "state"));
        assert!(!permission_allows("view", "send-message"));
        assert!(permission_allows("control", "send-message"));
    }

    #[test]
    fn route_matching_and_query_validation_follow_the_api() {
        let route = match_operation_route("/api/sessions/s-1/messages").unwrap();
        assert_eq!(route.operation, "send-message");
        assert_eq!(route.params.get("sessionId").and_then(Value::as_str), Some("s-1"));
        let route = match_operation_route("/api/sessions/s-1/questions/g-1/answer").unwrap();
        assert_eq!(route.operation, "answer-question");
        assert_eq!(route.params.get("gateId").and_then(Value::as_str), Some("g-1"));
        let route = match_operation_route("/api/tool-calls/t-1/decision").unwrap();
        assert_eq!(route.operation, "resolve-tool-call");
        assert!(match_operation_route("/api/unknown").is_none());
        let mut params = Map::new();
        assert!(apply_query_params("transcript-page", &mut params, "beforeId=a1").is_ok());
        assert_eq!(params.get("beforeId").and_then(Value::as_str), Some("a1"));
        assert!(apply_query_params("transcript-page", &mut params, "beforeId=a1&aroundId=a2").is_err());
        let mut search = Map::new();
        apply_query_params("search", &mut search, "q=hello&scope=transcripts&limit=99").unwrap();
        assert_eq!(search.get("limit").and_then(Value::as_u64), Some(40));
        assert!(apply_query_params("workspace-files", &mut Map::new(), "path=secret").is_err());
    }

    #[test]
    fn host_and_origin_checks_fail_closed() {
        let directory = temp_dir("origin");
        let shared = Shared::open(&directory).unwrap();
        let request = |host: &str, origin: Option<&str>, method: &str| HttpRequest {
            method: method.to_string(),
            target: "/api/state".into(),
            headers: {
                let mut headers = HashMap::new();
                headers.insert("host".into(), vec![host.to_string()]);
                if let Some(origin) = origin {
                    headers.insert("origin".into(), vec![origin.to_string()]);
                }
                headers
            },
            body: Vec::new(),
        };
        assert!(host_allowed(&request("127.0.0.1:8791", None, "GET"), &shared));
        assert!(!host_allowed(&request("evil.example", None, "GET"), &shared));
        assert!(!origin_allowed(&request("127.0.0.1:8791", None, "POST"), "POST", &shared, 8791));
        assert!(origin_allowed(
            &request("127.0.0.1:8791", Some("http://127.0.0.1:8791"), "POST"),
            "POST",
            &shared,
            8791
        ));
        assert!(!origin_allowed(
            &request("127.0.0.1:8791", Some("https://evil.example"), "POST"),
            "POST",
            &shared,
            8791
        ));
        let _ = fs::remove_dir_all(directory);
    }

    #[test]
    fn tailnet_addresses_are_bounded_to_the_shared_range() {
        assert!(is_tailnet_address("100.64.0.1"));
        assert!(is_tailnet_address("100.127.255.254"));
        assert!(!is_tailnet_address("100.128.0.1"));
        assert!(!is_tailnet_address("10.0.0.1"));
        assert!(is_tailnet_address("fd7a:115c:a1e0::1"));
        assert!(!is_tailnet_address("fd7a:115c:a1e1::1"));
    }

    #[test]
    fn event_buffer_is_bounded_and_sequences_increase() {
        let shared = Shared::placeholder();
        for index in 0..(EVENT_BUFFER_LIMIT + 5) {
            let seq = publish_event(&shared, json!({ "type": "tick", "index": index }));
            assert_eq!(seq as usize, index + 1);
        }
        let bus = lock(&shared.events);
        assert_eq!(bus.sequence as usize, EVENT_BUFFER_LIMIT + 5);
        assert_eq!(bus.buffer.len(), EVENT_BUFFER_LIMIT);
        assert_eq!(bus.buffer.front().map(|(seq, _)| *seq), Some(6));
    }
}
