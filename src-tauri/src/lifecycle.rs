use serde::Deserialize;
use serde_json::{json, Value};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use tauri::image::Image;
use tauri::menu::{Menu, MenuEvent, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{
    AppHandle, Emitter, Manager, RunEvent, Runtime, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

pub const MAIN_WINDOW: &str = "main";
pub const DESKTOP_EVENT: &str = "native:desktop";
const TRAY_ID: &str = "themis-status";
const PENDING_LIMIT: usize = 50;
const SESSION_SLOTS: usize = 9;
const MENU_NEW_SESSION: &str = "desktop:new-session";
const MENU_SESSION_PREFIX: &str = "desktop:session:";
const MENU_CYCLE_EFFORT: &str = "desktop:cycle-effort";
const MENU_ABORT_RUN: &str = "desktop:abort-run";
const TRAY_SESSION_PREFIX: &str = "tray:session:";
const TRAY_OPEN_APP: &str = "tray:open-app";
const DEEP_LINK_SCHEMES: [&str; 3] = ["themis", "peacock", "gajae"];
const TRAY_ICON: &[u8] = include_bytes!("../../src/assets/themis-menubar-Template@2x.png");

#[derive(Default)]
pub struct LifecycleState {
    renderer_ready: AtomicBool,
    quitting: AtomicBool,
    pending: Mutex<Vec<Value>>,
    sleep: Mutex<Option<Child>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn report<T, E: std::fmt::Display>(action: &str, result: Result<T, E>) -> Option<T> {
    match result {
        Ok(value) => Some(value),
        Err(error) => {
            eprintln!("{action} failed: {error}");
            None
        }
    }
}

pub fn is_deep_link(value: &str) -> bool {
    DEEP_LINK_SCHEMES
        .iter()
        .any(|scheme| value.starts_with(&format!("{scheme}://")))
}

pub fn deep_links_in_args(args: &[String]) -> Vec<String> {
    args.iter()
        .filter(|argument| is_deep_link(argument))
        .cloned()
        .collect()
}

pub fn menu_event_payload(id: &str) -> Option<Value> {
    if id == MENU_NEW_SESSION {
        return Some(json!({"type": "sessionShortcut", "shortcut": {"type": "new"}}));
    }
    if let Some(slot) = id.strip_prefix(MENU_SESSION_PREFIX) {
        let number: usize = slot.parse().ok()?;
        if (1..=SESSION_SLOTS).contains(&number) {
            return Some(json!({
                "type": "sessionShortcut",
                "shortcut": {"type": "select", "index": number - 1},
            }));
        }
        return None;
    }
    if id == MENU_CYCLE_EFFORT {
        return Some(json!({"type": "cycleEffort"}));
    }
    if id == MENU_ABORT_RUN {
        return Some(json!({"type": "abortRun"}));
    }
    if let Some(session_id) = id.strip_prefix(TRAY_SESSION_PREFIX) {
        if session_id.is_empty() {
            return None;
        }
        return Some(json!({
            "type": "sessionShortcut",
            "shortcut": {"type": "open", "sessionId": session_id},
        }));
    }
    if id == TRAY_OPEN_APP {
        return Some(json!({"type": "reveal"}));
    }
    None
}

pub fn session_shortcut_event(session_id: &str) -> Value {
    json!({
        "type": "sessionShortcut",
        "shortcut": {"type": "open", "sessionId": session_id},
    })
}

pub fn deep_link_event(url: &str) -> Value {
    json!({"type": "deepLink", "url": url})
}

pub fn inbox_event() -> Value {
    json!({"type": "sessionShortcut", "shortcut": {"type": "inbox"}})
}

pub fn browser_event() -> Value {
    json!({"type": "sessionShortcut", "shortcut": {"type": "browser"}})
}

fn recreate_main_window<R: Runtime>(app: &AppHandle<R>) -> Option<WebviewWindow<R>> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == MAIN_WINDOW)?
        .clone();
    let builder = report("main window config", WebviewWindowBuilder::from_config(app, &config))?;
    report("main window creation", builder.build())
}

pub fn reveal_main<R: Runtime>(app: &AppHandle<R>) {
    let window = app
        .get_webview_window(MAIN_WINDOW)
        .or_else(|| recreate_main_window(app));
    let Some(window) = window else {
        return;
    };
    report("unminimize main window", window.unminimize());
    report("show main window", window.show());
    report("focus main window", window.set_focus());
}

pub fn deliver<R: Runtime>(app: &AppHandle<R>, event: Value) {
    reveal_main(app);
    let Some(state) = app.try_state::<LifecycleState>() else {
        return;
    };
    let mut pending = lock(&state.pending);
    if state.renderer_ready.load(Ordering::SeqCst) {
        drop(pending);
        report("desktop event", app.emit_to(MAIN_WINDOW, DESKTOP_EVENT, event));
        return;
    }
    if pending.len() >= PENDING_LIMIT {
        pending.remove(0);
    }
    pending.push(event);
}

pub fn deliver_deep_link<R: Runtime>(app: &AppHandle<R>, url: &str) {
    if is_deep_link(url) {
        deliver(app, deep_link_event(url));
    }
}

pub fn on_second_instance<R: Runtime>(app: &AppHandle<R>, args: Vec<String>, _cwd: String) {
    let links = deep_links_in_args(&args);
    if links.is_empty() {
        reveal_main(app);
        return;
    }
    for link in links {
        deliver_deep_link(app, &link);
    }
}

pub fn handle_menu_event<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
    let id = event.id().as_ref();
    let Some(payload) = menu_event_payload(id) else {
        return;
    };
    if payload.get("type").and_then(Value::as_str) == Some("reveal") {
        reveal_main(app);
        return;
    }
    deliver(app, payload);
}

pub fn build_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let new_session = MenuItemBuilder::with_id(MENU_NEW_SESSION, "새 세션")
        .accelerator("CmdOrCtrl+T")
        .build(app)?;
    let mut session_menu = SubmenuBuilder::new(app, "Session");
    for slot in 1..=SESSION_SLOTS {
        let item = MenuItemBuilder::with_id(format!("{MENU_SESSION_PREFIX}{slot}"), format!("세션 {slot}"))
            .accelerator(format!("CmdOrCtrl+{slot}"))
            .build(app)?;
        session_menu = session_menu.item(&item);
    }
    let cycle_effort = MenuItemBuilder::with_id(MENU_CYCLE_EFFORT, "사고 수준 바꾸기").build(app)?;
    let abort_run = MenuItemBuilder::with_id(MENU_ABORT_RUN, "실행 중인 작업 중단").build(app)?;
    let session_menu = session_menu
        .separator()
        .item(&cycle_effort)
        .item(&abort_run)
        .build()?;
    let app_menu = SubmenuBuilder::new(app, "Themis")
        .about(None)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;
    let file_menu = SubmenuBuilder::new(app, "File")
        .item(&new_session)
        .separator()
        .close_window()
        .build()?;
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let view_menu = SubmenuBuilder::new(app, "View").fullscreen().build()?;
    let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .separator()
        .bring_all_to_front()
        .build()?;
    Menu::with_items(
        app,
        &[
            &app_menu,
            &file_menu,
            &edit_menu,
            &view_menu,
            &session_menu,
            &window_menu,
        ],
    )
}

pub fn should_hide_on_close(label: &str, quitting: bool) -> bool {
    cfg!(target_os = "macos") && label == MAIN_WINDOW && !quitting
}

pub fn handle_window_event<R: Runtime>(window: &tauri::Window<R>, event: &WindowEvent) {
    let WindowEvent::CloseRequested { api, .. } = event else {
        return;
    };
    let quitting = window
        .app_handle()
        .try_state::<LifecycleState>()
        .map(|state| state.quitting.load(Ordering::SeqCst))
        .unwrap_or(false);
    if should_hide_on_close(window.label(), quitting) {
        api.prevent_close();
        report("hide main window", window.hide());
    }
}

pub fn handle_run_event<R: Runtime>(app: &AppHandle<R>, event: &RunEvent) {
    match event {
        RunEvent::ExitRequested { code, api, .. } => {
            let quitting = app
                .try_state::<LifecycleState>()
                .map(|state| state.quitting.load(Ordering::SeqCst))
                .unwrap_or(false);
            if cfg!(target_os = "macos") && code.is_none() && !quitting {
                api.prevent_exit();
            } else if let Some(state) = app.try_state::<LifecycleState>() {
                state.quitting.store(true, Ordering::SeqCst);
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => reveal_main(app),
        RunEvent::Exit => {
            if let Some(state) = app.try_state::<LifecycleState>() {
                state.quitting.store(true, Ordering::SeqCst);
                stop_sleep_blocker(&state);
            }
        }
        _ => {}
    }
}

pub fn reset_renderer_ready<R: Runtime>(app: &AppHandle<R>) {
    if let Some(state) = app.try_state::<LifecycleState>() {
        let _pending = lock(&state.pending);
        state.renderer_ready.store(false, Ordering::SeqCst);
    }
}

fn ensure_main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != MAIN_WINDOW {
        return Err("Desktop controls are only available from the main window".into());
    }
    Ok(())
}

fn lifecycle_state(app: &AppHandle) -> Result<tauri::State<'_, LifecycleState>, String> {
    app.try_state::<LifecycleState>()
        .ok_or_else(|| "Desktop lifecycle state is unavailable".to_string())
}

fn executable_in_app_bundle(path: &std::path::Path) -> bool {
    path.to_string_lossy().contains(".app/Contents/MacOS/")
}

pub fn running_from_app_bundle() -> bool {
    std::env::current_exe()
        .map(|path| executable_in_app_bundle(&path))
        .unwrap_or(false)
}

#[tauri::command]
pub fn native_app_packaged(window: WebviewWindow) -> Result<bool, String> {
    ensure_main_window(&window)?;
    Ok(running_from_app_bundle())
}

#[tauri::command]
pub fn native_desktop_ready(window: WebviewWindow, app: AppHandle) -> Result<Vec<Value>, String> {
    ensure_main_window(&window)?;
    let state = lifecycle_state(&app)?;
    let mut pending = lock(&state.pending);
    state.renderer_ready.store(true, Ordering::SeqCst);
    Ok(std::mem::take(&mut *pending))
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum TrayEntry {
    Heading { label: String },
    Session {
        label: String,
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    Separator,
    OpenApp { label: String },
}

#[derive(Deserialize)]
pub struct TrayModel {
    pub title: String,
    pub tooltip: String,
    pub menu: Vec<TrayEntry>,
}

pub fn tray_entry_id(entry: &TrayEntry) -> Option<String> {
    match entry {
        TrayEntry::Session { session_id, .. } => Some(format!("{TRAY_SESSION_PREFIX}{session_id}")),
        TrayEntry::OpenApp { .. } => Some(TRAY_OPEN_APP.to_string()),
        TrayEntry::Heading { .. } | TrayEntry::Separator => None,
    }
}

fn build_tray_menu<R: Runtime>(app: &AppHandle<R>, entries: &[TrayEntry]) -> tauri::Result<Menu<R>> {
    let menu = Menu::new(app)?;
    for entry in entries {
        match entry {
            TrayEntry::Heading { label } => {
                let item = MenuItemBuilder::new(label).enabled(false).build(app)?;
                menu.append(&item)?;
            }
            TrayEntry::Separator => {
                menu.append(&PredefinedMenuItem::separator(app)?)?;
            }
            TrayEntry::Session { label, .. } | TrayEntry::OpenApp { label } => {
                let id = tray_entry_id(entry).unwrap_or_default();
                let item = MenuItemBuilder::with_id(id, label).build(app)?;
                menu.append(&item)?;
            }
        }
    }
    Ok(menu)
}

fn apply_tray(app: &AppHandle, model: TrayModel) -> Result<(), String> {
    let menu = build_tray_menu(app, &model.menu).map_err(|error| format!("status menu: {error}"))?;
    let title = (!model.title.is_empty()).then_some(model.title.as_str());
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        tray.set_menu(Some(menu)).map_err(|error| format!("status menu: {error}"))?;
        tray.set_title(title).map_err(|error| format!("status title: {error}"))?;
        tray.set_tooltip(Some(model.tooltip.as_str()))
            .map_err(|error| format!("status tooltip: {error}"))?;
        return Ok(());
    }
    let icon = Image::from_bytes(TRAY_ICON).map_err(|error| format!("status icon: {error}"))?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .icon_templated(icon)
        .menu(&menu)
        .show_menu_on_left_click(true)
        .tooltip(model.tooltip.as_str());
    if let Some(title) = title {
        builder = builder.title(title);
    }
    builder
        .build(app)
        .map(|_| ())
        .map_err(|error| format!("status item: {error}"))
}

#[tauri::command]
pub fn native_desktop_set_tray(
    window: WebviewWindow,
    app: AppHandle,
    tray: Option<TrayModel>,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    match tray {
        Some(model) => apply_tray(&app, model),
        None => {
            drop(app.remove_tray_by_id(TRAY_ID));
            Ok(())
        }
    }
}

pub fn badge_label(badge: &str) -> Option<String> {
    let trimmed = badge.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.chars().take(8).collect())
    }
}

#[tauri::command]
pub fn native_desktop_set_badge(window: WebviewWindow, badge: String) -> Result<(), String> {
    ensure_main_window(&window)?;
    window
        .set_badge_label(badge_label(&badge))
        .map_err(|error| format!("dock badge: {error}"))
}

pub fn caffeinate_args(pid: u32) -> Vec<String> {
    vec!["-i".into(), "-w".into(), pid.to_string()]
}

fn stop_sleep_blocker(state: &LifecycleState) {
    if let Some(mut child) = lock(&state.sleep).take() {
        report("sleep blocker stop", child.kill());
        report("sleep blocker reap", child.wait());
    }
}

fn start_sleep_blocker(state: &LifecycleState) -> Result<(), String> {
    let mut slot = lock(&state.sleep);
    if let Some(child) = slot.as_mut() {
        match child.try_wait() {
            Ok(None) => return Ok(()),
            Ok(Some(_)) | Err(_) => {
                slot.take();
            }
        }
    }
    if !cfg!(target_os = "macos") {
        return Err("Sleep prevention is only available on macOS".into());
    }
    let child = Command::new("/usr/bin/caffeinate")
        .args(caffeinate_args(std::process::id()))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("Could not start caffeinate: {error}"))?;
    *slot = Some(child);
    Ok(())
}

#[tauri::command]
pub fn native_desktop_prevent_sleep(
    window: WebviewWindow,
    app: AppHandle,
    enabled: bool,
) -> Result<bool, String> {
    ensure_main_window(&window)?;
    let state = lifecycle_state(&app)?;
    if enabled {
        start_sleep_blocker(&state)?;
    } else {
        stop_sleep_blocker(&state);
    }
    let running = lock(&state.sleep).is_some();
    Ok(running)
}

#[cfg(target_os = "macos")]
fn input_idle_ms() -> Option<u64> {
    const HID_SYSTEM_STATE: i32 = 1;
    const ANY_INPUT_EVENT: u32 = u32::MAX;
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
    }
    let seconds = unsafe { CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, ANY_INPUT_EVENT) };
    (seconds.is_finite() && seconds >= 0.0).then_some((seconds * 1000.0) as u64)
}

#[cfg(not(target_os = "macos"))]
fn input_idle_ms() -> Option<u64> {
    None
}

#[cfg(target_os = "macos")]
fn screen_locked() -> Option<bool> {
    use std::ffi::{c_char, c_void};
    const UTF8: u32 = 0x0800_0100;
    const INT: isize = 9;
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGSessionCopyCurrentDictionary() -> *const c_void;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithCString(allocator: *const c_void, text: *const c_char, encoding: u32) -> *const c_void;
        fn CFDictionaryGetValue(dictionary: *const c_void, key: *const c_void) -> *const c_void;
        fn CFGetTypeID(value: *const c_void) -> usize;
        fn CFBooleanGetTypeID() -> usize;
        fn CFBooleanGetValue(value: *const c_void) -> u8;
        fn CFNumberGetTypeID() -> usize;
        fn CFNumberGetValue(number: *const c_void, kind: isize, value: *mut c_void) -> u8;
        fn CFRelease(value: *const c_void);
    }
    unsafe {
        let session = CGSessionCopyCurrentDictionary();
        if session.is_null() {
            return None;
        }
        let key = CFStringCreateWithCString(std::ptr::null(), c"CGSSessionScreenIsLocked".as_ptr(), UTF8);
        if key.is_null() {
            CFRelease(session);
            return None;
        }
        let value = CFDictionaryGetValue(session, key);
        let locked = if value.is_null() {
            false
        } else if CFGetTypeID(value) == CFBooleanGetTypeID() {
            CFBooleanGetValue(value) != 0
        } else if CFGetTypeID(value) == CFNumberGetTypeID() {
            let mut number: i32 = 0;
            CFNumberGetValue(value, INT, (&mut number as *mut i32).cast()) != 0 && number != 0
        } else {
            false
        };
        CFRelease(key);
        CFRelease(session);
        Some(locked)
    }
}

#[cfg(not(target_os = "macos"))]
fn screen_locked() -> Option<bool> {
    None
}

#[tauri::command]
pub fn native_desktop_presence(window: WebviewWindow) -> Result<Value, String> {
    ensure_main_window(&window)?;
    Ok(json!({ "idleMs": input_idle_ms(), "locked": screen_locked().unwrap_or(false) }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn reads_the_time_since_the_last_input() {
        let first = input_idle_ms().expect("idle time");
        assert!(first < 365 * 24 * 60 * 60 * 1000);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn reads_the_screen_lock_repeatedly() {
        for _ in 0..100 {
            let _ = screen_locked();
        }
    }

    #[test]
    fn only_bundled_executables_count_as_packaged() {
        assert!(executable_in_app_bundle(std::path::Path::new(
            "/Applications/Themis.app/Contents/MacOS/themis"
        )));
        assert!(!executable_in_app_bundle(std::path::Path::new(
            "/Users/me/pro/themis/src-tauri/target/debug/themis"
        )));
        assert!(!executable_in_app_bundle(std::path::Path::new(
            "/Applications/Themis.app/Contents/Resources/themis"
        )));
    }

    #[test]
    fn menu_ids_map_to_renderer_events() {
        assert_eq!(
            menu_event_payload(MENU_NEW_SESSION),
            Some(json!({"type": "sessionShortcut", "shortcut": {"type": "new"}}))
        );
        assert_eq!(
            menu_event_payload("desktop:session:3"),
            Some(json!({"type": "sessionShortcut", "shortcut": {"type": "select", "index": 2}}))
        );
        assert_eq!(menu_event_payload("desktop:session:0"), None);
        assert_eq!(menu_event_payload("desktop:session:10"), None);
        assert_eq!(menu_event_payload("desktop:session:x"), None);
        assert_eq!(
            menu_event_payload(MENU_CYCLE_EFFORT),
            Some(json!({"type": "cycleEffort"}))
        );
        assert_eq!(
            menu_event_payload(MENU_ABORT_RUN),
            Some(json!({"type": "abortRun"}))
        );
        assert_eq!(
            menu_event_payload("tray:session:abc/1"),
            Some(session_shortcut_event("abc/1"))
        );
        assert_eq!(menu_event_payload("tray:session:"), None);
        assert_eq!(menu_event_payload(TRAY_OPEN_APP), Some(json!({"type": "reveal"})));
        assert_eq!(menu_event_payload("unknown"), None);
    }

    #[test]
    fn deep_links_are_limited_to_known_schemes() {
        assert!(is_deep_link("themis://new?prompt=hi"));
        assert!(is_deep_link("gajae://session/abc"));
        assert!(is_deep_link("peacock://session/abc"));
        assert!(!is_deep_link("https://example.com"));
        assert!(!is_deep_link("themis:new"));
        let args = vec![
            "/Applications/Themis.app/Contents/MacOS/themis".to_string(),
            "themis://session/1".to_string(),
            "--flag".to_string(),
            "gajae://new".to_string(),
        ];
        assert_eq!(
            deep_links_in_args(&args),
            vec!["themis://session/1".to_string(), "gajae://new".to_string()]
        );
    }

    #[test]
    fn only_the_main_window_hides_on_close_until_quitting() {
        assert_eq!(should_hide_on_close("main", false), cfg!(target_os = "macos"));
        assert!(!should_hide_on_close("main", true));
        assert!(!should_hide_on_close("quick-input", false));
    }

    #[test]
    fn tray_entries_deserialize_and_map_to_menu_ids() {
        let model: TrayModel = serde_json::from_value(json!({
            "title": "1",
            "tooltip": "tip",
            "menu": [
                {"kind": "heading", "label": "확인 필요"},
                {"kind": "session", "label": "작업", "sessionId": "s1"},
                {"kind": "separator"},
                {"kind": "open-app", "label": "Themis 열기"},
            ],
        }))
        .unwrap();
        let ids: Vec<Option<String>> = model.menu.iter().map(tray_entry_id).collect();
        assert_eq!(
            ids,
            vec![
                None,
                Some("tray:session:s1".to_string()),
                None,
                Some(TRAY_OPEN_APP.to_string()),
            ]
        );
        assert_eq!(
            menu_event_payload("tray:session:s1"),
            Some(session_shortcut_event("s1"))
        );
    }

    #[test]
    fn badge_labels_are_trimmed_and_bounded() {
        assert_eq!(badge_label(""), None);
        assert_eq!(badge_label("  "), None);
        assert_eq!(badge_label(" 3 "), Some("3".to_string()));
        assert_eq!(badge_label("123456789012"), Some("12345678".to_string()));
    }

    #[test]
    fn caffeinate_follows_the_app_process() {
        assert_eq!(caffeinate_args(42), vec!["-i", "-w", "42"]);
    }

    #[test]
    fn pending_events_wait_for_the_renderer() {
        let state = LifecycleState::default();
        assert!(!state.renderer_ready.load(Ordering::SeqCst));
        lock(&state.pending).push(deep_link_event("themis://new"));
        let drained = std::mem::take(&mut *lock(&state.pending));
        assert_eq!(drained, vec![json!({"type": "deepLink", "url": "themis://new"})]);
        assert_eq!(inbox_event()["shortcut"]["type"], "inbox");
        assert_eq!(browser_event()["shortcut"]["type"], "browser");
    }
}
