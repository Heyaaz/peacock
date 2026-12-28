use std::collections::BTreeSet;
use std::ffi::{OsStr, OsString};
#[cfg(target_os = "macos")]
use std::ffi::CStr;
use std::future::Future;
use std::os::unix::fs::DirBuilderExt;
#[cfg(target_os = "macos")]
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";
const RESOLVER_SOCKET: &str = "/private/var/run/mDNSResponder";
const APP_DATA: [&str; 2] = [
    "Library/Application Support/dev.themis.native",
    "Library/Application Support/dev.peacock.native",
];
const SHELL_STARTUP_FILES: [&str; 8] = [
    ".zshenv",
    ".zprofile",
    ".zshrc",
    ".zlogin",
    ".bashrc",
    ".bash_profile",
    ".bash_login",
    ".profile",
];
const SOCKET_PATH_LIMIT: usize = 104;
const SOCKET_NAME_ROOM: usize = 32;
const DAEMON_IDLE_GRACE_MS: &str = "3000";
const DAEMON_LEASE_GRACE_MS: &str = "500";
const SETTINGS_RUN_OUTSIDE: [&str; 8] = [
    ".gitconfig",
    ".config/git",
    ".claude/settings.json",
    ".claude/settings.local.json",
    ".codex/config.toml",
    ".codex/rules",
    ".codex/hooks",
    ".codex/hooks.json",
];
const LEADER_POLL: Duration = Duration::from_millis(50);

#[cfg(target_os = "macos")]
fn real_path(path: &Path) -> Result<PathBuf, String> {
    use std::os::fd::AsRawFd;
    let opened = std::fs::File::open(path).map_err(|error| format!("resolve {}: {error}", path.display()))?;
    let mut buffer = vec![0u8; libc::PATH_MAX as usize];
    if unsafe { libc::fcntl(opened.as_raw_fd(), libc::F_GETPATH, buffer.as_mut_ptr()) } == -1 {
        return Err(format!(
            "resolve {}: {}",
            path.display(),
            std::io::Error::last_os_error()
        ));
    }
    let end = buffer.iter().position(|byte| *byte == 0).unwrap_or(buffer.len());
    buffer.truncate(end);
    Ok(PathBuf::from(OsString::from_vec(buffer)))
}

#[cfg(not(target_os = "macos"))]
fn real_path(path: &Path) -> Result<PathBuf, String> {
    Err(format!("{}: 읽기 전용 워커는 macOS에서만 열 수 있습니다", path.display()))
}

fn real_directory(path: &Path) -> Result<PathBuf, String> {
    let real = real_path(path)?;
    if !real.is_dir() {
        return Err(format!("{} is not a folder", path.display()));
    }
    Ok(real)
}

pub(crate) fn protected_roots(workspace: &Path) -> Result<Vec<PathBuf>, String> {
    let workspace = real_directory(workspace)?;
    let mut roots = BTreeSet::from([workspace.clone()]);
    let repository = workspace
        .ancestors()
        .find(|folder| folder.join(".git").symlink_metadata().is_ok());
    if let Some(root) = repository {
        roots.insert(root.to_path_buf());
        let marker = root.join(".git");
        let git = if marker.is_dir() {
            marker
        } else {
            let pointer = std::fs::read_to_string(&marker)
                .map_err(|error| format!("read {}: {error}", marker.display()))?;
            let target = pointer
                .strip_prefix("gitdir:")
                .ok_or_else(|| format!("{} does not name a git directory", marker.display()))?;
            root.join(target.trim())
        };
        let git = real_directory(&git)?;
        let commondir = git.join("commondir");
        match std::fs::read_to_string(&commondir) {
            Ok(common) => {
                let common = real_directory(&git.join(common.trim()))?;
                if common.file_name() == Some(OsStr::new(".git")) {
                    roots.extend(common.parent().map(Path::to_path_buf));
                }
                roots.insert(common);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("read {}: {error}", commondir.display())),
        }
        roots.insert(git);
    }
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let home = home.as_deref().and_then(|home| real_directory(home).ok());
    if let Some(root) = roots
        .iter()
        .find(|root| root.parent().is_none() || home.as_deref().is_some_and(|home| home.starts_with(root)))
    {
        return Err(format!(
            "{}은 홈 폴더를 포함해 읽기 전용으로 막을 수 없습니다",
            root.display()
        ));
    }
    Ok(roots.into_iter().collect())
}

pub(crate) fn signal_target(pid: u32) -> Option<libc::pid_t> {
    let pid = libc::pid_t::try_from(pid).ok()?;
    let own = unsafe { [libc::getpid(), libc::getpgrp()] };
    (pid > 1 && !own.contains(&pid)).then_some(pid)
}

#[derive(PartialEq)]
enum Leader {
    Running,
    Exited,
    Gone,
}

fn leader(pid: libc::pid_t) -> Leader {
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let options = libc::WEXITED | libc::WNOHANG | libc::WNOWAIT;
    if unsafe { libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, options) } == -1 {
        return match std::io::Error::last_os_error().kind() {
            std::io::ErrorKind::Interrupted => Leader::Running,
            _ => Leader::Gone,
        };
    }
    if unsafe { info.si_pid() } == pid {
        Leader::Exited
    } else {
        Leader::Running
    }
}

pub(crate) async fn wait_and_end_group(
    child: &mut tokio::process::Child,
    stop: impl Future<Output = ()>,
    grace: Duration,
) -> std::io::Result<std::process::ExitStatus> {
    let Some(group) = child.id().and_then(signal_target) else {
        return child.wait().await;
    };
    let mut stop = std::pin::pin!(stop);
    let mut deadline = None;
    loop {
        match leader(group) {
            Leader::Gone => return child.wait().await,
            Leader::Exited => break,
            Leader::Running => {}
        }
        if deadline.is_some_and(|deadline| tokio::time::Instant::now() >= deadline) {
            break;
        }
        tokio::select! {
            () = &mut stop, if deadline.is_none() => {
                unsafe { libc::killpg(group, libc::SIGTERM) };
                deadline = Some(tokio::time::Instant::now() + grace);
            }
            () = tokio::time::sleep(LEADER_POLL) => {}
        }
    }
    unsafe { libc::killpg(group, libc::SIGKILL) };
    let _ = child.start_kill();
    loop {
        match leader(group) {
            Leader::Running => tokio::time::sleep(LEADER_POLL).await,
            Leader::Exited => {
                unsafe { libc::killpg(group, libc::SIGKILL) };
                break;
            }
            Leader::Gone => break,
        }
    }
    child.wait().await
}

#[cfg(target_os = "macos")]
fn account_home() -> Option<PathBuf> {
    let mut entry: libc::passwd = unsafe { std::mem::zeroed() };
    let mut buffer = vec![0 as libc::c_char; 16 * 1024];
    let mut found: *mut libc::passwd = std::ptr::null_mut();
    let status = unsafe {
        libc::getpwuid_r(libc::getuid(), &mut entry, buffer.as_mut_ptr(), buffer.len(), &mut found)
    };
    if status != 0 || found.is_null() || entry.pw_dir.is_null() {
        return None;
    }
    let home = unsafe { CStr::from_ptr(entry.pw_dir) };
    Some(PathBuf::from(OsStr::from_bytes(home.to_bytes())))
}

#[cfg(not(target_os = "macos"))]
fn account_home() -> Option<PathBuf> {
    None
}

pub(crate) struct Surroundings {
    scratch_parent: PathBuf,
    homes: Vec<PathBuf>,
    state_home: Option<PathBuf>,
    config_dir: Option<OsString>,
    screen_folders: Vec<PathBuf>,
}

impl Surroundings {
    #[cfg(test)]
    pub(crate) fn of_home(home: &Path) -> Surroundings {
        Surroundings {
            scratch_parent: PathBuf::from("/private/tmp"),
            homes: vec![home.to_path_buf()],
            state_home: None,
            config_dir: None,
            screen_folders: Vec::new(),
        }
    }

    pub(crate) fn current() -> Surroundings {
        let variable = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty());
        let mut homes: Vec<PathBuf> = variable("HOME").map(PathBuf::from).into_iter().collect();
        homes.extend(account_home());
        homes.dedup();
        let mut screen_folders = vec![
            PathBuf::from("/private/tmp/screens"),
            PathBuf::from("/private/tmp/uscreens"),
            std::env::temp_dir().join(".screen"),
        ];
        screen_folders.extend(variable("SCREENDIR").map(PathBuf::from));
        Surroundings {
            scratch_parent: PathBuf::from("/private/tmp"),
            homes,
            state_home: variable("XDG_STATE_HOME").map(PathBuf::from),
            config_dir: variable("PI_CONFIG_DIR"),
            screen_folders,
        }
    }
}

#[derive(Default)]
struct Fences {
    hidden: BTreeSet<PathBuf>,
    readable: BTreeSet<PathBuf>,
    kept: BTreeSet<PathBuf>,
    files: BTreeSet<PathBuf>,
}

fn resolved(path: &Path) -> PathBuf {
    let mut existing = path;
    let mut missing = Vec::new();
    loop {
        if let Ok(real) = real_path(existing) {
            return missing.iter().rev().fold(real, |folder: PathBuf, name: &&OsStr| folder.join(name));
        }
        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                missing.push(name);
                existing = parent;
            }
            _ => return path.to_path_buf(),
        }
    }
}

impl Fences {
    fn around(surroundings: &Surroundings, app_data: &Path) -> Fences {
        let mut fences = Fences::default();
        let mut data = vec![app_data.to_path_buf()];
        data.extend(surroundings.homes.iter().flat_map(|home| APP_DATA.map(|folder| home.join(folder))));
        for folder in data {
            let folder = resolved(&folder);
            fences.readable.insert(folder.join("attachments"));
            fences.hidden.insert(folder);
        }
        let mut omp: Vec<PathBuf> = surroundings.state_home.iter().map(|state| state.join("omp")).collect();
        for home in &surroundings.homes {
            omp.push(home.join(".omp"));
            omp.extend(surroundings.config_dir.iter().map(|name| home.join(name)));
            for name in [".gemini/antigravity-cli/daemon", ".gemini/antigravity-cli/persistent_terminals"] {
                fences.hidden.insert(resolved(&home.join(name)));
            }
            for name in ["Library/LaunchAgents", ".screen"] {
                fences.kept.insert(resolved(&home.join(name)));
            }
            for name in SHELL_STARTUP_FILES {
                let file = home.join(name);
                fences.files.insert(resolved(&file));
                fences.files.insert(resolved(home).join(name));
            }
            for name in SETTINGS_RUN_OUTSIDE {
                fences.kept.insert(resolved(&home.join(name)));
                fences.kept.insert(resolved(home).join(name));
            }
        }
        for root in omp {
            for name in ["run/daemon", "run/daemons"] {
                fences.hidden.insert(resolved(&root.join(name)));
            }
        }
        fences.kept.extend(surroundings.screen_folders.iter().map(|folder| resolved(folder)));
        fences
    }

    fn arguments(&self, roots: &[PathBuf], scratch: &Path) -> Vec<OsString> {
        let mut definitions: Vec<OsString> = Vec::new();
        let mut param = |path: &Path| {
            let name = format!("P{}", definitions.len());
            let mut definition = OsString::from(format!("{name}="));
            definition.push(path);
            definitions.push(definition);
            format!("(param \"{name}\")")
        };
        let mut filters = |filter: &str, paths: &mut dyn Iterator<Item = &Path>| -> String {
            paths.map(|path| format!(" ({filter} {})", param(path))).collect()
        };
        let above: BTreeSet<&Path> = roots
            .iter()
            .chain(&self.hidden)
            .chain(&self.kept)
            .chain(&self.files)
            .flat_map(|path| path.ancestors().skip(1))
            .filter(|folder| folder.parent().is_some())
            .collect();
        let own = filters("subpath", &mut std::iter::once(scratch));
        let written = filters("subpath", &mut roots.iter().chain(&self.kept).map(PathBuf::as_path))
            + &filters("literal", &mut self.files.iter().map(PathBuf::as_path));
        let moved = filters("literal", &mut above.into_iter());
        let hidden = filters("subpath", &mut self.hidden.iter().map(PathBuf::as_path));
        let readable = filters("subpath", &mut self.readable.iter().map(PathBuf::as_path));
        let socket = param(scratch);
        let profile = [
            "(version 1)(allow default)".to_string(),
            "(deny file-write-unlink (vnode-type DIRECTORY) (vnode-type SOCKET))".to_string(),
            format!("(allow file-write-unlink{own})"),
            format!("(deny file-write*{written})"),
            format!("(deny file-write-unlink{moved})"),
            format!("(deny file-read* file-write*{hidden})"),
            format!("(allow file-read*{readable})"),
            "(deny network-outbound (remote unix-socket))".to_string(),
            format!(
                "(allow network-outbound (remote unix-socket (path-literal \"{RESOLVER_SOCKET}\")) (remote unix-socket (subpath {socket})))"
            ),
            "(deny lsopen)(deny appleevent-send)(deny job-creation)".to_string(),
        ]
        .concat();
        let mut arguments = vec![OsString::from("-p"), OsString::from(profile)];
        for definition in definitions {
            arguments.push(OsString::from("-D"));
            arguments.push(definition);
        }
        arguments
    }
}

pub(crate) struct Concealed {
    pub(crate) homes: Vec<PathBuf>,
    pub(crate) unreadable: Vec<PathBuf>,
    pub(crate) readable: Vec<PathBuf>,
    pub(crate) unwritable: Vec<PathBuf>,
}

pub(crate) fn concealed(surroundings: &Surroundings, app_data: &Path) -> Concealed {
    let fences = Fences::around(surroundings, app_data);
    Concealed {
        homes: surroundings.homes.iter().map(|home| resolved(home)).collect(),
        unwritable: fences.hidden.iter().chain(&fences.kept).chain(&fences.files).cloned().collect(),
        unreadable: fences.hidden.into_iter().collect(),
        readable: fences.readable.into_iter().collect(),
    }
}

pub(crate) struct Sandbox {
    scratch: PathBuf,
}

impl Sandbox {
    fn create(parent: &Path) -> Result<Sandbox, String> {
        let parent = real_directory(parent)?;
        let mut random = [0u8; 8];
        getrandom::getrandom(&mut random).map_err(|error| format!("random source unavailable: {error}"))?;
        let name: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        let scratch = parent.join(format!("pk-ro-{name}"));
        if scratch.as_os_str().len() + SOCKET_NAME_ROOM > SOCKET_PATH_LIMIT {
            return Err(format!("{}: 읽기 전용 워커의 전용 폴더 경로가 너무 깁니다", scratch.display()));
        }
        let mut private = std::fs::DirBuilder::new();
        private.mode(0o700);
        private
            .create(&scratch)
            .map_err(|error| format!("create {}: {error}", scratch.display()))?;
        let sandbox = Sandbox { scratch };
        private
            .create(sandbox.scratch.join("tmp"))
            .map_err(|error| format!("create {}: {error}", sandbox.scratch.display()))?;
        Ok(sandbox)
    }

    pub(crate) fn prepare(&self, command: &mut std::process::Command) {
        std::os::unix::process::CommandExt::process_group(command, 0);
        command
            .env("OMP_DAEMON_DIR", &self.scratch)
            .env("OMP_DAEMON_IDLE_GRACE_MS", DAEMON_IDLE_GRACE_MS)
            .env("OMP_DAEMON_RESUME_LEASE_GRACE_MS", DAEMON_LEASE_GRACE_MS)
            .env_remove("OMP_DAEMON_TCP")
            .env("TMPDIR", self.scratch.join("tmp"));
    }

    fn remove(&self) {
        let _ = std::fs::remove_dir_all(&self.scratch);
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        self.remove();
    }
}

static LIVE: Mutex<Vec<Weak<Sandbox>>> = Mutex::new(Vec::new());

fn live() -> std::sync::MutexGuard<'static, Vec<Weak<Sandbox>>> {
    LIVE.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(crate) fn remove_all_scratch() {
    let sandboxes: Vec<Arc<Sandbox>> = live().drain(..).filter_map(|sandbox| sandbox.upgrade()).collect();
    for sandbox in sandboxes {
        sandbox.remove();
    }
}

pub(crate) struct Launch {
    pub(crate) program: PathBuf,
    pub(crate) args: Vec<OsString>,
    pub(crate) sandbox: Option<Arc<Sandbox>>,
}

pub(crate) fn launch<A: AsRef<OsStr>>(
    program: &Path,
    args: &[A],
    read_only: Option<&str>,
    app_data: impl FnOnce() -> Result<PathBuf, String>,
) -> Result<Launch, String> {
    match read_only {
        Some(folder) => launch_in(&Surroundings::current(), program, args, Path::new(folder), &app_data()?),
        None => Ok(Launch {
            program: program.to_path_buf(),
            args: args.iter().map(|arg| arg.as_ref().to_owned()).collect(),
            sandbox: None,
        }),
    }
}

fn launch_in<A: AsRef<OsStr>>(
    surroundings: &Surroundings,
    program: &Path,
    args: &[A],
    folder: &Path,
    app_data: &Path,
) -> Result<Launch, String> {
    let wrapper = Path::new(SANDBOX_EXEC);
    if !wrapper.is_file() {
        return Err("sandbox-exec를 찾지 못해 읽기 전용 워커를 열 수 없습니다".into());
    }
    let roots = protected_roots(folder)?;
    let fences = Fences::around(surroundings, app_data);
    let sandbox = Arc::new(Sandbox::create(&surroundings.scratch_parent)?);
    if roots.iter().chain(&fences.hidden).any(|kept| sandbox.scratch.starts_with(kept)) {
        return Err(format!(
            "{}: 작업 폴더가 임시 폴더를 포함해 읽기 전용 워커를 열 수 없습니다",
            folder.display()
        ));
    }
    let mut wrapped = fences.arguments(&roots, &sandbox.scratch);
    wrapped.push(program.into());
    wrapped.extend(args.iter().map(|arg| arg.as_ref().to_owned()));
    let mut open = live();
    open.retain(|known| known.strong_count() > 0);
    open.push(Arc::downgrade(&sandbox));
    drop(open);
    Ok(Launch {
        program: wrapper.to_path_buf(),
        args: wrapped,
        sandbox: Some(sandbox),
    })
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::os::unix::net::UnixListener;
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
    use std::time::Duration;
    use tokio::io::AsyncReadExt;

    extern "C" {
        fn sandbox_check(pid: libc::pid_t, operation: *const libc::c_char, filter: libc::c_int, ...) -> libc::c_int;
    }

    struct Scratch(PathBuf);

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn scratch(_label: &str) -> Scratch {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = PathBuf::from(format!(
            "/private/tmp/pkt-{}-{}-{:x}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst),
            unique as u32
        ));
        std::fs::create_dir_all(&path).unwrap();
        Scratch(path)
    }

    struct World {
        base: Scratch,
        home: PathBuf,
        data: PathBuf,
        repo: PathBuf,
        surroundings: Surroundings,
    }

    fn world(label: &str) -> World {
        let base = scratch(label);
        let home = base.0.join("home");
        let data = base.0.join("app data");
        let (repo, _) = repository(&base.0);
        for folder in [&home, &data, &base.0.join("s")] {
            std::fs::create_dir_all(folder).unwrap();
        }
        let surroundings = Surroundings {
            scratch_parent: base.0.join("s"),
            homes: vec![home.clone()],
            state_home: None,
            config_dir: None,
            screen_folders: vec![base.0.join("screens")],
        };
        World { base, home, data, repo, surroundings }
    }

    impl World {
        fn launch(&self, script: &str, paths: &[&Path]) -> Launch {
            let mut args = vec!["-c".to_string(), script.to_string(), "sh".to_string()];
            args.extend(paths.iter().map(|path| path.to_str().unwrap().to_string()));
            launch_in(&self.surroundings, Path::new("/bin/sh"), &args, &self.repo, &self.data).unwrap()
        }

        fn run(&self, script: &str, paths: &[&Path]) -> (bool, String) {
            run(&self.launch(script, paths), &self.repo)
        }

        fn file(&self, path: PathBuf, content: &str) -> PathBuf {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, content).unwrap();
            path
        }
    }

    fn command(launch: &Launch, cwd: &Path) -> Command {
        let mut command = Command::new(&launch.program);
        command.args(&launch.args).current_dir(cwd);
        if let Some(sandbox) = &launch.sandbox {
            sandbox.prepare(&mut command);
        }
        command
    }

    fn run(launch: &Launch, cwd: &Path) -> (bool, String) {
        let output = command(launch, cwd).output().unwrap();
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        (output.status.success(), text)
    }

    fn server(path: &Path) -> Arc<AtomicUsize> {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let listener = UnixListener::bind(path).unwrap();
        let accepted = Arc::new(AtomicUsize::new(0));
        let count = accepted.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                if stream.is_ok() {
                    count.fetch_add(1, Ordering::SeqCst);
                }
            }
        });
        accepted
    }

    fn settled(accepted: &Arc<AtomicUsize>) -> usize {
        std::thread::sleep(Duration::from_millis(100));
        accepted.load(Ordering::SeqCst)
    }

    fn git(directory: &Path, args: &[&str]) {
        let status = Command::new("git")
            .arg("-C")
            .arg(directory)
            .args(["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null"])
            .args(args)
            .status()
            .unwrap();
        assert!(status.success(), "git {args:?}");
    }

    fn repository(base: &Path) -> (PathBuf, PathBuf) {
        let repo = base.join("out dir").join("repo 'q\"(x)\\y=z");
        let worktree = base.join("tree \"w\"");
        std::fs::create_dir_all(repo.join("sub")).unwrap();
        git(&repo, &["init", "-q"]);
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        std::fs::write(repo.join("sub").join("b.txt"), "two\n").unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-qm", "init"]);
        git(&repo, &["worktree", "add", "-q", "-b", "side", worktree.to_str().unwrap()]);
        (repo, worktree)
    }

    fn sandboxed(read_only: &Path, script: &str, paths: &[&Path]) -> (bool, String) {
        let world = world("folder");
        let mut args = vec!["-c".to_string(), script.to_string(), "sh".to_string()];
        args.extend(paths.iter().map(|path| path.to_str().unwrap().to_string()));
        let launch = launch_in(&world.surroundings, Path::new("/bin/sh"), &args, read_only, &world.data).unwrap();
        run(&launch, read_only)
    }

    fn assert_denied(read_only: &Path, folder: &Path) {
        let target = folder.join("written");
        let (ok, output) = sandboxed(read_only, "echo x > \"$1\"", &[&target]);
        assert!(!ok && !target.exists(), "wrote {}: {output}", target.display());
    }

    #[test]
    fn blocks_writes_in_the_workspace_and_its_git_folder_and_still_reads() {
        let base = scratch("plain");
        let (repo, _) = repository(&base.0);
        let workspace = repo.join("sub");
        for folder in [&workspace, &repo, &repo.join(".git")] {
            assert_denied(&workspace, folder);
        }
        let (ok, output) = sandboxed(&workspace, "rm \"$1\"", &[&repo.join("a.txt")]);
        assert!(!ok && repo.join("a.txt").exists(), "{output}");
        let (ok, output) = sandboxed(&workspace, "git status --porcelain && git log --oneline && head -1 b.txt", &[]);
        assert!(ok && output.contains("init") && output.contains("two"), "{output}");
        let (ok, output) = sandboxed(&workspace, "echo ok > \"$1\" && cat \"$1\"", &[&base.0.join("outside")]);
        assert!(ok, "{output}");
    }

    #[test]
    fn protects_a_worktree_together_with_the_main_repository() {
        let base = scratch("worktree");
        let (repo, worktree) = repository(&base.0);
        let common = repo.join(".git");
        let pointer = std::fs::read_to_string(worktree.join(".git")).unwrap();
        let git_dir = PathBuf::from(pointer.trim_start_matches("gitdir:").trim());
        assert!(git_dir.is_dir(), "{}", git_dir.display());
        for folder in [&worktree, &repo, &common, &git_dir] {
            assert_denied(&worktree, folder);
        }
        let (ok, output) = sandboxed(&worktree, "git status --porcelain && head -1 a.txt", &[]);
        assert!(ok && output.contains("one"), "{output}");
    }

    #[test]
    fn follows_links_and_the_data_volume_spelling() {
        let base = scratch("spelling");
        let (repo, _) = repository(&base.0);
        let link = base.0.join("link to repo");
        std::os::unix::fs::symlink(&repo, &link).unwrap();
        assert_denied(&link, &repo);
        assert_denied(&link, &link);
        let data = PathBuf::from(format!(
            "/System/Volumes/Data{}",
            std::fs::canonicalize(&repo).unwrap().display()
        ));
        assert!(data.is_dir(), "{}", data.display());
        assert_denied(&data, &repo);
        assert_denied(&repo, &data);
    }

    #[test]
    fn does_not_let_the_protected_folder_be_moved_or_linked_out() {
        let base = scratch("move");
        let (repo, _) = repository(&base.0);
        let outer = repo.parent().unwrap();
        for moved in [repo.as_path(), outer] {
            let (ok, output) = sandboxed(&repo, "mv \"$1\" \"$2\"", &[moved, &base.0.join("elsewhere")]);
            assert!(!ok && moved.is_dir(), "moved {}: {output}", moved.display());
        }
        let alias = base.0.join("alias");
        let (ok, output) = sandboxed(&repo, "ln \"$1\" \"$2\"", &[&repo.join("a.txt"), &alias]);
        assert!(!ok && !alias.exists(), "{output}");
    }

    #[test]
    fn reaches_no_unix_socket_outside_its_own_folder_also_after_moving_or_linking_it() {
        let world = world("sockets");
        let shared = world.home.join(".omp/run/daemon/daemon.sock");
        let host = world.base.0.join("tmp/themis-terminal/terminal-host.sock");
        let nested = world.base.0.join("tmp/tmux/inner/default");
        let accepted = [server(&shared), server(&host), server(&nested)];
        let attempts = [
            ("nc -w 2 -U \"$1\" </dev/null", shared.clone()),
            ("nc -w 2 -U \"$1\" </dev/null", host.clone()),
            ("ln -s \"$1\" \"$OMP_DAEMON_DIR/s\" && nc -w 2 -U \"$OMP_DAEMON_DIR/s\" </dev/null", host.clone()),
            ("ln \"$1\" \"$OMP_DAEMON_DIR/l\" && nc -w 2 -U \"$OMP_DAEMON_DIR/l\" </dev/null", host.clone()),
            ("mv \"$1\" \"$OMP_DAEMON_DIR/m\" && nc -w 2 -U \"$OMP_DAEMON_DIR/m\" </dev/null", host.clone()),
            (
                "mv \"$1\" \"$OMP_DAEMON_DIR/d\" && nc -w 2 -U \"$OMP_DAEMON_DIR/d/inner/default\" </dev/null",
                nested.parent().unwrap().parent().unwrap().to_path_buf(),
            ),
        ];
        for (script, path) in attempts {
            let (ok, output) = world.run(script, &[&path]);
            assert!(!ok, "{script} on {}: {output}", path.display());
        }
        assert_eq!(accepted.map(|count| settled(&count)), [0, 0, 0]);
        assert!(host.exists() && nested.exists() && shared.exists());
    }

    #[test]
    fn gets_a_private_short_daemon_folder_it_can_use_and_cannot_start_the_shared_one() {
        let world = world("daemon");
        std::fs::create_dir_all(world.home.join(".omp/run/daemon")).unwrap();
        let script = "test -n \"$OMP_DAEMON_DIR\" && test -z \"$OMP_DAEMON_TCP\" && test -d \"$TMPDIR\" \\
            && test \"$OMP_DAEMON_RESUME_LEASE_GRACE_MS\" -le 1000 \\
            && { nc -lU \"$OMP_DAEMON_DIR/daemon.sock\" >\"$TMPDIR/got\" & } && sleep 0.3 \\
            && echo hello | nc -w 2 -U \"$OMP_DAEMON_DIR/daemon.sock\" && sleep 0.2 && cat \"$TMPDIR/got\" \\
            && printf 'dir=%s\\n' \"$OMP_DAEMON_DIR\"";
        let launch = world.launch(script, &[]);
        let (ok, output) = run(&launch, &world.repo);
        assert!(ok && output.contains("hello"), "{output}");
        let folder = PathBuf::from(output.lines().find_map(|line| line.strip_prefix("dir=")).unwrap());
        assert!(folder.starts_with(world.base.0.join("s")), "{}", folder.display());
        assert!(folder.join("daemon.sock").as_os_str().len() < 104);
        let other = world.launch("printf '%s' \"$OMP_DAEMON_DIR\"", &[]);
        assert_ne!(run(&other, &world.repo).1, folder.to_str().unwrap());
        for path in [world.home.join(".omp/run/daemon/daemon.lock"), world.home.join(".omp/run/daemon/daemon.sock")] {
            let (ok, output) = world.run("echo x > \"$1\"", &[&path]);
            assert!(!ok && !path.exists(), "{output}");
        }
        drop(launch);
        assert!(!folder.exists());
    }

    #[test]
    fn keeps_app_data_and_other_agents_servers_secret_but_reads_attachments() {
        let world = world("data");
        let installed = world.home.join("Library/Application Support/dev.themis.native");
        let mut secrets = Vec::new();
        for data in [&world.data, &installed] {
            secrets.push(world.file(data.join("delegate/x.token"), "secret"));
            secrets.push(world.file(data.join("agent-hooks/token"), "secret"));
            secrets.push(world.file(data.join("remote-devices.json"), "secret"));
        }
        secrets.push(world.file(world.home.join(".gemini/antigravity-cli/daemon/cli-server.json"), "secret"));
        secrets.push(world.file(world.home.join(".omp/run/daemon/token"), "secret"));
        for secret in &secrets {
            let copy = world.base.0.join("copy");
            for script in ["cat \"$1\"", "ln \"$1\" \"$2\"", "cp -c \"$1\" \"$2\"", "echo x > \"$1\""] {
                let (ok, output) = world.run(script, &[secret, &copy]);
                assert!(!ok && !copy.exists() && !output.contains("secret"), "{script} {}: {output}", secret.display());
            }
            assert_eq!(std::fs::read_to_string(secret).unwrap(), "secret");
        }
        for data in [&world.data, &installed] {
            let attached = world.file(data.join("attachments/a.txt"), "attached");
            let (ok, output) = world.run("cat \"$1\"", &[&attached]);
            assert!(ok && output.contains("attached"), "{output}");
            let (ok, output) = world.run("echo x >> \"$1\"", &[&attached]);
            assert!(!ok, "{output}");
            let (ok, output) = world.run("mv \"$1\" \"$2\"", &[data.parent().unwrap(), &world.base.0.join("moved")]);
            assert!(!ok && data.is_dir(), "{output}");
        }
    }

    #[test]
    fn leaves_nothing_behind_that_would_run_later_outside() {
        let world = world("later");
        std::fs::create_dir_all(world.home.join("Library/LaunchAgents")).unwrap();
        std::fs::create_dir_all(world.base.0.join("screens")).unwrap();
        for path in [
            world.home.join("Library/LaunchAgents/x.plist"),
            world.home.join(".zshrc"),
            world.home.join(".zshenv"),
            world.home.join(".zprofile"),
            world.home.join(".bash_profile"),
            world.base.0.join("screens/1.session"),
        ] {
            let (ok, output) = world.run("echo x > \"$1\"", &[&path]);
            assert!(!ok && !path.exists(), "wrote {}: {output}", path.display());
        }
        for script in ["crontab -l", "at -l"] {
            let (ok, output) = world.run(script, &[]);
            assert!(!ok && output.contains("not permitted"), "{script}: {output}");
        }
        let mut waiting = command(&world.launch("echo ready; exec sleep 5", &[]), &world.repo)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(waiting.stdout.take().unwrap()).read_line(&mut line).unwrap();
        let answers = ["lsopen", "appleevent-send", "job-creation"].map(|operation| {
            let name = std::ffi::CString::new(operation).unwrap();
            unsafe { sandbox_check(waiting.id() as libc::pid_t, name.as_ptr(), 0) }
        });
        let _ = waiting.kill();
        let _ = waiting.wait();
        assert_eq!(answers, [1, 1, 1]);
    }

    fn worker(world: &World, script: &str) -> (Launch, tokio::process::Child, tokio::process::ChildStdout) {
        let launch = world.launch(script, &[]);
        let mut child = tokio::process::Command::from(command(&launch, &world.repo))
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        (launch, child, stdout)
    }

    async fn closed(stdout: &mut tokio::process::ChildStdout) -> bool {
        tokio::time::timeout(Duration::from_secs(5), stdout.read_to_end(&mut Vec::new()))
            .await
            .is_ok()
    }

    #[tokio::test]
    async fn ends_the_rest_of_the_group_once_the_worker_exits() {
        let world = world("end");
        let (_launch, mut child, mut stdout) = worker(&world, "sleep 20 & sleep 20 & exit 3");
        let mut outside = Command::new("sleep").arg("20").spawn().unwrap();
        let status = wait_and_end_group(&mut child, std::future::pending(), Duration::from_secs(1)).await;
        let emptied = closed(&mut stdout).await;
        let spared = matches!(outside.try_wait(), Ok(None));
        let _ = outside.kill();
        let _ = outside.wait();
        assert_eq!(status.unwrap().code(), Some(3));
        assert!(emptied && spared, "emptied {emptied} spared {spared}");
    }

    #[tokio::test]
    async fn ends_a_group_that_ignores_the_polite_request() {
        let world = world("stop");
        let (_launch, mut child, mut stdout) = worker(&world, "trap '' TERM; sleep 20 & echo ready; wait");
        let mut ready = [0u8; 6];
        stdout.read_exact(&mut ready).await.unwrap();
        let status = tokio::time::timeout(
            Duration::from_secs(5),
            wait_and_end_group(&mut child, async {}, Duration::from_millis(300)),
        )
        .await;
        let status = status.unwrap().unwrap();
        assert_eq!(std::os::unix::process::ExitStatusExt::signal(&status), Some(libc::SIGKILL));
        assert!(closed(&mut stdout).await);
    }

    #[tokio::test]
    async fn ends_a_leader_that_left_its_group() {
        let world = world("moved");
        let (_launch, mut child, mut stdout) = worker(
            &world,
            "exec perl -MPOSIX -e 'POSIX::setpgid(0, getpgrp(getppid)) or die; $| = 1; print \"moved\\n\"; sleep 20'",
        );
        let mut ready = [0u8; 6];
        stdout.read_exact(&mut ready).await.unwrap();
        let status = tokio::time::timeout(
            Duration::from_secs(5),
            wait_and_end_group(&mut child, async {}, Duration::from_millis(300)),
        )
        .await;
        let status = status.unwrap().unwrap();
        assert_eq!(std::os::unix::process::ExitStatusExt::signal(&status), Some(libc::SIGKILL));
    }

    #[test]
    fn keeps_settings_that_would_run_outside_later() {
        let world = world("settings");
        let settings = [
            ".gitconfig",
            ".config/git/config",
            ".claude/settings.json",
            ".claude/settings.local.json",
            ".codex/config.toml",
            ".codex/rules/x.rules",
            ".codex/hooks/x.sh",
            ".codex/hooks.json",
        ];
        for name in settings {
            let path = world.home.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let (ok, output) = world.run("echo x > \"$1\"", &[&path]);
            assert!(!ok && !path.exists(), "wrote {name}: {output}");
        }
        for name in [".gemini/antigravity-cli/state.json", ".omp/agent/state.json", ".claude/projects/x.jsonl"] {
            let path = world.home.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let (ok, output) = world.run("echo x > \"$1\"", &[&path]);
            assert!(ok, "{name}: {output}");
        }
    }

    #[test]
    fn keeps_settings_that_would_run_outside_also_behind_a_link() {
        let world = world("linked");
        let target = world.file(world.base.0.join("dotfiles/gitconfig"), "kept");
        let link = world.home.join(".gitconfig");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        for script in ["echo x >> \"$1\"", "rm \"$1\"", "ln -sfn /dev/null \"$1\""] {
            let (ok, output) = world.run(script, &[&link]);
            assert!(!ok, "{script}: {output}");
        }
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "kept");
        assert!(link.symlink_metadata().unwrap().file_type().is_symlink());
    }

    #[test]
    fn never_names_an_unsafe_signal_target() {
        let own = unsafe { libc::getpgrp() } as u32;
        assert_eq!([0, 1, std::process::id(), own, u32::MAX].map(signal_target), [None; 5]);
    }

    #[test]
    fn wraps_only_a_read_only_launch_and_never_drops_the_request() {
        let base = scratch("launch");
        let program = Path::new("/bin/echo");
        let data = || Ok(base.0.join("data"));
        let plain = launch(program, &["acp"], None, || Err("not needed".into())).unwrap();
        assert_eq!((plain.program.as_path(), plain.args), (program, vec![OsString::from("acp")]));
        assert!(plain.sandbox.is_none());
        let wrapped = launch(program, &["acp"], Some(base.0.to_str().unwrap()), data).unwrap();
        assert_eq!(wrapped.program, Path::new("/usr/bin/sandbox-exec"));
        assert_eq!(&wrapped.args[wrapped.args.len() - 2..], [OsString::from("/bin/echo"), OsString::from("acp")]);
        assert!(launch(program, &["acp"], Some(""), data).is_err());
        assert!(launch(program, &["acp"], Some("/nowhere/at/all"), data).is_err());
        assert!(launch(program, &["acp"], Some(base.0.to_str().unwrap()), || Err("no data".into())).is_err());
    }

    #[test]
    fn refuses_what_it_cannot_protect() {
        let mut world = world("refuse");
        let base = world.base.0.clone();
        let refused = |surroundings: &Surroundings, path: &Path| {
            launch_in(surroundings, Path::new("/bin/sh"), &["-c"], path, &base.join("data")).is_err()
        };
        assert!(refused(&world.surroundings, &base.join("missing")));
        std::fs::write(base.join("file"), "x").unwrap();
        assert!(refused(&world.surroundings, &base.join("file")));
        let broken = base.join("broken");
        std::fs::create_dir_all(&broken).unwrap();
        std::fs::write(broken.join(".git"), "gitdir: /nowhere/at/all\n").unwrap();
        assert!(refused(&world.surroundings, &broken));
        std::fs::write(broken.join(".git"), "not a pointer\n").unwrap();
        assert!(refused(&world.surroundings, &broken));
        assert!(refused(&world.surroundings, Path::new("/")));
        assert!(refused(&world.surroundings, Path::new(&std::env::var("HOME").unwrap())));
        assert!(refused(&world.surroundings, &base));
        world.surroundings.scratch_parent = base.join("file");
        assert!(refused(&world.surroundings, &world.repo));
        world.surroundings.scratch_parent = base.join("a".repeat(90));
        std::fs::create_dir_all(&world.surroundings.scratch_parent).unwrap();
        assert!(refused(&world.surroundings, &world.repo));
    }

    fn real_world(label: &str) -> World {
        let mut world = world(label);
        world.surroundings.scratch_parent = PathBuf::from("/private/tmp");
        world
    }

    fn first_answer(
        child: &mut std::process::Child,
        seconds: u64,
        wanted: impl Fn(&serde_json::Value) -> bool + Send + 'static,
    ) -> Option<serde_json::Value> {
        let stdout = child.stdout.take().unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let frame = serde_json::from_str::<serde_json::Value>(&line).unwrap_or_default();
                if wanted(&frame) {
                    let _ = sender.send(frame);
                    break;
                }
            }
        });
        receiver.recv_timeout(Duration::from_secs(seconds)).ok()
    }

    #[test]
    #[ignore = "needs an installed agy"]
    fn agy_opens_a_session_in_the_sandbox_without_publishing_a_server() {
        use std::io::Write;
        let world = real_world("agy");
        let program = PathBuf::from(std::env::var("HOME").unwrap()).join(".local/bin/agy");
        let launch = launch_in(&world.surroundings, &program, &["acp"], &world.repo, &world.data).unwrap();
        let mut run = command(&launch, &world.repo);
        run.env("HOME", &world.home).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        let mut child = run.spawn().unwrap();
        let mut stdin = child.stdin.take().unwrap();
        let request = serde_json::json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": 1, "clientCapabilities": {}}});
        writeln!(stdin, "{request}").unwrap();
        let opened = serde_json::json!({"jsonrpc": "2.0", "id": 2, "method": "session/new", "params": {"cwd": world.repo, "mcpServers": []}});
        writeln!(stdin, "{opened}").unwrap();
        let answered = first_answer(&mut child, 60, |frame| frame["id"] == 2);
        let daemon = world.home.join(".gemini/antigravity-cli/daemon");
        let published = std::fs::read_dir(&daemon).map(|entries| entries.count()).unwrap_or(0);
        let log = std::fs::read_dir(world.home.join(".gemini/antigravity-cli/log"))
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| std::fs::read_to_string(entry.path()).ok())
            .collect::<String>();
        let _ = child.kill();
        let _ = child.wait();
        assert!(log.contains("Language server listening"), "{log}");
        assert_eq!(published, 0, "{answered:?}");
        assert_eq!(answered.map(|frame| frame["error"]["message"].clone()), Some(serde_json::json!("Authentication required")));
    }

    #[test]
    #[ignore = "needs an installed omp"]
    fn omp_runs_in_the_sandbox_with_its_own_daemon_and_takes_it_down() {
        use std::io::Write;
        let world = real_world("omp");
        let program = crate::resolve_omp_program().unwrap();
        world.file(
            world.home.join(".omp/agent/models.yml"),
            "providers:\n  offline:\n    baseUrl: http://127.0.0.1:9/v1\n    apiKey: unused\n    api: openai-completions\n    models:\n      - id: none\n",
        );
        let args = crate::omp_start_args(world.repo.to_str().unwrap(), None, Some("always-ask"), Some("offline/none"), true);
        let launch = launch_in(&world.surroundings, &program, &args, &world.repo, &world.data).unwrap();
        let sandbox = launch.sandbox.clone().unwrap();
        let mut run = Command::new(&launch.program);
        run.args(&launch.args)
            .env_clear()
            .envs(crate::omp_child_environment())
            .env("HOME", &world.home)
            .current_dir(&world.repo)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        sandbox.prepare(&mut run);
        let mut child = run.spawn().unwrap();
        let mut stdin = child.stdin.take().unwrap();
        let written = world.repo.join("by-omp");
        let shell = serde_json::json!({"type": "bash", "id": "b", "command": format!("echo x > '{}'; echo ran", written.to_str().unwrap().replace('\'', "'\\''"))});
        writeln!(stdin, "{shell}").unwrap();
        let answered = first_answer(&mut child, 90, |frame| frame["type"] == "response" && frame["id"] == "b");
        let started = sandbox.scratch.join("daemon.sock").exists();
        let _ = child.kill();
        let _ = child.wait();
        assert!(answered.as_ref().is_some_and(|frame| frame.to_string().contains("ran")), "{answered:?}");
        assert!(!written.exists(), "{answered:?}");
        assert!(!world.home.join(".omp/run/daemon/daemon.sock").exists());
        eprintln!("the worker started a daemon of its own: {started}");
        if started {
            std::thread::sleep(Duration::from_secs(10));
            assert!(std::os::unix::net::UnixStream::connect(sandbox.scratch.join("daemon.sock")).is_err());
        }

        let launch = launch_in(&world.surroundings, &program, &["__omp_worker_daemon"], &world.repo, &world.data).unwrap();
        let sandbox = launch.sandbox.clone().unwrap();
        let mut run = Command::new(&launch.program);
        run.args(&launch.args)
            .env_clear()
            .envs(crate::omp_child_environment())
            .env("HOME", &world.home)
            .current_dir(&world.repo)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit());
        sandbox.prepare(&mut run);
        let mut daemon = run.spawn().unwrap();
        let socket = sandbox.scratch.join("daemon.sock");
        let began = std::time::Instant::now();
        while !socket.exists() && began.elapsed() < Duration::from_secs(30) {
            std::thread::sleep(Duration::from_millis(100));
        }
        let listened = socket.exists();
        let listening = std::time::Instant::now();
        let mut ended = None;
        while ended.is_none() && listening.elapsed() < Duration::from_secs(30) {
            std::thread::sleep(Duration::from_millis(100));
            ended = daemon.try_wait().unwrap();
        }
        let _ = daemon.kill();
        let _ = daemon.wait();
        eprintln!("daemon listened {listened}, ended {ended:?} after {:?}", listening.elapsed());
        assert!(listened && ended.is_some_and(|status| status.success()));
        assert!(std::os::unix::net::UnixStream::connect(&socket).is_err());
    }
}
