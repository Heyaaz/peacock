use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tauri::{AppHandle, Emitter, WebviewWindow};
use tokio::process::{ChildStdin, Command};

use super::usage::run_isolated_command;
use super::{
    ensure_main, find_executable, require_destructive_approval, SingleFlight, INSTALL_GJC_RUNNING,
};

pub(super) struct SignInProcess {
    id: u64,
    writer: std::sync::Arc<tokio::sync::Mutex<Option<ChildStdin>>>,
    kill: tokio::sync::watch::Sender<bool>,
    done: tokio::sync::watch::Receiver<bool>,
}

pub(super) static ONBOARDING_SIGNIN: std::sync::LazyLock<
    tokio::sync::Mutex<Option<SignInProcess>>,
> = std::sync::LazyLock::new(|| tokio::sync::Mutex::new(None));
pub(super) static SIGNIN_SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[tauri::command]
pub async fn native_onboarding_signin_start(
    window: WebviewWindow,
    app: AppHandle,
    executable: Option<String>,
    provider: String,
) -> Result<(), String> {
    ensure_main(&window)?;
    if provider.is_empty()
        || provider.len() > 64
        || !provider
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
    {
        return Err("Unknown sign-in provider".into());
    }
    let _ = executable;
    let path = crate::host_exec::resolve_gjc_for(&app)
        .map_err(|_| "GJC is not installed".to_string())?;
    let mut slot = ONBOARDING_SIGNIN.lock().await;
    if slot.is_some() {
        return Err("A sign-in is already in progress".into());
    }
    let mut child = Command::new(&path)
        .args(["auth-broker", "login", &provider])
        .env(
            "PATH",
            crate::runtime_path(
                &std::env::var("PATH").unwrap_or_default(),
                std::env::var_os("HOME").map(PathBuf::from).as_deref(),
            ),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| format!("failed to start GJC sign-in: {error}"))?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "GJC sign-in stdin unavailable".to_string())?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "GJC sign-in stdout unavailable".to_string())?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| "GJC sign-in stderr unavailable".to_string())?;
    let id = SIGNIN_SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let (kill_tx, mut kill_rx) = tokio::sync::watch::channel(false);
    let (done_tx, done_rx) = tokio::sync::watch::channel(false);
    *slot = Some(SignInProcess {
        id,
        writer: std::sync::Arc::new(tokio::sync::Mutex::new(Some(stdin))),
        kill: kill_tx,
        done: done_rx,
    });
    drop(slot);
    let stdout_app = app.clone();
    let stdout_task = tokio::spawn(async move {
        let mut buffer = [0u8; 4096];
        let mut carry = Vec::new();
        loop {
            match tokio::io::AsyncReadExt::read(&mut stdout, &mut buffer).await {
                Ok(0) => {
                    let text = decode_utf8_chunk(&mut carry, &[], true);
                    if !text.is_empty() {
                        let _ = stdout_app.emit_to("main",
                            "native:onboarding",
                            json!({"kind": "stdout", "text": text}),
                        );
                    }
                    break;
                }
                Ok(read) => {
                    let text = decode_utf8_chunk(&mut carry, &buffer[..read], false);
                    if !text.is_empty() {
                        let _ = stdout_app.emit_to("main",
                            "native:onboarding",
                            json!({"kind": "stdout", "text": text}),
                        );
                    }
                }
                Err(_) => break,
            }
        }
    });
    let diagnostics = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    let diagnostics_task = diagnostics.clone();
    let stderr_task = tokio::spawn(async move {
        let mut buffer = [0u8; 4096];
        let mut carry = Vec::new();
        loop {
            match tokio::io::AsyncReadExt::read(&mut stderr, &mut buffer).await {
                Ok(0) => {
                    let text = decode_utf8_chunk(&mut carry, &[], true);
                    append_signin_diagnostic(&diagnostics_task, &text);
                    break;
                }
                Ok(read) => {
                    let text = decode_utf8_chunk(&mut carry, &buffer[..read], false);
                    append_signin_diagnostic(&diagnostics_task, &text);
                }
                Err(_) => break,
            }
        }
    });
    let wait_app = app.clone();
    tokio::spawn(async move {
        let mut cancelled = false;
        let exit_result = loop {
            if *kill_rx.borrow() {
                cancelled = true;
                break None;
            }
            tokio::select! {
                result = child.wait() => break Some(result),
                changed = kill_rx.changed() => {
                    if changed.is_err() {
                        break None;
                    }
                }
            }
        };
        let exit_result = match exit_result {
            Some(result) => Some(result),
            None => {
                let pid = child.id().map(|value| value as i32);
                if cancelled {
                    #[cfg(unix)]
                    if let Some(pid) = pid {
                        unsafe {
                            libc::kill(pid, libc::SIGTERM);
                        }
                    }
                    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
                    loop {
                        tokio::select! {
                            result = child.wait() => break Some(result),
                            _ = tokio::time::sleep_until(deadline) => {
                                let _ = child.start_kill();
                                break Some(child.wait().await);
                            }
                        }
                    }
                } else {
                    let _ = child.start_kill();
                    Some(child.wait().await)
                }
            }
        };
        let code = match &exit_result {
            Some(Ok(status)) => status.code(),
            _ => None,
        };
        let _ = stdout_task.await;
        let _ = stderr_task.await;
        let stderr_tail = diagnostics
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        let mut slot = ONBOARDING_SIGNIN.lock().await;
        if slot.as_ref().map(|process| process.id) == Some(id) {
            *slot = None;
        }
        drop(slot);
        let _ = done_tx.send(true);
        let _ = wait_app.emit_to("main",
            "native:onboarding",
            json!({"kind": "exit", "code": code, "stderr": stderr_tail}),
        );
    });
    Ok(())
}

pub(super) fn decode_utf8_chunk(carry: &mut Vec<u8>, chunk: &[u8], final_chunk: bool) -> String {
    let mut data = std::mem::take(carry);
    data.extend_from_slice(chunk);
    let mut output = String::new();
    loop {
        match std::str::from_utf8(&data) {
            Ok(text) => {
                output.push_str(text);
                data.clear();
                break;
            }
            Err(error) => {
                let valid = error.valid_up_to();
                if valid > 0 {
                    if let Ok(text) = std::str::from_utf8(&data[..valid]) {
                        output.push_str(text);
                    }
                }
                match error.error_len() {
                    Some(length) => {
                        output.push('\u{FFFD}');
                        data.drain(..valid + length);
                    }
                    None if final_chunk => {
                        output.push_str(&String::from_utf8_lossy(&data[valid..]));
                        data.clear();
                        break;
                    }
                    None => {
                        data.drain(..valid);
                        *carry = data;
                        return output;
                    }
                }
            }
        }
    }
    *carry = data;
    output
}

pub(super) fn append_signin_diagnostic(diagnostics: &std::sync::Arc<std::sync::Mutex<String>>, text: &str) {
    if text.is_empty() {
        return;
    }
    if let Ok(mut guard) = diagnostics.lock() {
        guard.push_str(text);
        let length = guard.len();
        if length > 4000 {
            let cut = length - 4000;
            let adjusted = guard
                .char_indices()
                .map(|(index, _)| index)
                .find(|index| *index >= cut)
                .unwrap_or(length);
            let remainder = guard[adjusted..].to_string();
            *guard = remainder;
        }
    }
}

#[tauri::command]
pub async fn native_onboarding_signin_write(
    window: WebviewWindow,
    text: String,
) -> Result<(), String> {
    ensure_main(&window)?;
    if text.len() > 8192
        || text.trim().is_empty()
        || text.contains('\0')
        || text.contains('\r')
        || text.contains('\n')
    {
        return Err("Sign-in answer is invalid".into());
    }
    let slot = ONBOARDING_SIGNIN.lock().await;
    let process = slot
        .as_ref()
        .ok_or_else(|| "No sign-in is waiting for an answer".to_string())?;
    let mut writer = process.writer.lock().await;
    let stdin = writer
        .as_mut()
        .ok_or_else(|| "Sign-in input is closed".to_string())?;
    tokio::io::AsyncWriteExt::write_all(stdin, format!("{text}\n").as_bytes())
        .await
        .map_err(|error| format!("failed to write sign-in answer: {error}"))?;
    tokio::io::AsyncWriteExt::flush(stdin)
        .await
        .map_err(|error| format!("failed to flush sign-in answer: {error}"))?;
    Ok(())
}

#[tauri::command]
pub async fn native_onboarding_signin_cancel(window: WebviewWindow) -> Result<(), String> {
    ensure_main(&window)?;
    cancel_onboarding_signin().await;
    Ok(())
}

pub(super) async fn cancel_onboarding_signin() {
    let (kill, mut done) = {
        let slot = ONBOARDING_SIGNIN.lock().await;
        match slot.as_ref() {
            Some(process) => (process.kill.clone(), process.done.clone()),
            None => return,
        }
    };
    let _ = kill.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(4), async {
        if *done.borrow() {
            return;
        }
        while done.changed().await.is_ok() {
            if *done.borrow() {
                break;
            }
        }
    })
    .await;
}

pub async fn shutdown_onboarding_signin() {
    cancel_onboarding_signin().await;
}


pub(super) fn stable_release_tag(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 6
        && bytes[0] == b'v'
        && bytes[1..]
            .iter()
            .all(|byte| byte.is_ascii_digit() || *byte == b'.')
        && bytes[1..].iter().filter(|byte| **byte == b'.').count() == 2
        && bytes[1..].split(|byte| *byte == b'.').all(|part| !part.is_empty())
}

pub(super) fn format_curl_failure(context: &str, code: i32, stderr: &str) -> String {
    let detail = stderr.trim();
    if detail.is_empty() {
        format!("{context} with exit {code}")
    } else {
        format!("{context} with exit {code}: {detail}")
    }
}

pub(super) async fn download_gjc_streaming(
    app: &AppHandle,
    curl: &str,
    url: &str,
    temporary: &Path,
    max_time: Duration,
) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options
        .open(temporary)
        .await
        .map_err(|error| format!("GJC download temp failed: {error}"))?;
    let mut child = Command::new(curl)
        .args(["-fsSL", "--max-time", "180", url])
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
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| format!("GJC download failed: {error}"))?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "GJC download failed: missing output pipe".to_string())?;
    let stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| "GJC download failed: missing diagnostic pipe".to_string())?;
    let stderr_task = tokio::spawn(async move {
        let mut output = Vec::new();
        let _ = stderr_pipe
            .take(64 * 1024)
            .read_to_end(&mut output)
            .await;
        String::from_utf8_lossy(&output).into_owned()
    });
    let mut hasher = Sha256::new();
    let mut received = 0u64;
    let mut last_emit = 0u64;
    let mut buffer = [0u8; 64 * 1024];
    let download = tokio::time::timeout(max_time, async {
        loop {
            let read = stdout
                .read(&mut buffer)
                .await
                .map_err(|error| format!("GJC download failed: {error}"))?;
            if read == 0 {
                break;
            }
            file.write_all(&buffer[..read])
                .await
                .map_err(|error| format!("GJC download failed: {error}"))?;
            hasher.update(&buffer[..read]);
            received += read as u64;
            if received - last_emit >= 256 * 1024 {
                last_emit = received;
                let _ = app.emit_to(
                    "main",
                    "native:onboarding",
                    json!({"type": "install-progress", "receivedBytes": received}),
                );
            }
        }
        file.flush()
            .await
            .map_err(|error| format!("GJC download failed: {error}"))
    })
    .await;
    let downloaded = match download {
        Ok(result) => result,
        Err(_) => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            let _ = stderr_task.await;
            return Err("GJC download failed: timed out".into());
        }
    };
    if let Err(error) = downloaded {
        let _ = child.start_kill();
        let _ = child.wait().await;
        let _ = stderr_task.await;
        return Err(error);
    }
    let status = child
        .wait()
        .await
        .map_err(|error| format!("GJC download failed: {error}"))?;
    let stderr = stderr_task.await.unwrap_or_default();
    if !status.success() {
        return Err(format_curl_failure(
            "GJC download failed",
            status.code().unwrap_or(-1),
            &stderr,
        ));
    }
    let _ = app.emit_to(
        "main",
        "native:onboarding",
        json!({"type": "install-progress", "receivedBytes": received}),
    );
    Ok(format!("{:x}", hasher.finalize()))
}

#[tauri::command]
pub async fn native_install_gjc(window: WebviewWindow, app: AppHandle) -> Result<Value, String> {
    ensure_main(&window)?;
    require_destructive_approval()?;
    let _flight = SingleFlight::acquire(&INSTALL_GJC_RUNNING, "GJC installation is already in progress")?;
    let asset = match std::env::consts::ARCH {
        "aarch64" => "gjc-darwin-arm64",
        "x86_64" => "gjc-darwin-x64",
        other => return Err(format!("No GJC release binary for macOS {other}")),
    };
    let curl = find_executable("curl")
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "/usr/bin/curl".to_string());
    let release_url =
        "https://api.github.com/repos/Yeachan-Heo/gajae-code/releases/latest";
    let (release_body, stderr, code) = run_isolated_command(
        &curl,
        &[
            "-fsSL".to_string(),
            "--max-time".to_string(),
            "30".to_string(),
            "-H".to_string(),
            "Accept: application/vnd.github+json".to_string(),
            release_url.to_string(),
        ],
        None,
        Duration::from_secs(35),
    )
    .await?;
    if code != 0 {
        return Err(format_curl_failure("Release lookup download failed", code, &stderr));
    }
    let release: Value =
        serde_json::from_str(&release_body).map_err(|error| format!("Release lookup returned invalid JSON: {error}"))?;
    let tag = release
        .get("tag_name")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !stable_release_tag(tag) {
        return Err(format!("Unexpected GJC release tag: {tag}"));
    }
    let download_origin =
        "https://github.com/Yeachan-Heo/gajae-code/releases/download";
    let checksum_url = format!("{download_origin}/{tag}/gajae-release-binaries.sha256");
    let (checksums, checksum_stderr, checksum_code) = run_isolated_command(
        &curl,
        &["-fsSL".to_string(), "--max-time".to_string(), "30".to_string(), checksum_url],
        None,
        Duration::from_secs(35),
    )
    .await?;
    if checksum_code != 0 {
        return Err(format_curl_failure("Checksum download failed", checksum_code, &checksum_stderr));
    }
    let expected = checksums
        .lines()
        .find_map(|line| {
            let mut parts = line.trim().splitn(2, ' ');
            let hash = parts.next()?;
            let name = parts.next()?.trim_start_matches('*').trim();
            let base = name.rsplit('/').next().unwrap_or(name);
            if base == asset && hash.len() == 64 && hash.chars().all(|ch| ch.is_ascii_hexdigit()) {
                Some(hash.to_ascii_lowercase())
            } else {
                None
            }
        })
        .ok_or_else(|| format!("gajae-release-binaries.sha256 does not list {asset}"))?;
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "home directory unavailable".to_string())?;
    let directory = std::env::var_os("GJC_INSTALL_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local").join("bin"));
    fs::create_dir_all(&directory)
        .map_err(|error| format!("create install directory: {error}"))?;
    let target = directory.join("gjc");
    if target.exists() {
        return Err(format!(
            "{} already exists; use gjc update instead",
            target.display()
        ));
    }
    let mut random = [0u8; 8];
    getrandom::getrandom(&mut random).map_err(|error| format!("download temp name failed: {error}"))?;
    let nonce: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    let temporary = directory.join(format!(".gjc-download-{}-{nonce}", std::process::id()));
    let cleanup = |path: &Path| {
        let _ = fs::remove_file(path);
    };
    let asset_url = format!("{download_origin}/{tag}/{asset}");
    let actual = match download_gjc_streaming(
        &app,
        &curl,
        &asset_url,
        &temporary,
        Duration::from_secs(180),
    )
    .await
    {
        Ok(hash) => hash,
        Err(error) => {
            cleanup(&temporary);
            return Err(error);
        }
    };
    if actual != expected {
        cleanup(&temporary);
        return Err(format!("GJC checksum mismatch for {asset}"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&temporary, fs::Permissions::from_mode(0o755))
            .map_err(|error| {
                cleanup(&temporary);
                format!("chmod GJC failed: {error}")
            })?;
    }
    if target.exists() {
        cleanup(&temporary);
        return Err(format!(
            "{} already exists; use gjc update instead",
            target.display()
        ));
    }
    fs::hard_link(&temporary, &target).map_err(|error| {
        cleanup(&temporary);
        format!("install GJC failed: {error}")
    })?;
    cleanup(&temporary);
    let target_text = target.to_string_lossy().into_owned();
    let (version_output, version_stderr, version_code) = run_isolated_command(
        &target_text,
        &["--version".to_string()],
        None,
        Duration::from_secs(30),
    )
    .await?;
    if version_code != 0 {
        return Err(format!(
            "Installed GJC did not run: {}",
            if version_stderr.trim().is_empty() {
                format!("exit {version_code}")
            } else {
                version_stderr.trim().to_string()
            }
        ));
    }
    let version = version_output
        .split_whitespace()
        .find(|token| {
            token.contains('.')
                && token
                    .trim_start_matches('v')
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-'))
                && token.chars().any(|ch| ch.is_ascii_digit())
        })
        .map(|token| token.trim_start_matches('v').to_string())
        .ok_or_else(|| format!("Installed GJC did not report a version: {}", version_output.trim()))?;
    Ok(json!({"executable": target_text, "version": version}))
}

