use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

const TOP_PROCESSES: usize = 3;

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ProcessRow {
    pub(crate) pid: u32,
    pub(crate) ppid: u32,
    pub(crate) rss_bytes: u64,
    pub(crate) cpu_percent: f64,
    pub(crate) path: String,
}

impl ProcessRow {
    fn name(&self) -> String {
        Path::new(&self.path)
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| self.path.clone())
    }
}

fn take_field(text: &str) -> Option<(&str, &str)> {
    let text = text.trim_start();
    if text.is_empty() {
        return None;
    }
    let end = text.find(char::is_whitespace).unwrap_or(text.len());
    Some((&text[..end], &text[end..]))
}

pub(crate) fn parse_ps(text: &str) -> Vec<ProcessRow> {
    text.lines()
        .filter_map(|line| {
            let (pid, rest) = take_field(line)?;
            let (ppid, rest) = take_field(rest)?;
            let (rss, rest) = take_field(rest)?;
            let (cpu, rest) = take_field(rest)?;
            let path = rest.trim();
            if path.is_empty() {
                return None;
            }
            let cpu_percent = cpu
                .replace(',', ".")
                .parse::<f64>()
                .ok()
                .filter(|value| value.is_finite() && *value >= 0.0)?;
            Some(ProcessRow {
                pid: pid.parse().ok()?,
                ppid: ppid.parse().ok()?,
                rss_bytes: rss.parse::<u64>().ok()?.saturating_mul(1024),
                cpu_percent,
                path: path.to_string(),
            })
        })
        .collect()
}

pub(crate) struct ProcessTable {
    rows: HashMap<u32, ProcessRow>,
    children: HashMap<u32, Vec<u32>>,
}

impl ProcessTable {
    pub(crate) fn new(rows: Vec<ProcessRow>) -> Self {
        let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
        let mut map = HashMap::new();
        for row in rows {
            if row.pid != row.ppid {
                children.entry(row.ppid).or_default().push(row.pid);
            }
            map.insert(row.pid, row);
        }
        for list in children.values_mut() {
            list.sort_unstable();
        }
        Self { rows: map, children }
    }

    fn contains(&self, pid: u32) -> bool {
        self.rows.contains_key(&pid)
    }

    fn children_of(&self, pid: u32) -> &[u32] {
        self.children.get(&pid).map(Vec::as_slice).unwrap_or(&[])
    }

    pub(crate) fn subtree(&self, root: u32, boundaries: &HashSet<u32>) -> Vec<u32> {
        if !self.contains(root) {
            return Vec::new();
        }
        let mut found = vec![root];
        let mut seen = HashSet::from([root]);
        let mut stack = vec![root];
        while let Some(pid) = stack.pop() {
            for child in self.children_of(pid) {
                if boundaries.contains(child) || !seen.insert(*child) {
                    continue;
                }
                found.push(*child);
                stack.push(*child);
            }
        }
        found
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct SessionRoot {
    pub(crate) kind: &'static str,
    pub(crate) id: String,
    pub(crate) pid: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProcessUsage {
    pid: u32,
    name: String,
    memory_bytes: u64,
    cpu_percent: f64,
    metric: &'static str,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GroupUsage {
    memory_bytes: u64,
    cpu_percent: f64,
    process_count: usize,
    top: Vec<ProcessUsage>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionUsage {
    kind: &'static str,
    id: String,
    pid: Option<u32>,
    state: &'static str,
    #[serde(flatten)]
    usage: GroupUsage,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RootUsage {
    pid: u32,
    name: String,
    #[serde(flatten)]
    usage: GroupUsage,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppUsage {
    pid: u32,
    webkit: &'static str,
    #[serde(flatten)]
    usage: GroupUsage,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SystemUsage {
    total_bytes: Option<u64>,
    pressure: Option<&'static str>,
    available_percent: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResourceSnapshot {
    taken_at_ms: u64,
    memory_metric: &'static str,
    cpu_source: &'static str,
    system: SystemUsage,
    app: AppUsage,
    terminal_host: Option<RootUsage>,
    terminal_error: Option<String>,
    sessions: Vec<SessionUsage>,
    others: Vec<RootUsage>,
}

pub(crate) struct SnapshotInput<'a> {
    pub(crate) table: &'a ProcessTable,
    pub(crate) app_pid: u32,
    pub(crate) helpers: &'a [u32],
    pub(crate) host_pid: Option<u32>,
    pub(crate) roots: &'a [SessionRoot],
    pub(crate) ignored: &'a HashSet<u32>,
}

pub(crate) struct SnapshotParts {
    pub(crate) metric: &'static str,
    pub(crate) app: GroupUsage,
    pub(crate) terminal_host: Option<RootUsage>,
    pub(crate) sessions: Vec<SessionUsage>,
    pub(crate) others: Vec<RootUsage>,
}

fn round_tenth(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

struct Measure<'a, F: Fn(u32) -> Option<u64>> {
    table: &'a ProcessTable,
    footprint: F,
    footprints: usize,
    measured: usize,
}

impl<F: Fn(u32) -> Option<u64>> Measure<'_, F> {
    fn process(&mut self, pid: u32) -> Option<ProcessUsage> {
        let row = self.table.rows.get(&pid)?;
        self.measured += 1;
        let (memory_bytes, metric) = match (self.footprint)(pid) {
            Some(bytes) => {
                self.footprints += 1;
                (bytes, "footprint")
            }
            None => (row.rss_bytes, "rss"),
        };
        Some(ProcessUsage {
            pid,
            name: row.name(),
            memory_bytes,
            cpu_percent: round_tenth(row.cpu_percent),
            metric,
        })
    }

    fn group(&mut self, pids: &[u32]) -> GroupUsage {
        let mut processes: Vec<ProcessUsage> = pids.iter().filter_map(|pid| self.process(*pid)).collect();
        let memory_bytes = processes.iter().map(|process| process.memory_bytes).sum();
        let cpu_percent = round_tenth(processes.iter().map(|process| process.cpu_percent).sum());
        let process_count = processes.len();
        processes.sort_by(|left, right| {
            right
                .memory_bytes
                .cmp(&left.memory_bytes)
                .then(left.pid.cmp(&right.pid))
        });
        processes.truncate(TOP_PROCESSES);
        GroupUsage {
            memory_bytes,
            cpu_percent,
            process_count,
            top: processes,
        }
    }

    fn metric(&self) -> &'static str {
        if self.measured == 0 || self.footprints == 0 {
            "rss"
        } else if self.footprints == self.measured {
            "footprint"
        } else {
            "mixed"
        }
    }
}

pub(crate) fn build_snapshot<F: Fn(u32) -> Option<u64>>(input: &SnapshotInput<'_>, footprint: F) -> SnapshotParts {
    let table = input.table;
    let mut claimed: HashSet<u32> = input.ignored.clone();
    claimed.insert(input.app_pid);
    for root in input.roots {
        if let Some(pid) = root.pid.filter(|pid| table.contains(*pid)) {
            claimed.insert(pid);
        }
    }
    let host_pid = input.host_pid.filter(|pid| table.contains(*pid) && *pid != input.app_pid);
    if let Some(pid) = host_pid {
        claimed.insert(pid);
    }
    let helpers: Vec<u32> = input
        .helpers
        .iter()
        .copied()
        .filter(|pid| table.contains(*pid) && !claimed.contains(pid))
        .collect();
    claimed.extend(helpers.iter().copied());

    let mut measure = Measure {
        table,
        footprint,
        footprints: 0,
        measured: 0,
    };
    let mut app_pids = vec![input.app_pid];
    app_pids.extend(helpers.iter().copied());
    let app = measure.group(&app_pids);

    let mut seen_sessions: HashSet<u32> = HashSet::new();
    let sessions = input
        .roots
        .iter()
        .map(|root| {
            let present = root.pid.filter(|pid| table.contains(*pid));
            let state = match (root.pid, present) {
                (None, _) => "unknown-pid",
                (Some(_), None) => "exited",
                (Some(_), Some(_)) => "running",
            };
            let pids = match present {
                Some(pid) if seen_sessions.insert(pid) => {
                    let mut boundaries = claimed.clone();
                    boundaries.remove(&pid);
                    table.subtree(pid, &boundaries)
                }
                _ => Vec::new(),
            };
            SessionUsage {
                kind: root.kind,
                id: root.id.clone(),
                pid: root.pid,
                state,
                usage: measure.group(&pids),
            }
        })
        .collect();

    let terminal_host = host_pid.map(|pid| {
        let mut boundaries = claimed.clone();
        boundaries.remove(&pid);
        let pids = table.subtree(pid, &boundaries);
        RootUsage {
            pid,
            name: table.rows.get(&pid).map(ProcessRow::name).unwrap_or_default(),
            usage: measure.group(&pids),
        }
    });

    let others = table
        .children_of(input.app_pid)
        .iter()
        .copied()
        .filter(|pid| !claimed.contains(pid))
        .map(|pid| {
            let pids = table.subtree(pid, &claimed);
            RootUsage {
                pid,
                name: table.rows.get(&pid).map(ProcessRow::name).unwrap_or_default(),
                usage: measure.group(&pids),
            }
        })
        .collect();

    SnapshotParts {
        metric: measure.metric(),
        app,
        terminal_host,
        sessions,
        others,
    }
}

pub(crate) fn terminal_roots(rows: &Value) -> Vec<SessionRoot> {
    rows.as_array()
        .into_iter()
        .flatten()
        .filter(|row| row.get("running").and_then(Value::as_bool).unwrap_or(false))
        .filter_map(|row| {
            let id = row.get("id")?.as_str()?.to_string();
            let pid = row
                .get("pid")
                .and_then(Value::as_u64)
                .and_then(|value| u32::try_from(value).ok())
                .filter(|value| *value > 0);
            Some(SessionRoot {
                kind: "terminal",
                id,
                pid,
            })
        })
        .collect()
}

pub(crate) fn host_pid_from_args(text: &str, socket: &str) -> Option<u32> {
    let moved = socket.replace(crate::renamed::IDENTIFIER, crate::renamed::OLD_IDENTIFIER);
    text.lines().find_map(|line| {
        let (pid, rest) = take_field(line)?;
        let args = rest.trim();
        if args.contains("--terminal-host") && (args.contains(socket) || args.contains(&moved)) {
            pid.parse().ok()
        } else {
            None
        }
    })
}

pub(crate) fn pressure_name(level: u64) -> Option<&'static str> {
    match level {
        1 => Some("normal"),
        2 => Some("warning"),
        4 => Some("critical"),
        _ => None,
    }
}

fn ps_program() -> &'static str {
    if cfg!(target_os = "macos") {
        "/bin/ps"
    } else {
        "ps"
    }
}

fn run_ps(args: &[&str]) -> Result<(String, u32), String> {
    let child = Command::new(ps_program())
        .args(args)
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("ps could not start: {error}"))?;
    let pid = child.id();
    let output = child
        .wait_with_output()
        .map_err(|error| format!("ps did not finish: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "ps failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok((String::from_utf8_lossy(&output.stdout).into_owned(), pid))
}

fn host_candidates(table: &ProcessTable, app_pid: u32, executable: &str) -> Vec<String> {
    table
        .rows
        .values()
        .filter(|row| row.pid != app_pid && (row.name() == executable || row.name() == crate::renamed::OLD_EXECUTABLE))
        .map(|row| row.pid.to_string())
        .collect()
}

fn find_terminal_host(table: &ProcessTable, app_pid: u32, socket: &str) -> Option<u32> {
    let executable = std::env::current_exe().ok()?;
    let name = executable.file_name()?.to_string_lossy().into_owned();
    let candidates = host_candidates(table, app_pid, &name);
    if candidates.is_empty() {
        return None;
    }
    let list = candidates.join(",");
    let (text, _) = run_ps(&["-o", "pid=,args=", "-p", &list]).ok()?;
    host_pid_from_args(&text, socket)
}

#[cfg(target_os = "macos")]
fn footprint_of(pid: u32) -> Option<u64> {
    let mut info: libc::rusage_info_v4 = unsafe { std::mem::zeroed() };
    let result = unsafe {
        libc::proc_pid_rusage(
            pid as libc::c_int,
            libc::RUSAGE_INFO_V4,
            (&mut info as *mut libc::rusage_info_v4).cast::<libc::rusage_info_t>(),
        )
    };
    (result == 0).then_some(info.ri_phys_footprint)
}

#[cfg(not(target_os = "macos"))]
fn footprint_of(_pid: u32) -> Option<u64> {
    None
}

#[cfg(target_os = "macos")]
fn webkit_helpers(table: &ProcessTable, app_pid: u32) -> (Vec<u32>, &'static str) {
    type Responsible = unsafe extern "C" fn(libc::pid_t) -> libc::pid_t;
    let symbol = unsafe {
        libc::dlsym(
            libc::RTLD_DEFAULT,
            b"responsibility_get_pid_responsible_for_pid\0".as_ptr().cast(),
        )
    };
    if symbol.is_null() {
        return (Vec::new(), "unavailable");
    }
    let responsible: Responsible = unsafe { std::mem::transmute::<*mut libc::c_void, Responsible>(symbol) };
    let mut helpers: Vec<u32> = table
        .rows
        .values()
        .filter(|row| row.pid != app_pid && row.name().starts_with("com.apple.WebKit."))
        .filter(|row| unsafe { responsible(row.pid as libc::pid_t) } == app_pid as libc::pid_t)
        .map(|row| row.pid)
        .collect();
    helpers.sort_unstable();
    let state = if helpers.is_empty() { "none" } else { "attributed" };
    (helpers, state)
}

#[cfg(not(target_os = "macos"))]
fn webkit_helpers(_table: &ProcessTable, _app_pid: u32) -> (Vec<u32>, &'static str) {
    (Vec::new(), "unavailable")
}

#[cfg(target_os = "macos")]
fn sysctl_number(name: &[u8]) -> Option<u64> {
    let mut buffer = [0u8; 8];
    let mut size: libc::size_t = buffer.len();
    let result = unsafe {
        libc::sysctlbyname(
            name.as_ptr().cast(),
            buffer.as_mut_ptr().cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if result != 0 {
        return None;
    }
    match size {
        4 => Some(u32::from_ne_bytes([buffer[0], buffer[1], buffer[2], buffer[3]]) as u64),
        8 => Some(u64::from_ne_bytes(buffer)),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
fn system_usage() -> SystemUsage {
    SystemUsage {
        total_bytes: sysctl_number(b"hw.memsize\0"),
        pressure: sysctl_number(b"kern.memorystatus_vm_pressure_level\0").and_then(pressure_name),
        available_percent: sysctl_number(b"kern.memorystatus_level\0").filter(|value| *value <= 100),
    }
}

#[cfg(not(target_os = "macos"))]
fn system_usage() -> SystemUsage {
    SystemUsage {
        total_bytes: None,
        pressure: None,
        available_percent: None,
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

fn collect_snapshot(
    roots: Vec<SessionRoot>,
    socket: Option<String>,
    terminal_error: Option<String>,
) -> Result<ResourceSnapshot, String> {
    let app_pid = std::process::id();
    let (text, ps_pid) = run_ps(&["-axo", "pid=,ppid=,rss=,%cpu=,comm="])?;
    let table = ProcessTable::new(parse_ps(&text));
    if !table.contains(app_pid) {
        return Err("ps did not list the Themis process".into());
    }
    let host_pid = socket
        .as_deref()
        .and_then(|socket| find_terminal_host(&table, app_pid, socket));
    let (helpers, webkit) = webkit_helpers(&table, app_pid);
    let ignored = HashSet::from([ps_pid]);
    let parts = build_snapshot(
        &SnapshotInput {
            table: &table,
            app_pid,
            helpers: &helpers,
            host_pid,
            roots: &roots,
            ignored: &ignored,
        },
        footprint_of,
    );
    Ok(ResourceSnapshot {
        taken_at_ms: now_ms(),
        memory_metric: parts.metric,
        cpu_source: "ps",
        system: system_usage(),
        app: AppUsage {
            pid: app_pid,
            webkit,
            usage: parts.app,
        },
        terminal_host: parts.terminal_host,
        terminal_error,
        sessions: parts.sessions,
        others: parts.others,
    })
}

#[tauri::command]
pub async fn native_resource_snapshot(app: AppHandle) -> Result<ResourceSnapshot, String> {
    let mut roots: Vec<SessionRoot> = app
        .state::<crate::AppState>()
        .session_pids()
        .into_iter()
        .map(|(id, pid)| SessionRoot {
            kind: "omp",
            id,
            pid: Some(pid),
        })
        .collect();
    let (terminal_error, terminal_rows) = match crate::terminal::terminal_list(app.clone()).await {
        Ok(rows) => (None, rows),
        Err(error) => (Some(error), Value::Null),
    };
    roots.extend(
        crate::acp::process_pids()
            .into_iter()
            .map(|(id, pid)| SessionRoot { kind: "acp", id, pid: Some(pid) }),
    );
    roots.extend(terminal_roots(&terminal_rows));
    let socket = crate::native_app_data(&app)
        .ok()
        .map(|directory| directory.join("terminal-host.sock").to_string_lossy().into_owned());
    tokio::task::spawn_blocking(move || collect_snapshot(roots, socket, terminal_error))
        .await
        .map_err(|error| format!("resource snapshot failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row(pid: u32, ppid: u32, rss_kb: u64, cpu: f64, path: &str) -> ProcessRow {
        ProcessRow {
            pid,
            ppid,
            rss_bytes: rss_kb * 1024,
            cpu_percent: cpu,
            path: path.into(),
        }
    }

    fn table() -> ProcessTable {
        ProcessTable::new(vec![
            row(1, 0, 10, 0.0, "/sbin/launchd"),
            row(100, 1, 200_000, 12.5, "/Applications/Peacock Native.app/Contents/MacOS/themis-native"),
            row(200, 100, 300_000, 3.0, "/Users/me/.local/bin/omp"),
            row(201, 200, 900_000, 40.0, "/usr/bin/java"),
            row(202, 201, 50_000, 1.0, "/bin/zsh"),
            row(300, 100, 80_000, 0.5, "/opt/homebrew/bin/agy"),
            row(400, 1, 20_000, 0.0, "/Applications/Peacock Native.app/Contents/MacOS/themis-native"),
            row(401, 400, 30_000, 0.2, "/bin/zsh"),
            row(402, 401, 1_500_000, 25.0, "/usr/local/bin/claude"),
            row(403, 400, 40_000, 0.0, "/bin/bash"),
            row(500, 1, 700_000, 6.0, "/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent"),
            row(900, 100, 1_000, 0.0, "/bin/ps"),
        ])
    }

    #[test]
    fn reads_ps_rows_with_spaces_in_paths_and_skips_broken_lines() {
        let text = "  100     1 204800  12.5 /Applications/Peacock Native.app/Contents/MacOS/themis-native\n\
                    abc def\n\
                    201   200 921600 40,0 /usr/bin/java\n\
                    202 201 512 0.0\n\
                    203 201 512 nan /bin/x\n";
        assert_eq!(
            parse_ps(text),
            vec![
                row(100, 1, 204_800, 12.5, "/Applications/Peacock Native.app/Contents/MacOS/themis-native"),
                row(201, 200, 921_600, 40.0, "/usr/bin/java"),
            ]
        );
        assert_eq!(parse_ps(text)[0].name(), "themis-native");
    }

    #[test]
    fn walks_a_subtree_without_crossing_other_roots() {
        let table = table();
        let mut whole = table.subtree(200, &HashSet::new());
        whole.sort_unstable();
        assert_eq!(whole, vec![200, 201, 202]);
        let mut bounded = table.subtree(100, &HashSet::from([200, 900]));
        bounded.sort_unstable();
        assert_eq!(bounded, vec![100, 300]);
        assert!(table.subtree(999, &HashSet::new()).is_empty());
    }

    #[test]
    fn survives_a_parent_loop_in_the_table() {
        let table = ProcessTable::new(vec![row(10, 11, 1, 0.0, "/a"), row(11, 10, 1, 0.0, "/b")]);
        let mut pids = table.subtree(10, &HashSet::new());
        pids.sort_unstable();
        assert_eq!(pids, vec![10, 11]);
    }

    #[test]
    fn sums_each_session_tree_and_names_the_heaviest_process() {
        let table = table();
        let roots = vec![
            SessionRoot { kind: "omp", id: "n1".into(), pid: Some(200) },
            SessionRoot { kind: "terminal", id: "t1".into(), pid: Some(401) },
            SessionRoot { kind: "terminal", id: "t2".into(), pid: None },
            SessionRoot { kind: "omp", id: "gone".into(), pid: Some(777) },
        ];
        let parts = build_snapshot(
            &SnapshotInput {
                table: &table,
                app_pid: 100,
                helpers: &[500],
                host_pid: Some(400),
                roots: &roots,
                ignored: &HashSet::from([900]),
            },
            |pid| (pid == 100).then_some(150 * 1024 * 1024),
        );
        assert_eq!(parts.metric, "mixed");
        assert_eq!(parts.app.process_count, 2);
        assert_eq!(parts.app.memory_bytes, 150 * 1024 * 1024 + 700_000 * 1024);
        assert_eq!(parts.app.top[0].name, "com.apple.WebKit.WebContent");
        assert_eq!(parts.app.top[1].metric, "footprint");

        let omp = &parts.sessions[0];
        assert_eq!(omp.state, "running");
        assert_eq!(omp.usage.process_count, 3);
        assert_eq!(omp.usage.memory_bytes, (300_000 + 900_000 + 50_000) * 1024);
        assert_eq!(omp.usage.cpu_percent, 44.0);
        assert_eq!(omp.usage.top[0].name, "java");

        let terminal = &parts.sessions[1];
        assert_eq!(terminal.usage.memory_bytes, (30_000 + 1_500_000) * 1024);
        assert_eq!(terminal.usage.top[0].name, "claude");
        assert_eq!(parts.sessions[2].state, "unknown-pid");
        assert_eq!(parts.sessions[2].usage.process_count, 0);
        assert_eq!(parts.sessions[3].state, "exited");

        let host = parts.terminal_host.expect("terminal host");
        assert_eq!(host.pid, 400);
        assert_eq!(host.usage.process_count, 2);
        assert_eq!(host.usage.memory_bytes, (20_000 + 40_000) * 1024);

        assert_eq!(parts.others.len(), 1);
        assert_eq!(parts.others[0].name, "agy");
        assert_eq!(parts.others[0].usage.memory_bytes, 80_000 * 1024);
    }

    #[test]
    fn reports_rss_when_no_footprint_is_readable() {
        let table = table();
        let parts = build_snapshot(
            &SnapshotInput {
                table: &table,
                app_pid: 100,
                helpers: &[],
                host_pid: None,
                roots: &[],
                ignored: &HashSet::new(),
            },
            |_| None,
        );
        assert_eq!(parts.metric, "rss");
        assert_eq!(parts.app.memory_bytes, 200_000 * 1024);
        let mut names: Vec<&str> = parts.others.iter().map(|other| other.name.as_str()).collect();
        names.sort_unstable();
        assert_eq!(names, vec!["agy", "omp", "ps"]);
    }

    #[test]
    fn counts_a_process_once_when_two_sessions_claim_it() {
        let table = table();
        let roots = vec![
            SessionRoot { kind: "omp", id: "a".into(), pid: Some(200) },
            SessionRoot { kind: "omp", id: "b".into(), pid: Some(200) },
        ];
        let parts = build_snapshot(
            &SnapshotInput {
                table: &table,
                app_pid: 100,
                helpers: &[],
                host_pid: None,
                roots: &roots,
                ignored: &HashSet::new(),
            },
            |_| None,
        );
        assert_eq!(parts.sessions[0].usage.process_count, 3);
        assert_eq!(parts.sessions[1].usage.process_count, 0);
    }

    #[test]
    fn reads_terminal_roots_from_running_host_rows_only() {
        let rows = json!([
            {"id": "t1", "running": true, "pid": 401},
            {"id": "t2", "running": true},
            {"id": "t3", "running": false, "pid": 9},
            {"running": true, "pid": 5},
            {"id": "t4", "running": true, "pid": 0}
        ]);
        assert_eq!(
            terminal_roots(&rows),
            vec![
                SessionRoot { kind: "terminal", id: "t1".into(), pid: Some(401) },
                SessionRoot { kind: "terminal", id: "t2".into(), pid: None },
                SessionRoot { kind: "terminal", id: "t4".into(), pid: None },
            ]
        );
        assert!(terminal_roots(&Value::Null).is_empty());
    }

    #[test]
    fn finds_the_terminal_host_by_its_socket() {
        let socket = "/Users/me/Library/Application Support/dev.themis.native/terminal-host.sock";
        let text = format!(
            "  400 /Applications/Peacock Native.app/Contents/MacOS/themis-native --terminal-host /tmp/other.sock\n  401 /Applications/Peacock Native.app/Contents/MacOS/themis-native --terminal-host {socket}\n"
        );
        assert_eq!(host_pid_from_args(&text, socket), Some(401));
        assert_eq!(host_pid_from_args("  5 /x/themis-native\n", socket), None);
        let before = socket.replace("dev.themis.native", "dev.peacock.native");
        assert_eq!(host_pid_from_args(&format!("  6 /x/peacock-native --terminal-host {before}\n"), &socket), Some(6));
        let table = ProcessTable::new(vec![
            row(5, 1, 10, 0.0, "/Applications/Themis.app/Contents/MacOS/themis-native"),
            row(6, 1, 10, 0.0, "/Applications/Peacock.app/Contents/MacOS/peacock-native"),
            row(7, 1, 10, 0.0, "/bin/zsh"),
        ]);
        assert_eq!(host_candidates(&table, 5, "themis-native"), ["6"]);
    }

    #[test]
    fn names_the_memory_pressure_levels() {
        assert_eq!(pressure_name(1), Some("normal"));
        assert_eq!(pressure_name(2), Some("warning"));
        assert_eq!(pressure_name(4), Some("critical"));
        assert_eq!(pressure_name(0), None);
    }

    #[test]
    fn serializes_the_snapshot_with_camel_case_fields() {
        let table = table();
        let roots = vec![SessionRoot { kind: "omp", id: "n1".into(), pid: Some(200) }];
        let parts = build_snapshot(
            &SnapshotInput {
                table: &table,
                app_pid: 100,
                helpers: &[],
                host_pid: None,
                roots: &roots,
                ignored: &HashSet::new(),
            },
            |_| None,
        );
        let value = serde_json::to_value(&parts.sessions[0]).unwrap();
        assert_eq!(value["kind"], "omp");
        assert_eq!(value["state"], "running");
        assert_eq!(value["memoryBytes"], json!((300_000u64 + 900_000 + 50_000) * 1024));
        assert_eq!(value["processCount"], 3);
        assert_eq!(value["top"][0]["name"], "java");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn reads_this_process_from_the_live_system() {
        let (text, _) = run_ps(&["-axo", "pid=,ppid=,rss=,%cpu=,comm="]).expect("ps");
        let table = ProcessTable::new(parse_ps(&text));
        assert!(table.contains(std::process::id()));
        assert!(footprint_of(std::process::id()).is_some_and(|bytes| bytes > 0));
        assert!(system_usage().total_bytes.is_some_and(|bytes| bytes > 0));
    }
}
