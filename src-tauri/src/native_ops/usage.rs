use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, WebviewWindow};
use tokio::process::Command;

use super::{ensure_main, find_executable, run_command};

#[tauri::command]
pub async fn native_omp_config(
    window: WebviewWindow,
    app: AppHandle,
    args: Vec<String>,
    cwd: Option<String>,
) -> Result<String, String> {
    ensure_main(&window)?;
    let program = crate::host_exec::resolve_omp_for(&app)?;
    let mut full = vec!["config".to_string()];
    full.extend(args);
    let program_text = program.to_string_lossy().into_owned();
    let refs: Vec<&str> = full.iter().map(String::as_str).collect();
    let cwd_path = cwd.map(PathBuf::from).filter(|path| path.is_dir());
    let (stdout, stderr, code) = run_command(
        &program_text,
        &refs,
        cwd_path.as_deref(),
        Duration::from_secs(30),
    )
    .await?;
    if code != 0 {
        return Err(if stderr.trim().is_empty() {
            format!("omp config failed with exit {code}")
        } else {
            stderr.trim().to_string()
        });
    }
    Ok(stdout)
}

#[tauri::command]
pub async fn native_omp_version(window: WebviewWindow, app: AppHandle) -> Result<String, String> {
    ensure_main(&window)?;
    let program = crate::host_exec::resolve_omp_for(&app)?;
    let program_text = program.to_string_lossy().into_owned();
    let (stdout, stderr, code) =
        run_command(&program_text, &["--version"], None, Duration::from_secs(10)).await?;
    if code != 0 {
        return Err(if stderr.trim().is_empty() {
            format!("omp --version failed with exit {code}")
        } else {
            stderr.trim().to_string()
        });
    }
    Ok(stdout.trim().to_string())
}


pub(super) fn valid_tool_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
}

#[tauri::command]
pub async fn native_find_executable(
    window: WebviewWindow,
    name: String,
) -> Result<Option<String>, String> {
    ensure_main(&window)?;
    if !valid_tool_name(&name) {
        return Err("invalid executable name".into());
    }
    Ok(find_executable(&name).map(|path| path.to_string_lossy().into_owned()))
}

pub(super) async fn run_isolated_command(
    program: &str,
    args: &[String],
    cwd: Option<&Path>,
    timeout: Duration,
) -> Result<(String, String, i32), String> {
    let mut command = Command::new(program);
    command
        .args(args)
        .env(
            "PATH",
            crate::runtime_path(
                &std::env::var("PATH").unwrap_or_default(),
                std::env::var_os("HOME").map(PathBuf::from).as_deref(),
            ),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(directory) = cwd {
        command.current_dir(directory);
    }
    let child = command
        .spawn()
        .map_err(|error| format!("failed to start {program}: {error}"))?;
    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| format!("{program} timed out"))?
        .map_err(|error| format!("{program} failed: {error}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    Ok((stdout, stderr, output.status.code().unwrap_or(-1)))
}

#[tauri::command]
pub async fn native_program_version(
    window: WebviewWindow,
    program: String,
    args: Vec<String>,
) -> Result<String, String> {
    ensure_main(&window)?;
    let resolved = if program.contains('/') {
        let path = PathBuf::from(&program);
        if crate::is_executable_file(&path) {
            path
        } else {
            return Err(format!("{program} not found"));
        }
    } else {
        find_executable(&program).ok_or_else(|| format!("{program} not found"))?
    };
    let program_text = resolved.to_string_lossy().into_owned();
    let (stdout, stderr, code) = run_isolated_command(
        &program_text,
        &args,
        None,
        Duration::from_secs(5),
    )
    .await?;
    if code != 0 {
        return Err(if stderr.trim().is_empty() {
            format!("{program} --version failed with exit {code}")
        } else {
            stderr.trim().to_string()
        });
    }
    Ok(stdout.trim().to_string())
}

pub(super) fn gjc_stats_db_candidates(home: &Path) -> Vec<PathBuf> {
    let agent_dir = std::env::var_os("GJC_CODING_AGENT_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".gjc").join("agent"));
    let beside = agent_dir
        .parent()
        .map(|parent| parent.join("stats.db"))
        .unwrap_or_else(|| home.join(".gjc").join("stats.db"));
    vec![beside, home.join(".gjc").join("stats.db")]
}

#[tauri::command]
pub async fn native_gjc_json(
    window: WebviewWindow,
    app: AppHandle,
    args: Vec<String>,
    cwd: Option<String>,
) -> Result<String, String> {
    ensure_main(&window)?;
    let program = crate::host_exec::resolve_gjc_for(&app)?;
    let program_text = program.to_string_lossy().into_owned();
    let cwd_path = cwd.map(PathBuf::from).filter(|path| path.is_dir());
    let (stdout, stderr, code) = run_isolated_command(
        &program_text,
        &args,
        cwd_path.as_deref(),
        Duration::from_secs(30),
    )
    .await?;
    if code != 0 {
        return Err(if stderr.trim().is_empty() {
            format!("gjc failed with exit {code}")
        } else {
            stderr.trim().to_string()
        });
    }
    Ok(stdout)
}

#[tauri::command]
pub fn native_gjc_stats_db_path(
    window: WebviewWindow,
) -> Result<Option<String>, String> {
    ensure_main(&window)?;
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
        return Ok(None);
    };
    Ok(gjc_stats_db_candidates(&home)
        .into_iter()
        .find(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned()))
}

pub(super) fn validate_usage_sql(sql: &str) -> Result<String, String> {
    let trimmed = sql.trim().trim_end_matches(';').trim_end();
    if trimmed.is_empty() || trimmed.len() > 20_000 || trimmed.contains('\0') || trimmed.contains(';') {
        return Err("invalid sql".into());
    }
    if trimmed.contains("/*") || trimmed.contains("--") {
        return Err("invalid sql".into());
    }
    if trimmed.lines().any(|line| line.trim_start().starts_with('.')) {
        return Err("invalid sql".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    let is_select = lower.starts_with("select ") || lower.starts_with("select\n") || lower.starts_with("select\r");
    let is_schema = lower == "pragma table_info(messages)";
    if !is_select && !is_schema {
        return Err("invalid sql".into());
    }
    Ok(trimmed.to_string())
}

#[tauri::command]
pub async fn native_sqlite_json(
    window: WebviewWindow,
    db_path: String,
    sql: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let sql = validate_usage_sql(&sql)?;
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "home directory unavailable".to_string())?;
    let path = fs::canonicalize(&db_path).map_err(|error| format!("database unavailable: {error}"))?;
    if !path.is_file() {
        return Err("database is not a file".into());
    }
    let allowed = gjc_stats_db_candidates(&home)
        .into_iter()
        .filter_map(|candidate| fs::canonicalize(candidate).ok())
        .any(|candidate| candidate == path);
    if !allowed {
        return Err("database is not the GJC stats database".into());
    }
    let path_text = path.to_string_lossy().into_owned();
    let sqlite = find_executable("sqlite3")
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "/usr/bin/sqlite3".to_string());
    let args = vec![
        "-safe".to_string(),
        "-readonly".to_string(),
        "-json".to_string(),
        "-init".to_string(),
        "/dev/null".to_string(),
        "-cmd".to_string(),
        ".timeout 2000".to_string(),
        path_text,
        sql,
    ];
    let (stdout, stderr, code) = run_command(
        &sqlite,
        &args.iter().map(String::as_str).collect::<Vec<_>>(),
        None,
        Duration::from_secs(10),
    )
    .await?;
    if code != 0 {
        return Err(if stderr.trim().is_empty() {
            format!("sqlite3 failed with exit {code}")
        } else {
            stderr.trim().to_string()
        });
    }
    if stdout.trim().is_empty() {
        return Ok(json!([]));
    }
    serde_json::from_str(&stdout).map_err(|error| format!("sqlite3 returned invalid JSON: {error}"))
}

pub(super) fn session_content_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| {
                let object = block.as_object()?;
                if object.get("type").and_then(Value::as_str) == Some("text") {
                    object.get("text").and_then(Value::as_str)
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

pub(super) fn parse_session_file_text(text: &str) -> Value {
    let mut title = String::new();
    let mut items = Vec::new();
    let mut index = 0usize;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let record_type = record.get("type").and_then(Value::as_str).unwrap_or_default();
        if record_type == "title" {
            if let Some(value) = record.get("title").and_then(Value::as_str) {
                if !value.trim().is_empty() {
                    title = value.trim().to_string();
                }
            }
            continue;
        }
        if record_type != "message" {
            continue;
        }
        let Some(message) = record.get("message") else {
            continue;
        };
        let role = message
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if role.is_empty() {
            continue;
        }
        let content = message
            .get("content")
            .map(session_content_text)
            .unwrap_or_default();
        items.push(json!({
            "itemId": format!("history-{index}"),
            "role": role,
            "text": content,
        }));
        index += 1;
    }
    json!({"title": title, "items": items})
}

#[tauri::command]
pub async fn native_session_text(
    window: WebviewWindow,
    path: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "home directory unavailable".to_string())?;
    let root = home.join(".omp").join("agent").join("sessions");
    let root = fs::canonicalize(&root).map_err(|error| format!("sessions directory unavailable: {error}"))?;
    let resolved = fs::canonicalize(&path).map_err(|error| format!("session file unavailable: {error}"))?;
    if !resolved.starts_with(&root) {
        return Err("session file is outside the OMP sessions directory".into());
    }
    let info = fs::metadata(&resolved).map_err(|error| format!("read session metadata: {error}"))?;
    if info.len() > 64 * 1024 * 1024 {
        return Err("session file is too large to index".into());
    }
    let text = fs::read_to_string(&resolved).map_err(|error| format!("read session file: {error}"))?;
    Ok(parse_session_file_text(&text))
}


pub(super) fn read_tail_text(path: &Path, max_bytes: u64) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = fs::File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    let start = size.saturating_sub(max_bytes);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buffer = Vec::new();
    file.take(max_bytes).read_to_end(&mut buffer).ok()?;
    Some(String::from_utf8_lossy(&buffer).into_owned())
}

pub(super) fn list_dir_names(parent: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(parent) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|entry| entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect();
    names.sort();
    names.reverse();
    names
}

pub(super) fn newest_codex_rollouts(root: &Path, limit: usize) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let sessions = root.join("sessions");
    for year in list_dir_names(&sessions) {
        for month in list_dir_names(&sessions.join(&year)) {
            for day in list_dir_names(&sessions.join(&year).join(&month)) {
                let directory = sessions.join(&year).join(&month).join(&day);
                let Ok(entries) = fs::read_dir(&directory) else {
                    continue;
                };
                let mut names: Vec<String> = entries
                    .flatten()
                    .filter(|entry| entry.file_type().map(|kind| kind.is_file()).unwrap_or(false))
                    .filter_map(|entry| entry.file_name().into_string().ok())
                    .filter(|name| name.ends_with(".jsonl"))
                    .collect();
                names.sort();
                names.reverse();
                for name in names {
                    files.push(directory.join(name));
                    if files.len() >= limit {
                        return files;
                    }
                }
            }
        }
    }
    files
}

pub(super) static ANTIGRAVITY_CACHE: std::sync::LazyLock<
    std::sync::Mutex<Option<(String, std::time::Instant, Value)>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(None));
pub(super) static ANTIGRAVITY_RUN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(super) async fn run_antigravity_usage(program_text: &str, now_value: u64) -> Value {
    let args = vec!["-p".to_string(), "/usage".to_string()];
    let cwd = std::env::temp_dir();
    let result = run_isolated_command(
        program_text,
        &args,
        Some(&cwd),
        Duration::from_secs(25),
    )
    .await;
    let value = match result {
        Ok((stdout, _, code)) => json!({
            "installed": true,
            "ok": code == 0,
            "stdout": if code == 0 { stdout } else { String::new() },
            "recordedAtMs": now_value,
        }),
        Err(_) => json!({
            "installed": true,
            "ok": false,
            "stdout": "",
            "recordedAtMs": now_value,
        }),
    };
    if let Ok(mut guard) = ANTIGRAVITY_CACHE.lock() {
        *guard = Some((program_text.to_string(), std::time::Instant::now(), value.clone()));
    }
    value
}

pub(super) const OMP_USAGE_TTL: Duration = Duration::from_secs(150);
pub(super) static OMP_USAGE_CACHE: std::sync::LazyLock<
    std::sync::Mutex<Option<(String, std::time::Instant, Value)>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(None));
pub(super) static OMP_USAGE_RUN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn cached_omp_usage(program_text: &str) -> Option<Value> {
    let guard = OMP_USAGE_CACHE.lock().ok()?;
    let (cached_program, at, value) = guard.as_ref()?;
    (cached_program == program_text && at.elapsed() < OMP_USAGE_TTL).then(|| value.clone())
}

pub(super) async fn omp_usage(program_text: &str, now_value: u64) -> Value {
    if let Some(value) = cached_omp_usage(program_text) {
        return value;
    }
    let _guard = OMP_USAGE_RUN.lock().await;
    if let Some(value) = cached_omp_usage(program_text) {
        return value;
    }
    let args = vec!["usage".to_string(), "--json".to_string()];
    let cwd = std::env::temp_dir();
    let result = run_isolated_command(
        program_text,
        &args,
        Some(&cwd),
        Duration::from_secs(20),
    )
    .await;
    let value = match result {
        Ok((stdout, _, 0)) => json!({
            "installed": true,
            "ok": true,
            "stdout": stdout,
            "recordedAtMs": now_value,
        }),
        _ => json!({
            "installed": true,
            "ok": false,
            "stdout": "",
            "recordedAtMs": now_value,
        }),
    };
    if let Ok(mut guard) = OMP_USAGE_CACHE.lock() {
        *guard = Some((program_text.to_string(), std::time::Instant::now(), value.clone()));
    }
    value
}

#[tauri::command]
pub async fn native_model_usage_inputs(
    window: WebviewWindow,
    app: AppHandle,
    claude_months: Vec<String>,
    now_ms: Option<u64>,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "home directory unavailable".to_string())?;
    let now_value = now_ms.unwrap_or_else(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_millis() as u64)
            .unwrap_or(0)
    });
    let codex_home = std::env::var_os("CODEX_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    let codex_root = codex_home.unwrap_or_else(|| home.join(".codex"));
    let codex_tails: Vec<String> = newest_codex_rollouts(&codex_root, 6)
        .into_iter()
        .filter_map(|file| read_tail_text(&file, 512 * 1024))
        .collect();
    let claude_override = std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    let claude_config = claude_override
        .clone()
        .unwrap_or_else(|| home.join(".claude"));
    let settings_file = if claude_override.is_some() {
        claude_config.join(".claude.json")
    } else {
        home.join(".claude.json")
    };
    let claude_signed_in_as = fs::read_to_string(&settings_file)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| {
            value
                .get("oauthAccount")
                .and_then(|oauth| oauth.get("emailAddress"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        });
    let history = claude_config.join("usage-history");
    let claude_months_value: Vec<Value> = claude_months
        .into_iter()
        .filter(|month| {
            month.len() == 7
                && month.as_bytes()[4] == b'-'
                && month
                    .chars()
                    .enumerate()
                    .all(|(index, ch)| index == 4 || ch.is_ascii_digit())
        })
        .take(2)
        .map(|month| {
            let path = history.join(format!("usage-{month}.jsonl"));
            json!({
                "month": month,
                "tail": read_tail_text(&path, 512 * 1024),
            })
        })
        .collect();

    let executable = crate::host_exec::configured_agent(&app, "antigravity")
        .filter(|path| crate::is_executable_file(path))
        .or_else(|| find_executable("agy"));
    let omp_program = crate::host_exec::resolve_omp_for(&app)
        .ok()
        .map(|path| path.to_string_lossy().into_owned());
    let omp_task = async move {
        match omp_program {
            Some(program_text) => omp_usage(&program_text, now_value).await,
            None => json!({"installed": false, "ok": false, "stdout": "", "recordedAtMs": now_value}),
        }
    };
    let antigravity_task = async move {
        match executable {
            None => json!({"installed": false, "ok": false, "stdout": "", "recordedAtMs": now_value}),
            Some(program) => {
                let program_text = program.to_string_lossy().into_owned();
                let cached = ANTIGRAVITY_CACHE
                    .lock()
                    .ok()
                    .and_then(|guard| guard.as_ref().cloned());
                if let Some((cached_executable, at, value)) = cached {
                    if cached_executable == program_text && at.elapsed() < Duration::from_secs(600) {
                        value
                    } else {
                        let _guard = ANTIGRAVITY_RUN.lock().await;
                        let cached = ANTIGRAVITY_CACHE
                            .lock()
                            .ok()
                            .and_then(|guard| guard.as_ref().cloned());
                        match cached {
                            Some((cached_executable, at, value))
                                if cached_executable == program_text
                                    && at.elapsed() < Duration::from_secs(600) =>
                            {
                                value
                            }
                            _ => run_antigravity_usage(&program_text, now_value).await,
                        }
                    }
                } else {
                    let _guard = ANTIGRAVITY_RUN.lock().await;
                    let cached = ANTIGRAVITY_CACHE
                        .lock()
                        .ok()
                        .and_then(|guard| guard.as_ref().cloned());
                    match cached {
                        Some((cached_executable, at, value))
                            if cached_executable == program_text
                                && at.elapsed() < Duration::from_secs(600) =>
                        {
                            value
                        }
                        _ => run_antigravity_usage(&program_text, now_value).await,
                    }
                }
            }
        }
    };
    let (antigravity, omp) = tokio::join!(antigravity_task, omp_task);
    Ok(json!({
        "nowMs": now_value,
        "codexTails": codex_tails,
        "claudeMonths": claude_months_value,
        "claudeSignedInAs": claude_signed_in_as,
        "claudeConfigDir": claude_config.to_string_lossy(),
        "antigravity": antigravity,
        "omp": omp,
    }))
}

