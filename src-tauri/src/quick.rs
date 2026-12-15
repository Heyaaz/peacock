use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use tauri::{
    AppHandle, Emitter, Manager, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

const QUICK_WINDOW_LABEL: &str = "quick-input";
const MAIN_WINDOW_LABEL: &str = "main";
const SHOWN_EVENT: &str = "native:quick-input-shown";
const HANDOFF_EVENT: &str = "native:quick-input-handoff";
const CAPTURE_MAX_BYTES: usize = 10 * 1024 * 1024;
const MAX_CAPTURES: usize = 6;
const MAX_PROMPT_CHARS: usize = 100_000;
const MAX_ACCELERATOR_LEN: usize = 64;
const MAX_PROJECTS: usize = 100;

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
        return Err("Quick input is not available from this window".into());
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
    .title("Peacock")
    .inner_size(640.0, 236.0)
    .resizable(false)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .visible_on_all_workspaces(true)
    .center()
    .focused(true)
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

fn reveal_quick_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(QUICK_WINDOW_LABEL) {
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
    window: WebviewWindow,
    app: AppHandle,
    projects: Vec<String>,
) -> Result<(), String> {
    ensure_window(&window, MAIN_WINDOW_LABEL)?;
    let state = quick_state(&app)?;
    let mut guard = lock(&state.projects)?;
    *guard = sanitize_projects(projects);
    Ok(())
}

async fn run_capture(
    app: &AppHandle,
    state: &QuickState,
    now_ms: Option<u64>,
) -> Result<Value, String> {
    let mut response = crate::native_ops::native_quick_capture(app.clone(), now_ms).await?;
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
    if let Some(main) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = main.show();
        let _ = main.set_focus();
    }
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
    window: WebviewWindow,
    app: AppHandle,
    accelerator: String,
) -> Result<Value, String> {
    ensure_window(&window, MAIN_WINDOW_LABEL)?;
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
    window: WebviewWindow,
    app: AppHandle,
) -> Result<Value, String> {
    ensure_window(&window, MAIN_WINDOW_LABEL)?;
    let state = quick_state(&app)?;
    let record = lock(&state.shortcut)?;
    Ok(record.status.clone())
}
