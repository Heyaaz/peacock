use super::*;
use tauri::Webview;
use tauri_plugin_dialog::DialogExt;

pub(super) const CSV_SAVE_MAX_BYTES: usize = 16 * 1024 * 1024;

pub(super) fn csv_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .filter(|character| !character.is_control())
        .map(|character| if matches!(character, '/' | '\\' | ':') { '-' } else { character })
        .collect();
    let trimmed = cleaned.trim().trim_start_matches('.');
    let stem: String = trimmed
        .rsplit_once('.')
        .filter(|(_, extension)| extension.eq_ignore_ascii_case("csv"))
        .map_or(trimmed, |(stem, _)| stem)
        .chars()
        .take(120)
        .collect();
    if stem.is_empty() {
        "usage.csv".to_string()
    } else {
        format!("{stem}.csv")
    }
}

pub(super) fn csv_within_limit(content: &str) -> Result<(), String> {
    if content.len() > CSV_SAVE_MAX_BYTES {
        return Err("파일이 너무 큽니다.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn native_save_csv(
    webview: Webview,
    app: AppHandle,
    name: String,
    content: String,
) -> Result<bool, String> {
    ensure_main_webview(&webview)?;
    csv_within_limit(&content)?;
    let (chosen, choice) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_parent(&webview.window())
        .set_file_name(csv_file_name(&name))
        .add_filter("CSV", &["csv"])
        .save_file(move |path| {
            let _ = chosen.send(path);
        });
    let Some(path) = choice.await.map_err(|_| "저장 창을 열지 못했습니다.".to_string())? else {
        return Ok(false);
    };
    let path = path.into_path().map_err(|error| error.to_string())?;
    fs::write(path, content).map_err(|error| error.to_string())?;
    Ok(true)
}
