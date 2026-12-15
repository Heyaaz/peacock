use serde_json::Value;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub(super) const FILE_LIMIT: u64 = 8 * 1024 * 1024;

static SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, PartialEq)]
pub(super) enum Fault {
    Skip(&'static str),
    Fail(String),
}

impl From<String> for Fault {
    fn from(error: String) -> Self {
        Fault::Fail(error)
    }
}

fn file_label(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string())
}

pub(super) fn present(path: &Path) -> bool {
    path.symlink_metadata().is_ok()
}

pub(super) fn read_source_text(path: &Path) -> Result<Option<String>, Fault> {
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(Fault::Fail(format!("read {}: {error}", path.display()))),
    };
    if !metadata.is_file() {
        return Err(Fault::Skip("invalid-source"));
    }
    if metadata.len() > FILE_LIMIT {
        return Err(Fault::Skip("too-large"));
    }
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) if error.kind() == ErrorKind::InvalidData => Err(Fault::Skip("invalid-source")),
        Err(error) => Err(Fault::Fail(format!("read {}: {error}", path.display()))),
    }
}

pub(super) fn read_source_json(path: &Path) -> Result<Option<Value>, Fault> {
    let Some(text) = read_source_text(path)? else {
        return Ok(None);
    };
    serde_json::from_str(&text)
        .map(Some)
        .map_err(|_| Fault::Skip("invalid-source"))
}

pub(super) fn read_target_text(path: &Path) -> Result<Option<String>, Fault> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(Fault::Fail(format!("read {}: {error}", path.display()))),
    }
}

pub(super) fn read_target_json(path: &Path) -> Result<Option<Value>, Fault> {
    let Some(text) = read_target_text(path)? else {
        return Ok(None);
    };
    serde_json::from_str(&text).map(Some).map_err(|_| {
        Fault::Fail(format!(
            "{} is not valid JSON, so it was left untouched",
            file_label(path)
        ))
    })
}

pub(super) fn unreadable_target(path: &Path) -> Fault {
    Fault::Fail(format!(
        "{} has an unexpected shape, so it was left untouched",
        file_label(path)
    ))
}

fn staging_path(path: &Path) -> PathBuf {
    path.with_file_name(format!(
        ".{}.legacy-{}-{}.tmp",
        file_label(path),
        std::process::id(),
        SEQUENCE.fetch_add(1, Ordering::Relaxed)
    ))
}

fn write_staged(path: &Path, bytes: &[u8]) -> Result<PathBuf, String> {
    let staged = staging_path(path);
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let written = options.open(&staged).and_then(|mut file| {
        file.write_all(bytes)?;
        file.sync_all()
    });
    if let Err(error) = written {
        let _ = fs::remove_file(&staged);
        return Err(format!("write {}: {error}", staged.display()));
    }
    Ok(staged)
}

pub(super) fn create_new(path: &Path, bytes: &[u8]) -> Result<bool, String> {
    if present(path) {
        return Ok(false);
    }
    let staged = write_staged(path, bytes)?;
    let linked = match fs::hard_link(&staged, path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => Ok(false),
        Err(error) => Err(format!("create {}: {error}", path.display())),
    };
    let _ = fs::remove_file(&staged);
    linked
}

pub(super) fn replace(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let staged = write_staged(path, bytes)?;
    fs::rename(&staged, path).map_err(|error| {
        let _ = fs::remove_file(&staged);
        format!("replace {}: {error}", path.display())
    })
}

pub(super) fn store(path: &Path, existed: bool, bytes: &[u8]) -> Result<(), Fault> {
    if existed {
        replace(path, bytes)?;
        return Ok(());
    }
    if create_new(path, bytes)? {
        Ok(())
    } else {
        Err(Fault::Fail(format!(
            "{} appeared while importing; it will be merged next time",
            file_label(path)
        )))
    }
}

fn digits(text: &str, range: std::ops::Range<usize>) -> Option<i64> {
    let part = text.get(range)?;
    if part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    part.parse().ok()
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

pub(super) fn iso_ms(text: &str) -> Option<u64> {
    let bytes = text.as_bytes();
    if bytes.len() < 20
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let year = digits(text, 0..4)?;
    let month = digits(text, 5..7)?;
    let day = digits(text, 8..10)?;
    let hour = digits(text, 11..13)?;
    let minute = digits(text, 14..16)?;
    let second = digits(text, 17..19)?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let rest = text.get(19..)?.strip_suffix('Z')?;
    let millis = if rest.is_empty() {
        0
    } else {
        let fraction = rest.strip_prefix('.')?;
        if fraction.is_empty()
            || fraction.len() > 9
            || !fraction.bytes().all(|byte| byte.is_ascii_digit())
        {
            return None;
        }
        let padded = format!("{fraction:0<3}");
        padded.get(0..3)?.parse::<i64>().ok()?
    };
    let days = days_from_civil(year, month, day);
    let total = ((days * 24 + hour) * 60 + minute) * 60_000 + second * 1000 + millis;
    u64::try_from(total).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "peacock-legacy-io-{name}-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&directory);
        fs::create_dir_all(&directory).unwrap();
        directory
    }

    fn leftovers(directory: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(directory)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn iso_timestamps_written_by_electron_parse_to_epoch_milliseconds() {
        assert_eq!(iso_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(iso_ms("2026-12-15T04:14:05.817Z"), Some(1_797_308_045_817));
        assert_eq!(iso_ms("2000-02-29T12:30:00Z"), Some(951_827_400_000));
        assert_eq!(iso_ms("2024-03-01T00:00:00.5Z"), Some(1_709_251_200_500));
        assert_eq!(iso_ms("2026-12-15 04:14:05Z"), None);
        assert_eq!(iso_ms("2026-13-01T00:00:00Z"), None);
        assert_eq!(iso_ms("2026-12-15T04:14:05+09:00"), None);
        assert_eq!(iso_ms("1969-12-31T23:59:59Z"), None);
        assert_eq!(iso_ms("not a date"), None);
    }

    #[test]
    fn create_new_never_replaces_an_existing_file_and_keeps_it_private() {
        let directory = temp_dir("create");
        let path = directory.join("store.json");
        assert!(create_new(&path, b"first").unwrap());
        assert!(!create_new(&path, b"second").unwrap());
        assert_eq!(fs::read_to_string(&path).unwrap(), "first");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        assert_eq!(leftovers(&directory), vec!["store.json".to_string()]);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn replace_swaps_the_whole_file_without_leaving_staging_files() {
        let directory = temp_dir("replace");
        let path = directory.join("store.json");
        fs::write(&path, "old").unwrap();
        replace(&path, b"new").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "new");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        assert_eq!(leftovers(&directory), vec!["store.json".to_string()]);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn store_refuses_to_clobber_a_file_that_appeared_after_reading() {
        let directory = temp_dir("store");
        let path = directory.join("store.json");
        fs::write(&path, "native").unwrap();
        assert!(matches!(
            store(&path, false, b"imported"),
            Err(Fault::Fail(_))
        ));
        assert_eq!(fs::read_to_string(&path).unwrap(), "native");
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn sources_report_absent_oversized_and_unparsable_files_distinctly() {
        let directory = temp_dir("source");
        assert_eq!(read_source_json(&directory.join("missing.json")), Ok(None));
        fs::write(directory.join("broken.json"), "{").unwrap();
        assert_eq!(
            read_source_json(&directory.join("broken.json")),
            Err(Fault::Skip("invalid-source"))
        );
        let big = fs::File::create(directory.join("big.json")).unwrap();
        big.set_len(FILE_LIMIT + 1).unwrap();
        assert_eq!(
            read_source_text(&directory.join("big.json")),
            Err(Fault::Skip("too-large"))
        );
        fs::write(directory.join("target.json"), "[").unwrap();
        assert!(matches!(
            read_target_json(&directory.join("target.json")),
            Err(Fault::Fail(_))
        ));
        fs::remove_dir_all(directory).unwrap();
    }
}
