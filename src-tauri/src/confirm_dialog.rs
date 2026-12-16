use serde_json::{json, Value};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::webview::WebviewBuilder;
use tauri::{AppHandle, LogicalPosition, Manager, Runtime, Webview, WebviewUrl};
use tokio::sync::oneshot;

use crate::lifecycle::MAIN_WINDOW;

pub const CONFIRM_WEBVIEW: &str = "confirm-dialog";
const READY_TIMEOUT: Duration = Duration::from_secs(15);
const ALIVE_INTERVAL: Duration = Duration::from_millis(400);

struct Pending {
    message: String,
    detail: Option<String>,
    ready: bool,
    reply: Option<oneshot::Sender<bool>>,
}

#[derive(Default)]
pub struct ConfirmDialogState {
    turn: tokio::sync::Mutex<()>,
    pending: Mutex<Option<Pending>>,
}

fn lock(state: &ConfirmDialogState) -> Result<MutexGuard<'_, Option<Pending>>, String> {
    state
        .pending
        .lock()
        .map_err(|_| "confirmation state unavailable".to_string())
}

pub fn is_dialog_command(webview_label: &str, window_label: &str, command: &str) -> bool {
    webview_label == CONFIRM_WEBVIEW
        && window_label == MAIN_WINDOW
        && matches!(command, "native_confirm_dialog_state" | "native_confirm_dialog_answer")
}

fn ensure_dialog<R: Runtime>(webview: &Webview<R>) -> Result<(), String> {
    if webview.label() != CONFIRM_WEBVIEW || webview.window_ref().label() != MAIN_WINDOW {
        return Err("This command is only available from the confirmation dialog".into());
    }
    Ok(())
}

pub async fn ask(app: &AppHandle, message: String, detail: Option<String>) -> Result<bool, String> {
    let state = app
        .try_state::<ConfirmDialogState>()
        .ok_or_else(|| "confirmation state unavailable".to_string())?;
    let _turn = state.turn.lock().await;
    let (reply, answer) = oneshot::channel();
    *lock(&state)? = Some(Pending {
        message,
        detail,
        ready: false,
        reply: Some(reply),
    });
    let result = present(app, &state, answer).await;
    if let Ok(mut pending) = state.pending.lock() {
        *pending = None;
    }
    if let Some(webview) = app.get_webview(CONFIRM_WEBVIEW) {
        let _ = webview.close();
    }
    if let Some(main) = app.get_webview(MAIN_WINDOW) {
        let _ = main.set_focus();
    }
    result
}

async fn present(
    app: &AppHandle,
    state: &ConfirmDialogState,
    mut answer: oneshot::Receiver<bool>,
) -> Result<bool, String> {
    let window = app
        .get_window(MAIN_WINDOW)
        .ok_or_else(|| "main window unavailable".to_string())?;
    if let Some(stale) = app.get_webview(CONFIRM_WEBVIEW) {
        let _ = stale.close();
    }
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    let scale = window
        .scale_factor()
        .map_err(|error| format!("confirmation dialog failed: {error}"))?;
    let size = window
        .inner_size()
        .map_err(|error| format!("confirmation dialog failed: {error}"))?
        .to_logical::<f64>(scale);
    let builder = WebviewBuilder::new(CONFIRM_WEBVIEW, WebviewUrl::App("native.html".into()))
        .transparent(true)
        .auto_resize()
        .focused(true)
        .devtools(cfg!(debug_assertions));
    let webview = window
        .add_child(builder, LogicalPosition::new(0.0, 0.0), size)
        .map_err(|error| format!("confirmation dialog failed: {error}"))?;
    let _ = webview.set_focus();
    let opened = Instant::now();
    loop {
        match tokio::time::timeout(ALIVE_INTERVAL, &mut answer).await {
            Ok(Ok(confirmed)) => return Ok(confirmed),
            Ok(Err(_)) => return Ok(false),
            Err(_) => {}
        }
        if app.get_webview(CONFIRM_WEBVIEW).is_none() {
            return Ok(false);
        }
        let ready = lock(state)?.as_ref().is_some_and(|pending| pending.ready);
        if !ready && opened.elapsed() > READY_TIMEOUT {
            return Err("confirmation dialog did not load".into());
        }
    }
}

#[tauri::command]
pub fn native_confirm_dialog_state(webview: Webview, app: AppHandle) -> Result<Value, String> {
    ensure_dialog(&webview)?;
    let state = app
        .try_state::<ConfirmDialogState>()
        .ok_or_else(|| "confirmation state unavailable".to_string())?;
    let mut pending = lock(&state)?;
    let entry = pending
        .as_mut()
        .ok_or_else(|| "no confirmation is pending".to_string())?;
    entry.ready = true;
    Ok(json!({ "message": entry.message, "detail": entry.detail }))
}

#[tauri::command]
pub fn native_confirm_dialog_answer(
    webview: Webview,
    app: AppHandle,
    confirmed: bool,
) -> Result<(), String> {
    ensure_dialog(&webview)?;
    let state = app
        .try_state::<ConfirmDialogState>()
        .ok_or_else(|| "confirmation state unavailable".to_string())?;
    let reply = lock(&state)?
        .as_mut()
        .and_then(|pending| pending.reply.take())
        .ok_or_else(|| "no confirmation is pending".to_string())?;
    let _ = reply.send(confirmed);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_dialog_webview_may_answer() {
        assert!(is_dialog_command(CONFIRM_WEBVIEW, MAIN_WINDOW, "native_confirm_dialog_answer"));
        assert!(is_dialog_command(CONFIRM_WEBVIEW, MAIN_WINDOW, "native_confirm_dialog_state"));
        assert!(!is_dialog_command(MAIN_WINDOW, MAIN_WINDOW, "native_confirm_dialog_answer"));
        assert!(!is_dialog_command(CONFIRM_WEBVIEW, "quick-input", "native_confirm_dialog_answer"));
        assert!(!is_dialog_command(CONFIRM_WEBVIEW, MAIN_WINDOW, "native_confirm_destructive"));
        assert!(!is_dialog_command(CONFIRM_WEBVIEW, MAIN_WINDOW, "native_repo_run"));
    }
}
