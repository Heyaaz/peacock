use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent, PermissionResponse, WebviewBuilder},
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Runtime, Url, Webview, WebviewUrl,
};

const BROWSER_STATE_EVENT: &str = "native:browser-state";
const BROWSER_WEBVIEW_PREFIX: &str = "browser-pane-";
const BROWSER_PROFILE: [u8; 16] = *b"peacock-browser!";
const BROWSER_PERSON_INPUT_EVENT: &str = "native:browser-person-input";
const ZOOM_MIN: f64 = 0.25;
const ZOOM_MAX: f64 = 3.0;
const LOAD_POLL: Duration = Duration::from_millis(400);
const LOAD_WATCH_LIMIT: Duration = Duration::from_secs(300);
const LOAD_IDLE_POLLS: u8 = 2;
const LOAD_FAILED_MESSAGE: &str = "Load failed: the page could not be reached";
const INPUT_POLL: Duration = Duration::from_millis(300);
const INPUT_WATCH_LIMIT: Duration = Duration::from_secs(60 * 60);
const PERSON_INPUT_SCRIPT: &str = r#"(function () {
  try {
    if (window.__peacockInputProbe) return;
    var count = 0;
    var add = EventTarget.prototype.addEventListener;
    ["pointerdown", "mousedown", "keydown", "wheel", "touchstart"].forEach(function (type) {
      add.call(window, type, function (event) {
        if (event.isTrusted) count += 1;
      }, { capture: true, passive: true });
    });
    Object.defineProperty(window, "__peacockInputProbe", {
      value: function () { return count; },
      enumerable: false,
    });
  } catch (error) {}
})();"#;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserPaneFoundState {
    active: u32,
    total: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserPaneState {
    id: String,
    url: String,
    title: String,
    loading: bool,
    can_go_back: bool,
    can_go_forward: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    found: Option<BrowserPaneFoundState>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum BrowserCommand {
    Navigate {
        url: String,
    },
    Back,
    Forward,
    Reload,
    HardReload,
    Stop,
    Zoom {
        factor: f64,
    },
    Find {
        text: String,
        forward: Option<bool>,
        next: Option<bool>,
    },
    FindStop,
    Focus {
        on: String,
    },
}

pub(crate) struct PaneEntry {
    id: String,
    pub(crate) webview: Webview,
    zoom: f64,
    pub(crate) url: String,
    pub(crate) title: String,
    pub(crate) loading: bool,
    pub(crate) error: Option<String>,
    can_go_back: bool,
    can_go_forward: bool,
    first_load: bool,
    pending_move: Option<i8>,
    found: Option<BrowserPaneFoundState>,
    shown: bool,
    load_token: u64,
}

impl PaneEntry {
    fn snapshot(&self) -> BrowserPaneState {
        BrowserPaneState {
            id: self.id.clone(),
            url: self.url.clone(),
            title: self.title.clone(),
            loading: self.loading,
            can_go_back: self.can_go_back,
            can_go_forward: self.can_go_forward,
            error: self.error.clone(),
            found: self.found.clone(),
        }
    }
}

#[derive(Default)]
pub struct BrowserState {
    pub(crate) panes: Mutex<HashMap<String, PaneEntry>>,
}

pub fn is_trusted_ipc_webview<R: Runtime>(webview: &Webview<R>) -> bool {
    webview.label() == "main" && webview.window_ref().label() == "main"
}

pub fn guard_ipc<R: Runtime, F: FnOnce(tauri::ipc::Invoke<R>) -> bool>(
    invoke: tauri::ipc::Invoke<R>,
    next: F,
) -> bool {
    let trusted = is_trusted_ipc_webview(invoke.message.webview_ref());
    if !trusted {
        invoke
            .resolver
            .reject("app IPC is only available to the main webview");
        return true;
    }
    next(invoke)
}

fn pane_label(id: &str) -> Result<String, String> {
    let valid = !id.is_empty()
        && id.len() <= 120
        && id.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.')
        });
    if !valid {
        return Err("invalid browser pane id".to_string());
    }
    Ok(format!("{BROWSER_WEBVIEW_PREFIX}{id}"))
}

fn valid_scheme(scheme: &str) -> bool {
    let mut chars = scheme.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphabetic() => {}
        _ => return false,
    }
    chars.all(|character| character.is_ascii_alphanumeric() || matches!(character, '+' | '-' | '.'))
}

fn starts_with_local_host(text: &str) -> bool {
    for host in ["localhost", "127.0.0.1", "[::1]", "::1"] {
        if let Some(rest) = text.strip_prefix(host) {
            if rest.is_empty()
                || rest.starts_with(':')
                || rest.starts_with('/')
                || rest.starts_with('?')
                || rest.starts_with('#')
            {
                return true;
            }
        }
    }
    false
}

pub(crate) fn parse_browsable_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("empty browser address".to_string());
    }
    let with_scheme = if let Some(index) = trimmed.find("://") {
        let scheme = &trimmed[..index];
        if !valid_scheme(scheme) {
            return Err("invalid browser address".to_string());
        }
        if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
            return Err("only http and https addresses are allowed".to_string());
        }
        trimmed.to_string()
    } else if starts_with_local_host(trimmed) {
        format!("http://{trimmed}")
    } else {
        format!("https://{trimmed}")
    };
    let url =
        Url::parse(&with_scheme).map_err(|error| format!("invalid browser address: {error}"))?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err("only http and https addresses are allowed".to_string());
    }
    if url.host_str().is_none() {
        return Err("browser address has no host".to_string());
    }
    Ok(url)
}

fn is_loopback_host(host: &str) -> bool {
    matches!(
        host.to_ascii_lowercase().as_str(),
        "localhost" | "127.0.0.1" | "::1" | "[::1]"
    )
}

fn same_local_origin(left: &Url, right: &Url) -> bool {
    if left.scheme() != right.scheme() {
        return false;
    }
    if left.port_or_known_default() != right.port_or_known_default() {
        return false;
    }
    match (left.host_str(), right.host_str()) {
        (Some(a), Some(b)) => {
            if is_loopback_host(a) && is_loopback_host(b) {
                true
            } else {
                a.eq_ignore_ascii_case(b)
            }
        }
        _ => false,
    }
}

pub(crate) fn navigation_allowed(app: &AppHandle, url: &Url) -> bool {
    if url.scheme() != "http" && url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    if host.eq_ignore_ascii_case("tauri.localhost") || host.eq_ignore_ascii_case("asset.localhost")
    {
        return false;
    }
    if let Some(dev_url) = app.config().build.dev_url.as_ref() {
        if same_local_origin(url, dev_url) {
            return false;
        }
    }
    true
}

pub(crate) fn update_pane(app: &AppHandle, id: &str, update: impl FnOnce(&mut PaneEntry)) {
    let state = app.state::<BrowserState>();
    let mut panes = match state.panes.lock() {
        Ok(guard) => guard,
        Err(_) => return,
    };
    if let Some(pane) = panes.get_mut(id) {
        update(pane);
    }
}

pub(crate) fn emit_state(app: &AppHandle, id: &str) {
    let snapshot = {
        let state = app.state::<BrowserState>();
        let panes = match state.panes.lock() {
            Ok(guard) => guard,
            Err(_) => return,
        };
        panes.get(id).map(PaneEntry::snapshot)
    };
    if let Some(snapshot) = snapshot {
        let _ = app.emit(BROWSER_STATE_EVENT, snapshot);
    }
}

pub(crate) fn pane_info(app: &AppHandle, id: &str) -> Option<(String, String, bool)> {
    let state = app.state::<BrowserState>();
    let panes = state.panes.lock().ok()?;
    panes
        .get(id)
        .map(|pane| (pane.url.clone(), pane.title.clone(), pane.loading))
}

pub(crate) fn mark_navigating(app: &AppHandle, id: &str, url: &str) {
    update_pane(app, id, |pane| {
        pane.url = url.to_string();
        pane.loading = true;
        pane.error = None;
    });
    emit_state(app, id);
    watch_load(app, id);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct NavState {
    can_go_back: bool,
    can_go_forward: bool,
    loading: bool,
}

#[cfg(target_os = "macos")]
async fn read_nav_state(webview: &Webview) -> Option<NavState> {
    use objc2_web_kit::WKWebView;
    let (sender, receiver) = tokio::sync::oneshot::channel::<Option<NavState>>();
    webview
        .with_webview(move |platform| {
            let state = unsafe {
                let pointer = platform.inner() as *mut WKWebView;
                if pointer.is_null() {
                    None
                } else {
                    let view = &*pointer;
                    Some(NavState {
                        can_go_back: view.canGoBack(),
                        can_go_forward: view.canGoForward(),
                        loading: view.isLoading(),
                    })
                }
            };
            let _ = sender.send(state);
        })
        .ok()?;
    tokio::time::timeout(Duration::from_secs(2), receiver)
        .await
        .ok()?
        .ok()?
}

#[cfg(not(target_os = "macos"))]
async fn read_nav_state(_webview: &Webview) -> Option<NavState> {
    None
}

#[cfg(target_os = "macos")]
fn reload_from_origin(webview: &Webview) -> Result<(), String> {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    use objc2_web_kit::WKWebView;
    webview
        .with_webview(|platform| unsafe {
            let pointer = platform.inner() as *mut WKWebView;
            if pointer.is_null() {
                return;
            }
            let view = &*pointer;
            let _: *mut AnyObject = msg_send![view, reloadFromOrigin];
        })
        .map_err(|error| format!("reload browser pane from its origin: {error}"))
}

#[cfg(not(target_os = "macos"))]
fn reload_from_origin(webview: &Webview) -> Result<(), String> {
    webview
        .eval("window.location.reload()")
        .map_err(|error| format!("reload browser pane: {error}"))
}

async fn refresh_history(app: &AppHandle, id: &str) {
    let Ok(webview) = current_webview(app, id) else {
        return;
    };
    let Some(nav) = read_nav_state(&webview).await else {
        return;
    };
    update_pane(app, id, |pane| {
        pane.can_go_back = nav.can_go_back;
        pane.can_go_forward = nav.can_go_forward;
    });
    emit_state(app, id);
}

pub(crate) struct LoadWatch {
    idle_polls: u8,
}

impl LoadWatch {
    pub(crate) fn new() -> Self {
        Self { idle_polls: 0 }
    }

    pub(crate) fn failed(&mut self, webview_loading: bool) -> bool {
        if webview_loading {
            self.idle_polls = 0;
            return false;
        }
        self.idle_polls = self.idle_polls.saturating_add(1);
        self.idle_polls >= LOAD_IDLE_POLLS
    }
}

fn watch_load(app: &AppHandle, id: &str) {
    let mut token = 0;
    update_pane(app, id, |pane| {
        pane.load_token = pane.load_token.wrapping_add(1);
        token = pane.load_token;
    });
    if token == 0 {
        return;
    }
    let app = app.clone();
    let id = id.to_string();
    tauri::async_runtime::spawn(async move {
        run_load_watch(app, id, token).await;
    });
}

async fn run_load_watch(app: AppHandle, id: String, token: u64) {
    let started = std::time::Instant::now();
    let mut watch = LoadWatch::new();
    loop {
        tokio::time::sleep(LOAD_POLL).await;
        if started.elapsed() > LOAD_WATCH_LIMIT {
            return;
        }
        let current = {
            let state = app.state::<BrowserState>();
            let Ok(panes) = state.panes.lock() else {
                return;
            };
            panes
                .get(&id)
                .filter(|pane| pane.load_token == token && pane.loading)
                .map(|pane| pane.webview.clone())
        };
        let Some(webview) = current else {
            return;
        };
        let Some(nav) = read_nav_state(&webview).await else {
            return;
        };
        if !watch.failed(nav.loading) {
            continue;
        }
        let mut applied = false;
        update_pane(&app, &id, |pane| {
            if pane.load_token == token && pane.loading {
                pane.loading = false;
                pane.error = Some(LOAD_FAILED_MESSAGE.to_string());
                pane.can_go_back = nav.can_go_back;
                pane.can_go_forward = nav.can_go_forward;
                applied = true;
            }
        });
        if applied {
            emit_state(&app, &id);
        }
        return;
    }
}

static INPUT_WATCHES: std::sync::LazyLock<Mutex<HashMap<String, u64>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));
static INPUT_WATCH_SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

async fn read_input_count(webview: &Webview) -> Option<u64> {
    let (sender, receiver) = tokio::sync::oneshot::channel::<Option<u64>>();
    let slot = std::sync::Arc::new(Mutex::new(Some(sender)));
    let callback_slot = slot.clone();
    webview
        .eval_with_callback(
            "(function(){try{return typeof window.__peacockInputProbe==='function'?window.__peacockInputProbe():0;}catch(e){return 0;}})()",
            move |raw| {
                let value = serde_json::from_str::<Value>(&raw)
                    .ok()
                    .and_then(|value| value.as_u64());
                if let Some(sender) = callback_slot.lock().ok().and_then(|mut guard| guard.take()) {
                    let _ = sender.send(value);
                }
            },
        )
        .ok()?;
    tokio::time::timeout(Duration::from_secs(2), receiver)
        .await
        .ok()?
        .ok()?
}

pub(crate) fn person_input_detected(baseline: &mut u64, count: u64) -> bool {
    if count < *baseline {
        *baseline = count;
        return false;
    }
    count > *baseline
}

async fn run_input_watch(app: AppHandle, id: String, token: u64) {
    let started = std::time::Instant::now();
    let mut baseline: Option<u64> = None;
    loop {
        let active = INPUT_WATCHES
            .lock()
            .map(|watches| watches.get(&id) == Some(&token))
            .unwrap_or(false);
        if !active || started.elapsed() > INPUT_WATCH_LIMIT {
            break;
        }
        let Ok(webview) = current_webview(&app, &id) else {
            break;
        };
        if let Some(count) = read_input_count(&webview).await {
            match baseline.as_mut() {
                None => baseline = Some(count),
                Some(known) => {
                    if person_input_detected(known, count) {
                        let _ = app.emit(BROWSER_PERSON_INPUT_EVENT, serde_json::json!({ "id": id }));
                        break;
                    }
                }
            }
        }
        tokio::time::sleep(INPUT_POLL).await;
    }
    if let Ok(mut watches) = INPUT_WATCHES.lock() {
        if watches.get(&id) == Some(&token) {
            watches.remove(&id);
        }
    }
}

#[tauri::command]
pub fn native_browser_watch_input(app: AppHandle, id: String, on: bool) -> Result<(), String> {
    pane_label(&id)?;
    let token = INPUT_WATCH_SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    {
        let mut watches = INPUT_WATCHES
            .lock()
            .map_err(|_| "input watch registry unavailable".to_string())?;
        if on {
            watches.insert(id.clone(), token);
        } else {
            watches.remove(&id);
        }
    }
    if on {
        tauri::async_runtime::spawn(async move {
            run_input_watch(app, id, token).await;
        });
    }
    Ok(())
}

pub(crate) async fn capture_pane_snapshot(
    app: &AppHandle,
    id: &str,
) -> Result<Option<String>, String> {
    let webview = {
        let state = app.state::<BrowserState>();
        let panes = state
            .panes
            .lock()
            .map_err(|_| "browser state unavailable".to_string())?;
        panes
            .get(id)
            .map(|pane| pane.webview.clone())
            .ok_or_else(|| "no browser pane with that id".to_string())?
    };
    #[cfg(target_os = "macos")]
    {
        use base64::Engine;
        use block2::RcBlock;
        use objc2::MainThreadMarker;
        use objc2_app_kit::{
            NSBitmapImageFileType, NSBitmapImageRep, NSBitmapImageRepPropertyKey, NSImage,
        };
        use objc2_foundation::{NSDictionary, NSError};
        use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};
        use std::ptr::NonNull;
        use std::sync::{Arc, Mutex};
        use tokio::sync::oneshot;

        let (sender, receiver) = oneshot::channel::<Result<Option<String>, String>>();
        let slot = Arc::new(Mutex::new(Some(sender)));
        let slot_for_block = slot.clone();
        let outcome = webview.with_webview(move |platform| {
            let slot = slot_for_block;
            let slot_callback = slot.clone();
            unsafe {
                let pointer = platform.inner() as *mut WKWebView;
                if pointer.is_null() {
                    if let Some(tx) = slot.lock().ok().and_then(|mut guard| guard.take()) {
                        let _ = tx.send(Err("browser webview is unavailable".to_string()));
                    }
                    return;
                }
                let view = &*pointer;
                let Some(marker) = MainThreadMarker::new() else {
                    if let Some(tx) = slot.lock().ok().and_then(|mut guard| guard.take()) {
                        let _ = tx.send(Err("browser snapshot must run on the main thread".to_string()));
                    }
                    return;
                };
                let block = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
                    let slot_for_block = slot_callback.clone();
                    let result = (|| -> Result<Option<String>, String> {
                        if image.is_null() {
                            if !error.is_null() {
                                let message = (*error).localizedDescription().to_string();
                                return Err(format!("browser snapshot failed: {message}"));
                            }
                            return Err("browser snapshot returned no image".to_string());
                        }
                        let image = &*image;
                        let Some(tiff) = image.TIFFRepresentation() else {
                            return Err("browser snapshot has no bitmap data".to_string());
                        };
                        let Some(rep) = NSBitmapImageRep::imageRepWithData(&tiff) else {
                            return Err("browser snapshot bitmap is invalid".to_string());
                        };
                        let properties =
                            NSDictionary::<NSBitmapImageRepPropertyKey, objc2::runtime::AnyObject>::new();
                        let Some(data) = rep.representationUsingType_properties(
                            NSBitmapImageFileType::PNG,
                            &properties,
                        ) else {
                            return Err("browser snapshot PNG encoding failed".to_string());
                        };
                        let length = data.length();
                        let mut bytes = vec![0u8; length];
                        if length > 0 {
                            let buffer = NonNull::new(bytes.as_mut_ptr().cast())
                                .ok_or_else(|| "browser snapshot buffer is invalid".to_string())?;
                            data.getBytes_length(buffer, length);
                        }
                        Ok(Some(format!(
                            "data:image/png;base64,{}",
                            base64::engine::general_purpose::STANDARD.encode(bytes)
                        )))
                    })();
                    if let Some(tx) = slot_for_block
                        .lock()
                        .ok()
                        .and_then(|mut guard| guard.take())
                    {
                        let _ = tx.send(result);
                    }
                });
                let configuration = WKSnapshotConfiguration::new(marker);
                view.takeSnapshotWithConfiguration_completionHandler(Some(&configuration), &block);
            }
        });
        if let Err(error) = outcome {
            return Err(format!("capture browser snapshot: {error}"));
        }
        match tokio::time::timeout(Duration::from_secs(10), receiver).await {
            Ok(Ok(value)) => value,
            Ok(Err(_)) => Err("browser snapshot was cancelled".to_string()),
            Err(_) => Err("browser snapshot timed out".to_string()),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = webview;
        Err("browser snapshots are only supported on macOS".to_string())
    }
}

#[tauri::command]
pub async fn native_browser_snapshot(app: AppHandle, id: String) -> Result<Option<String>, String> {
    if id.is_empty() || id.len() > 120 {
        return Err("invalid browser pane id".to_string());
    }
    capture_pane_snapshot(&app, &id).await
}

fn normalize_bounds(bounds: BrowserBounds) -> Result<(f64, f64, f64, f64), String> {
    for value in [bounds.x, bounds.y, bounds.width, bounds.height] {
        if !value.is_finite() {
            return Err("browser bounds must be finite numbers".to_string());
        }
    }
    Ok((
        bounds.x.max(0.0),
        bounds.y.max(0.0),
        bounds.width.max(0.0),
        bounds.height.max(0.0),
    ))
}

pub(crate) fn parse_js_result(raw: &str) -> Option<Value> {
    let parsed: Value = serde_json::from_str(raw).ok()?;
    match parsed {
        Value::String(inner) => serde_json::from_str(&inner).ok(),
        other => Some(other),
    }
}

const FIND_SCRIPT: &str = include_str!("browser_find.js");

const STOP_FIND_SCRIPT: &str = r#"try {
  var state = window.__peacockPaneFind;
  if (state && state.docs) {
    for (var index = 0; index < state.docs.length; index += 1) {
      try { state.docs[index].defaultView.CSS.highlights.delete("peacock-find"); } catch (error) {}
    }
  }
  window.__peacockPaneFind = null;
} catch (error) {}"#;

fn build_find_script(text: &str, forward: bool, next: bool) -> String {
    let encoded = serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_string());
    FIND_SCRIPT
        .replace("__TEXT__", &encoded)
        .replace("__FORWARD__", if forward { "true" } else { "false" })
        .replace("__NEXT__", if next { "true" } else { "false" })
}

#[tauri::command]
pub async fn native_browser_show(
    app: AppHandle,
    id: String,
    url: String,
    bounds: BrowserBounds,
) -> Result<(), String> {
    let label = pane_label(&id)?;
    let (x, y, width, height) = normalize_bounds(bounds)?;
    let position = LogicalPosition::new(x, y);
    let size = LogicalSize::new(width, height);

    let existing = {
        let state = app.state::<BrowserState>();
        let panes = state
            .panes
            .lock()
            .map_err(|_| "browser state unavailable".to_string())?;
        panes
            .get(&id)
            .map(|pane| (pane.webview.clone(), pane.shown))
    };
    if let Some((webview, shown)) = existing {
        webview
            .set_position(position)
            .map_err(|error| format!("position browser pane: {error}"))?;
        webview
            .set_size(size)
            .map_err(|error| format!("resize browser pane: {error}"))?;
        if !shown {
            webview
                .show()
                .map_err(|error| format!("show browser pane: {error}"))?;
            update_pane(&app, &id, |pane| pane.shown = true);
        }
        emit_state(&app, &id);
        return Ok(());
    }

    let target = parse_browsable_url(&url)?;
    if !navigation_allowed(&app, &target) {
        return Err("this address cannot be opened in the embedded browser".to_string());
    }
    let window = app
        .get_window("main")
        .ok_or_else(|| "main window unavailable".to_string())?;
    if let Some(stale) = app.get_webview(&label) {
        let _ = stale.close();
    }

    let profile_dir = crate::native_app_data(&app)?.join("browser-profile");
    std::fs::create_dir_all(&profile_dir)
        .map_err(|error| format!("create browser profile directory: {error}"))?;
    let smoke = cfg!(debug_assertions) && std::env::var_os("PEACOCK_NATIVE_SMOKE_URL").is_some();

    let app_nav = app.clone();
    let app_new_window = app.clone();
    let new_window_label = label.clone();
    let app_load = app.clone();
    let load_id = id.clone();
    let app_title = app.clone();
    let title_id = id.clone();

    let builder = WebviewBuilder::new(label.clone(), WebviewUrl::External(target.clone()))
        .data_directory(profile_dir)
        .initialization_script(PERSON_INPUT_SCRIPT);
    let builder = if smoke {
        builder.incognito(true)
    } else {
        builder.profile_identifier(BROWSER_PROFILE)
    };
    let builder = builder
        .on_navigation(move |url| navigation_allowed(&app_nav, url))
        .on_new_window(move |url, _features| {
            if navigation_allowed(&app_new_window, &url) {
                if let Some(webview) = app_new_window.get_webview(&new_window_label) {
                    let _ = webview.navigate(url);
                }
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |webview, payload| {
            let started = payload.event() == PageLoadEvent::Started;
            let next_url = payload.url().to_string();
            let mut zoom = None;
            update_pane(&app_load, &load_id, |pane| {
                let previous_url = pane.url.clone();
                pane.url = next_url.clone();
                if pane.title.is_empty() || pane.title == previous_url {
                    pane.title = next_url;
                }
                if started {
                    pane.loading = true;
                    pane.error = None;
                    zoom = Some(pane.zoom);
                    if pane.first_load {
                        pane.first_load = false;
                        pane.can_go_back = false;
                        pane.can_go_forward = false;
                    } else if pane.pending_move.take().is_none() {
                        pane.can_go_back = true;
                        pane.can_go_forward = false;
                    }
                } else {
                    pane.loading = false;
                }
            });
            if let Some(factor) = zoom {
                let _ = webview.set_zoom(factor);
            }
            emit_state(&app_load, &load_id);
            if started {
                watch_load(&app_load, &load_id);
            } else {
                let refresh_app = app_load.clone();
                let refresh_id = load_id.clone();
                tauri::async_runtime::spawn(async move {
                    refresh_history(&refresh_app, &refresh_id).await;
                });
            }
        })
        .on_document_title_changed(move |_webview, title| {
            let next_title = title.trim().to_string();
            update_pane(&app_title, &title_id, |pane| {
                pane.title = if next_title.is_empty() {
                    pane.url.clone()
                } else {
                    next_title
                };
            });
            emit_state(&app_title, &title_id);
        })
        .on_download(|_, _| false)
        .on_permission_request(|_, _| PermissionResponse::Deny)
        .devtools(cfg!(debug_assertions));

    let webview = window
        .add_child(builder, position, size)
        .map_err(|error| format!("create browser pane: {error}"))?;
    {
        let state = app.state::<BrowserState>();
        let mut panes = match state.panes.lock() {
            Ok(guard) => guard,
            Err(_) => {
                let _ = webview.close();
                return Err("browser state unavailable".to_string());
            }
        };
        panes.insert(
            id.clone(),
            PaneEntry {
                id: id.clone(),
                webview,
                zoom: 1.0,
                url: target.to_string(),
                title: target.to_string(),
                loading: true,
                error: None,
                can_go_back: false,
                can_go_forward: false,
                first_load: true,
                pending_move: None,
                found: None,
                shown: true,
                load_token: 0,
            },
        );
    }
    emit_state(&app, &id);
    watch_load(&app, &id);
    Ok(())
}

#[tauri::command]
pub fn native_browser_hide(app: AppHandle, id: String) -> Result<(), String> {
    let existing = {
        let state = app.state::<BrowserState>();
        let panes = state
            .panes
            .lock()
            .map_err(|_| "browser state unavailable".to_string())?;
        panes.get(&id).map(|pane| pane.webview.clone())
    };
    if let Some(webview) = existing {
        webview
            .hide()
            .map_err(|error| format!("hide browser pane: {error}"))?;
        update_pane(&app, &id, |pane| pane.shown = false);
    }
    Ok(())
}

#[tauri::command]
pub fn native_browser_close(app: AppHandle, id: String) -> Result<(), String> {
    let _ = crate::browser_cdp::release_pane(&app, &id);
    let entry = {
        let state = app.state::<BrowserState>();
        let mut panes = state
            .panes
            .lock()
            .map_err(|_| "browser state unavailable".to_string())?;
        panes.remove(&id)
    };
    if let Some(pane) = entry {
        let _ = pane.webview.hide();
        pane.webview
            .close()
            .map_err(|error| format!("close browser pane: {error}"))?;
    }
    Ok(())
}

pub(crate) fn current_webview(app: &AppHandle, id: &str) -> Result<Webview, String> {
    let state = app.state::<BrowserState>();
    let panes = state
        .panes
        .lock()
        .map_err(|_| "browser state unavailable".to_string())?;
    panes
        .get(id)
        .map(|pane| pane.webview.clone())
        .ok_or_else(|| "no browser pane with that id".to_string())
}

fn stop_find(app: &AppHandle, id: &str, webview: &Webview) -> Result<(), String> {
    let _ = webview.eval(STOP_FIND_SCRIPT);
    update_pane(app, id, |pane| pane.found = None);
    emit_state(app, id);
    Ok(())
}

#[tauri::command]
pub fn native_browser_command(
    app: AppHandle,
    id: String,
    command: BrowserCommand,
) -> Result<(), String> {
    let webview = current_webview(&app, &id)?;
    match command {
        BrowserCommand::Navigate { url } => {
            let target = parse_browsable_url(&url)?;
            if !navigation_allowed(&app, &target) {
                return Err("this address cannot be opened in the embedded browser".to_string());
            }
            update_pane(&app, &id, |pane| {
                pane.url = target.to_string();
                pane.loading = true;
                pane.error = None;
                pane.pending_move = None;
                if pane.title.is_empty() {
                    pane.title = target.to_string();
                }
            });
            webview
                .navigate(target)
                .map_err(|error| format!("navigate browser pane: {error}"))?;
            emit_state(&app, &id);
            watch_load(&app, &id);
        }
        BrowserCommand::Back => {
            update_pane(&app, &id, |pane| {
                pane.pending_move = Some(-1);
                pane.can_go_forward = true;
            });
            webview
                .eval("window.history.back()")
                .map_err(|error| format!("go back in browser pane: {error}"))?;
            emit_state(&app, &id);
        }
        BrowserCommand::Forward => {
            update_pane(&app, &id, |pane| {
                pane.pending_move = Some(1);
            });
            webview
                .eval("window.history.forward()")
                .map_err(|error| format!("go forward in browser pane: {error}"))?;
            emit_state(&app, &id);
        }
        BrowserCommand::Reload => {
            update_pane(&app, &id, |pane| {
                pane.loading = true;
                pane.error = None;
                pane.pending_move = Some(2);
            });
            webview
                .reload()
                .map_err(|error| format!("reload browser pane: {error}"))?;
            emit_state(&app, &id);
            watch_load(&app, &id);
        }
        BrowserCommand::HardReload => {
            update_pane(&app, &id, |pane| {
                pane.loading = true;
                pane.error = None;
                pane.pending_move = Some(2);
            });
            reload_from_origin(&webview)?;
            emit_state(&app, &id);
            watch_load(&app, &id);
        }
        BrowserCommand::Stop => {
            webview
                .eval("window.stop()")
                .map_err(|error| format!("stop browser pane: {error}"))?;
            update_pane(&app, &id, |pane| pane.loading = false);
            emit_state(&app, &id);
        }
        BrowserCommand::Zoom { factor } => {
            let factor = factor.clamp(ZOOM_MIN, ZOOM_MAX);
            update_pane(&app, &id, |pane| pane.zoom = factor);
            webview
                .set_zoom(factor)
                .map_err(|error| format!("zoom browser pane: {error}"))?;
            emit_state(&app, &id);
        }
        BrowserCommand::Find {
            text,
            forward,
            next,
        } => {
            if text.is_empty() {
                stop_find(&app, &id, &webview)?;
                return Ok(());
            }
            let script = build_find_script(&text, forward.unwrap_or(true), next.unwrap_or(false));
            let app_callback = app.clone();
            let callback_id = id.clone();
            webview
                .eval_with_callback(script, move |raw| {
                    let Some(value) = parse_js_result(&raw) else {
                        return;
                    };
                    let active = value
                        .get("active")
                        .and_then(Value::as_u64)
                        .unwrap_or(0)
                        .min(u32::MAX as u64) as u32;
                    let total = value
                        .get("total")
                        .and_then(Value::as_u64)
                        .unwrap_or(0)
                        .min(u32::MAX as u64) as u32;
                    update_pane(&app_callback, &callback_id, |pane| {
                        pane.found = Some(BrowserPaneFoundState {
                            active: if total == 0 { 0 } else { active },
                            total,
                        });
                    });
                    emit_state(&app_callback, &callback_id);
                })
                .map_err(|error| format!("find in browser pane: {error}"))?;
        }
        BrowserCommand::FindStop => {
            stop_find(&app, &id, &webview)?;
        }
        BrowserCommand::Focus { on } => match on.as_str() {
            "page" => {
                webview
                    .set_focus()
                    .map_err(|error| format!("focus browser pane: {error}"))?;
            }
            "app" => {
                if let Some(main) = app.get_webview("main") {
                    main.set_focus()
                        .map_err(|error| format!("focus main webview: {error}"))?;
                } else if let Some(window) = app.get_window("main") {
                    window
                        .set_focus()
                        .map_err(|error| format!("focus main window: {error}"))?;
                }
            }
            other => return Err(format!("unknown focus target: {other}")),
        },
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_typed_addresses_and_rejects_unsafe_schemes() {
        assert_eq!(
            parse_browsable_url("example.com/docs").unwrap().as_str(),
            "https://example.com/docs"
        );
        assert_eq!(
            parse_browsable_url("localhost:3000").unwrap().as_str(),
            "http://localhost:3000/"
        );
        assert_eq!(
            parse_browsable_url("https://example.com/a")
                .unwrap()
                .as_str(),
            "https://example.com/a"
        );
        assert!(parse_browsable_url("javascript:alert(1)").is_err());
        assert!(parse_browsable_url("file:///etc/passwd").is_err());
        assert!(parse_browsable_url("tauri://localhost/").is_err());
        assert!(parse_browsable_url("").is_err());
    }

    #[test]
    fn validates_pane_ids() {
        assert_eq!(
            pane_label("peacock-side-browser").unwrap(),
            "browser-pane-peacock-side-browser"
        );
        assert!(pane_label("").is_err());
        assert!(pane_label("../main").is_err());
        assert!(pane_label("pane id").is_err());
    }

    #[test]
    fn rejects_non_finite_bounds() {
        assert!(normalize_bounds(BrowserBounds {
            x: f64::NAN,
            y: 0.0,
            width: 100.0,
            height: 100.0,
        })
        .is_err());
        assert_eq!(
            normalize_bounds(BrowserBounds {
                x: -5.0,
                y: 4.2,
                width: 100.0,
                height: 50.0,
            })
            .unwrap(),
            (0.0, 4.2, 100.0, 50.0)
        );
    }

    #[test]
    fn shell_quote_keeps_find_text_inside_script() {
        let script = build_find_script("a\"b</script>", true, false);
        assert!(script.contains("\"a\\\"b</script>\""));
        assert!(!script.contains("__TEXT__"));
        assert!(!script.contains("__FORWARD__"));
        assert!(!script.contains("__NEXT__"));
    }

    #[test]
    fn find_script_is_embedded_and_clears_previous_highlights() {
        let script = build_find_script("needle", false, true);
        assert!(script.contains("\"needle\""));
        assert!(script.contains("peacock-find"));
        assert!(script.contains("__peacockPaneFind"));
        assert!(STOP_FIND_SCRIPT.contains("peacock-find"));
        assert!(STOP_FIND_SCRIPT.contains("__peacockPaneFind = null"));
    }

    #[test]
    fn load_watch_reports_failure_only_after_consecutive_idle_polls() {
        let mut watch = LoadWatch::new();
        assert!(!watch.failed(true));
        assert!(!watch.failed(false));
        assert!(watch.failed(false));
    }

    #[test]
    fn load_watch_resets_when_the_webview_is_loading_again() {
        let mut watch = LoadWatch::new();
        assert!(!watch.failed(false));
        assert!(!watch.failed(true));
        assert!(!watch.failed(false));
        assert!(watch.failed(false));
    }

    #[test]
    fn person_input_requires_a_higher_trusted_event_count() {
        let mut baseline = 3;
        assert!(!person_input_detected(&mut baseline, 3));
        assert!(person_input_detected(&mut baseline, 4));
    }

    #[test]
    fn person_input_rebases_after_the_page_reloads() {
        let mut baseline = 9;
        assert!(!person_input_detected(&mut baseline, 0));
        assert_eq!(baseline, 0);
        assert!(person_input_detected(&mut baseline, 1));
    }

    #[test]
    fn person_input_probe_only_counts_trusted_events() {
        assert!(PERSON_INPUT_SCRIPT.contains("event.isTrusted"));
        assert!(PERSON_INPUT_SCRIPT.contains("__peacockInputProbe"));
        assert!(PERSON_INPUT_SCRIPT.contains("pointerdown"));
        assert!(PERSON_INPUT_SCRIPT.contains("keydown"));
    }
}
