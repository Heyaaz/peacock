use serde_json::{json, Value};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tauri::{AppHandle, WebviewWindow};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

const DEFAULT_OUTPUT_LIMIT: usize = 4 * 1024 * 1024;
const MAX_OUTPUT_LIMIT: usize = 16 * 1024 * 1024;
const PROBE_OUTPUT_LIMIT: usize = 1024 * 1024;
const STDERR_TAIL: usize = 4096;
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
const PROBE_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_ARGUMENTS: usize = 64;
const MAX_ARGUMENT_LENGTH: usize = 8192;
const MAX_PATHS: usize = 64;
const MODELS_FILE_LIMIT: u64 = 1024 * 1024;
const FALLBACK_DIRECTORIES: [&str; 2] = ["/opt/homebrew/bin", "/usr/local/bin"];

fn ensure_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != crate::lifecycle::MAIN_WINDOW {
        return Err("This command is only available from the main window".into());
    }
    Ok(())
}

pub fn configured_agent_from_preferences(text: &str, agent: &str) -> Option<PathBuf> {
    let value: Value = serde_json::from_str(text).ok()?;
    let executable = value
        .pointer(&format!("/agents/{agent}/executable"))?
        .as_str()?
        .trim();
    let path = PathBuf::from(executable);
    path.is_absolute().then_some(path)
}

#[cfg(test)]
pub fn configured_gjc_from_preferences(text: &str) -> Option<PathBuf> {
    configured_agent_from_preferences(text, "gjc")
}

pub fn configured_agent_from_dir(directory: &Path, agent: &str) -> Option<PathBuf> {
    let text = std::fs::read_to_string(directory.join("preferences.json")).ok()?;
    configured_agent_from_preferences(&text, agent)
}

pub fn configured_gjc_from_dir(directory: &Path) -> Option<PathBuf> {
    configured_agent_from_dir(directory, "gjc")
}

pub fn configured_agent(app: &AppHandle, agent: &str) -> Option<PathBuf> {
    let directory = crate::native_app_data(app).ok()?;
    configured_agent_from_dir(&directory, agent)
}

pub fn configured_gjc(app: &AppHandle) -> Option<PathBuf> {
    configured_agent(app, "gjc")
}

pub fn gjc_candidates(
    configured: Option<&Path>,
    gjc_bin: Option<&OsStr>,
    install_directory: Option<&OsStr>,
    home: Option<&Path>,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = configured {
        candidates.push(path.to_path_buf());
    }
    if let Some(value) = gjc_bin.filter(|value| !value.is_empty()) {
        candidates.push(PathBuf::from(value));
    }
    if let Some(directory) = install_directory.filter(|value| !value.is_empty()) {
        candidates.push(PathBuf::from(directory).join("gjc"));
    }
    candidates
        .into_iter()
        .filter(|candidate| candidate.is_absolute())
        .chain(fallback_gjc_paths(home))
        .collect()
}

pub fn fallback_gjc_paths(home: Option<&Path>) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(home) = home {
        paths.push(home.join(".bun").join("bin").join("gjc"));
        paths.push(home.join(".local").join("bin").join("gjc"));
    }
    paths.extend(FALLBACK_DIRECTORIES.iter().map(|directory| Path::new(directory).join("gjc")));
    paths
}

pub fn resolve_gjc(configured: Option<&Path>) -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let gjc_bin = std::env::var_os("GJC_BIN");
    let install = std::env::var_os("GJC_INSTALL_DIR");
    let candidates = gjc_candidates(configured, gjc_bin.as_deref(), install.as_deref(), home.as_deref());
    let explicit = candidates.len().saturating_sub(fallback_gjc_paths(home.as_deref()).len());
    for candidate in &candidates[..explicit] {
        if crate::is_executable_file(candidate) {
            return Ok(candidate.clone());
        }
    }
    if let Some(found) = crate::native_ops::find_executable("gjc") {
        return Ok(found);
    }
    for candidate in &candidates[explicit..] {
        if crate::is_executable_file(candidate) {
            return Ok(candidate.clone());
        }
    }
    Err("GJC executable not found".into())
}

pub fn resolve_gjc_for(app: &AppHandle) -> Result<PathBuf, String> {
    resolve_gjc(configured_gjc(app).as_deref())
}

pub fn resolve_omp_for(app: &AppHandle) -> Result<PathBuf, String> {
    let configured = configured_agent(app, "omp");
    let omp_path = std::env::var_os("OMP_PATH").filter(|value| !value.is_empty());
    let candidates = [configured, omp_path.map(PathBuf::from)];
    for candidate in candidates.into_iter().flatten() {
        if candidate.is_absolute() && crate::is_executable_file(&candidate) {
            return Ok(candidate);
        }
    }
    crate::native_ops::find_executable("omp").ok_or_else(|| "OMP executable not found".into())
}

pub fn resolve_agy_for(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(configured) = configured_agent(app, "antigravity") {
        if crate::is_executable_file(&configured) {
            return Ok(configured);
        }
    }
    crate::native_ops::find_executable("agy").ok_or_else(|| {
        "Antigravity CLI(agy)를 찾지 못했습니다. agy를 설치하거나 PATH에 추가한 뒤 다시 시도해 주세요.".to_string()
    })
}

pub struct RunOutput {
    pub stdout: String,
    pub stderr: String,
    pub code: i32,
}

async fn read_limited<R: AsyncRead + Unpin>(reader: R, limit: usize) -> Vec<u8> {
    let mut buffer = Vec::new();
    let _ = reader.take(limit as u64 + 1).read_to_end(&mut buffer).await;
    buffer
}

async fn read_tail<R: AsyncRead + Unpin>(mut reader: R, keep: usize) -> Vec<u8> {
    let mut tail: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(count) => {
                tail.extend_from_slice(&chunk[..count]);
                if tail.len() > keep {
                    let excess = tail.len() - keep;
                    tail.drain(..excess);
                }
            }
        }
    }
    tail
}

pub fn output_limit_message(limit: usize) -> String {
    format!("GJC output exceeds the {} MiB limit", limit / (1024 * 1024))
}

pub async fn run_program(
    program: &Path,
    args: &[String],
    cwd: Option<&Path>,
    timeout: Duration,
    limit: usize,
) -> Result<RunOutput, std::io::Error> {
    let mut command = Command::new(program);
    command
        .args(args)
        .env("PATH", crate::runtime_path(
            &std::env::var("PATH").unwrap_or_default(),
            std::env::var_os("HOME").map(PathBuf::from).as_deref(),
        ))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(directory) = cwd {
        command.current_dir(directory);
    }
    let mut child = command.spawn()?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let run = async {
        let read_out = async {
            match stdout {
                Some(reader) => read_limited(reader, limit).await,
                None => Vec::new(),
            }
        };
        let read_err = async {
            match stderr {
                Some(reader) => read_tail(reader, STDERR_TAIL).await,
                None => Vec::new(),
            }
        };
        let (out, err) = tokio::join!(read_out, read_err);
        if out.len() > limit {
            let _ = child.kill().await;
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                output_limit_message(limit),
            ));
        }
        let status = child.wait().await?;
        Ok(RunOutput {
            stdout: String::from_utf8_lossy(&out).into_owned(),
            stderr: String::from_utf8_lossy(&err).into_owned(),
            code: status.code().unwrap_or(-1),
        })
    };
    match tokio::time::timeout(timeout, run).await {
        Ok(result) => result,
        Err(_) => Err(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            format!("{} timed out", program.display()),
        )),
    }
}

pub fn validate_arguments(args: &[String]) -> Result<(), String> {
    if args.len() > MAX_ARGUMENTS
        || args
            .iter()
            .any(|argument| argument.len() > MAX_ARGUMENT_LENGTH || argument.contains('\0'))
    {
        return Err("GJC command arguments are invalid".into());
    }
    Ok(())
}

pub fn clamp_limit(requested: Option<usize>) -> usize {
    requested
        .filter(|value| *value > 0)
        .unwrap_or(DEFAULT_OUTPUT_LIMIT)
        .min(MAX_OUTPUT_LIMIT)
}

pub fn failure_message(output: &RunOutput) -> String {
    let stderr = output.stderr.trim();
    if stderr.is_empty() {
        format!("GJC failed with exit {}", output.code)
    } else {
        stderr.to_string()
    }
}

fn gjc_requires_confirmation(args: &[String]) -> bool {
    let Some(command) = args.first().map(String::as_str) else {
        return false;
    };
    let action = args.get(1).map(String::as_str).unwrap_or("");
    match command {
        "mcp" => !matches!(action, "" | "list" | "discover" | "status" | "get" | "tools"),
        "plugin" => !matches!(action, "" | "list" | "discover" | "status" | "info"),
        "config" => matches!(action, "set" | "unset" | "reset" | "edit"),
        "skills" => matches!(action, "install" | "remove" | "add" | "sync" | "update"),
        "update" => !args.iter().any(|value| value == "--check"),
        _ => false,
    }
}

#[tauri::command]
pub async fn native_gjc_run(
    window: WebviewWindow,
    app: AppHandle,
    args: Vec<String>,
    cwd: Option<String>,
    max_output_bytes: Option<usize>,
    timeout_ms: Option<u64>,
) -> Result<String, String> {
    ensure_main(&window)?;
    validate_arguments(&args)?;
    if gjc_requires_confirmation(&args) {
        crate::native_ops::require_destructive_approval()?;
    }
    let program = resolve_gjc_for(&app)?;
    let directory = match cwd.as_deref().filter(|value| !value.is_empty()) {
        Some(value) => {
            let path = PathBuf::from(value);
            if !path.is_absolute() || !path.is_dir() {
                return Err("Workspace must be an existing absolute directory".into());
            }
            Some(path)
        }
        None => None,
    };
    let timeout = timeout_ms
        .map(Duration::from_millis)
        .unwrap_or(DEFAULT_TIMEOUT)
        .min(Duration::from_secs(300));
    let output = run_program(
        &program,
        &args,
        directory.as_deref(),
        timeout,
        clamp_limit(max_output_bytes),
    )
    .await
    .map_err(|error| error.to_string())?;
    if output.code != 0 {
        return Err(failure_message(&output));
    }
    Ok(output.stdout)
}

#[tauri::command]
pub fn native_gjc_resolve(window: WebviewWindow, app: AppHandle) -> Result<Option<String>, String> {
    ensure_main(&window)?;
    Ok(resolve_gjc_for(&app)
        .ok()
        .map(|path| path.to_string_lossy().into_owned()))
}

fn valid_tool_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-'))
}

#[tauri::command]
pub fn native_locate_tool(
    window: WebviewWindow,
    name: String,
    extra: Option<Vec<String>>,
) -> Result<Option<String>, String> {
    ensure_main(&window)?;
    if !valid_tool_name(&name) {
        return Err("invalid executable name".into());
    }
    if let Some(found) = crate::native_ops::find_executable(&name) {
        return Ok(Some(found.to_string_lossy().into_owned()));
    }
    Ok(extra
        .unwrap_or_default()
        .into_iter()
        .take(8)
        .map(PathBuf::from)
        .find(|candidate| candidate.is_absolute() && crate::is_executable_file(candidate))
        .map(|path| path.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn native_run_probe(
    window: WebviewWindow,
    program: String,
    args: Vec<String>,
    timeout_ms: Option<u64>,
) -> Result<Value, String> {
    ensure_main(&window)?;
    validate_arguments(&args)?;
    let path = PathBuf::from(&program);
    let resolved = if path.is_absolute() {
        path
    } else if valid_tool_name(&program) {
        match crate::native_ops::find_executable(&program) {
            Some(found) => found,
            None => return Ok(json!({"found": false})),
        }
    } else {
        return Err("invalid executable".into());
    };
    if !crate::is_executable_file(&resolved) {
        return Ok(json!({"found": false}));
    }
    let timeout = timeout_ms
        .map(Duration::from_millis)
        .unwrap_or(PROBE_TIMEOUT)
        .min(Duration::from_secs(60));
    match run_program(&resolved, &args, None, timeout, PROBE_OUTPUT_LIMIT).await {
        Ok(output) => Ok(json!({
            "found": true,
            "exitCode": output.code,
            "stdout": output.stdout,
            "stderr": output.stderr,
        })),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(json!({"found": false})),
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => Ok(json!({
            "found": true,
            "exitCode": -1,
            "stdout": "",
            "stderr": error.to_string(),
        })),
        Err(error) => Err(error.to_string()),
    }
}

pub fn path_info(candidate: &str) -> Value {
    let path = Path::new(candidate);
    let absolute = path.is_absolute();
    let metadata = if absolute { std::fs::metadata(path).ok() } else { None };
    let kind = match &metadata {
        Some(meta) if meta.is_dir() => "dir",
        Some(meta) if meta.is_file() => "file",
        Some(_) => "other",
        None => "missing",
    };
    let executable = kind == "file" && crate::is_executable_file(path);
    let shebang = kind == "file" && starts_with_shebang(path);
    json!({
        "path": candidate,
        "kind": kind,
        "executable": executable,
        "shebang": shebang,
    })
}

fn starts_with_shebang(path: &Path) -> bool {
    use std::io::Read;
    let mut head = [0u8; 2];
    match std::fs::File::open(path).and_then(|mut file| file.read_exact(&mut head)) {
        Ok(()) => &head == b"#!",
        Err(_) => false,
    }
}

#[tauri::command]
pub fn native_path_info(window: WebviewWindow, paths: Vec<String>) -> Result<Vec<Value>, String> {
    ensure_main(&window)?;
    if paths.len() > MAX_PATHS {
        return Err("Too many paths".into());
    }
    Ok(paths.iter().map(|candidate| path_info(candidate)).collect())
}

pub fn models_file_path(agent_dir: Option<&OsStr>, home: Option<&Path>) -> Option<PathBuf> {
    let directory = match agent_dir.filter(|value| !value.is_empty()) {
        Some(value) => PathBuf::from(value),
        None => home?.join(".gjc").join("agent"),
    };
    let absolute = if directory.is_absolute() {
        directory
    } else {
        std::env::current_dir().ok()?.join(directory)
    };
    Some(absolute.join("models.yml"))
}

#[tauri::command]
pub fn native_gjc_models_file(window: WebviewWindow) -> Result<Option<String>, String> {
    ensure_main(&window)?;
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let agent_dir = std::env::var_os("GJC_CODING_AGENT_DIR");
    let Some(path) = models_file_path(agent_dir.as_deref(), home.as_deref()) else {
        return Ok(None);
    };
    use std::io::Read;
    let Ok(file) = std::fs::File::open(&path) else {
        return Ok(None);
    };
    let mut text = String::new();
    file.take(MODELS_FILE_LIMIT)
        .read_to_string(&mut text)
        .map_err(|error| format!("read {}: {error}", path.display()))?;
    Ok(Some(text))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "peacock-host-exec-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|elapsed| elapsed.as_nanos())
                .unwrap_or_default()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        directory
    }

    #[test]
    fn configured_executable_is_read_from_preferences() {
        let text = r#"{"agents":{"gjc":{"executable":" /opt/tools/gjc "}}}"#;
        assert_eq!(configured_gjc_from_preferences(text), Some(PathBuf::from("/opt/tools/gjc")));
        assert_eq!(configured_gjc_from_preferences(r#"{"agents":{"gjc":{"executable":"gjc"}}}"#), None);
        assert_eq!(configured_gjc_from_preferences(r#"{"agents":{}}"#), None);
        assert_eq!(configured_gjc_from_preferences("not json"), None);
        let directory = temp_dir("prefs");
        assert_eq!(configured_gjc_from_dir(&directory), None);
        std::fs::write(directory.join("preferences.json"), text).unwrap();
        assert_eq!(configured_gjc_from_dir(&directory), Some(PathBuf::from("/opt/tools/gjc")));
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn candidates_follow_the_electron_order() {
        let home = PathBuf::from("/Users/me");
        let candidates = gjc_candidates(
            Some(Path::new("/custom/gjc")),
            Some(OsStr::new("/env/gjc")),
            Some(OsStr::new("/install")),
            Some(&home),
        );
        assert_eq!(
            candidates,
            vec![
                PathBuf::from("/custom/gjc"),
                PathBuf::from("/env/gjc"),
                PathBuf::from("/install/gjc"),
                PathBuf::from("/Users/me/.bun/bin/gjc"),
                PathBuf::from("/Users/me/.local/bin/gjc"),
                PathBuf::from("/opt/homebrew/bin/gjc"),
                PathBuf::from("/usr/local/bin/gjc"),
            ]
        );
        let relative = gjc_candidates(Some(Path::new("gjc")), Some(OsStr::new("")), None, None);
        assert_eq!(relative.len(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn configured_path_wins_when_it_is_executable() {
        use std::os::unix::fs::PermissionsExt;
        let directory = temp_dir("resolve");
        let script = directory.join("gjc");
        std::fs::write(&script, "#!/bin/sh\necho hi\n").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        if std::env::var_os("GJC_BIN").is_none() {
            assert_eq!(resolve_gjc(Some(&script)).unwrap(), script);
        }
        let info = path_info(&script.to_string_lossy());
        assert_eq!(info["kind"], "file");
        assert_eq!(info["executable"], true);
        assert_eq!(info["shebang"], true);
        assert_eq!(path_info(&directory.to_string_lossy())["kind"], "dir");
        assert_eq!(path_info("relative/path")["kind"], "missing");
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn programs_run_with_bounded_output() {
        use std::os::unix::fs::PermissionsExt;
        let directory = temp_dir("run");
        let script = directory.join("tool");
        std::fs::write(&script, "#!/bin/sh\nprintf '%s' \"$1\"\nprintf 'warn' 1>&2\nexit \"$2\"\n").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let ok = runtime
            .block_on(run_program(
                &script,
                &["hello".to_string(), "0".to_string()],
                None,
                Duration::from_secs(10),
                1024,
            ))
            .unwrap();
        assert_eq!((ok.stdout.as_str(), ok.stderr.as_str(), ok.code), ("hello", "warn", 0));
        let failed = runtime
            .block_on(run_program(
                &script,
                &["x".to_string(), "3".to_string()],
                None,
                Duration::from_secs(10),
                1024,
            ))
            .unwrap();
        assert_eq!(failed.code, 3);
        assert_eq!(failure_message(&failed), "warn");
        let too_big = runtime.block_on(run_program(
            &script,
            &["0123456789".to_string(), "0".to_string()],
            None,
            Duration::from_secs(10),
            4,
        ));
        assert_eq!(too_big.err().map(|error| error.kind()), Some(std::io::ErrorKind::InvalidData));
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn argument_and_limit_rules_match_electron() {
        assert!(validate_arguments(&["a".to_string()]).is_ok());
        assert!(validate_arguments(&vec!["a".to_string(); MAX_ARGUMENTS + 1]).is_err());
        assert!(validate_arguments(&["a\0b".to_string()]).is_err());
        assert!(validate_arguments(&["x".repeat(MAX_ARGUMENT_LENGTH + 1)]).is_err());
        assert_eq!(clamp_limit(None), DEFAULT_OUTPUT_LIMIT);
        assert_eq!(clamp_limit(Some(0)), DEFAULT_OUTPUT_LIMIT);
        assert_eq!(clamp_limit(Some(usize::MAX)), MAX_OUTPUT_LIMIT);
        assert_eq!(output_limit_message(16 * 1024 * 1024), "GJC output exceeds the 16 MiB limit");
    }

    #[test]
    fn models_file_lives_in_the_agent_directory() {
        let home = PathBuf::from("/Users/me");
        assert_eq!(
            models_file_path(None, Some(&home)),
            Some(PathBuf::from("/Users/me/.gjc/agent/models.yml"))
        );
        assert_eq!(
            models_file_path(Some(OsStr::new("/data/agent")), Some(&home)),
            Some(PathBuf::from("/data/agent/models.yml"))
        );
        assert_eq!(models_file_path(None, None), None);
    }

    #[test]
    fn tool_names_are_restricted() {
        assert!(valid_tool_name("gh"));
        assert!(valid_tool_name("tail-scale_1.0"));
        assert!(!valid_tool_name("../gh"));
        assert!(!valid_tool_name(""));
        assert!(!valid_tool_name("a b"));
    }

    #[test]
    fn destructive_gjc_mutations_require_confirmation() {
        let args = |values: &[&str]| values.iter().map(|value| value.to_string()).collect::<Vec<_>>();
        assert!(gjc_requires_confirmation(&args(&["mcp", "add", "server"])));
        assert!(gjc_requires_confirmation(&args(&["plugin", "install", "pkg"])));
        assert!(gjc_requires_confirmation(&args(&["config", "set", "a", "b"])));
        assert!(gjc_requires_confirmation(&args(&["update"])));
        assert!(!gjc_requires_confirmation(&args(&["mcp", "list"])));
        assert!(!gjc_requires_confirmation(&args(&["plugin", "list"])));
        assert!(!gjc_requires_confirmation(&args(&["config", "get", "a"])));
        assert!(!gjc_requires_confirmation(&args(&["update", "--check"])));
        assert!(!gjc_requires_confirmation(&args(&["models"])));
    }
}
