mod io;
mod stores;
#[cfg(test)]
mod tests;

use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use stores::{Outcome, Status};
use tauri::{AppHandle, WebviewWindow};

pub const MARKER: &str = "legacy-migration.json";
const LEGACY_DIRECTORY_NAMES: [&str; 2] = ["Peacock", "Agent Control"];
const LOCK_LINK: &str = "SingletonLock";
const EARLIER_ITEMS: [&str; 4] = [
    "preferences",
    "projectSettings",
    "commandRules",
    "desktopState",
];
const SESSION_ITEMS: &[&str] = &["ompSessions", "antigravitySessions", "terminalSessions"];

static DEFERRED_BY: Mutex<Option<u32>> = Mutex::new(None);
static STARTUP_GATE: LazyLock<Arc<StartupGate>> = LazyLock::new(|| Arc::new(StartupGate::new()));

#[derive(Clone, Copy, PartialEq, Eq)]
enum GatePhase {
    Idle,
    Running,
    Done,
}

struct StartupGate {
    phase: Mutex<GatePhase>,
    ready: Condvar,
}

impl StartupGate {
    fn new() -> Self {
        Self {
            phase: Mutex::new(GatePhase::Idle),
            ready: Condvar::new(),
        }
    }

    fn begin(&self) -> bool {
        let mut phase = self.phase.lock().unwrap_or_else(|error| error.into_inner());
        if *phase == GatePhase::Running {
            return false;
        }
        *phase = GatePhase::Running;
        true
    }

    fn finish(&self) {
        let mut phase = self.phase.lock().unwrap_or_else(|error| error.into_inner());
        *phase = GatePhase::Done;
        self.ready.notify_all();
    }

    fn mark_ready(&self) {
        let mut phase = self.phase.lock().unwrap_or_else(|error| error.into_inner());
        if *phase != GatePhase::Running {
            *phase = GatePhase::Done;
            self.ready.notify_all();
        }
    }

    fn wait(&self) {
        let guard = self.phase.lock().unwrap_or_else(|error| error.into_inner());
        drop(
            self.ready
                .wait_while(guard, |phase| *phase == GatePhase::Running)
                .unwrap_or_else(|error| error.into_inner()),
        );
    }

    fn wait_timeout(&self, timeout: Duration) -> bool {
        let guard = self.phase.lock().unwrap_or_else(|error| error.into_inner());
        let (guard, _) = self
            .ready
            .wait_timeout_while(guard, timeout, |phase| *phase == GatePhase::Running)
            .unwrap_or_else(|error| error.into_inner());
        *guard != GatePhase::Running
    }
}

struct GateGuard {
    gate: Arc<StartupGate>,
}

impl Drop for GateGuard {
    fn drop(&mut self) {
        self.gate.finish();
    }
}

struct Item {
    name: &'static str,
    sources: &'static [&'static str],
    after: &'static [&'static str],
    run: fn(&Path, &Path) -> Result<Outcome, io::Fault>,
}

impl Item {
    fn has_source(&self, legacy: &Path) -> bool {
        self.sources.iter().any(|source| {
            let path = legacy.join(source);
            path.is_file() || fs::read_dir(&path).is_ok_and(|mut entries| entries.next().is_some())
        })
    }
}

const ITEMS: &[Item] = &[
    Item {
        name: "preferences",
        sources: &[stores::SETTINGS],
        after: &[],
        run: stores::preferences,
    },
    Item {
        name: "projectSettings",
        sources: &[stores::PROJECT_SETTINGS],
        after: &[],
        run: stores::project_settings,
    },
    Item {
        name: "commandRules",
        sources: &[stores::COMMAND_RULES],
        after: &[],
        run: stores::command_rules,
    },
    Item {
        name: "desktopState",
        sources: &[stores::DESKTOP_STATE],
        after: &[],
        run: stores::desktop_state,
    },
    Item {
        name: "ompSessions",
        sources: &[stores::OMP_SESSIONS],
        after: &[],
        run: stores::omp_sessions,
    },
    Item {
        name: "antigravitySessions",
        sources: &[stores::ACP_SESSIONS],
        after: &[],
        run: stores::antigravity_sessions,
    },
    Item {
        name: "terminalSessions",
        sources: &[stores::TERMINAL_SESSIONS],
        after: &[],
        run: stores::terminal_sessions,
    },
    Item {
        name: "parallelGroups",
        sources: &[stores::SESSION_METADATA],
        after: SESSION_ITEMS,
        run: stores::parallel_groups,
    },
    Item {
        name: "watches",
        sources: &[stores::WATCHES],
        after: &[],
        run: stores::watches,
    },
    Item {
        name: "remoteAccess",
        sources: &[stores::REMOTE_ACCESS],
        after: &[],
        run: stores::remote_access,
    },
    Item {
        name: "remoteDevices",
        sources: &[stores::REMOTE_DEVICES],
        after: &[],
        run: stores::remote_devices,
    },
    Item {
        name: "remotePush",
        sources: &[stores::REMOTE_PUSH],
        after: &[],
        run: stores::remote_push,
    },
    Item {
        name: "remoteReceipts",
        sources: &[stores::REMOTE_RECEIPTS],
        after: &[],
        run: stores::remote_receipts,
    },
    Item {
        name: "mesh",
        sources: &[stores::MESH_STORE],
        after: &[],
        run: stores::mesh,
    },
    Item {
        name: "gjcSessions",
        sources: &[stores::SESSION_METADATA],
        after: &[],
        run: stores::gjc_sessions,
    },
    Item {
        name: "artifacts",
        sources: &[stores::ARTIFACTS],
        after: &[],
        run: stores::artifacts,
    },
    Item {
        name: "searchIndex",
        sources: &[stores::SEARCH_INDEX],
        after: &[],
        run: stores::search_index,
    },
    Item {
        name: "agentHooks",
        sources: &[stores::AGENT_HOOKS],
        after: &[],
        run: stores::agent_hooks,
    },
    Item {
        name: "automations",
        sources: &[stores::AUTOMATIONS],
        after: &[],
        run: stores::automations,
    },
];

#[derive(Debug, PartialEq)]
pub enum Run {
    Idle,
    Deferred {
        pid: u32,
    },
    Ran {
        imported: Vec<&'static str>,
        failed: Vec<&'static str>,
    },
}

struct Marker {
    from: Option<String>,
    migrated_at_ms: Option<u64>,
    files: u64,
    bytes: u64,
    items: Map<String, Value>,
}

impl Marker {
    fn load(target: &Path) -> Self {
        let mut marker = Marker {
            from: None,
            migrated_at_ms: None,
            files: 0,
            bytes: 0,
            items: Map::new(),
        };
        let Ok(text) = fs::read_to_string(target.join(MARKER)) else {
            return marker;
        };
        let Ok(value) = serde_json::from_str::<Value>(&text) else {
            return marker;
        };
        marker.from = value
            .get("from")
            .and_then(Value::as_str)
            .map(str::to_string);
        marker.migrated_at_ms = value.get("migratedAtMs").and_then(Value::as_u64);
        marker.files = value.get("files").and_then(Value::as_u64).unwrap_or(0);
        marker.bytes = value.get("bytes").and_then(Value::as_u64).unwrap_or(0);
        match value.get("items").and_then(Value::as_object) {
            Some(items) => marker.items = items.clone(),
            None => {
                if let Some(at) = marker.migrated_at_ms {
                    for name in EARLIER_ITEMS {
                        marker.items.insert(
                            name.into(),
                            json!({"status": Status::Imported.as_str(), "atMs": at}),
                        );
                    }
                }
            }
        }
        marker
    }

    fn status(&self, name: &str) -> Option<&str> {
        self.items.get(name)?.get("status")?.as_str()
    }

    fn done(&self, name: &str) -> bool {
        self.status(name)
            .is_some_and(|status| status != Status::Failed.as_str())
    }

    fn record(&mut self, name: &str, outcome: &Outcome, now_ms: u64) {
        if outcome.status == Status::Imported {
            self.files += outcome.files;
            self.bytes += outcome.bytes;
            self.migrated_at_ms.get_or_insert(now_ms);
        }
        self.items.insert(name.into(), outcome.to_value(now_ms));
    }

    fn save(&self, legacy: &Path, target: &Path) -> Result<(), String> {
        let mut value = Map::new();
        value.insert("from".into(), json!(legacy.to_string_lossy()));
        if let Some(at) = self.migrated_at_ms {
            value.insert("migratedAtMs".into(), json!(at));
        }
        value.insert("files".into(), json!(self.files));
        value.insert("bytes".into(), json!(self.bytes));
        value.insert("items".into(), Value::Object(self.items.clone()));
        let text = serde_json::to_string_pretty(&Value::Object(value))
            .map_err(|error| error.to_string())?;
        io::replace(&target.join(MARKER), format!("{text}\n").as_bytes())
            .map_err(|error| format!("write migration marker: {error}"))
    }
}

fn legacy_directory_in(base: &Path) -> Option<PathBuf> {
    let candidates: Vec<PathBuf> = LEGACY_DIRECTORY_NAMES
        .iter()
        .map(|name| base.join(name))
        .collect();
    candidates
        .iter()
        .find(|candidate| candidate.is_dir())
        .cloned()
        .or_else(|| candidates.into_iter().next())
}

pub fn legacy_directory() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    let base = std::env::var_os("HOME")
        .map(PathBuf::from)?
        .join("Library")
        .join("Application Support");
    #[cfg(target_os = "windows")]
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .map(PathBuf::from)
                .map(|home| home.join("AppData").join("Roaming"))
        })?;
    #[cfg(all(unix, not(target_os = "macos")))]
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .map(PathBuf::from)
                .map(|home| home.join(".config"))
        })?;
    legacy_directory_in(&base)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

fn lock_pid(target: &str) -> Option<u32> {
    let (_, digits) = target.rsplit_once('-')?;
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    digits
        .parse::<u32>()
        .ok()
        .filter(|pid| *pid > 0 && *pid <= i32::MAX as u32)
}

fn legacy_app_path(path: &str) -> bool {
    let name = Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    LEGACY_DIRECTORY_NAMES.contains(&name)
        || path.contains("Electron")
        || path.contains("Gajae")
}

#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
    result == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(target_os = "macos")]
fn process_path(pid: u32) -> Option<String> {
    let mut buffer = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let length = unsafe {
        libc::proc_pidpath(
            pid as libc::c_int,
            buffer.as_mut_ptr().cast(),
            buffer.len() as u32,
        )
    };
    if length <= 0 {
        return None;
    }
    buffer.truncate(length as usize);
    String::from_utf8(buffer).ok()
}

#[cfg(all(unix, not(target_os = "macos")))]
fn process_path(pid: u32) -> Option<String> {
    let output = std::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "comm="])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (output.status.success() && !text.is_empty()).then_some(text)
}

#[cfg(unix)]
pub fn electron_pid(legacy: &Path) -> Option<u32> {
    let link = fs::read_link(legacy.join(LOCK_LINK)).ok()?;
    let pid = lock_pid(&link.to_string_lossy())?;
    if pid == std::process::id() || !process_alive(pid) {
        return None;
    }
    process_path(pid)
        .filter(|path| legacy_app_path(path))
        .map(|_| pid)
}

#[cfg(not(unix))]
pub fn electron_pid(_legacy: &Path) -> Option<u32> {
    None
}

fn pending_items(legacy: &Path, marker: &Marker) -> Vec<&'static Item> {
    ITEMS
        .iter()
        .filter(|item| !marker.done(item.name) && item.has_source(legacy))
        .collect()
}

fn needs_import(legacy: &Path, target: &Path) -> bool {
    if !legacy.is_dir() || legacy == target {
        return false;
    }
    let marker = Marker::load(target);
    !pending_items(legacy, &marker).is_empty()
}

pub fn import(
    legacy: &Path,
    target: &Path,
    now_ms: u64,
    running: &dyn Fn(&Path) -> Option<u32>,
) -> Result<Run, String> {
    if !legacy.is_dir() || legacy == target {
        return Ok(Run::Idle);
    }
    let mut marker = Marker::load(target);
    let pending = pending_items(legacy, &marker);
    if pending.is_empty() {
        return Ok(Run::Idle);
    }
    if let Some(pid) = running(legacy) {
        return Ok(Run::Deferred { pid });
    }
    let mut imported = Vec::new();
    let mut failed = Vec::new();
    let mut changed = false;
    for item in pending {
        let blocker = item.after.iter().find(|name| {
            marker.status(name) == Some(Status::Failed.as_str())
                && ITEMS
                    .iter()
                    .any(|other| other.name == **name && other.has_source(legacy))
        });
        let outcome = match blocker {
            Some(name) => Outcome::failed(format!("waiting for {name} to import first")),
            None => (item.run)(legacy, target).unwrap_or_else(Outcome::from_fault),
        };
        match outcome.status {
            Status::Absent => continue,
            Status::Imported => imported.push(item.name),
            Status::Failed => failed.push(item.name),
            _ => {}
        }
        marker.record(item.name, &outcome, now_ms);
        changed = true;
    }
    if !changed {
        return Ok(Run::Idle);
    }
    marker.save(legacy, target)?;
    Ok(Run::Ran { imported, failed })
}

fn deferred_by() -> Option<u32> {
    DEFERRED_BY.lock().ok().and_then(|slot| *slot)
}

fn set_deferred_by(pid: Option<u32>) {
    if let Ok(mut slot) = DEFERRED_BY.lock() {
        *slot = pid;
    }
}

fn run_import_once(
    legacy: &Path,
    target: &Path,
    running: &dyn Fn(&Path) -> Option<u32>,
) {
    set_deferred_by(None);
    match import(legacy, target, now_ms(), running) {
        Ok(Run::Idle) => {}
        Ok(Run::Deferred { pid }) => {
            set_deferred_by(Some(pid));
            eprintln!(
                "legacy data import deferred: the Electron app (pid {pid}) is still using {}",
                legacy.display()
            );
        }
        Ok(Run::Ran { imported, failed }) => eprintln!(
            "legacy data import from {}: imported [{}], failed [{}]",
            legacy.display(),
            imported.join(", "),
            failed.join(", ")
        ),
        Err(error) => eprintln!("legacy data import failed: {error}"),
    }
}

fn spawn_startup_import(
    gate: Arc<StartupGate>,
    legacy: PathBuf,
    target: PathBuf,
    running: fn(&Path) -> Option<u32>,
) -> bool {
    if !needs_import(&legacy, &target) {
        set_deferred_by(None);
        gate.mark_ready();
        return false;
    }
    if !gate.begin() {
        return false;
    }
    let worker_gate = Arc::clone(&gate);
    let spawned = std::thread::Builder::new()
        .name("peacock-legacy-import".into())
        .spawn(move || {
            let _guard = GateGuard { gate: worker_gate };
            run_import_once(&legacy, &target, &running);
        });
    if let Err(error) = spawned {
        eprintln!("legacy data import thread failed: {error}");
        gate.finish();
        return false;
    }
    true
}

pub fn wait_for_startup_timeout(timeout: Duration) -> bool {
    STARTUP_GATE.wait_timeout(timeout)
}

pub fn run_on_startup(app: &AppHandle) {
    if std::env::var_os("PEACOCK_NATIVE_SMOKE_URL").is_some() {
        STARTUP_GATE.mark_ready();
        return;
    }
    let Some(legacy) = legacy_directory() else {
        STARTUP_GATE.mark_ready();
        return;
    };
    let target = match crate::native_app_data(app) {
        Ok(target) => target,
        Err(error) => {
            eprintln!("legacy data import skipped: {error}");
            STARTUP_GATE.mark_ready();
            return;
        }
    };
    spawn_startup_import(Arc::clone(&STARTUP_GATE), legacy, target, electron_pid);
}

pub fn info(legacy: Option<&Path>, target: &Path, deferred: Option<u32>) -> Value {
    let marker = Marker::load(target);
    let mut result = Map::new();
    if let (Some(from), Some(migrated_at)) = (&marker.from, marker.migrated_at_ms) {
        result.insert(
            "migration".into(),
            json!({
                "from": from,
                "migratedAtMs": migrated_at,
                "files": marker.files,
                "bytes": marker.bytes,
            }),
        );
    }
    let legacy = legacy.filter(|path| path.is_dir() && *path != target);
    if let Some(legacy) = legacy {
        result.insert("legacyUserData".into(), json!(legacy.to_string_lossy()));
    }
    let items: Vec<Value> = ITEMS
        .iter()
        .filter_map(|item| {
            let mut entry = marker.items.get(item.name)?.as_object()?.clone();
            entry.insert("name".into(), json!(item.name));
            Some(Value::Object(entry))
        })
        .collect();
    let pending: Vec<&str> = legacy
        .map(|legacy| {
            ITEMS
                .iter()
                .filter(|item| !marker.done(item.name) && item.has_source(legacy))
                .map(|item| item.name)
                .collect()
        })
        .unwrap_or_default();
    if !items.is_empty() || !pending.is_empty() {
        let mut summary = Map::new();
        if let Some(pid) = deferred.filter(|_| !pending.is_empty()) {
            summary.insert(
                "deferred".into(),
                json!({"reason": "legacy-running", "pid": pid}),
            );
        }
        summary.insert("items".into(), Value::Array(items));
        summary.insert("pending".into(), json!(pending));
        result.insert("legacyImport".into(), Value::Object(summary));
    }
    Value::Object(result)
}

#[tauri::command]
pub async fn native_legacy_info(window: WebviewWindow, app: AppHandle) -> Result<Value, String> {
    if window.label() != crate::lifecycle::MAIN_WINDOW {
        return Err("This command is only available from the main window".into());
    }
    let target = crate::native_app_data(&app)?;
    let gate = Arc::clone(&STARTUP_GATE);
    tauri::async_runtime::spawn_blocking(move || {
        gate.wait();
        info(legacy_directory().as_deref(), &target, deferred_by())
    })
    .await
    .map_err(|error| format!("legacy info unavailable: {error}"))
}

#[cfg(test)]
mod startup_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct Scratch {
        root: PathBuf,
        legacy: PathBuf,
        target: PathBuf,
    }

    impl Scratch {
        fn new(label: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "peacock-legacy-async-{label}-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&root);
            let legacy = root.join("Peacock");
            let target = root.join("dev.peacock.native");
            fs::create_dir_all(&legacy).unwrap();
            fs::create_dir_all(&target).unwrap();
            Self {
                root,
                legacy,
                target,
            }
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn no_electron(_: &Path) -> Option<u32> {
        None
    }

    #[test]
    fn fast_path_skips_background_thread_when_already_migrated_or_empty() {
        let scratch = Scratch::new("fast");
        let gate = Arc::new(StartupGate::new());
        assert!(!spawn_startup_import(
            Arc::clone(&gate),
            scratch.legacy.clone(),
            scratch.target.clone(),
            no_electron,
        ));
        assert!(gate.wait_timeout(Duration::from_millis(50)));
        assert!(!scratch.target.join(MARKER).exists());
    }

    #[test]
    fn pending_migration_runs_in_background_and_suppresses_duplicates() {
        let scratch = Scratch::new("bg");
        fs::write(
            scratch.legacy.join("agent-control-settings.json"),
            "{\"language\":\"ko\"}",
        )
        .unwrap();
        let gate = Arc::new(StartupGate::new());
        assert!(spawn_startup_import(
            Arc::clone(&gate),
            scratch.legacy.clone(),
            scratch.target.clone(),
            no_electron,
        ));
        assert!(gate.wait_timeout(Duration::from_secs(5)));
        assert_eq!(
            fs::read_to_string(scratch.target.join("preferences.json")).unwrap(),
            "{\"language\":\"ko\"}"
        );
        assert!(scratch.target.join(MARKER).exists());
        assert!(!spawn_startup_import(
            Arc::clone(&gate),
            scratch.legacy.clone(),
            scratch.target.clone(),
            no_electron,
        ));
    }

    #[test]
    fn startup_gate_blocks_duplicate_launch_while_running() {
        let scratch = Scratch::new("dup");
        fs::write(
            scratch.legacy.join("agent-control-settings.json"),
            "{\"language\":\"en\"}",
        )
        .unwrap();
        let gate = Arc::new(StartupGate::new());
        assert!(gate.begin());
        assert!(!spawn_startup_import(
            Arc::clone(&gate),
            scratch.legacy.clone(),
            scratch.target.clone(),
            no_electron,
        ));
        assert!(!gate.wait_timeout(Duration::from_millis(20)));
        gate.finish();
        assert!(gate.wait_timeout(Duration::from_millis(50)));
    }
}
