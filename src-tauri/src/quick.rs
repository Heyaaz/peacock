use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{
    AppHandle, Emitter, Manager, Runtime, Webview, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

const QUICK_WINDOW_LABEL: &str = "quick-input";
const MAIN_WINDOW_LABEL: &str = "main";
const WINDOW_REFUSAL: &str = "Quick input is not available from this window";
const SHOWN_EVENT: &str = "native:quick-input-shown";
const HANDOFF_EVENT: &str = "native:quick-input-handoff";
const CAPTURE_MAX_BYTES: usize = 10 * 1024 * 1024;
const MAX_CAPTURES: usize = 6;
const MAX_PROMPT_CHARS: usize = 100_000;
const MAX_ACCELERATOR_LEN: usize = 64;
const MAX_PROJECTS: usize = 100;
const CAPTURE_DIRECTORY: &str = "quick-captures";
const CAPTURE_LIFETIME_MS: u64 = 24 * 60 * 60 * 1000;
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(90);
const DOWNSCALE_FACTOR: f64 = 0.7;
const DOWNSCALE_ATTEMPTS: u32 = 8;
const OVERSIZED_MESSAGE: &str = "캡처가 10 MiB 제한을 초과합니다. 더 작은 영역을 선택해 주세요.";

struct CaptureRecord {
    file: PathBuf,
    name: String,
}

struct ShortcutRecord {
    status: Value,
    registered: Option<String>,
}

impl Default for ShortcutRecord {
    fn default() -> Self {
        Self {
            status: json!({"state": "off"}),
            registered: None,
        }
    }
}

#[derive(Default)]
pub struct QuickState {
    captures: Mutex<HashMap<String, CaptureRecord>>,
    shortcut: Mutex<ShortcutRecord>,
    projects: Mutex<Vec<String>>,
    capturing: AtomicBool,
}

fn lock<T>(mutex: &Mutex<T>) -> Result<MutexGuard<'_, T>, String> {
    mutex
        .lock()
        .map_err(|_| "Quick input state is unavailable".to_string())
}

fn quick_state<R: Runtime>(app: &AppHandle<R>) -> Result<tauri::State<'_, QuickState>, String> {
    app.try_state::<QuickState>()
        .ok_or_else(|| "Quick input state is unavailable".to_string())
}

fn ensure_window(window: &WebviewWindow, expected: &str) -> Result<(), String> {
    if window.label() != expected {
        return Err(WINDOW_REFUSAL.into());
    }
    Ok(())
}

pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, _shortcut, event| {
            if event.state == ShortcutState::Pressed {
                let _ = toggle_quick_window(app);
            }
        })
        .build()
}

fn ensure_quick_window<R: Runtime>(app: &AppHandle<R>) -> Result<WebviewWindow<R>, String> {
    if let Some(window) = app.get_webview_window(QUICK_WINDOW_LABEL) {
        return Ok(window);
    }
    let window = WebviewWindowBuilder::new(
        app,
        QUICK_WINDOW_LABEL,
        WebviewUrl::App("native.html".into()),
    )
    .title("Themis")
    .inner_size(640.0, 236.0)
    .resizable(false)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible_on_all_workspaces(true)
    .center()
    .focused(true)
    .on_navigation(|url| crate::app_navigation_allowed(url.as_str(), cfg!(debug_assertions)))
    .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
    .build()
    .map_err(|error| format!("open quick input window: {error}"))?;
    let handle = app.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::Focused(false) = event {
            if let Some(state) = handle.try_state::<QuickState>() {
                if !state.capturing.load(Ordering::SeqCst) {
                    if let Some(window) = handle.get_webview_window(QUICK_WINDOW_LABEL) {
                        let _ = window.hide();
                    }
                }
            }
        }
    });
    Ok(window)
}

fn quick_window_position(
    work_x: i32,
    work_y: i32,
    work_width: u32,
    work_height: u32,
    window_width: u32,
) -> (i32, i32) {
    let x = work_x as f64 + (work_width as f64 - window_width as f64) / 2.0;
    let y = work_y as f64 + work_height as f64 * 0.22;
    (x.round() as i32, y.round() as i32)
}

fn position_quick_window<R: Runtime>(window: &WebviewWindow<R>) {
    let cursor = window.cursor_position().ok();
    let monitor = cursor
        .and_then(|position| window.monitor_from_point(position.x, position.y).ok().flatten())
        .or_else(|| window.current_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return;
    };
    let width = window
        .inner_size()
        .map(|size| size.width)
        .unwrap_or(640);
    let area = monitor.work_area();
    let (x, y) = quick_window_position(
        area.position.x,
        area.position.y,
        area.size.width,
        area.size.height,
        width,
    );
    let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
}

fn reveal_quick_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(QUICK_WINDOW_LABEL) {
        position_quick_window(&window);
        let _ = window.show();
        let _ = window.set_focus();
        let _ = app.emit_to(QUICK_WINDOW_LABEL, SHOWN_EVENT, ());
    }
}

fn toggle_quick_window<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let window = ensure_quick_window(app)?;
    if window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false) {
        window
            .hide()
            .map_err(|error| format!("hide quick input window: {error}"))?;
        return Ok(());
    }
    position_quick_window(&window);
    window
        .show()
        .map_err(|error| format!("show quick input window: {error}"))?;
    window
        .set_focus()
        .map_err(|error| format!("focus quick input window: {error}"))?;
    let _ = app.emit_to(QUICK_WINDOW_LABEL, SHOWN_EVENT, ());
    Ok(())
}

fn has_modifier(accelerator: &str) -> bool {
    let parts: Vec<&str> = accelerator.split('+').map(str::trim).collect();
    if parts.len() < 2 {
        return false;
    }
    parts[..parts.len() - 1].iter().any(|part| {
        matches!(
            part.to_lowercase().as_str(),
            "command"
                | "cmd"
                | "control"
                | "ctrl"
                | "commandorcontrol"
                | "cmdorctrl"
                | "cmdorcontrol"
                | "alt"
                | "option"
                | "altgr"
                | "super"
                | "meta"
        )
    })
}

fn parse_shortcut(accelerator: &str) -> Option<String> {
    if accelerator.parse::<Shortcut>().is_ok() {
        return Some(accelerator.to_string());
    }
    let parts: Vec<&str> = accelerator
        .split('+')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect();
    if parts.len() < 2 {
        return None;
    }
    let mut modifiers = Vec::new();
    for part in &parts[..parts.len() - 1] {
        let mapped = match part.to_lowercase().as_str() {
            "command" | "cmd" | "super" | "meta" => "Super",
            "control" | "ctrl" => "Control",
            "alt" | "option" => "Alt",
            "shift" => "Shift",
            "commandorcontrol" | "cmdorctrl" | "cmdorcontrol" => {
                if cfg!(target_os = "macos") {
                    "Super"
                } else {
                    "Control"
                }
            }
            _ => return None,
        };
        modifiers.push(mapped.to_string());
    }
    let key = *parts.last()?;
    let key = match key.to_lowercase().as_str() {
        "space" | "spacebar" => "Space".to_string(),
        "enter" | "return" => "Enter".to_string(),
        "esc" | "escape" => "Escape".to_string(),
        "tab" => "Tab".to_string(),
        "backspace" => "Backspace".to_string(),
        "delete" => "Delete".to_string(),
        "up" => "ArrowUp".to_string(),
        "down" => "ArrowDown".to_string(),
        "left" => "ArrowLeft".to_string(),
        "right" => "ArrowRight".to_string(),
        _ if key.chars().count() == 1 => key.to_uppercase(),
        _ => key.to_string(),
    };
    let candidate = format!("{}+{}", modifiers.join("+"), key);
    if candidate.parse::<Shortcut>().is_ok() {
        Some(candidate)
    } else {
        None
    }
}

fn sanitize_projects(items: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut projects = Vec::new();
    for item in items {
        if projects.len() >= MAX_PROJECTS {
            break;
        }
        if !item.starts_with('/')
            || item.len() > 4096
            || item.contains('\0')
            || !seen.insert(item.clone())
        {
            continue;
        }
        projects.push(item);
    }
    projects
}

fn preferences_from_disk(app: &AppHandle) -> Option<Value> {
    let directory = crate::native_app_data(app).ok()?;
    let raw = fs::read_to_string(directory.join("preferences.json")).ok()?;
    serde_json::from_str(&raw).ok()
}

#[tauri::command]
pub async fn native_quick_state(window: WebviewWindow, app: AppHandle) -> Result<Value, String> {
    ensure_window(&window, QUICK_WINDOW_LABEL)?;
    let state = quick_state(&app)?;
    let cached = lock(&state.projects)?.clone();
    let mut projects = sanitize_projects(cached);
    let preferences = preferences_from_disk(&app);
    if projects.is_empty() {
        if let Some(workspace) = preferences
            .as_ref()
            .and_then(|value| value.get("workspace"))
            .and_then(Value::as_str)
            .map(str::trim)
        {
            if workspace.starts_with('/') && !workspace.contains('\0') {
                projects.push(workspace.to_string());
            }
        }
    }
    let mut body = json!({ "projects": projects });
    if let Some(language) = preferences
        .as_ref()
        .and_then(|value| value.get("language"))
        .and_then(Value::as_str)
        .filter(|value| matches!(*value, "ko" | "en" | "system"))
    {
        body["language"] = json!(language);
    }
    Ok(body)
}

#[tauri::command]
pub async fn native_quick_set_projects(
    webview: Webview,
    app: AppHandle,
    projects: Vec<String>,
) -> Result<(), String> {
    crate::native_ops::ensure_main_or(&webview, WINDOW_REFUSAL)?;
    let state = quick_state(&app)?;
    let mut guard = lock(&state.projects)?;
    *guard = sanitize_projects(projects);
    Ok(())
}

#[cfg(target_os = "macos")]
fn screen_capture_allowed() -> bool {
    static REQUESTED: AtomicBool = AtomicBool::new(false);
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }
    unsafe {
        if CGPreflightScreenCaptureAccess() {
            return true;
        }
        if !REQUESTED.swap(true, Ordering::SeqCst) {
            let _ = CGRequestScreenCaptureAccess();
        }
        CGPreflightScreenCaptureAccess()
    }
}

#[cfg(not(target_os = "macos"))]
fn screen_capture_allowed() -> bool {
    true
}

fn capture_is_stale(modified_ms: u64, now_ms: u64) -> bool {
    now_ms.saturating_sub(modified_ms) > CAPTURE_LIFETIME_MS
}

fn is_capture_file(name: &str) -> bool {
    name.starts_with("capture-") && name.ends_with(".png")
}

fn prune_captures(directory: &Path, now_ms: u64) {
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        if !is_capture_file(&entry.file_name().to_string_lossy()) {
            continue;
        }
        let modified_ms = entry
            .metadata()
            .ok()
            .and_then(|meta| meta.modified().ok())
            .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
            .map(|value| value.as_millis() as u64);
        if modified_ms.is_some_and(|value| capture_is_stale(value, now_ms)) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

pub fn cleanup_captures(app: &AppHandle) {
    let Ok(directory) = crate::native_app_data(app) else {
        return;
    };
    let directory = directory.join(CAPTURE_DIRECTORY);
    let Ok(entries) = fs::read_dir(&directory) else {
        return;
    };
    for entry in entries.flatten() {
        if is_capture_file(&entry.file_name().to_string_lossy()) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn parse_sips_dimensions(output: &str) -> Option<(u32, u32)> {
    let mut width = None;
    let mut height = None;
    for line in output.lines() {
        let line = line.trim();
        if let Some(value) = line.strip_prefix("pixelWidth:") {
            width = value.trim().parse::<u32>().ok();
        } else if let Some(value) = line.strip_prefix("pixelHeight:") {
            height = value.trim().parse::<u32>().ok();
        }
    }
    Some((width.filter(|value| *value > 0)?, height.filter(|value| *value > 0)?))
}

fn scaled_dimensions(width: u32, height: u32, scale: f64) -> (u32, u32) {
    (
        ((width as f64 * scale).round() as u32).max(1),
        ((height as f64 * scale).round() as u32).max(1),
    )
}

async fn run_sips(args: &[String]) -> Result<String, String> {
    let output = tokio::process::Command::new("/usr/bin/sips")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|error| format!("sips failed to start: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "sips failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

async fn fit_capture_to_limit(file: &Path) -> bool {
    let Ok(listing) = run_sips(&[
        "-g".into(),
        "pixelWidth".into(),
        "-g".into(),
        "pixelHeight".into(),
        file.to_string_lossy().into_owned(),
    ])
    .await
    else {
        return false;
    };
    let Some((width, height)) = parse_sips_dimensions(&listing) else {
        return false;
    };
    let scaled = file.with_extension("scaled.png");
    let mut scale = 1.0;
    for _ in 0..DOWNSCALE_ATTEMPTS {
        scale *= DOWNSCALE_FACTOR;
        let (next_width, next_height) = scaled_dimensions(width, height, scale);
        let resized = run_sips(&[
            "-z".into(),
            next_height.to_string(),
            next_width.to_string(),
            file.to_string_lossy().into_owned(),
            "--out".into(),
            scaled.to_string_lossy().into_owned(),
        ])
        .await;
        if resized.is_err() {
            break;
        }
        let size = fs::metadata(&scaled).map(|meta| meta.len()).unwrap_or(0);
        if size > 0 && size as usize <= CAPTURE_MAX_BYTES {
            let replaced = fs::rename(&scaled, file).is_ok();
            if !replaced {
                let _ = fs::remove_file(&scaled);
            }
            return replaced;
        }
    }
    let _ = fs::remove_file(&scaled);
    false
}

async fn capture_screen(app: &AppHandle, now_ms: Option<u64>) -> Result<Value, String> {
    if !screen_capture_allowed() {
        return Ok(json!({"outcome": "permission-denied"}));
    }
    let directory = crate::native_app_data(app)?.join(CAPTURE_DIRECTORY);
    fs::create_dir_all(&directory).map_err(|error| format!("create capture directory: {error}"))?;
    let now = now_ms.unwrap_or_else(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis() as u64)
            .unwrap_or(0)
    });
    prune_captures(&directory, now);
    let mut random = [0u8; 8];
    getrandom::getrandom(&mut random).map_err(|error| format!("capture id unavailable: {error}"))?;
    let suffix: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    let id = format!("capture-{now}-{suffix}");
    let name = format!("{id}.png");
    let file = directory.join(&name);
    let outcome = tokio::time::timeout(
        CAPTURE_TIMEOUT,
        tokio::process::Command::new("/usr/sbin/screencapture")
            .args(["-i", "-x", "-t", "png"])
            .arg(&file)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .output(),
    )
    .await;
    match outcome {
        Err(_) => {
            let _ = fs::remove_file(&file);
            return Ok(json!({"outcome": "failed", "message": "화면 캡처가 시간 초과되었습니다."}));
        }
        Ok(Err(error)) => {
            let _ = fs::remove_file(&file);
            return Ok(json!({"outcome": "failed", "message": format!("screencapture: {error}")}));
        }
        Ok(Ok(_)) => {}
    }
    let size = fs::metadata(&file).map(|meta| meta.len() as usize).unwrap_or(0);
    if size == 0 {
        let _ = fs::remove_file(&file);
        return Ok(if screen_capture_allowed() {
            json!({"outcome": "cancelled"})
        } else {
            json!({"outcome": "permission-denied"})
        });
    }
    if size > CAPTURE_MAX_BYTES && !fit_capture_to_limit(&file).await {
        let _ = fs::remove_file(&file);
        return Ok(json!({"outcome": "failed", "message": OVERSIZED_MESSAGE}));
    }
    let bytes = fs::read(&file).map_err(|error| format!("read capture: {error}"))?;
    if bytes.is_empty() || bytes.len() > CAPTURE_MAX_BYTES {
        let _ = fs::remove_file(&file);
        return Ok(json!({"outcome": "failed", "message": OVERSIZED_MESSAGE}));
    }
    Ok(json!({
        "outcome": "captured",
        "capture": {"id": id, "name": name, "data": STANDARD.encode(bytes)},
        "file": file.to_string_lossy(),
    }))
}

async fn run_capture(
    app: &AppHandle,
    state: &QuickState,
    now_ms: Option<u64>,
) -> Result<Value, String> {
    let mut response = capture_screen(app, now_ms).await?;
    if response.get("outcome").and_then(Value::as_str) != Some("captured") {
        return Ok(response);
    }
    let file = response
        .get("file")
        .and_then(Value::as_str)
        .map(PathBuf::from);
    let capture = response.get("capture");
    let id = capture
        .and_then(|value| value.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let name = capture
        .and_then(|value| value.get("name"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let (Some(file), Some(id), Some(name)) = (file, id, name) else {
        if let Some(path) = response.get("file").and_then(Value::as_str) {
            let _ = fs::remove_file(path);
        }
        return Ok(json!({"outcome": "failed", "message": "Capture returned an invalid result"}));
    };
    lock(&state.captures)?.insert(id, CaptureRecord { file, name });
    if let Some(object) = response.as_object_mut() {
        object.remove("file");
    }
    Ok(response)
}

#[tauri::command]
pub async fn native_quick_capture(
    window: WebviewWindow,
    app: AppHandle,
    now_ms: Option<u64>,
) -> Result<Value, String> {
    ensure_window(&window, QUICK_WINDOW_LABEL)?;
    let state = quick_state(&app)?;
    if state.capturing.swap(true, Ordering::SeqCst) {
        return Err("A capture is already in progress".into());
    }
    let _ = window.hide();
    let result = run_capture(&app, &state, now_ms).await;
    state.capturing.store(false, Ordering::SeqCst);
    reveal_quick_window(&app);
    result
}

#[tauri::command]
pub async fn native_quick_submit(
    window: WebviewWindow,
    app: AppHandle,
    submission: Value,
) -> Result<(), String> {
    ensure_window(&window, QUICK_WINDOW_LABEL)?;
    let object = submission
        .as_object()
        .ok_or_else(|| "Quick input is invalid".to_string())?;
    let workspace = object
        .get("workspace")
        .and_then(Value::as_str)
        .ok_or_else(|| "Quick input workspace must be an absolute path".to_string())?;
    if !workspace.starts_with('/') || workspace.len() > 4096 || workspace.contains('\0') {
        return Err("Quick input workspace must be an absolute path".into());
    }
    let prompt = object
        .get("prompt")
        .and_then(Value::as_str)
        .ok_or_else(|| "Quick input prompt must be text".to_string())?;
    if prompt.chars().count() > MAX_PROMPT_CHARS {
        return Err("Quick input prompt must be text".into());
    }
    let capture_values = object
        .get("captureIds")
        .and_then(Value::as_array)
        .ok_or_else(|| "Quick input captures are invalid".to_string())?;
    if capture_values.len() > MAX_CAPTURES {
        return Err("Quick input captures are invalid".into());
    }
    let mut capture_ids = Vec::with_capacity(capture_values.len());
    for value in capture_values {
        let id = value
            .as_str()
            .ok_or_else(|| "Quick input captures are invalid".to_string())?;
        capture_ids.push(id.to_string());
    }
    let mut seen = HashSet::new();
    if capture_ids.iter().any(|id| !seen.insert(id.as_str())) {
        return Err("Quick input captures are invalid".into());
    }
    if prompt.trim().is_empty() && capture_ids.is_empty() {
        return Err("Quick input is empty".into());
    }
    let state = quick_state(&app)?;
    let records = {
        let captures = lock(&state.captures)?;
        let mut records = Vec::with_capacity(capture_ids.len());
        for id in &capture_ids {
            let record = captures
                .get(id)
                .ok_or_else(|| "That capture is no longer available".to_string())?;
            records.push((
                id.clone(),
                CaptureRecord {
                    file: record.file.clone(),
                    name: record.name.clone(),
                },
            ));
        }
        records
    };
    let mut images = Vec::with_capacity(records.len());
    for (id, record) in &records {
        let bytes = fs::read(&record.file)
            .map_err(|_| "That capture is no longer available".to_string())?;
        if bytes.is_empty() || bytes.len() > CAPTURE_MAX_BYTES {
            return Err("That capture is no longer available".into());
        }
        images.push(json!({
            "id": id,
            "name": record.name,
            "mimeType": "image/png",
            "data": STANDARD.encode(bytes),
        }));
    }
    let payload = json!({
        "workspace": workspace,
        "prompt": prompt,
        "images": images,
    });
    let main = app
        .get_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| "Main window is not ready".to_string())?;
    let _ = main.unminimize();
    let _ = main.show();
    let _ = main.set_focus();
    app.emit_to(MAIN_WINDOW_LABEL, HANDOFF_EVENT, payload)
        .map_err(|error| format!("hand off quick input: {error}"))?;
    {
        let mut captures = lock(&state.captures)?;
        for (id, record) in &records {
            captures.remove(id);
            let _ = fs::remove_file(&record.file);
        }
    }
    let _ = window.hide();
    Ok(())
}

#[tauri::command]
pub async fn native_quick_dismiss(window: WebviewWindow) -> Result<(), String> {
    ensure_window(&window, QUICK_WINDOW_LABEL)?;
    window
        .hide()
        .map_err(|error| format!("hide quick input window: {error}"))
}

#[tauri::command]
pub async fn native_quick_shortcut_apply(
    webview: Webview,
    app: AppHandle,
    accelerator: String,
) -> Result<Value, String> {
    crate::native_ops::ensure_main_or(&webview, WINDOW_REFUSAL)?;
    let trimmed = accelerator.trim().to_string();
    let state = quick_state(&app)?;
    let mut record = lock(&state.shortcut)?;
    if let Some(previous) = record.registered.take() {
        let _ = app.global_shortcut().unregister(previous.as_str());
    }
    if trimmed.is_empty() {
        record.status = json!({"state": "off"});
        return Ok(record.status.clone());
    }
    if trimmed.chars().count() > MAX_ACCELERATOR_LEN || !has_modifier(&trimmed) {
        let bounded: String = trimmed.chars().take(MAX_ACCELERATOR_LEN).collect();
        record.status = json!({
            "state": "failed",
            "accelerator": bounded,
            "reason": "invalid",
        });
        return Ok(record.status.clone());
    }
    let candidate = match parse_shortcut(&trimmed) {
        Some(value) => value,
        None => {
            record.status = json!({
                "state": "failed",
                "accelerator": trimmed,
                "reason": "invalid",
            });
            return Ok(record.status.clone());
        }
    };
    match app.global_shortcut().register(candidate.as_str()) {
        Ok(()) => {
            record.registered = Some(candidate);
            record.status = json!({
                "state": "registered",
                "accelerator": trimmed,
            });
        }
        Err(_) => {
            record.status = json!({
                "state": "failed",
                "accelerator": trimmed,
                "reason": "unavailable",
            });
        }
    }
    Ok(record.status.clone())
}

#[tauri::command]
pub async fn native_quick_shortcut_status(
    webview: Webview,
    app: AppHandle,
) -> Result<Value, String> {
    crate::native_ops::ensure_main_or(&webview, WINDOW_REFUSAL)?;
    let state = quick_state(&app)?;
    let record = lock(&state.shortcut)?;
    Ok(record.status.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sips_output_yields_dimensions() {
        let output = "/tmp/a.png\n  pixelWidth: 5120\n  pixelHeight: 2880\n";
        assert_eq!(parse_sips_dimensions(output), Some((5120, 2880)));
        assert_eq!(parse_sips_dimensions("pixelWidth: 10\n"), None);
        assert_eq!(parse_sips_dimensions("pixelWidth: 0\npixelHeight: 4\n"), None);
    }

    #[test]
    fn downscaling_keeps_at_least_one_pixel() {
        assert_eq!(scaled_dimensions(1000, 500, 0.7), (700, 350));
        assert_eq!(scaled_dimensions(1, 1, 0.1), (1, 1));
        let mut scale = 1.0;
        for _ in 0..DOWNSCALE_ATTEMPTS {
            scale *= DOWNSCALE_FACTOR;
        }
        assert!(scale > 0.05 && scale < 0.1);
    }

    #[test]
    fn quick_window_centers_horizontally_and_uses_twenty_two_percent_height() {
        assert_eq!(quick_window_position(0, 0, 1440, 900, 640), (400, 198));
        assert_eq!(quick_window_position(-1000, 25, 1000, 500, 640), (-820, 135));
    }

    #[test]
    fn captures_expire_after_a_day() {
        assert!(!capture_is_stale(1_000, 1_000 + CAPTURE_LIFETIME_MS));
        assert!(capture_is_stale(1_000, 1_001 + CAPTURE_LIFETIME_MS));
        assert!(!capture_is_stale(5_000, 1_000));
        assert!(is_capture_file("capture-1-ab.png"));
        assert!(!is_capture_file("capture-1-ab.jpg"));
        assert!(!is_capture_file("note.png"));
    }

    #[test]
    fn stale_captures_are_pruned_and_fresh_ones_stay() {
        let directory = std::env::temp_dir().join(format!(
            "themis-quick-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|elapsed| elapsed.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join("capture-old.png"), b"x").unwrap();
        fs::write(directory.join("keep.txt"), b"x").unwrap();
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        prune_captures(&directory, now_ms);
        assert!(directory.join("capture-old.png").exists());
        prune_captures(&directory, now_ms + CAPTURE_LIFETIME_MS + 60_000);
        assert!(!directory.join("capture-old.png").exists());
        assert!(directory.join("keep.txt").exists());
        fs::remove_dir_all(directory).unwrap();
    }
}
