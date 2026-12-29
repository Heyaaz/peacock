use std::fs;
use std::io::{ErrorKind, Read};
use std::os::unix::fs::{symlink, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const OLD_IDENTIFIER: &str = "dev.peacock.native";
pub const IDENTIFIER: &str = "dev.themis.native";
pub const OLD_EXECUTABLE: &str = "peacock-native";
const OLD_INSTANCE_SOCKET: &str = "/tmp/dev_peacock_native_si.sock";
const INSTANCE_SOCKET: &str = "/tmp/dev_themis_native_si.sock";
const INSTANCE_MESSAGE_LIMIT: u64 = 1024 * 1024;
const MOVED_PARENTS: [&str; 2] = ["Application Support", "WebKit"];

fn move_folder(parent: &Path, replace_strays: bool) -> Result<bool, String> {
    let (old, new) = (parent.join(OLD_IDENTIFIER), parent.join(IDENTIFIER));
    let already_moved = fs::canonicalize(&old).is_ok_and(|from| fs::canonicalize(&new).is_ok_and(|to| from == to));
    if already_moved || !old.is_dir() {
        return Ok(false);
    }
    match fs::remove_dir(&new) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(_) if replace_strays => {
            let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|at| at.as_millis()).unwrap_or(0);
            fs::rename(&new, parent.join(format!("{IDENTIFIER}.before-{stamp}")))
                .map_err(|error| format!("{}: {error}", new.display()))?;
        }
        Err(_) => {
            eprintln!("rename: {} and {} both hold data; left as they are", old.display(), new.display());
            return Ok(false);
        }
    }
    fs::rename(&old, &new).map_err(|error| format!("{}: {error}", old.display()))?;
    if let Err(error) = symlink(IDENTIFIER, &old) {
        let _ = fs::rename(&new, &old);
        return Err(format!("{}: {error}", old.display()));
    }
    Ok(true)
}

fn move_data(library: &Path) -> Result<(), String> {
    let [data, web] = MOVED_PARENTS.map(|parent| library.join(parent));
    let moved = move_folder(&data, false)?;
    move_folder(&web, moved)?;
    Ok(())
}

fn answers(socket: &Path) -> bool {
    UnixStream::connect(socket).is_ok()
}

fn tell(message: &str) {
    let script = "on run argv\ndisplay alert \"Themis\" message (item 1 of argv)\nend run";
    let shown = std::process::Command::new("/usr/bin/osascript").args(["-e", script, message]).output();
    if !shown.is_ok_and(|output| output.status.success()) {
        eprintln!("{message}");
    }
}

fn read_instance_message(mut stream: UnixStream) -> Option<Vec<String>> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let mut bytes = Vec::new();
    let _ = (&mut stream).take(INSTANCE_MESSAGE_LIMIT).read_to_end(&mut bytes);
    let text = String::from_utf8_lossy(&bytes);
    let (_, args) = text.split_once("\0\0")?;
    Some(args.split('\0').map(str::to_string).collect())
}

fn stand_in(socket: &Path, opened: impl Fn(Vec<String>) + Send + 'static) -> std::io::Result<()> {
    let _ = fs::remove_file(socket);
    let listener = UnixListener::bind(socket)?;
    fs::set_permissions(socket, fs::Permissions::from_mode(0o600))?;
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            match stream {
                Ok(stream) => {
                    if let Some(args) = read_instance_message(stream) {
                        opened(args);
                    }
                }
                Err(_) => std::thread::sleep(Duration::from_millis(100)),
            }
        }
    });
    Ok(())
}

pub fn keep_old_app_closed(opened: impl Fn(Vec<String>) + Send + 'static) {
    if let Err(error) = stand_in(Path::new(OLD_INSTANCE_SOCKET), opened) {
        eprintln!("rename: the earlier app can still be opened next to this one: {error}");
    }
}

pub fn take_over() {
    if answers(Path::new(INSTANCE_SOCKET)) {
        return;
    }
    let Some(library) = std::env::var_os("HOME").map(|home| PathBuf::from(home).join("Library")) else {
        return;
    };
    if answers(Path::new(OLD_INSTANCE_SOCKET)) {
        tell("Peacock이 아직 켜져 있습니다. Peacock을 끈 뒤 Themis를 다시 열어 주세요.\n\nPeacock is still running. Quit it, then open Themis again.");
        std::process::exit(0);
    }
    if let Err(error) = move_data(&library) {
        tell(&format!("Peacock의 데이터를 옮기지 못했습니다. 기존 데이터는 그대로 있습니다.\n\nThe Peacock data could not be moved. It is still in place.\n\n{error}"));
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    struct Library(PathBuf);

    impl Library {
        fn new(name: &str) -> Self {
            let path = PathBuf::from("/tmp").join(format!("themis-renamed-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&path);
            for parent in MOVED_PARENTS {
                fs::create_dir_all(path.join(parent)).unwrap();
            }
            Library(path)
        }

        fn at(&self, parent: &str, identifier: &str) -> PathBuf {
            self.0.join(parent).join(identifier)
        }
    }

    impl Drop for Library {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn data_moves_once_and_the_old_path_and_a_live_socket_still_work() {
        let library = Library::new("move");
        let old = library.at("Application Support", OLD_IDENTIFIER);
        let new = library.at("Application Support", IDENTIFIER);
        fs::create_dir_all(old.join("agent-hooks")).unwrap();
        fs::write(old.join("terminal-sessions.json"), "sessions").unwrap();
        fs::create_dir_all(library.at("WebKit", OLD_IDENTIFIER)).unwrap();
        fs::write(library.at("WebKit", OLD_IDENTIFIER).join("drafts"), "draft").unwrap();
        let listener = UnixListener::bind(old.join("h.sock")).unwrap();
        move_data(&library.0).unwrap();
        assert_eq!(fs::read_to_string(new.join("terminal-sessions.json")).unwrap(), "sessions");
        assert_eq!(fs::read_to_string(library.at("WebKit", IDENTIFIER).join("drafts")).unwrap(), "draft");
        assert_eq!(fs::read_link(&old).unwrap(), PathBuf::from(IDENTIFIER));
        for path in [&old, &new] {
            drop(UnixStream::connect(path.join("h.sock")).unwrap());
            let mut text = String::new();
            listener.accept().unwrap().0.read_to_string(&mut text).unwrap();
        }
        fs::write(old.join("terminal-sessions.json"), "later").unwrap();
        move_data(&library.0).unwrap();
        assert_eq!(fs::read_to_string(new.join("terminal-sessions.json")).unwrap(), "later");
        assert_eq!(fs::read_link(&old).unwrap(), PathBuf::from(IDENTIFIER));
    }

    #[test]
    fn data_already_under_the_new_name_is_never_replaced() {
        let library = Library::new("both");
        let old = library.at("Application Support", OLD_IDENTIFIER);
        let new = library.at("Application Support", IDENTIFIER);
        for (folder, text) in [(&old, "old"), (&new, "new")] {
            fs::create_dir_all(folder).unwrap();
            fs::write(folder.join("a"), text).unwrap();
        }
        move_data(&library.0).unwrap();
        assert_eq!(fs::read_to_string(old.join("a")).unwrap(), "old");
        assert_eq!(fs::read_to_string(new.join("a")).unwrap(), "new");
        fs::remove_file(new.join("a")).unwrap();
        move_data(&library.0).unwrap();
        assert_eq!(fs::read_to_string(new.join("a")).unwrap(), "old");
    }

    #[test]
    fn stray_web_data_steps_aside_when_the_real_data_moves() {
        let library = Library::new("stray");
        for (parent, identifier, text) in [
            ("Application Support", OLD_IDENTIFIER, "sessions"),
            ("WebKit", OLD_IDENTIFIER, "drafts"),
            ("WebKit", IDENTIFIER, "stray"),
        ] {
            fs::create_dir_all(library.at(parent, identifier)).unwrap();
            fs::write(library.at(parent, identifier).join("a"), text).unwrap();
        }
        move_data(&library.0).unwrap();
        assert_eq!(fs::read_to_string(library.at("WebKit", IDENTIFIER).join("a")).unwrap(), "drafts");
        let aside = fs::read_dir(library.0.join("WebKit"))
            .unwrap()
            .flatten()
            .find(|entry| entry.file_name().to_string_lossy().contains(".before-"))
            .unwrap();
        assert_eq!(fs::read_to_string(aside.path().join("a")).unwrap(), "stray");
    }

    #[test]
    fn opening_the_old_app_hands_its_links_over_and_an_empty_probe_does_nothing() {
        let library = Library::new("stand-in");
        let socket = library.0.join("si.sock");
        fs::write(&socket, "stale").unwrap();
        let (sender, opened) = std::sync::mpsc::channel();
        stand_in(&socket, move |args| sender.send(args).unwrap()).unwrap();
        assert!(answers(&socket));
        let mut old_app = UnixStream::connect(&socket).unwrap();
        old_app.write_all(b"/Users/me\0\0/Applications/Peacock.app\0peacock://session/1").unwrap();
        drop(old_app);
        assert_eq!(
            opened.recv_timeout(Duration::from_secs(5)).unwrap(),
            ["/Applications/Peacock.app", "peacock://session/1"]
        );
        assert!(opened.try_recv().is_err());
    }

    #[test]
    fn a_data_folder_kept_elsewhere_through_a_link_moves_with_its_link() {
        let library = Library::new("linked");
        let elsewhere = library.0.join("other-disk");
        fs::create_dir_all(&elsewhere).unwrap();
        fs::write(elsewhere.join("a"), "sessions").unwrap();
        let old = library.at("Application Support", OLD_IDENTIFIER);
        let new = library.at("Application Support", IDENTIFIER);
        symlink(&elsewhere, &old).unwrap();
        for _ in 0..2 {
            move_data(&library.0).unwrap();
            assert_eq!(fs::read_link(&new).unwrap(), elsewhere);
            assert_eq!(fs::read_link(&old).unwrap(), PathBuf::from(IDENTIFIER));
            assert_eq!(fs::read_to_string(old.join("a")).unwrap(), "sessions");
            assert_eq!(fs::read_to_string(new.join("a")).unwrap(), "sessions");
        }
    }

    #[test]
    fn a_first_install_gets_no_folders_or_links() {
        let library = Library::new("first");
        move_data(&library.0).unwrap();
        for parent in MOVED_PARENTS {
            assert_eq!(fs::read_dir(library.0.join(parent)).unwrap().count(), 0);
        }
    }

    #[test]
    fn a_running_old_app_is_noticed_and_a_leftover_socket_is_not() {
        let library = Library::new("alive");
        let socket = library.0.join("si.sock");
        assert!(!answers(&socket));
        let listener = UnixListener::bind(&socket).unwrap();
        assert!(answers(&socket));
        drop(listener);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while answers(&socket) && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(!answers(&socket));
    }
}
