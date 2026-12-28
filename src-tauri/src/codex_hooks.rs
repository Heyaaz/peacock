use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tauri::WebviewWindow;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines, Take};
use tokio::process::{ChildStdin, ChildStdout, Command};

const PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const REAP_TIMEOUT: Duration = Duration::from_secs(2);
const OUTPUT_LIMIT: u64 = 4 * 1024 * 1024;
const ARGUMENT_LIMIT: usize = 32;
const ARGUMENT_LENGTH_LIMIT: usize = 8 * 1024;

type Replies = Lines<BufReader<Take<ChildStdout>>>;

fn valid_hook_arguments(args: &[String]) -> bool {
    args.len() % 2 == 0
        && args.len() <= ARGUMENT_LIMIT
        && args.chunks(2).all(|pair| {
            pair[0] == "-c"
                && pair[1].starts_with("hooks.")
                && pair[1].len() <= ARGUMENT_LENGTH_LIMIT
                && !pair[1].contains('\0')
        })
}

async fn send(stdin: &mut ChildStdin, message: Value) -> Result<(), String> {
    stdin
        .write_all(format!("{message}\n").as_bytes())
        .await
        .map_err(|error| format!("write to codex app-server: {error}"))
}

async fn reply(replies: &mut Replies, id: u64) -> Result<Value, String> {
    loop {
        let line = replies
            .next_line()
            .await
            .map_err(|error| format!("read from codex app-server: {error}"))?
            .ok_or_else(|| "codex app-server closed before answering".to_string())?;
        let Ok(mut message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if message.get("id").and_then(Value::as_u64) != Some(id) {
            continue;
        }
        if let Some(error) = message.get("error") {
            return Err(format!("codex app-server refused the request: {error}"));
        }
        return Ok(message["result"].take());
    }
}

async fn converse(
    stdin: &mut ChildStdin,
    replies: &mut Replies,
    cwd: &str,
) -> Result<Value, String> {
    send(
        stdin,
        json!({"id": 1, "method": "initialize", "params": {"clientInfo": {"name": "peacock", "version": env!("CARGO_PKG_VERSION")}}}),
    )
    .await?;
    let initialized = reply(replies, 1).await?;
    send(stdin, json!({"method": "initialized"})).await?;
    send(
        stdin,
        json!({"id": 2, "method": "hooks/list", "params": {"cwds": [cwd]}}),
    )
    .await?;
    let listed = reply(replies, 2).await?;
    let hooks: Vec<Value> = listed["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| entry["hooks"].as_array())
        .flatten()
        .filter(|hook| hook["source"] == "sessionFlags")
        .cloned()
        .collect();
    Ok(json!({"codexHome": initialized["codexHome"].clone(), "hooks": hooks}))
}

async fn list_hooks(
    program: &Path,
    args: &[String],
    cwd: &Path,
    path: &str,
    timeout: Duration,
) -> Result<Value, String> {
    if !valid_hook_arguments(args) {
        return Err("Codex hook arguments are invalid".into());
    }
    let mut command = Command::new(program);
    command
        .arg("app-server")
        .args(args)
        .env("PATH", path)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|error| format!("start codex app-server: {error}"))?;
    let result = match (child.stdin.take(), child.stdout.take()) {
        (Some(mut stdin), Some(stdout)) => {
            let mut replies = BufReader::new(stdout.take(OUTPUT_LIMIT)).lines();
            tokio::time::timeout(
                timeout,
                converse(&mut stdin, &mut replies, &cwd.to_string_lossy()),
            )
            .await
            .unwrap_or_else(|_| Err("codex app-server did not answer in time".to_string()))
        }
        _ => Err("codex app-server has no pipes".to_string()),
    };
    let ending = crate::read_only::wait_and_end_group(&mut child, std::future::ready(()), Duration::ZERO);
    let _ = tokio::time::timeout(REAP_TIMEOUT, ending).await;
    result
}

#[tauri::command]
pub async fn terminal_codex_hooks(
    window: WebviewWindow,
    binary: String,
    args: Vec<String>,
    cwd: String,
) -> Result<Value, String> {
    if window.label() != crate::lifecycle::MAIN_WINDOW {
        return Err("This command is only available from the main window".into());
    }
    let program = PathBuf::from(crate::terminal::resolve_program(&binary)?);
    let directory = PathBuf::from(&cwd);
    if !directory.is_absolute() || !directory.is_dir() {
        return Err("Workspace must be an existing absolute directory".into());
    }
    let base = crate::login_shell_path()
        .or_else(|| std::env::var("PATH").ok())
        .unwrap_or_default();
    let path = crate::runtime_path(
        &base,
        std::env::var_os("HOME").map(PathBuf::from).as_deref(),
    );
    list_hooks(&program, &args, &directory, &path, PROBE_TIMEOUT).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::time::{Instant, SystemTime, UNIX_EPOCH};

    fn scratch(name: &str) -> PathBuf {
        let unique = format!(
            "peacock-codex-hooks-{name}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0)
        );
        let path = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    fn script(directory: &Path, body: &str) -> PathBuf {
        let path = directory.join("codex");
        std::fs::write(
            &path,
            format!(
                "#!/bin/sh\necho $$ > '{}/pid'\n{body}\n",
                directory.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    fn alive(directory: &Path) -> bool {
        let pid: i32 = std::fs::read_to_string(directory.join("pid"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        unsafe { libc::kill(-pid, 0) == 0 }
    }

    fn settled(directory: &Path) -> bool {
        let deadline = Instant::now() + Duration::from_secs(2);
        while alive(directory) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        !alive(directory)
    }

    fn hook_arguments() -> Vec<String> {
        vec!["-c".into(), "hooks.Stop=[]".into()]
    }

    #[tokio::test]
    async fn lists_session_flag_hooks_and_ends_the_process_group() {
        let directory = scratch("list");
        let program = script(
            &directory,
            r#"read first
echo '{"method":"noise"}'
echo '{"id":1,"result":{"codexHome":"/home/u/.codex"}}'
read second
read third
echo '{"id":2,"result":{"data":[{"hooks":[{"source":"sessionFlags","command":"ours"},{"source":"user","command":"theirs"}]}]}}'
sleep 30"#,
        );

        let listed = list_hooks(
            &program,
            &hook_arguments(),
            &directory,
            "/usr/bin:/bin",
            Duration::from_secs(10),
        )
        .await
        .unwrap();

        assert_eq!(listed["codexHome"], json!("/home/u/.codex"));
        assert_eq!(
            listed["hooks"],
            json!([{"source": "sessionFlags", "command": "ours"}])
        );
        assert!(settled(&directory));
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[tokio::test]
    async fn gives_up_on_a_silent_server_and_ends_it() {
        let directory = scratch("silent");
        let program = script(&directory, "sleep 30");
        let started = Instant::now();

        let listed = list_hooks(
            &program,
            &hook_arguments(),
            &directory,
            "/usr/bin:/bin",
            Duration::from_secs(3),
        )
        .await;

        assert_eq!(
            listed,
            Err("codex app-server did not answer in time".to_string())
        );
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(settled(&directory));
        let _ = std::fs::remove_dir_all(&directory);
    }

    #[tokio::test]
    async fn refuses_arguments_that_are_not_hook_flags() {
        let directory = scratch("arguments");
        for args in [
            vec!["--dangerously-bypass-hook-trust".to_string()],
            vec!["-c".to_string(), "model=x".to_string()],
            vec!["-c".to_string()],
        ] {
            let refused = list_hooks(
                Path::new("/bin/sh"),
                &args,
                &directory,
                "/usr/bin:/bin",
                Duration::from_secs(1),
            )
            .await;
            assert_eq!(refused, Err("Codex hook arguments are invalid".to_string()));
        }
        let _ = std::fs::remove_dir_all(&directory);
    }
}
