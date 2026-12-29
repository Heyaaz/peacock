use super::*;
use std::collections::HashSet;
use std::io::Read;
use std::sync::{Mutex, MutexGuard, PoisonError};
use tauri::{DragDropEvent, Runtime, State, Webview, WebviewEvent};

const DROPPED_IMAGE_MAX_BYTES: u64 = 10 * 1024 * 1024;

#[derive(Default)]
pub struct DroppedPaths(Mutex<HashSet<PathBuf>>);

impl DroppedPaths {
    pub(super) fn record(&self, webview_label: &str, event: &WebviewEvent) {
        if webview_label != crate::lifecycle::MAIN_WINDOW {
            return;
        }
        if let WebviewEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
            *self.paths() = paths.iter().cloned().collect();
        }
    }

    fn take(&self, path: &Path) -> bool {
        self.paths().remove(path)
    }

    fn paths(&self) -> MutexGuard<'_, HashSet<PathBuf>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

pub fn record_dropped_paths<R: Runtime>(webview: &Webview<R>, event: &WebviewEvent) {
    if let Some(dropped) = webview.try_state::<DroppedPaths>() {
        dropped.record(webview.label(), event);
    }
}

#[tauri::command]
pub async fn native_read_dropped_file(
    webview: Webview,
    dropped: State<'_, DroppedPaths>,
    path: String,
) -> Result<Value, String> {
    ensure_main_webview(&webview)?;
    native_read_dropped_file_impl(&dropped, path).await
}

pub(super) async fn native_read_dropped_file_impl(dropped: &DroppedPaths, path: String) -> Result<Value, String> {
    let path = PathBuf::from(path);
    if !dropped.take(&path) {
        return Err("not-dropped".into());
    }
    if !path.is_absolute() {
        return Err("unreadable".into());
    }
    let info = fs::symlink_metadata(&path).map_err(|_| "unreadable".to_string())?;
    if info.file_type().is_symlink() {
        return Err("symlink".into());
    }
    if info.is_dir() {
        return Err("folder".into());
    }
    if !info.is_file() {
        return Err("unreadable".into());
    }
    if info.len() == 0 {
        return Err("empty".into());
    }
    let image = image_mime(&path).filter(|mime| *mime != "image/svg+xml");
    let limit = if image.is_some() { DROPPED_IMAGE_MAX_BYTES } else { ATTACHMENT_MAX_BYTES };
    if info.len() > limit {
        return Err("too-large".into());
    }
    let mut bytes = Vec::new();
    fs::File::open(&path)
        .and_then(|file| file.take(limit + 1).read_to_end(&mut bytes))
        .map_err(|_| "unreadable".to_string())?;
    if bytes.len() as u64 > limit {
        return Err("too-large".into());
    }
    let name = path
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    let mime = image.unwrap_or_else(|| attachment_mime(&path));
    Ok(json!({"name": name, "mimeType": mime, "data": STANDARD.encode(bytes)}))
}
