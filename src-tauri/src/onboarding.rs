use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

#[tauri::command]
pub async fn native_onboarding_gjc_models(executable: String) -> Result<String, String> {
    let path = PathBuf::from(&executable);
    if !path.is_file() {
        return Err("GJC is not installed".into());
    }
    let mut command = Command::new(&path);
    command
        .arg("models")
        .env_clear()
        .envs(crate::omp_child_environment())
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
