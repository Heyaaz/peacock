use std::process::Stdio;
use std::time::Duration;
use tauri::{AppHandle, WebviewWindow};
use tokio::process::Command;

#[tauri::command]
pub async fn native_onboarding_gjc_models(
    window: WebviewWindow,
    app: AppHandle,
    executable: Option<String>,
) -> Result<String, String> {
    crate::native_ops::ensure_main(&window)?;
    let _ = executable;
    let path = crate::host_exec::resolve_gjc_for(&app)
        .map_err(|_| "GJC is not installed".to_string())?;
    let mut command = Command::new(&path);
    command
        .arg("models")
        .env(
            "PATH",
            crate::runtime_path(
                &std::env::var("PATH").unwrap_or_default(),
                std::env::var_os("HOME").map(std::path::PathBuf::from).as_deref(),
            ),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(15), command.output())
        .await
        .map_err(|_| "gjc models timed out".to_string())?
        .map_err(|error| format!("failed to run GJC: {error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(if stderr.trim().is_empty() {
            format!(
                "GJC models failed with exit {}",
                output.status.code().unwrap_or(-1)
            )
        } else {
            stderr.trim().to_string()
        });
    }
    if output.stdout.len() > 1024 * 1024 {
        return Err("GJC models output was too large".into());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}
