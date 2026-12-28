use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::AppHandle;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

const MAX_OUTPUT: usize = 32_000;
const RUN_TIMEOUT: Duration = Duration::from_secs(1_800);
const FAILURE_LIMIT: u64 = 10;
const DEFAULT_MAX_STEPS: u64 = 100;
const MAX_STEPS_CEILING: u64 = 1000;
const MAX_NAME: usize = 200;
const MAX_PROMPT: usize = 20_000;
const CATCH_UP_GRACE_SECS: i64 = 5 * 60;
const CATCH_UP_WINDOW_SECS: i64 = 7 * 24 * 60 * 60;
const LOCK_RECOVERY_STALE_MS: Duration = Duration::from_secs(30);
const LOCK_OWNERLESS_STALE_MS: Duration = Duration::from_secs(30);
const DEFINITIONS_LOCK_WAIT_MS: u64 = 5_000;
const OUTCOME_LOCK_WAIT_MS: u64 = 30_000;
const OUTCOME_LOCK_TRIES: u32 = 3;
const DEFINITIONS_LOCK_RETRY_MS: u64 = 25;
const KILL_GRACE: Duration = Duration::from_secs(5);
const NATIVE_LABEL_PREFIX: &str = "dev.themis.native.automation.";
const LEGACY_LABEL_PREFIX: &str = "com.gajae.automation.";
const OLD_NATIVE_LABEL_PREFIX: &str = "dev.peacock.native.automation.";
const OWNER_KEY: &str = "ThemisNativeOwner";
const OWNER_VALUE: &str = "dev.themis.native";
const WORKER_FLAG: &str = "--run-automation";
const LAST_STEP_NOTICE: &str = "마지막 스텝에서는 도구 없이 지금 가진 걸로 결과를 먼저, 못 한 것과 이유를 이어서 답하라.";

static ID_SEQUENCE: AtomicU64 = AtomicU64::new(1);

fn automation_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = crate::native_app_data(app)?.join("automations");
    fs::create_dir_all(&dir).map_err(|error| format!("create automation directory: {error}"))?;
    Ok(dir)
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or(0)
}

fn iso_from_millis(millis: u128) -> String {
    let seconds = (millis / 1000) as i64;
    let millis_part = millis % 1000;
    let days = seconds.div_euclid(86_400);
    let secs_of_day = seconds.rem_euclid(86_400);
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
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis_part:03}Z"
    )
}

fn iso_from_epoch_secs(seconds: i64) -> String {
    iso_from_millis(seconds.max(0) as u128 * 1000)
}

fn now_iso() -> String {
    iso_from_millis(now_millis())
}

fn new_id(prefix: &str) -> String {
    let sequence = ID_SEQUENCE.fetch_add(1, Ordering::SeqCst);
    format!("{prefix}{:x}{:x}", now_millis(), sequence)
}

fn atomic_write(path: &Path, text: &str) -> Result<(), String> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("data");
    for _ in 0..8 {
        let mut random = [0u8; 8];
        getrandom::getrandom(&mut random)
            .map_err(|error| format!("temporary file name: {error}"))?;
        let nonce: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        let temporary = parent.join(format!(
            ".{file_name}.{}.{nonce}.tmp",
            std::process::id()
        ));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = match options.open(&temporary) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("write temporary file: {error}")),
        };
        if let Err(error) = file.write_all(text.as_bytes()).and_then(|_| fs::rename(&temporary, path)) {
            let _ = fs::remove_file(&temporary);
            return Err(format!("replace file: {error}"));
        }
        return Ok(());
    }
    Err("write temporary file: could not allocate a unique temporary file".into())
}

fn read_defs(dir: &Path) -> Result<Vec<Value>, String> {
    let path = dir.join("automations.json");
    let raw = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("자동화 정의를 읽을 수 없습니다: {error}")),
    };
    let value: Value = serde_json::from_str(&raw).map_err(|error| {
        let evidence = dir.join(format!("automations.corrupt-{}.json", new_id("")));
        let _ = fs::write(&evidence, &raw);
        format!("자동화 정의 파일이 손상되어 읽을 수 없습니다: {error}")
    })?;
    value
        .as_array()
        .cloned()
        .ok_or_else(|| "자동화 정의 파일이 목록이 아닙니다".to_string())
}

fn write_defs(dir: &Path, defs: &[Value]) -> Result<(), String> {
    atomic_write(
        &dir.join("automations.json"),
        &serde_json::to_string(&Value::Array(defs.to_vec())).unwrap_or_else(|_| "[]".into()),
    )
}

fn runs_dir(dir: &Path) -> PathBuf {
    dir.join("runs")
}

fn read_runs(dir: &Path) -> Vec<Value> {
    let directory = runs_dir(dir);
    let Ok(entries) = fs::read_dir(&directory) else {
        return Vec::new();
    };
    let mut runs: Vec<Value> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.ends_with(".json") {
                return None;
            }
            let text = fs::read_to_string(entry.path()).ok()?;
            serde_json::from_str::<Value>(&text).ok()
        })
        .collect();
    runs.sort_by(|left, right| {
        let left_at = left.get("startedAt").and_then(Value::as_str).unwrap_or("");
        let right_at = right.get("startedAt").and_then(Value::as_str).unwrap_or("");
        right_at.cmp(left_at)
    });
    runs.truncate(500);
    runs
}

fn write_run(dir: &Path, run: &Value) -> Result<(), String> {
    let id = run.get("id").and_then(Value::as_str).unwrap_or("");
    if id.is_empty() {
        return Err("run id is missing".into());
    }
    let directory = runs_dir(dir);
    fs::create_dir_all(&directory).map_err(|error| format!("create runs directory: {error}"))?;
    atomic_write(
        &directory.join(format!("{id}.json")),
        &serde_json::to_string(run).unwrap_or_default(),
    )
}

fn safe_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ScheduleKind {
    Daily,
    Weekdays,
    Weekly,
}

#[derive(Clone, Copy)]
struct Schedule {
    kind: ScheduleKind,
    hour: u32,
    minute: u32,
    weekday: Option<u32>,
}

impl Schedule {
    fn from_value(value: &Value) -> Result<Self, String> {
        let object = value
            .as_object()
            .ok_or_else(|| "invalid schedule".to_string())?;
        let kind = match object.get("kind").and_then(Value::as_str) {
            Some("daily") => ScheduleKind::Daily,
            Some("weekdays") => ScheduleKind::Weekdays,
            Some("weekly") => ScheduleKind::Weekly,
            _ => return Err("invalid schedule".into()),
        };
        let time = object
            .get("time")
            .and_then(Value::as_str)
            .ok_or_else(|| "invalid schedule".to_string())?;
        let bytes = time.as_bytes();
        if bytes.len() != 5
            || bytes[2] != b':'
            || !bytes[..2].iter().all(u8::is_ascii_digit)
            || !bytes[3..].iter().all(u8::is_ascii_digit)
        {
            return Err("invalid schedule".into());
        }
        let hour = ((bytes[0] - b'0') as u32) * 10 + (bytes[1] - b'0') as u32;
        let minute = ((bytes[3] - b'0') as u32) * 10 + (bytes[4] - b'0') as u32;
        if hour > 23 || minute > 59 {
            return Err("invalid schedule".into());
        }
        let weekday = match object.get("weekday") {
            None => None,
            Some(value) => Some(
                value
                    .as_u64()
                    .filter(|day| *day <= 6)
                    .ok_or_else(|| "invalid weekday".to_string())? as u32,
            ),
        };
        if kind == ScheduleKind::Weekly && weekday.is_none() {
            return Err("weekly schedule requires weekday".into());
        }
        Ok(Self {
            kind,
            hour,
            minute,
            weekday,
        })
    }

    fn allows(&self, weekday: u32) -> bool {
        match self.kind {
            ScheduleKind::Daily => true,
            ScheduleKind::Weekdays => weekday != 0 && weekday != 6,
            ScheduleKind::Weekly => self.weekday == Some(weekday),
        }
    }

    fn latest_occurrence(&self, now: &LocalNow) -> Result<i64, String> {
        let now_days = days_from_civil(now.year, now.month, now.day);
        let now_sod = now.hour * 3600 + now.minute * 60 + now.second;
        let occurrence_sod = self.hour * 3600 + self.minute * 60;
        let mut day = now_days;
        for _ in 0..3_660 {
            let weekday = ((day + 4).rem_euclid(7)) as u32;
            let not_later = day < now_days || occurrence_sod <= now_sod;
            if self.allows(weekday) && not_later {
                let (year, month, date) = civil_from_days(day);
                return local_to_epoch(year, month, date, self.hour, self.minute);
            }
            day -= 1;
        }
        Err("scheduled occurrence unavailable".into())
    }

    fn next_occurrence_after(&self, now: &LocalNow) -> Result<i64, String> {
        let now_days = days_from_civil(now.year, now.month, now.day);
        let now_sod = now.hour * 3600 + now.minute * 60 + now.second;
        let occurrence_sod = self.hour * 3600 + self.minute * 60;
        let mut day = now_days;
        for _ in 0..3_660 {
            let weekday = ((day + 4).rem_euclid(7)) as u32;
            let later = day > now_days || occurrence_sod > now_sod;
            if self.allows(weekday) && later {
                let (year, month, date) = civil_from_days(day);
                return local_to_epoch(year, month, date, self.hour, self.minute);
            }
            day += 1;
        }
        Err("next scheduled occurrence unavailable".into())
    }
}

fn validate_item(item: &Value) -> Result<(), String> {
    let object = item
        .as_object()
        .ok_or_else(|| "automation must be an object".to_string())?;
    let id = object.get("id").and_then(Value::as_str).unwrap_or("");
    if !safe_id(id) {
        return Err("invalid automation id".into());
    }
    match object.get("name").and_then(Value::as_str) {
        Some(value) if !value.trim().is_empty() && value.chars().count() <= MAX_NAME => {}
        _ => return Err("invalid automation name".into()),
    }
    match object.get("prompt").and_then(Value::as_str) {
        Some(value) if !value.trim().is_empty() && value.chars().count() <= MAX_PROMPT => {}
        _ => return Err("invalid automation prompt".into()),
    }
    match object.get("workspace").and_then(Value::as_str) {
        Some(value) if value.starts_with('/') => {}
        _ => return Err("workspace must be absolute".into()),
    }
    Schedule::from_value(
        object
            .get("schedule")
            .ok_or_else(|| "invalid schedule".to_string())?,
    )?;
    if !matches!(object.get("enabled"), Some(Value::Bool(_)))
        || !matches!(object.get("worktree"), Some(Value::Bool(_)))
    {
        return Err("enabled and worktree are required".into());
    }
    if let Some(value) = object.get("modelProfile") {
        match value.as_str() {
            Some(profile) if profile.chars().count() <= 200 => {}
            _ => return Err("invalid model profile".into()),
        }
    }
    if let Some(value) = object.get("thinking") {
        let valid = matches!(
            value.as_str(),
            Some("off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max")
        );
        if !valid {
            return Err("invalid thinking".into());
        }
    }
    if let Some(value) = object.get("maxSteps") {
        let valid = value
            .as_u64()
            .is_some_and(|steps| (1..=MAX_STEPS_CEILING).contains(&steps));
        if !valid {
            return Err("invalid max steps".into());
        }
    }
    Ok(())
}

fn resolve_max_steps(item: &Value) -> u64 {
    item.get("maxSteps")
        .and_then(Value::as_u64)
        .filter(|value| (1..=MAX_STEPS_CEILING).contains(value))
        .unwrap_or(DEFAULT_MAX_STEPS)
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let month_prime = if month > 2 {
        month as i64 - 3
    } else {
        month as i64 + 9
    };
    let day_of_year = (153 * month_prime + 2) / 5 + day as i64 - 1;
    let day_of_era =
        year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = z - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096)
            / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = if month_prime < 10 {
        month_prime + 3
    } else {
        month_prime - 9
    };
    (
        if month <= 2 { year + 1 } else { year },
        month as u32,
        day as u32,
    )
}

#[cfg(not(unix))]
fn date_binary() -> &'static str {
    if Path::new("/bin/date").is_file() {
        "/bin/date"
    } else {
        "date"
    }
}

#[cfg(not(unix))]
fn run_date(args: &[&str]) -> Result<String, String> {
    let output = std::process::Command::new(date_binary())
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|error| format!("date command failed to start: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "date command failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

struct LocalNow {
    epoch_secs: i64,
    year: i64,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
}

#[cfg(unix)]
fn local_now() -> Result<LocalNow, String> {
    let epoch_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| format!("system clock unavailable: {error}"))?
        .as_secs() as i64;
    let time = epoch_secs as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    let converted = unsafe { libc::localtime_r(&time, &mut tm) };
    if converted.is_null() {
        return Err("local time conversion failed".into());
    }
    Ok(LocalNow {
        epoch_secs,
        year: i64::from(tm.tm_year) + 1900,
        month: (tm.tm_mon + 1) as u32,
        day: tm.tm_mday as u32,
        hour: tm.tm_hour as u32,
        minute: tm.tm_min as u32,
        second: tm.tm_sec as u32,
    })
}

#[cfg(not(unix))]
fn local_now() -> Result<LocalNow, String> {
    let text = run_date(&["+%s|%Y|%m|%d|%H|%M|%S|%w"])?;
    let parts: Vec<&str> = text.split('|').collect();
    if parts.len() != 8 {
        return Err("date command returned an unexpected format".into());
    }
    let parse_u32 = |part: &str| -> Result<u32, String> {
        part.parse::<u32>()
            .map_err(|_| "date command returned an invalid number".to_string())
    };
    let epoch_secs = parts[0]
        .parse::<i64>()
        .map_err(|_| "date command returned an invalid epoch".to_string())?;
    let year = parts[1]
        .parse::<i64>()
        .map_err(|_| "date command returned an invalid year".to_string())?;
    Ok(LocalNow {
        epoch_secs,
        year,
        month: parse_u32(parts[2])?,
        day: parse_u32(parts[3])?,
        hour: parse_u32(parts[4])?,
        minute: parse_u32(parts[5])?,
        second: parse_u32(parts[6])?,
    })
}

#[cfg(unix)]
fn local_to_epoch(year: i64, month: u32, day: u32, hour: u32, minute: u32) -> Result<i64, String> {
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    tm.tm_year = (year - 1900) as libc::c_int;
    tm.tm_mon = (month as libc::c_int) - 1;
    tm.tm_mday = day as libc::c_int;
    tm.tm_hour = hour as libc::c_int;
    tm.tm_min = minute as libc::c_int;
    tm.tm_sec = 0;
    tm.tm_isdst = -1;
    let epoch = unsafe { libc::mktime(&mut tm) };
    if epoch == -1 {
        return Err("local time conversion returned an invalid epoch".into());
    }
    Ok(epoch as i64)
}

#[cfg(not(unix))]
fn local_to_epoch(year: i64, month: u32, day: u32, hour: u32, minute: u32) -> Result<i64, String> {
    let civil = format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02}:00");
    let text = if cfg!(target_os = "macos") {
        run_date(&["-j", "-f", "%Y-%m-%d %H:%M:%S", &civil, "+%s"])?
    } else {
        let input = format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:00");
        run_date(&["-d", &input, "+%s"])?
    };
    text.parse::<i64>()
        .map_err(|_| "date command returned an invalid local epoch".to_string())
}

fn next_run_at(schedule: &Schedule) -> Result<String, String> {
    let now = local_now()?;
    let epoch = schedule.next_occurrence_after(&now)?;
    Ok(iso_from_epoch_secs(epoch))
}

#[derive(Clone, Copy)]
enum RunPlanKind {
    Scheduled,
    CatchUp,
    MissedWindow,
}

struct RunPlan {
    kind: RunPlanKind,
    scheduled_for: String,
    reason: Option<String>,
}

fn run_plan(schedule: &Schedule) -> Result<RunPlan, String> {
    let now = local_now()?;
    let occurrence = schedule.latest_occurrence(&now)?;
    let late = now.epoch_secs - occurrence;
    let scheduled_for = iso_from_epoch_secs(occurrence);
    if late > CATCH_UP_WINDOW_SECS {
        return Ok(RunPlan {
            kind: RunPlanKind::MissedWindow,
            scheduled_for,
            reason: Some("7일이 지난 놓친 실행은 보충하지 않습니다.".into()),
        });
    }
    if late <= CATCH_UP_GRACE_SECS {
        return Ok(RunPlan {
            kind: RunPlanKind::Scheduled,
            scheduled_for,
            reason: None,
        });
    }
    Ok(RunPlan {
        kind: RunPlanKind::CatchUp,
        scheduled_for,
        reason: Some("잠자기 등으로 예약 시각보다 늦게 보충 실행했습니다.".into()),
    })
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LockOwner {
    pid: u32,
    token: String,
    started_at: String,
    automation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    child_pid: Option<u32>,
}

struct LockGuard {
    path: PathBuf,
    token: String,
    recovered_stale: bool,
}

impl LockGuard {
    fn set_child_pid(&self, child_pid: Option<u32>) -> Result<(), String> {
        let Some(mut owner) = read_lock_owner(&self.path) else {
            return Ok(());
        };
        if owner.token != self.token {
            return Ok(());
        }
        owner.child_pid = child_pid;
        write_lock_owner(&self.path, &owner)
    }
}

impl Drop for LockGuard {
    fn drop(&mut self) {
        let Some(owner) = read_lock_owner(&self.path) else {
            return;
        };
        if owner.token != self.token {
            return;
        }
        if let Err(error) = fs::remove_dir_all(&self.path) {
            eprintln!("automation lock release failed: {error}");
        }
    }
}

enum StaleLock {
    Owner(String),
    Ownerless,
}

enum LockState {
    Gone,
    Fresh,
    Stale(StaleLock),
}

#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    let result = unsafe { kill(pid as i32, 0) };
    result == 0 || std::io::Error::last_os_error().raw_os_error() == Some(1)
}

#[cfg(not(unix))]
fn process_alive(pid: u32) -> bool {
    pid == std::process::id()
}

fn lock_owner_alive(owner: &LockOwner) -> bool {
    process_alive(owner.pid) || owner.child_pid.is_some_and(process_alive)
}

fn read_lock_owner(lock: &Path) -> Option<LockOwner> {
    let raw = fs::read_to_string(lock.join("owner.json")).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    let pid = value.get("pid")?.as_u64()?.try_into().ok()?;
    let token = value.get("token")?.as_str()?.to_string();
    if pid == 0 || token.is_empty() {
        return None;
    }
    Some(LockOwner {
        pid,
        token,
        started_at: value
            .get("startedAt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        automation_id: value
            .get("automationId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        child_pid: value
            .get("childPid")
            .and_then(Value::as_u64)
            .and_then(|pid| pid.try_into().ok()),
    })
}

fn write_lock_owner(lock: &Path, owner: &LockOwner) -> Result<(), String> {
    let temporary = lock.join(format!("owner.json.tmp-{}", new_id("")));
    let text =
        serde_json::to_string(owner).map_err(|error| format!("serialize lock owner: {error}"))?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&temporary)
        .map_err(|error| format!("create lock owner: {error}"))?;
    if let Err(error) = file.write_all(text.as_bytes()) {
        let _ = fs::remove_file(&temporary);
        return Err(format!("write lock owner: {error}"));
    }
    if let Err(error) = fs::rename(&temporary, lock.join("owner.json")) {
        let _ = fs::remove_file(&temporary);
        return Err(format!("replace lock owner: {error}"));
    }
    Ok(())
}

fn create_lock(lock: &Path, owner: &LockOwner) -> Result<bool, String> {
    match fs::create_dir(lock) {
        Ok(()) => {
            if let Err(error) = write_lock_owner(lock, owner) {
                let _ = fs::remove_dir_all(lock);
                return Err(error);
            }
            Ok(true)
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        Err(error) => Err(format!("create lock: {error}")),
    }
}

fn lock_path_age(path: &Path) -> Duration {
    fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|modified| SystemTime::now().duration_since(modified).ok())
        .unwrap_or_default()
}

fn find_stale_lock(lock: &Path) -> Result<LockState, String> {
    match fs::metadata(lock) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(LockState::Gone),
        Err(error) => return Err(format!("inspect lock: {error}")),
        Ok(_) => {}
    }
    if let Some(owner) = read_lock_owner(lock) {
        if lock_owner_alive(&owner) {
            return Ok(LockState::Fresh);
        }
        return Ok(LockState::Stale(StaleLock::Owner(owner.token)));
    }
    if lock_path_age(lock) >= LOCK_OWNERLESS_STALE_MS {
        return Ok(LockState::Stale(StaleLock::Ownerless));
    }
    Ok(LockState::Fresh)
}

fn same_stale_lock(state: &LockState, inspected: &StaleLock) -> bool {
    match (state, inspected) {
        (LockState::Stale(StaleLock::Owner(left)), StaleLock::Owner(right)) => left == right,
        (LockState::Stale(StaleLock::Ownerless), StaleLock::Ownerless) => true,
        _ => false,
    }
}

fn sibling_path(path: &Path, suffix: &str) -> PathBuf {
    let mut value = path.as_os_str().to_os_string();
    value.push(suffix);
    PathBuf::from(value)
}

fn claim_recovery_guard(guard: &Path) -> Option<fs::File> {
    for _ in 0..2 {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(guard) {
            Ok(file) => return Some(file),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                if lock_path_age(guard) < LOCK_RECOVERY_STALE_MS {
                    return None;
                }
                let _ = fs::remove_file(guard);
            }
            Err(_) => return None,
        }
    }
    None
}

fn recover_stale_lock(lock: &Path, inspected: &StaleLock) -> Result<bool, String> {
    let guard = sibling_path(lock, ".recover");
    let Some(guard_file) = claim_recovery_guard(&guard) else {
        return Ok(false);
    };
    let outcome = (|| -> Result<bool, String> {
        let current = find_stale_lock(lock)?;
        if !same_stale_lock(&current, inspected) {
            return Ok(false);
        }
        let tombstone = sibling_path(lock, &format!(".stale-{}", new_id("")));
        if fs::rename(lock, &tombstone).is_err() {
            return Ok(false);
        }
        let moved = find_stale_lock(&tombstone)?;
        if !same_stale_lock(&moved, inspected) {
            let _ = fs::rename(&tombstone, lock);
            return Ok(false);
        }
        if let Err(error) = fs::remove_dir_all(&tombstone) {
            eprintln!("automation stale lock cleanup failed: {error}");
        }
        Ok(true)
    })();
    drop(guard_file);
    if let Err(error) = fs::remove_file(&guard) {
        if error.kind() != std::io::ErrorKind::NotFound {
            eprintln!("automation lock recovery cleanup failed: {error}");
        }
    }
    outcome
}

async fn acquire_lock(
    lock: &Path,
    automation_id: &str,
    wait: Duration,
) -> Result<Option<LockGuard>, String> {
    let owner = LockOwner {
        pid: std::process::id(),
        token: new_id(&format!("t{}-", std::process::id())),
        started_at: now_iso(),
        automation_id: automation_id.to_string(),
        child_pid: None,
    };
    let deadline = tokio::time::Instant::now() + wait;
    let mut recovered_stale = false;
    loop {
        if create_lock(lock, &owner)? {
            return Ok(Some(LockGuard {
                path: lock.to_path_buf(),
                token: owner.token.clone(),
                recovered_stale,
            }));
        }
        match find_stale_lock(lock)? {
            LockState::Gone => {
                continue;
            }
            LockState::Fresh => {}
            LockState::Stale(stale) => {
                if recover_stale_lock(lock, &stale)? {
                    recovered_stale = true;
                    continue;
                }
            }
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Ok(None);
        }
        let remaining = deadline.saturating_duration_since(now);
        let delay = remaining.min(Duration::from_millis(DEFINITIONS_LOCK_RETRY_MS));
        tokio::time::sleep(delay).await;
    }
}

async fn lock_definitions(dir: &Path, wait_ms: u64) -> Result<LockGuard, String> {
    let lock = dir.join(".definitions.lock");
    acquire_lock(&lock, "definitions", Duration::from_millis(wait_ms))
        .await?
        .ok_or_else(|| {
            "자동화 정의를 다른 프로세스가 사용 중입니다. 잠시 뒤 다시 시도하세요.".to_string()
        })
}

async fn lock_definitions_with_retries(
    dir: &Path,
    wait_ms: u64,
    tries: u32,
) -> Result<LockGuard, String> {
    let mut last = "자동화 정의를 다른 프로세스가 사용 중입니다. 잠시 뒤 다시 시도하세요.".to_string();
    for _ in 0..tries.max(1) {
        let lock = dir.join(".definitions.lock");
        match acquire_lock(&lock, "definitions", Duration::from_millis(wait_ms)).await? {
            Some(guard) => return Ok(guard),
            None => {
                last = "자동화 정의를 다른 프로세스가 사용 중입니다. 잠시 뒤 다시 시도하세요.".to_string()
            }
        }
    }
    Err(last)
}

fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn plist_for(label: &str, executable: &str, config: &str, schedule: &Value) -> String {
    let schedule = Schedule::from_value(schedule).unwrap_or(Schedule {
        kind: ScheduleKind::Daily,
        hour: 9,
        minute: 0,
        weekday: None,
    });
    let dictionary = |hour: u32, minute: u32, weekday: Option<u32>| {
        let mut entries = String::new();
        if let Some(weekday) = weekday {
            entries.push_str(&format!("<key>Weekday</key><integer>{weekday}</integer>"));
        }
        entries.push_str(&format!(
            "<key>Hour</key><integer>{hour}</integer><key>Minute</key><integer>{minute}</integer>"
        ));
        format!("<dict>{entries}</dict>")
    };
    let calendar = match schedule.kind {
        ScheduleKind::Weekly => {
            dictionary(schedule.hour, schedule.minute, Some(schedule.weekday.unwrap_or(0)))
        }
        ScheduleKind::Weekdays => {
            let items: Vec<String> = (1..=5)
                .map(|weekday| dictionary(schedule.hour, schedule.minute, Some(weekday)))
                .collect();
            format!("<array>{}</array>", items.join(""))
        }
        ScheduleKind::Daily => dictionary(schedule.hour, schedule.minute, None),
    };
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict><key>Label</key><string>{}</string><key>{OWNER_KEY}</key><string>{OWNER_VALUE}</string><key>ProgramArguments</key><array><string>{}</string><string>{WORKER_FLAG}</string><string>{}</string></array><key>StartCalendarInterval</key>{}<key>RunAtLoad</key><false/></dict></plist>",
        xml_escape(label),
        xml_escape(executable),
        xml_escape(config),
        calendar
    )
}

async fn run_launchctl(args: &[&str]) -> Result<(), String> {
    let program = if Path::new("/bin/launchctl").is_file() {
        "/bin/launchctl"
    } else {
        "launchctl"
    };
    let output = Command::new(program)
        .args(args)
        .env_clear()
        .envs(crate::omp_child_environment())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|error| format!("launchctl failed to start: {error}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "launchctl {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

fn agents_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|home| PathBuf::from(home).join("Library").join("LaunchAgents"))
}

fn remove_file_if_exists(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("remove {}: {error}", path.display())),
    }
}

pub(crate) fn native_label(id: &str) -> String {
    format!("{NATIVE_LABEL_PREFIX}{id}")
}

pub(crate) fn legacy_label(id: &str) -> String {
    format!("{LEGACY_LABEL_PREFIX}{id}")
}

pub(crate) fn plist_is_native_owned(contents: &str) -> bool {
    contents.contains(&format!("<key>{OWNER_KEY}</key>")) || contents.contains(WORKER_FLAG)
}

pub(crate) fn stale_plist(file_name: &str, contents: Option<&str>, keep: &HashSet<String>) -> bool {
    let Some(stem) = file_name.strip_suffix(".plist") else {
        return false;
    };
    if let Some(id) = stem.strip_prefix(NATIVE_LABEL_PREFIX) {
        return !(safe_id(id) && keep.contains(id));
    }
    if stem.starts_with(LEGACY_LABEL_PREFIX) || stem.starts_with(OLD_NATIVE_LABEL_PREFIX) {
        return contents.is_some_and(plist_is_native_owned);
    }
    false
}

async fn unload_and_remove(plist_path: &Path) {
    if let Err(error) = run_launchctl(&["unload", &plist_path.to_string_lossy()]).await {
        eprintln!("automation launchctl unload failed: {error}");
    }
    if let Err(error) = remove_file_if_exists(plist_path) {
        eprintln!("automation plist cleanup failed: {error}");
    }
}

fn run_in_progress(dir: &Path, id: &str) -> bool {
    read_lock_owner(&dir.join(format!(".run-{id}.lock"))).is_some_and(|owner| lock_owner_alive(&owner))
}

async fn remove_legacy_native_plist(agents: &Path, dir: &Path, id: &str) {
    if run_in_progress(dir, id) {
        return;
    }
    for label in [legacy_label(id), format!("{OLD_NATIVE_LABEL_PREFIX}{id}")] {
        let path = agents.join(format!("{label}.plist"));
        if fs::read_to_string(&path).is_ok_and(|contents| plist_is_native_owned(&contents)) {
            unload_and_remove(&path).await;
        }
    }
}

async fn remove_launchd_file(dir: &Path, id: &str) {
    if !cfg!(target_os = "macos") {
        return;
    }
    if let Some(agents) = agents_dir() {
        let plist_path = agents.join(format!("{}.plist", native_label(id)));
        if plist_path.exists() {
            unload_and_remove(&plist_path).await;
        }
        remove_legacy_native_plist(&agents, dir, id).await;
    }
    if let Err(error) = remove_file_if_exists(&dir.join(format!("config-{id}.json"))) {
        eprintln!("automation worker config cleanup failed: {error}");
    }
}

fn worker_gjc_executable(dir: &Path) -> Option<PathBuf> {
    let configured = dir
        .parent()
        .and_then(crate::host_exec::configured_gjc_from_dir);
    crate::host_exec::resolve_gjc(configured.as_deref()).ok()
}

async fn sync_launchd(dir: &Path, item: &Value) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Ok(());
    }
    let id = item.get("id").and_then(Value::as_str).unwrap_or("");
    if !safe_id(id) {
        return Err("invalid automation id".into());
    }
    let label = native_label(id);
    let agents = agents_dir().ok_or_else(|| "LaunchAgents directory unavailable".to_string())?;
    fs::create_dir_all(&agents)
        .map_err(|error| format!("create LaunchAgents directory: {error}"))?;
    remove_legacy_native_plist(&agents, dir, id).await;
    let plist_path = agents.join(format!("{label}.plist"));
    let config_path = dir.join(format!("config-{id}.json"));
    let enabled = item.get("enabled").and_then(Value::as_bool).unwrap_or(false);
    if !enabled {
        if plist_path.exists() {
            if let Err(error) = run_launchctl(&["unload", &plist_path.to_string_lossy()]).await {
                eprintln!("automation launchctl unload failed: {error}");
            }
        }
        remove_file_if_exists(&plist_path)?;
        remove_file_if_exists(&config_path)?;
        return Ok(());
    }
    let mut config = json!({
        "automationId": id,
        "directory": dir.to_string_lossy(),
    });
    if let Some(gjc) = worker_gjc_executable(dir) {
        if let Some(object) = config.as_object_mut() {
            object.insert("gjcExecutable".into(), json!(gjc.to_string_lossy()));
        }
    }
    atomic_write(
        &config_path,
        &serde_json::to_string(&config).map_err(|error| format!("serialize worker config: {error}"))?,
    )?;
    let executable = std::env::current_exe()
        .map_err(|error| format!("current executable unavailable: {error}"))?;
    let plist = plist_for(
        &label,
        &executable.to_string_lossy(),
        &config_path.to_string_lossy(),
        item.get("schedule").unwrap_or(&Value::Null),
    );
    let existing = fs::read_to_string(&plist_path).unwrap_or_default();
    if existing == plist {
        return Ok(());
    }
    if plist_path.exists() {
        if let Err(error) = run_launchctl(&["unload", &plist_path.to_string_lossy()]).await {
            eprintln!("automation launchctl unload failed: {error}");
        }
    }
    atomic_write(&plist_path, &plist)?;
    if let Err(error) = run_launchctl(&["load", &plist_path.to_string_lossy()]).await {
        let _ = remove_file_if_exists(&plist_path);
        let _ = remove_file_if_exists(&config_path);
        return Err(error);
    }
    Ok(())
}

async fn prune_launchd(dir: &Path, defs: &[Value]) {
    if !cfg!(target_os = "macos") {
        return;
    }
    let keep: HashSet<String> = defs
        .iter()
        .filter_map(|item| item.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    if let Some(agents) = agents_dir() {
        if let Ok(entries) = fs::read_dir(&agents) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                let path = entry.path();
                let contents = if name.starts_with(LEGACY_LABEL_PREFIX) || name.starts_with(OLD_NATIVE_LABEL_PREFIX) {
                    fs::read_to_string(&path).ok()
                } else {
                    None
                };
                let running = name
                    .strip_prefix(OLD_NATIVE_LABEL_PREFIX)
                    .and_then(|rest| rest.strip_suffix(".plist"))
                    .is_some_and(|id| run_in_progress(dir, id));
                if running || !stale_plist(&name, contents.as_deref(), &keep) {
                    continue;
                }
                unload_and_remove(&path).await;
            }
        }
    }
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(id) = name
                .strip_prefix("config-")
                .and_then(|rest| rest.strip_suffix(".json"))
            else {
                continue;
            };
            if safe_id(id) && keep.contains(id) {
                continue;
            }
            if let Err(error) = remove_file_if_exists(&entry.path()) {
                eprintln!("automation stale worker config cleanup failed: {error}");
            }
        }
    }
}

pub async fn resync_all(app: &AppHandle) -> Result<usize, String> {
    let dir = automation_dir(app)?;
    let _guard = lock_definitions(&dir, DEFINITIONS_LOCK_WAIT_MS).await?;
    let defs = read_defs(&dir)?;
    for item in &defs {
        if let Err(error) = sync_launchd(&dir, item).await {
            eprintln!("automation launchd sync failed: {error}");
        }
    }
    prune_launchd(&dir, &defs).await;
    Ok(defs.len())
}

#[tauri::command]
pub async fn native_automation_resync(
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<usize, String> {
    if window.label() != crate::lifecycle::MAIN_WINDOW {
        return Err("Automations are only available from the main window".into());
    }
    resync_all(&app).await
}

fn skipped_run(item: &Value, trigger: &str, scheduled_for: Option<&str>, reason: &str) -> Value {
    let at = now_iso();
    let mut run = json!({
        "id": new_id("r"),
        "automationId": item.get("id").cloned().unwrap_or(Value::Null),
        "status": "skipped",
        "trigger": trigger,
        "reason": reason,
        "startedAt": at,
        "finishedAt": at,
        "exitCode": null,
        "output": "",
        "error": reason,
    });
    if let Some(scheduled_for) = scheduled_for {
        if let Some(object) = run.as_object_mut() {
            object.insert("scheduledFor".into(), json!(scheduled_for));
        }
    }
    run
}

fn write_skipped_run(dir: &Path, run: &Value) {
    if let Err(error) = write_run(dir, run) {
        eprintln!("automation run could not be saved: {error}");
    }
}

fn tail_text(value: &str) -> String {
    if value.chars().count() <= MAX_OUTPUT {
        return value.to_string();
    }
    value
        .chars()
        .skip(value.chars().count().saturating_sub(MAX_OUTPUT))
        .collect()
}

async fn record_outcome(dir: &Path, run: &mut Value) -> Result<(), String> {
    let failed = run.get("status").and_then(Value::as_str) == Some("failed");
    let automation_id = run
        .get("automationId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let scheduled_trigger = matches!(
        run.get("trigger").and_then(Value::as_str),
        Some("scheduled" | "catch-up")
    );
    let guard = lock_definitions_with_retries(dir, OUTCOME_LOCK_WAIT_MS, OUTCOME_LOCK_TRIES).await?;
    let mut defs = read_defs(dir)?;
    let Some(index) = defs.iter().position(|item| {
        item.get("id").and_then(Value::as_str) == Some(automation_id.as_str())
    }) else {
        return Ok(());
    };
    let enabled = defs[index]
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let previous = defs[index]
        .get("consecutiveFailures")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let consecutive = if failed { previous + 1 } else { 0 };
    let disable = failed && enabled && consecutive >= FAILURE_LIMIT;
    if failed {
        if let Some(object) = run.as_object_mut() {
            object.insert(
                "failureReport".into(),
                Value::String(
                    if disable {
                        "disabled"
                    } else if consecutive == 1 {
                        "first"
                    } else {
                        "repeat"
                    }
                    .into(),
                ),
            );
        }
    }
    let desired_next: Option<Option<String>> = if disable {
        Some(None)
    } else if enabled && scheduled_trigger {
        match defs[index]
            .get("schedule")
            .ok_or_else(|| "invalid schedule".to_string())
            .and_then(Schedule::from_value)
            .and_then(|schedule| next_run_at(&schedule))
        {
            Ok(next) => Some(Some(next)),
            Err(error) => {
                eprintln!("automation next run could not be calculated: {error}");
                None
            }
        }
    } else {
        None
    };
    let previous_next = defs[index].get("nextRunAt").cloned().unwrap_or(Value::Null);
    let mut changed = false;
    let mut disabled_item = None;
    {
        let Some(object) = defs[index].as_object_mut() else {
            return Err("automation definition is not an object".into());
        };
        if previous != consecutive {
            object.insert("consecutiveFailures".into(), json!(consecutive));
            changed = true;
        }
        if disable {
            object.insert("enabled".into(), json!(false));
            object.insert("disabledReason".into(), json!("consecutive-failures"));
            object.insert("nextRunAt".into(), Value::Null);
            object.insert("updatedAt".into(), json!(now_iso()));
            changed = true;
        } else if let Some(next) = desired_next {
            let next_value = next.map(Value::String).unwrap_or(Value::Null);
            if previous_next != next_value {
                object.insert("nextRunAt".into(), next_value);
                changed = true;
            }
        }
        if disable {
            disabled_item = Some(Value::Object(object.clone()));
        }
    }
    if changed {
        write_defs(dir, &defs)?;
    }
    if let Some(disabled_item) = disabled_item {
        if let Err(error) = sync_launchd(dir, &disabled_item).await {
            eprintln!("자동화가 꺼졌지만 예약 해제에 실패했습니다: {error}");
        }
    }
    drop(guard);
    Ok(())
}

async fn advance_next_run_at(dir: &Path, automation_id: &str) -> Result<(), String> {
    let guard = lock_definitions_with_retries(dir, OUTCOME_LOCK_WAIT_MS, OUTCOME_LOCK_TRIES).await?;
    let mut defs = read_defs(dir)?;
    let Some(index) = defs.iter().position(|item| {
        item.get("id").and_then(Value::as_str) == Some(automation_id)
    }) else {
        return Ok(());
    };
    if defs[index].get("enabled").and_then(Value::as_bool) != Some(true) {
        return Ok(());
    }
    let schedule = Schedule::from_value(
        defs[index]
            .get("schedule")
            .ok_or_else(|| "invalid schedule".to_string())?,
    )?;
    let next = next_run_at(&schedule)?;
    let previous = defs[index]
        .get("nextRunAt")
        .and_then(Value::as_str)
        .unwrap_or("");
    if previous != next {
        if let Some(object) = defs[index].as_object_mut() {
            object.insert("nextRunAt".into(), json!(next));
        }
        write_defs(dir, &defs)?;
    }
    drop(guard);
    Ok(())
}

async fn fail_stale_runs(dir: &Path, automation_id: &str) {
    let runs = read_runs(dir);
    for mut run in runs.into_iter().filter(|run| {
        run.get("automationId").and_then(Value::as_str) == Some(automation_id)
            && run.get("status").and_then(Value::as_str) == Some("running")
    }) {
        if let Some(object) = run.as_object_mut() {
            object.insert("status".into(), json!("failed"));
            object.insert("finishedAt".into(), json!(now_iso()));
            object.insert(
                "error".into(),
                json!("이전 실행이 완료되지 않은 채 종료되었습니다."),
            );
        }
        if let Err(error) = record_outcome(dir, &mut run).await {
            eprintln!("automation stale outcome could not be recorded: {error}");
        }
        if let Err(error) = write_run(dir, &run) {
            eprintln!("automation stale run could not be saved: {error}");
        }
    }
}

enum GjcEvent {
    TurnStart,
    AssistantMessage { text: String, has_tool_calls: bool },
    AgentFailed(String),
    Other,
}

fn parse_gjc_event(line: &str) -> GjcEvent {
    let Ok(value) = serde_json::from_str::<Value>(line) else {
        return GjcEvent::Other;
    };
    match value.get("type").and_then(Value::as_str) {
        Some("turn_start") => GjcEvent::TurnStart,
        Some("message_end") => {
            let Some(message) = value.get("message") else {
                return GjcEvent::Other;
            };
            if message.get("role").and_then(Value::as_str) != Some("assistant") {
                return GjcEvent::Other;
            }
            let content = message.get("content").and_then(Value::as_array);
            let has_tool_calls = content.is_some_and(|parts| {
                parts.iter().any(|part| {
                    part.get("type").and_then(Value::as_str) == Some("toolCall")
                })
            });
            let text = content
                .map(|parts| {
                    parts
                        .iter()
                        .filter_map(|part| {
                            if part.get("type").and_then(Value::as_str) == Some("text") {
                                part.get("text").and_then(Value::as_str)
                            } else {
                                None
                            }
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_default();
            GjcEvent::AssistantMessage {
                text,
                has_tool_calls,
            }
        }
        Some("agent_failed") => GjcEvent::AgentFailed(
            value
                .get("error")
                .and_then(|error| error.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        ),
        _ => GjcEvent::Other,
    }
}

struct GjcChildResult {
    code: Option<i32>,
    output: String,
    error: Option<String>,
    stderr: String,
}

async fn terminate_child(child: &mut tokio::process::Child) -> Option<i32> {
    #[cfg(unix)]
    {
        if let Some(pid) = child.id() {
            let _ = Command::new("/bin/kill")
                .args(["-TERM", &pid.to_string()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await;
        }
    }
    let waited = tokio::time::timeout(KILL_GRACE, child.wait()).await;
    match waited {
        Ok(Ok(status)) => status.code(),
        _ => {
            let _ = child.start_kill();
            match child.wait().await {
                Ok(status) => status.code(),
                Err(_) => None,
            }
        }
    }
}

async fn run_gjc_child(mut child: tokio::process::Child, max_steps: u64) -> GjcChildResult {
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        let _ = child.start_kill();
        let _ = child.wait().await;
        return GjcChildResult {
            code: None,
            output: String::new(),
            error: Some("GJC output pipes unavailable".into()),
            stderr: String::new(),
        };
    };
    let (sender, mut receiver) = mpsc::unbounded_channel::<String>();
    let stdout_task = tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut buffer = Vec::new();
        loop {
            buffer.clear();
            match reader.read_until(b'\n', &mut buffer).await {
                Ok(0) => break,
                Ok(_) => {
                    let line = String::from_utf8_lossy(&buffer);
                    let trimmed = line.trim();
                    if !trimmed.is_empty()
                        && sender.send(trimmed.to_string()).is_err()
                    {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });
    let mut stderr_task = tokio::spawn(async move {
        let mut reader = BufReader::new(stderr);
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            match reader.read(&mut chunk).await {
                Ok(0) => break,
                Ok(count) => {
                    bytes.extend_from_slice(&chunk[..count]);
                    if bytes.len() > MAX_OUTPUT * 4 {
                        let cut = bytes.len() - MAX_OUTPUT * 4;
                        bytes.drain(..cut);
                    }
                }
                Err(_) => break,
            }
        }
        tail_text(&String::from_utf8_lossy(&bytes))
    });
    let deadline = tokio::time::Instant::now() + RUN_TIMEOUT;
    let sleep = tokio::time::sleep_until(deadline);
    tokio::pin!(sleep);
    let mut steps = 0u64;
    let mut reached_cap = false;
    let mut limit_hit = false;
    let mut timeout_hit = false;
    let mut event_error = None;
    let mut output = String::new();
    let mut code = None;
    let mut wait_error = None;
    loop {
        tokio::select! {
            _ = &mut sleep => {
                timeout_hit = true;
                break;
            }
            line = receiver.recv() => {
                match line {
                    None => break,
                    Some(line) => {
                        match parse_gjc_event(&line) {
                            GjcEvent::TurnStart => {
                                if reached_cap || steps >= max_steps {
                                    limit_hit = true;
                                    break;
                                }
                            }
                            GjcEvent::AssistantMessage { text, has_tool_calls } => {
                                steps += 1;
                                if !text.is_empty() {
                                    output = text;
                                }
                                if steps >= max_steps {
                                    reached_cap = true;
                                    if has_tool_calls {
                                        limit_hit = true;
                                        break;
                                    }
                                }
                            }
                            GjcEvent::AgentFailed(message) => {
                                if !message.is_empty() {
                                    event_error = Some(message);
                                }
                            }
                            GjcEvent::Other => {}
                        }
                    }
                }
            }
        }
    }
    if timeout_hit || limit_hit {
        code = terminate_child(&mut child).await;
    } else {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            timeout_hit = true;
            code = terminate_child(&mut child).await;
        } else {
            match tokio::time::timeout(remaining, child.wait()).await {
                Ok(Ok(status)) => code = status.code(),
                Ok(Err(error)) => wait_error = Some(format!("GJC failed: {error}")),
                Err(_) => {
                    timeout_hit = true;
                    code = terminate_child(&mut child).await;
                }
            }
        }
    }
    stdout_task.abort();
    let _ = stdout_task.await;
    let stderr = match tokio::time::timeout(Duration::from_secs(2), &mut stderr_task).await {
        Ok(Ok(text)) => text,
        _ => {
            stderr_task.abort();
            String::new()
        }
    };
    let error = if limit_hit {
        Some(format!("스텝 상한 {max_steps}회에 도달해 실행을 중지했습니다."))
    } else if timeout_hit {
        Some(format!(
            "automation exceeded {}ms and was terminated",
            RUN_TIMEOUT.as_millis()
        ))
    } else {
        wait_error.or(event_error)
    };
    GjcChildResult {
        code,
        output: tail_text(&output),
        error,
        stderr,
    }
}

async fn execute_automation(
    dir: &Path,
    item: &Value,
    trigger: &str,
    scheduled_for: Option<&str>,
    reason: Option<&str>,
    gjc_override: Option<&Path>,
) -> Value {
    let id = item.get("id").and_then(Value::as_str).unwrap_or("");
    let lock = dir.join(format!(".run-{id}.lock"));
    let run_guard = match acquire_lock(&lock, id, Duration::ZERO).await {
        Ok(Some(guard)) => guard,
        Ok(None) => {
            let run = skipped_run(
                item,
                trigger,
                scheduled_for,
                "이전 실행이 아직 진행 중입니다.",
            );
            write_skipped_run(dir, &run);
            return run;
        }
        Err(error) => {
            let run = skipped_run(
                item,
                trigger,
                scheduled_for,
                &format!("실행 잠금을 만들 수 없습니다: {error}"),
            );
            write_skipped_run(dir, &run);
            return run;
        }
    };
    let mut current_item = item.clone();
    if run_guard.recovered_stale {
        fail_stale_runs(dir, id).await;
        if let Ok(defs) = read_defs(dir) {
            if let Some(updated) = defs
                .iter()
                .find(|candidate| candidate.get("id").and_then(Value::as_str) == Some(id))
            {
                current_item = updated.clone();
            }
        }
        if trigger != "manual"
            && current_item.get("enabled").and_then(Value::as_bool) != Some(true)
        {
            let reason = if current_item.get("disabledReason").and_then(Value::as_str)
                == Some("consecutive-failures")
            {
                "연속 실패로 꺼진 자동화입니다."
            } else {
                "자동화가 비활성화되어 있습니다."
            };
            let run = skipped_run(&current_item, trigger, scheduled_for, reason);
            write_skipped_run(dir, &run);
            return run;
        }
    }
    let item = &current_item;
    let max_steps = resolve_max_steps(item);
    let mut run = json!({
        "id": new_id("r"),
        "automationId": id,
        "status": "running",
        "trigger": trigger,
        "stepLimit": {"max": max_steps, "enforced": true},
        "startedAt": now_iso(),
        "finishedAt": null,
        "exitCode": null,
        "output": "",
        "error": "",
    });
    if let Some(object) = run.as_object_mut() {
        if let Some(scheduled_for) = scheduled_for {
            object.insert("scheduledFor".into(), json!(scheduled_for));
        }
        if let Some(reason) = reason {
            object.insert("reason".into(), json!(reason));
        }
    }
    if let Err(error) = write_run(dir, &run) {
        let mut failed = json!({
            "id": new_id("r"),
            "automationId": id,
            "status": "failed",
            "trigger": trigger,
            "startedAt": now_iso(),
            "finishedAt": now_iso(),
            "exitCode": null,
            "output": "",
            "error": error,
        });
        if let Some(object) = failed.as_object_mut() {
            if let Some(scheduled_for) = scheduled_for {
                object.insert("scheduledFor".into(), json!(scheduled_for));
            }
            if let Some(reason) = reason {
                object.insert("reason".into(), json!(reason));
            }
        }
        return failed;
    }
    let prompt = item.get("prompt").and_then(Value::as_str).unwrap_or("").trim_end();
    let full_prompt = format!("{prompt}\n\n{LAST_STEP_NOTICE}");
    let mut args: Vec<String> = vec!["--print".into(), "--mode".into(), "json".into()];
    if let Some(profile) = item
        .get("modelProfile")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        args.push("--mpreset".into());
        args.push(profile.into());
    }
    if let Some(thinking) = item
        .get("thinking")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        args.push("--thinking".into());
        args.push(thinking.into());
    }
    if item.get("worktree").and_then(Value::as_bool).unwrap_or(false) {
        args.push("--worktree".into());
    }
    args.push(full_prompt);
    let workspace = item
        .get("workspace")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let resolved = match gjc_override {
        Some(path) if path.is_absolute() && path.is_file() => Ok(path.to_path_buf()),
        _ => {
            let configured = dir
                .parent()
                .and_then(crate::host_exec::configured_gjc_from_dir);
            crate::host_exec::resolve_gjc(configured.as_deref())
        }
    };
    let outcome = match resolved {
        Err(error) => Err(error),
        Ok(program) => {
            let spawned = Command::new(&program)
                .args(&args)
                .current_dir(&workspace)
                .env_clear()
                .envs(crate::omp_child_environment())
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true)
                .spawn();
            match spawned {
                Err(error) => Err(format!("failed to start GJC: {error}")),
                Ok(child) => {
                    if let Err(error) = run_guard.set_child_pid(child.id()) {
                        eprintln!("automation lock owner update failed: {error}");
                    }
                    Ok(run_gjc_child(child, max_steps).await)
                }
            }
        }
    };
    if let Some(object) = run.as_object_mut() {
        match outcome {
            Ok(result) => {
                let success = result.error.is_none() && result.code == Some(0);
                object.insert(
                    "status".into(),
                    json!(if success { "completed" } else { "failed" }),
                );
                object.insert("exitCode".into(), json!(result.code));
                object.insert("output".into(), json!(result.output));
                object.insert(
                    "error".into(),
                    json!(if success {
                        String::new()
                    } else {
                        result
                            .error
                            .or_else(|| {
                                let stderr = result.stderr.trim();
                                if stderr.is_empty() {
                                    None
                                } else {
                                    Some(stderr.to_string())
                                }
                            })
                            .unwrap_or_else(|| match result.code {
                                Some(code) => format!("GJC exited with code {code}"),
                                None => "GJC terminated without a successful exit".to_string(),
                            })
                    }),
                );
            }
            Err(error) => {
                object.insert("status".into(), json!("failed"));
                object.insert("exitCode".into(), Value::Null);
                object.insert("output".into(), json!(""));
                object.insert("error".into(), json!(error));
            }
        }
        object.insert("finishedAt".into(), json!(now_iso()));
    }
    if let Err(error) = record_outcome(dir, &mut run).await {
        eprintln!("자동화 실행 결과를 기록하지 못했습니다: {error}");
    }
    if let Err(error) = write_run(dir, &run) {
        eprintln!("자동화 실행 기록을 저장하지 못했습니다: {error}");
    }
    drop(run_guard);
    run
}

fn read_worker_config(config_path: &str) -> Result<(String, PathBuf, Option<PathBuf>), String> {
    let path = PathBuf::from(config_path);
    if !path.is_absolute() {
        return Err("worker config path must be absolute".into());
    }
    let meta = fs::metadata(&path).map_err(|error| format!("worker config unavailable: {error}"))?;
    if meta.len() > 128 * 1024 {
        return Err("worker config is too large".into());
    }
    let raw = fs::read_to_string(&path).map_err(|error| format!("read worker config: {error}"))?;
    let config: Value =
        serde_json::from_str(&raw).map_err(|error| format!("invalid worker config: {error}"))?;
    let directory = config
        .get("directory")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| "worker config is missing directory".to_string())?;
    let id = config
        .get("automationId")
        .and_then(Value::as_str)
        .or_else(|| {
            config
                .get("automation")
                .and_then(|automation| automation.get("id"))
                .and_then(Value::as_str)
        })
        .ok_or_else(|| "worker config is missing automation id".to_string())?;
    if !safe_id(id) {
        return Err("invalid automation id".into());
    }
    let gjc_executable = config
        .get("gjcExecutable")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute());
    Ok((id.to_string(), directory, gjc_executable))
}

fn already_covered(dir: &Path, automation_id: &str, scheduled_for: &str) -> bool {
    read_runs(dir).into_iter().any(|run| {
        run.get("automationId").and_then(Value::as_str) == Some(automation_id)
            && run.get("scheduledFor").and_then(Value::as_str) == Some(scheduled_for)
            && run.get("status").and_then(Value::as_str) != Some("skipped")
    })
}

pub async fn run_automation_config(config_path: &str) -> Result<(), String> {
    let (id, directory, gjc_executable) = read_worker_config(config_path)?;
    let defs = read_defs(&directory)?;
    let item = defs
        .iter()
        .find(|candidate| candidate.get("id").and_then(Value::as_str) == Some(id.as_str()))
        .cloned()
        .ok_or_else(|| "automation not found".to_string())?;
    validate_item(&item)?;
    if item.get("enabled").and_then(Value::as_bool) != Some(true) {
        let reason = if item.get("disabledReason").and_then(Value::as_str)
            == Some("consecutive-failures")
        {
            "연속 실패로 꺼진 자동화입니다."
        } else {
            "자동화가 비활성화되어 있습니다."
        };
        let run = skipped_run(&item, "scheduled", None, reason);
        write_run(&directory, &run)?;
        return Ok(());
    }
    let schedule = Schedule::from_value(
        item.get("schedule")
            .ok_or_else(|| "invalid schedule".to_string())?,
    )?;
    let plan = run_plan(&schedule)?;
    match plan.kind {
        RunPlanKind::MissedWindow => {
            let reason = plan
                .reason
                .as_deref()
                .unwrap_or("7일이 지난 놓친 실행은 보충하지 않습니다.");
            let run = skipped_run(&item, "catch-up", Some(&plan.scheduled_for), reason);
            write_run(&directory, &run)?;
            if let Err(error) = advance_next_run_at(&directory, &id).await {
                eprintln!("automation next run update failed: {error}");
            }
        }
        RunPlanKind::CatchUp => {
            if already_covered(&directory, &id, &plan.scheduled_for) {
                let run = skipped_run(
                    &item,
                    "catch-up",
                    Some(&plan.scheduled_for),
                    "이미 보충 실행된 예약입니다.",
                );
                write_run(&directory, &run)?;
                if let Err(error) = advance_next_run_at(&directory, &id).await {
                    eprintln!("automation next run update failed: {error}");
                }
                return Ok(());
            }
            execute_automation(
                &directory,
                &item,
                "catch-up",
                Some(&plan.scheduled_for),
                plan.reason.as_deref(),
                gjc_executable.as_deref(),
            )
            .await;
        }
        RunPlanKind::Scheduled => {
            execute_automation(
                &directory,
                &item,
                "scheduled",
                Some(&plan.scheduled_for),
                plan.reason.as_deref(),
                gjc_executable.as_deref(),
            )
            .await;
        }
    }
    Ok(())
}

fn normalize_item(item: &mut Value, creating: bool) -> Result<(), String> {
    let schedule = Schedule::from_value(
        item.get("schedule")
            .ok_or_else(|| "invalid schedule".to_string())?,
    )?;
    let enabled = item.get("enabled").and_then(Value::as_bool).unwrap_or(false);
    let next = if enabled {
        Some(next_run_at(&schedule)?)
    } else {
        None
    };
    let Some(object) = item.as_object_mut() else {
        return Err("automation must be an object".into());
    };
    object.insert(
        "nextRunAt".into(),
        next.map(Value::String).unwrap_or(Value::Null),
    );
    if creating {
        object.insert("consecutiveFailures".into(), json!(0));
    }
    if enabled {
        object.remove("disabledReason");
    }
    Ok(())
}

#[tauri::command]
pub async fn native_automation_list(app: AppHandle) -> Result<Vec<Value>, String> {
    let dir = automation_dir(&app)?;
    let _guard = lock_definitions(&dir, DEFINITIONS_LOCK_WAIT_MS).await?;
    let mut defs = read_defs(&dir)?;
    for item in &defs {
        if let Err(error) = sync_launchd(&dir, item).await {
            eprintln!("automation launchd sync failed: {error}");
        }
    }
    prune_launchd(&dir, &defs).await;
    defs.sort_by(|left, right| {
        let left_at = left.get("updatedAt").and_then(Value::as_str).unwrap_or("");
        let right_at = right.get("updatedAt").and_then(Value::as_str).unwrap_or("");
        right_at.cmp(left_at)
    });
    Ok(defs)
}

#[tauri::command]
pub async fn native_automation_create(app: AppHandle, item: Value) -> Result<Value, String> {
    validate_item(&item)?;
    let dir = automation_dir(&app)?;
    let guard = lock_definitions(&dir, DEFINITIONS_LOCK_WAIT_MS).await?;
    let mut defs = read_defs(&dir)?;
    let id = item
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if defs
        .iter()
        .any(|candidate| candidate.get("id").and_then(Value::as_str) == Some(id.as_str()))
    {
        return Err("automation already exists".into());
    }
    let mut item = item;
    normalize_item(&mut item, true)?;
    defs.push(item.clone());
    write_defs(&dir, &defs)?;
    if let Err(error) = sync_launchd(&dir, &item).await {
        defs.retain(|candidate| {
            candidate.get("id").and_then(Value::as_str) != Some(id.as_str())
        });
        if let Err(rollback) = write_defs(&dir, &defs) {
            eprintln!("automation create rollback failed: {rollback}");
        }
        return Err(error);
    }
    drop(guard);
    Ok(item)
}

#[tauri::command]
pub async fn native_automation_set_enabled(
    app: AppHandle,
    id: String,
    enabled: bool,
) -> Result<Value, String> {
    if !safe_id(&id) {
        return Err("invalid automation id".into());
    }
    let dir = automation_dir(&app)?;
    let guard = lock_definitions(&dir, DEFINITIONS_LOCK_WAIT_MS).await?;
    let mut defs = read_defs(&dir)?;
    let index = defs
        .iter()
        .position(|candidate| candidate.get("id").and_then(Value::as_str) == Some(id.as_str()))
        .ok_or_else(|| "automation not found".to_string())?;
    let previous = defs[index].clone();
    let schedule = Schedule::from_value(
        previous
            .get("schedule")
            .ok_or_else(|| "invalid schedule".to_string())?,
    )?;
    let next = if enabled {
        Some(next_run_at(&schedule)?)
    } else {
        None
    };
    let mut item = previous.clone();
    let Some(object) = item.as_object_mut() else {
        return Err("automation definition is not an object".into());
    };
    object.insert("enabled".into(), json!(enabled));
    object.insert("updatedAt".into(), json!(now_iso()));
    object.insert(
        "nextRunAt".into(),
        next.map(Value::String).unwrap_or(Value::Null),
    );
    if enabled {
        object.insert("consecutiveFailures".into(), json!(0));
        object.remove("disabledReason");
    }
    defs[index] = item.clone();
    write_defs(&dir, &defs)?;
    if let Err(error) = sync_launchd(&dir, &item).await {
        defs[index] = previous.clone();
        if let Err(rollback) = write_defs(&dir, &defs) {
            eprintln!("automation toggle rollback failed: {rollback}");
        }
        if let Err(rollback) = sync_launchd(&dir, &previous).await {
            eprintln!("automation toggle launchd rollback failed: {rollback}");
        }
        return Err(error);
    }
    drop(guard);
    Ok(item)
}

#[tauri::command]
pub async fn native_automation_update(app: AppHandle, item: Value) -> Result<Value, String> {
    validate_item(&item)?;
    let dir = automation_dir(&app)?;
    let guard = lock_definitions(&dir, DEFINITIONS_LOCK_WAIT_MS).await?;
    let mut defs = read_defs(&dir)?;
    let id = item.get("id").and_then(Value::as_str).unwrap_or("");
    let index = defs
        .iter()
        .position(|candidate| candidate.get("id").and_then(Value::as_str) == Some(id))
        .ok_or_else(|| "automation not found".to_string())?;
    let previous = defs[index].clone();
    let mut item = item;
    let was_disabled_for_failures = previous
        .get("disabledReason")
        .and_then(Value::as_str)
        == Some("consecutive-failures");
    let enabling = previous.get("enabled").and_then(Value::as_bool) != Some(true)
        && item.get("enabled").and_then(Value::as_bool) == Some(true);
    if enabling && was_disabled_for_failures {
        if let Some(object) = item.as_object_mut() {
            object.insert("consecutiveFailures".into(), json!(0));
        }
    }
    normalize_item(&mut item, false)?;
    defs[index] = item.clone();
    write_defs(&dir, &defs)?;
    if let Err(error) = sync_launchd(&dir, &item).await {
        defs[index] = previous.clone();
        if let Err(rollback) = write_defs(&dir, &defs) {
            eprintln!("automation update rollback failed: {rollback}");
        }
        if let Err(rollback) = sync_launchd(&dir, &previous).await {
            eprintln!("automation update launchd rollback failed: {rollback}");
        }
        return Err(error);
    }
    drop(guard);
    Ok(item)
}

#[tauri::command]
pub async fn native_automation_delete(app: AppHandle, id: String) -> Result<(), String> {
    if !safe_id(&id) {
        return Err("invalid automation id".into());
    }
    let dir = automation_dir(&app)?;
    let guard = lock_definitions(&dir, DEFINITIONS_LOCK_WAIT_MS).await?;
    let mut defs = read_defs(&dir)?;
    let before = defs.len();
    defs.retain(|candidate| candidate.get("id").and_then(Value::as_str) != Some(id.as_str()));
    remove_launchd_file(&dir, &id).await;
    if defs.len() != before {
        write_defs(&dir, &defs)?;
    }
    drop(guard);
    Ok(())
}

#[tauri::command]
pub async fn native_automation_runs(
    app: AppHandle,
    automation_id: Option<String>,
) -> Result<Vec<Value>, String> {
    let dir = automation_dir(&app)?;
    let runs = read_runs(&dir);
    Ok(match automation_id {
        Some(id) if !id.is_empty() => runs
            .into_iter()
            .filter(|run| run.get("automationId").and_then(Value::as_str) == Some(id.as_str()))
            .collect(),
        _ => runs,
    })
}

#[tauri::command]
pub async fn native_automation_run_now(app: AppHandle, id: String) -> Result<Value, String> {
    if !safe_id(&id) {
        return Err("invalid automation id".into());
    }
    let dir = automation_dir(&app)?;
    let defs = read_defs(&dir)?;
    let item = defs
        .iter()
        .find(|candidate| candidate.get("id").and_then(Value::as_str) == Some(id.as_str()))
        .ok_or_else(|| "automation not found".to_string())?
        .clone();
    Ok(execute_automation(&dir, &item, "manual", None, None, None).await)
}

#[cfg(test)]
mod launchd_ownership_tests {
    use super::*;

    const ELECTRON_PLIST: &str = "<?xml version=\"1.0\"?><plist><dict><key>Label</key><string>com.gajae.automation.abc</string><key>ProgramArguments</key><array><string>/Applications/Themis.app/Contents/MacOS/Themis</string><string>/Applications/Themis.app/Contents/Resources/app/dist-electron/automation-worker.js</string><string>/data/config-abc.json</string></array><key>EnvironmentVariables</key><dict><key>ELECTRON_RUN_AS_NODE</key><string>1</string></dict></dict></plist>";

    fn keep(ids: &[&str]) -> HashSet<String> {
        ids.iter().map(|id| id.to_string()).collect()
    }

    #[test]
    fn electron_schedules_are_never_stale() {
        assert!(!stale_plist(
            "com.gajae.automation.abc.plist",
            Some(ELECTRON_PLIST),
            &keep(&[])
        ));
        assert!(!stale_plist("com.gajae.automation.abc.plist", None, &keep(&[])));
        assert!(!stale_plist("com.example.other.plist", Some("<plist/>"), &keep(&[])));
        assert!(!stale_plist("notes.txt", None, &keep(&[])));
    }

    #[test]
    fn native_schedules_are_pruned_only_when_unknown() {
        assert!(stale_plist(
            "dev.themis.native.automation.gone.plist",
            None,
            &keep(&["abc"])
        ));
        assert!(!stale_plist(
            "dev.themis.native.automation.abc.plist",
            None,
            &keep(&["abc"])
        ));
        assert!(stale_plist(
            "dev.themis.native.automation.bad id.plist",
            None,
            &keep(&["bad id"])
        ));
    }

    #[test]
    fn legacy_native_plists_migrate_to_the_new_label() {
        let generated = plist_for(
            "com.gajae.automation.abc",
            "/Applications/Peacock Native.app/Contents/MacOS/themis-native",
            "/data/config-abc.json",
            &json!({"kind": "daily", "time": "09:00"}),
        );
        assert!(plist_is_native_owned(&generated.replace(
            &format!("<key>{OWNER_KEY}</key><string>{OWNER_VALUE}</string>"),
            ""
        )));
        for name in ["com.gajae.automation.abc.plist", "dev.peacock.native.automation.abc.plist"] {
            assert!(stale_plist(name, Some(&generated), &keep(&["abc"])), "{name}");
            assert!(!stale_plist(name, Some(ELECTRON_PLIST), &keep(&["abc"])), "{name}");
        }
        assert!(!plist_is_native_owned(ELECTRON_PLIST));
    }

    #[test]
    fn a_live_run_is_told_from_a_dead_one() {
        let dir = std::env::temp_dir().join(new_id("themis-automation-run-"));
        fs::create_dir_all(&dir).unwrap();
        assert!(!run_in_progress(&dir, "abc"));
        let mut owner = LockOwner {
            pid: std::process::id(),
            token: "t".into(),
            started_at: String::new(),
            automation_id: "abc".into(),
            child_pid: None,
        };
        assert!(create_lock(&dir.join(".run-abc.lock"), &owner).unwrap());
        assert!(run_in_progress(&dir, "abc"));
        assert!(!run_in_progress(&dir, "other"));
        owner.pid = i32::MAX as u32;
        write_lock_owner(&dir.join(".run-abc.lock"), &owner).unwrap();
        assert!(!run_in_progress(&dir, "abc"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn new_plists_carry_the_native_label_and_owner_marker() {
        let plist = plist_for(
            &native_label("abc"),
            "/App/bin",
            "/data/config-abc.json",
            &json!({"kind": "weekdays", "time": "08:30"}),
        );
        assert!(plist.contains("<string>dev.themis.native.automation.abc</string>"));
        assert!(plist.contains("<key>ThemisNativeOwner</key><string>dev.themis.native</string>"));
        assert!(plist.contains("<string>--run-automation</string>"));
        assert_eq!(legacy_label("abc"), "com.gajae.automation.abc");
        assert!(plist_is_native_owned(&plist));
    }
}
