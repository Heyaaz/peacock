use super::*;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::SystemTime;

static NEXT: AtomicU64 = AtomicU64::new(0);
const NOW: u64 = 1_700_000_000_000;
const OMP_A: &str = "omp-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OMP_B: &str = "omp-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const AGY_A: &str = "agy-cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const GJC_A: &str = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const WATCH_X: &str = "11111111-1111-4111-8111-111111111111";
const WATCH_Y: &str = "22222222-2222-4222-8222-222222222222";
const WATCH_Z: &str = "33333333-3333-4333-8333-333333333333";

struct Fixture {
    root: PathBuf,
    legacy: PathBuf,
    target: PathBuf,
}

impl Fixture {
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "peacock-legacy-{name}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&root);
        let legacy = root.join("Peacock");
        let target = root.join("dev.peacock.native");
        fs::create_dir_all(&legacy).unwrap();
        fs::create_dir_all(&target).unwrap();
        Self {
            root,
            legacy,
            target,
        }
    }

    fn old(&self, name: &str, value: &Value) {
        self.old_text(name, &serde_json::to_string_pretty(value).unwrap());
    }

    fn old_text(&self, name: &str, text: &str) {
        let path = self.legacy.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn native(&self, name: &str, value: &Value) {
        self.native_text(name, &serde_json::to_string(value).unwrap());
    }

    fn native_text(&self, name: &str, text: &str) {
        fs::write(self.target.join(name), text).unwrap();
    }

    fn read(&self, name: &str) -> String {
        fs::read_to_string(self.target.join(name)).unwrap()
    }

    fn json(&self, name: &str) -> Value {
        serde_json::from_str(&self.read(name)).unwrap()
    }

    fn exists(&self, name: &str) -> bool {
        self.target.join(name).exists()
    }

    fn run(&self) -> Run {
        import(&self.legacy, &self.target, NOW, &|_| None).unwrap()
    }

    fn info(&self) -> Value {
        info(Some(&self.legacy), &self.target, None)
    }

    fn item(&self, name: &str) -> Value {
        let info = self.info();
        info["legacyImport"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["name"] == name)
            .cloned()
            .unwrap_or(Value::Null)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn omp_record(id: &str, title: &str, workspace: &str) -> Value {
    json!({"id": id, "title": title, "workspace": workspace, "createdAt": "2026-12-15T04:14:05.817Z"})
}

fn terminal_record(id: &str) -> Value {
    json!({"id": id, "title": "shell", "workspace": "/work/app", "createdAt": "2026-12-15T04:17:48.782Z", "agentKind": "shell"})
}

fn group(id: &str, sessions: &[&str]) -> Value {
    let attempts: Vec<Value> = sessions
        .iter()
        .enumerate()
        .map(|(index, session)| {
            json!({"id": format!("a{index}"), "preset": "default", "branch": format!("try-{index}"),
                "state": {"kind": "started", "sessionId": session, "worktreePath": format!("/work/app-{index}")}})
        })
        .chain(std::iter::once(json!({"id": "gone", "preset": "default", "branch": "try-gone", "state": {"kind": "removed"}})))
        .collect();
    json!({"id": id, "title": "race", "prompt": "do it", "workspace": "/work/app", "createdAt": 1, "attempts": attempts, "state": {"kind": "comparing"}})
}

fn watch(id: &str) -> Value {
    json!({"version": 1, "watch": {"id": id, "repo": "acme/widgets", "number": 7, "status": "active", "delivery": "immediate", "mutes": [], "notes": []}, "findings": []})
}

fn receipt(key: &str, state: &str) -> String {
    serde_json::to_string(&json!({"key": key, "at": 10, "outcome": {"operationId": "op", "state": state, "at": "2026-12-14T00:00:00.000Z"}})).unwrap()
}

fn mesh_store() -> Value {
    json!({
        "version": 1,
        "deviceName": "Peacock (test)",
        "deviceSecretKey": "ZGV2aWNl",
        "hostSignSecret": "c2lnbg",
        "hostNoiseSecret": "bm9pc2U",
        "hostUplink": {"enabled": true, "relayUrl": "http://relay.test:8787"},
        "legacyDefaultRelayCleared": true,
        "machines": [{"id": "machine-1", "hostId": "host1", "name": "air", "noiseStaticPub": "cHVi", "signPub": "c2ln", "relayUrl": "http://relay.test:8787", "addedAt": "2026-12-10T09:59:16.914Z"}],
        "pairedDevices": [{"id": "phone", "name": "phone", "publicKey": "a2V5", "pairedAt": "2026-12-10T10:00:00.000Z"}],
    })
}

fn mesh_ledger() -> Value {
    json!({"version": 1, "records": [{"body": "Ym9keQ", "sig": "c2ln"}]})
}

#[test]
fn legacy_directory_prefers_peacock_then_agent_control() {
    let root = std::env::temp_dir().join(format!(
        "peacock-legacy-dir-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(root.join("Agent Control")).unwrap();
    assert_eq!(
        legacy_directory_in(&root),
        Some(root.join("Agent Control"))
    );
    fs::create_dir_all(root.join("Peacock")).unwrap();
    assert_eq!(legacy_directory_in(&root), Some(root.join("Peacock")));
    let empty = root.join("empty");
    fs::create_dir_all(&empty).unwrap();
    assert_eq!(legacy_directory_in(&empty), Some(empty.join("Peacock")));
    let _ = fs::remove_dir_all(&root);
}

fn snapshot(directory: &Path) -> Vec<(String, Vec<u8>, u32, SystemTime)> {
    let mut entries = Vec::new();
    let mut stack = vec![directory.to_path_buf()];
    while let Some(folder) = stack.pop() {
        for entry in fs::read_dir(&folder).unwrap() {
            let path = entry.unwrap().path();
            let metadata = fs::symlink_metadata(&path).unwrap();
            #[cfg(unix)]
            let mode = {
                use std::os::unix::fs::PermissionsExt;
                metadata.permissions().mode()
            };
            #[cfg(not(unix))]
            let mode = 0;
            let content = if metadata.is_file() {
                fs::read(&path).unwrap()
            } else {
                Vec::new()
            };
            if metadata.is_dir() {
                stack.push(path.clone());
            }
            entries.push((
                path.to_string_lossy().into_owned(),
                content,
                mode,
                metadata.modified().unwrap(),
            ));
        }
    }
    entries.sort_by(|left, right| left.0.cmp(&right.0));
    entries
}

fn full_legacy(fixture: &Fixture) {
    fixture.old_text("agent-control-settings.json", "{\"language\":\"en\"}");
    fixture.old(
        "agent-control-desktop-state.json",
        &json!({"onboarded": true, "environmentReady": true, "announcedAppVersion": "0.9.1"}),
    );
    fixture.old(
        "omp-rpc-sessions.json",
        &json!({"sessions": [omp_record(OMP_A, "alpha", "/work/a")]}),
    );
    fixture.old(
        "antigravity-acp-sessions.json",
        &json!({"sessions": [omp_record(AGY_A, "agy", "/work/b")]}),
    );
    fixture.old(
        "terminal-sessions.json",
        &json!({"sessions": [terminal_record("terminal-one")]}),
    );
    fixture.old("agent-control-sessions.json", &json!({"aliases": {GJC_A: "gjc chat"}, "parallelGroups": {"g1": group("g1", &[OMP_A, "terminal-one"])}}));
    fixture.old(&format!("watches/{WATCH_X}.json"), &watch(WATCH_X));
    fixture.old(
        "remote-access.json",
        &json!({"enabled": true, "port": 7445}),
    );
    fixture.old(
        "remote-devices.json",
        &json!({"version": 1, "secret": "0".repeat(64), "devices": []}),
    );
    fixture.old(
        "remote-push.json",
        &json!({"version": 1, "subscriptions": []}),
    );
    fixture.old_text(
        "remote-operation-receipts.jsonl",
        &format!("{}\n", receipt("device:op", "completed")),
    );
    fixture.old("doriterm-mesh.json", &mesh_store());
    fixture.old("doriterm-mesh-ledger.json", &mesh_ledger());
}

#[test]
fn earlier_steps_copy_only_missing_files_and_never_repeat() {
    let fixture = Fixture::new("earlier");
    fixture.old_text("agent-control-settings.json", "{\"language\":\"en\"}");
    fixture.old_text(
        "agent-control-desktop-state.json",
        "{\"onboarded\":true,\"environmentReady\":true,\"announcedAppVersion\":\"0.9.1\",\"extra\":1}",
    );
    fixture.native_text("environment-state.json", "{\"environmentReady\":false}");
    fixture.old_text("project-settings.json", "{\"projects\":{}}");
    fixture.native_text("project-settings.json", "{}");
    assert_eq!(
        fixture.run(),
        Run::Ran {
            imported: vec!["preferences", "desktopState"],
            failed: vec![]
        }
    );
    assert_eq!(fixture.read("preferences.json"), "{\"language\":\"en\"}");
    assert_eq!(fixture.read("onboarding.json"), "{\"onboarded\":true}");
    assert_eq!(
        fixture.read("environment-state.json"),
        "{\"environmentReady\":false}"
    );
    assert_eq!(
        fixture.read("app-update-state.json"),
        "{\"announcedAppVersion\":\"0.9.1\"}"
    );
    assert_eq!(fixture.read("project-settings.json"), "{}");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for name in ["preferences.json", "onboarding.json", MARKER] {
            assert_eq!(
                fs::metadata(fixture.target.join(name))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
    }
    let info = fixture.info();
    assert_eq!(info["migration"]["files"], 3);
    assert_eq!(info["migration"]["migratedAtMs"], NOW);
    assert_eq!(
        info["legacyUserData"],
        fixture.legacy.to_string_lossy().as_ref()
    );
    assert_eq!(fixture.item("projectSettings")["status"], "kept");
    assert_eq!(info["legacyImport"]["pending"], json!([]));
    fs::remove_file(fixture.target.join("preferences.json")).unwrap();
    fixture.old_text("agent-control-settings.json", "{\"language\":\"ko\"}");
    fixture.old_text("command-rules.json", "{}");
    assert_eq!(
        fixture.run(),
        Run::Ran {
            imported: vec!["commandRules"],
            failed: vec![]
        }
    );
    assert!(!fixture.exists("preferences.json"));
    assert_eq!(fixture.read("command-rules.json"), "{}");
    assert_eq!(fixture.run(), Run::Idle);
}

#[test]
fn omp_chats_are_converted_and_merged_with_native_records_winning() {
    let fixture = Fixture::new("omp");
    let mut first = omp_record(OMP_A, "alpha", "/work/a");
    first["updatedAt"] = json!("2026-12-15T04:16:22.472Z");
    first["launch"] = json!({"permissionMode": "yolo"});
    first["sessionFile"] = json!("/home/test/.omp/agent/sessions/a.jsonl");
    first["ompSessionId"] = json!("abc-123");
    first["parentId"] = json!(OMP_B);
    first["worktree"] =
        json!({"sourceWorkspace": "/work", "path": "/work/.wt/a", "branch": "a", "managed": true});
    fixture.old(
        "omp-rpc-sessions.json",
        &json!({"sessions": [first, omp_record(OMP_B, "beta", "/work/b"), omp_record("n1", "bad id", "/work"), omp_record(OMP_A.replace('a', "e").as_str(), "relative", "work")]}),
    );
    fixture.native("sessions.json", &json!([{"id": OMP_B, "title": "native title", "workspace": "/native"}, {"id": "nfeed1", "title": "native", "workspace": "/native"}]));
    fixture.run();
    let sessions = fixture.json("sessions.json");
    let sessions = sessions.as_array().unwrap();
    assert_eq!(sessions.len(), 3);
    assert_eq!(sessions[0]["title"], "native title");
    assert_eq!(sessions[1]["id"], "nfeed1");
    assert_eq!(
        sessions[2],
        json!({
            "id": OMP_A,
            "title": "alpha",
            "workspace": "/work/a",
            "parentId": OMP_B,
            "sessionFile": "/home/test/.omp/agent/sessions/a.jsonl",
            "ompSessionId": "abc-123",
            "updatedAtMs": 1_797_308_182_472u64,
            "launch": {"permissionMode": "yolo"},
            "worktree": {"sourceWorkspace": "/work", "path": "/work/.wt/a", "branch": "a", "managed": true},
        })
    );
    let item = fixture.item("ompSessions");
    assert_eq!(item["status"], "imported");
    assert_eq!(item["added"], 1);
    assert_eq!(item["existing"], 1);
    assert_eq!(item["dropped"], 2);
}

#[test]
fn omp_chats_without_native_store_fall_back_to_created_at() {
    let fixture = Fixture::new("omp-fresh");
    fixture.old(
        "omp-rpc-sessions.json",
        &json!({"sessions": [omp_record(OMP_A, "alpha", "/work/a")]}),
    );
    fixture.run();
    assert_eq!(
        fixture.json("sessions.json")[0]["updatedAtMs"],
        1_797_308_045_817u64
    );
}

#[test]
fn antigravity_and_terminal_sessions_merge_and_drop_local_core_bindings() {
    let fixture = Fixture::new("sessions");
    fixture.old(
        "antigravity-acp-sessions.json",
        &json!({"sessions": [
            {"id": AGY_A, "title": "agy", "workspace": "/work", "createdAt": "2026-12-15T05:21:42.516Z", "acpSessionId": "acp-1"},
            {"id": "agy-1", "title": "bad", "workspace": "/work", "createdAt": "x"}
        ]}),
    );
    let mut local = terminal_record("terminal-local");
    local["coreId"] = json!("abc123");
    local["terminalAddress"] = json!("t1r");
    local["agentKind"] = json!("claude");
    local["agentSessionRef"] = json!("ref-1");
    let remote = json!({"id": "terminal-remote", "title": "air shell", "workspace": "~", "createdAt": "2026-12-15T04:17:48.782Z",
        "agentKind": "shell", "machineId": "machine-1", "machineName": "air", "coreId": "core9", "terminalAddress": "t9"});
    fixture.old(
        "terminal-sessions.json",
        &json!({"sessions": [local, remote, terminal_record("x-1"), terminal_record("terminal-native")]}),
    );
    fixture.native("terminal-sessions.json", &json!({"sessions": [{"id": "terminal-native", "title": "mine", "workspace": "/native", "createdAt": "2026-12-01T00:00:00.000Z"}]}));
    fixture.run();
    let acp_text = fixture.read("antigravity-acp-sessions.json");
    assert!(acp_text.ends_with("}\n"));
    let acp: Value = serde_json::from_str(&acp_text).unwrap();
    assert_eq!(acp["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(acp["sessions"][0]["acpSessionId"], "acp-1");
    let terminals = fixture.json("terminal-sessions.json");
    let terminals = terminals["sessions"].as_array().unwrap();
    assert_eq!(terminals.len(), 3);
    assert_eq!(terminals[0]["title"], "mine");
    assert_eq!(terminals[1]["id"], "terminal-local");
    assert_eq!(terminals[1]["agentSessionRef"], "ref-1");
    assert!(terminals[1].get("coreId").is_none());
    assert!(terminals[1].get("terminalAddress").is_none());
    assert_eq!(terminals[2]["terminalAddress"], "t9");
    assert_eq!(terminals[2]["coreId"], "core9");
    let item = fixture.item("terminalSessions");
    assert_eq!(
        (
            item["added"].clone(),
            item["existing"].clone(),
            item["dropped"].clone()
        ),
        (json!(2), json!(1), json!(1))
    );
}

#[test]
fn parallel_groups_come_over_only_when_every_attempt_session_exists() {
    let fixture = Fixture::new("parallel");
    fixture.old(
        "omp-rpc-sessions.json",
        &json!({"sessions": [omp_record(OMP_A, "alpha", "/work/a")]}),
    );
    fixture.old(
        "terminal-sessions.json",
        &json!({"sessions": [terminal_record("terminal-one")]}),
    );
    fixture.old(
        "agent-control-sessions.json",
        &json!({"parallelGroups": {
            "g1": group("g1", &[OMP_A, "terminal-one"]),
            "g2": group("g2", &[GJC_A, OMP_A]),
            "g3": group("g3", &[]),
            "g4": {"title": "no id"},
        }}),
    );
    fixture.native(
        "parallel-groups.json",
        &json!({"groups": [{"id": "g3", "title": "native"}]}),
    );
    fixture.run();
    let groups = fixture.json("parallel-groups.json");
    let ids: Vec<&str> = groups["groups"]
        .as_array()
        .unwrap()
        .iter()
        .map(|group| group["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec!["g3", "g1"]);
    assert_eq!(groups["groups"][0]["title"], "native");
    let item = fixture.item("parallelGroups");
    assert_eq!(item["status"], "imported");
    assert_eq!(item["missing"], 1);
    assert_eq!(item["dropped"], 1);
    assert_eq!(item["existing"], 1);
}

#[test]
fn failed_items_retry_next_start_and_hold_back_their_dependents() {
    let fixture = Fixture::new("retry");
    fixture.old_text("agent-control-settings.json", "{\"language\":\"en\"}");
    fixture.old(
        "omp-rpc-sessions.json",
        &json!({"sessions": [omp_record(OMP_A, "alpha", "/work/a")]}),
    );
    fixture.old(
        "agent-control-sessions.json",
        &json!({"parallelGroups": {"g1": group("g1", &[OMP_A])}}),
    );
    fixture.native_text("sessions.json", "{not json");
    assert_eq!(
        fixture.run(),
        Run::Ran {
            imported: vec!["preferences"],
            failed: vec!["ompSessions", "parallelGroups"]
        }
    );
    assert_eq!(fixture.read("sessions.json"), "{not json");
    assert!(!fixture.exists("parallel-groups.json"));
    assert!(fixture.item("ompSessions")["error"]
        .as_str()
        .unwrap()
        .contains("sessions.json"));
    assert_eq!(
        fixture.item("parallelGroups")["error"],
        "waiting for ompSessions to import first"
    );
    assert_eq!(
        fixture.info()["legacyImport"]["pending"],
        json!(["ompSessions", "parallelGroups"])
    );
    fs::remove_file(fixture.target.join("preferences.json")).unwrap();
    fixture.native_text("sessions.json", "[]");
    assert_eq!(
        fixture.run(),
        Run::Ran {
            imported: vec!["ompSessions", "parallelGroups"],
            failed: vec![]
        }
    );
    assert!(!fixture.exists("preferences.json"));
    assert_eq!(fixture.json("sessions.json")[0]["id"], OMP_A);
    assert_eq!(
        fixture.json("parallel-groups.json")["groups"][0]["id"],
        "g1"
    );
    assert_eq!(fixture.info()["legacyImport"]["pending"], json!([]));
    assert_eq!(fixture.run(), Run::Idle);
}

#[test]
fn a_running_electron_app_defers_the_whole_import() {
    let fixture = Fixture::new("running");
    full_legacy(&fixture);
    let outcome = import(&fixture.legacy, &fixture.target, NOW, &|_| Some(4242)).unwrap();
    assert_eq!(outcome, Run::Deferred { pid: 4242 });
    assert_eq!(fs::read_dir(&fixture.target).unwrap().count(), 0);
    let waiting = info(Some(&fixture.legacy), &fixture.target, Some(4242));
    assert!(waiting.get("migration").is_none());
    assert_eq!(
        waiting["legacyImport"]["deferred"],
        json!({"reason": "legacy-running", "pid": 4242})
    );
    assert!(waiting["legacyImport"]["pending"]
        .as_array()
        .unwrap()
        .contains(&json!("mesh")));
    assert!(matches!(fixture.run(), Run::Ran { .. }));
    let after = info(Some(&fixture.legacy), &fixture.target, Some(4242));
    assert!(after["legacyImport"].get("deferred").is_none());
    assert_eq!(
        import(&fixture.legacy, &fixture.target, NOW, &|_| Some(4242)).unwrap(),
        Run::Idle
    );
}

#[test]
fn the_electron_folder_is_left_byte_for_byte_intact() {
    let fixture = Fixture::new("readonly");
    full_legacy(&fixture);
    fs::create_dir_all(fixture.legacy.join("artifacts/abc")).unwrap();
    fs::write(fixture.legacy.join("artifacts/abc/out.txt"), "body").unwrap();
    let before = snapshot(&fixture.legacy);
    assert!(matches!(fixture.run(), Run::Ran { .. }));
    assert_eq!(snapshot(&fixture.legacy), before);
    assert!(!fixture.exists("artifacts"));
}

#[test]
fn watches_create_native_state_with_the_electron_settings() {
    let fixture = Fixture::new("watch-fresh");
    fixture.old("watches/config.json", &json!({"enabled": false, "digestCadence": "weekly", "lastDigestAt": "2026-12-15T02:47:00.000Z"}));
    fixture.old(&format!("watches/{WATCH_X}.json"), &watch(WATCH_X));
    fixture.old(&format!("watches/{WATCH_Y}.json"), &watch(WATCH_Z));
    fixture.old_text("watches/notes.txt", "ignored");
    fixture.run();
    let state = fixture.json("watch-state.json");
    assert_eq!(state["enabled"], false);
    assert_eq!(state["digestCadence"], "weekly");
    assert_eq!(state["lastDigestAt"], "2026-12-15T02:47:00.000Z");
    assert_eq!(state["records"], json!([watch(WATCH_X)]));
    assert_eq!(fixture.item("watches")["dropped"], 1);
}

#[test]
fn watches_merge_records_into_native_state_and_keep_its_settings() {
    let fixture = Fixture::new("watch-merge");
    fixture.old(
        "watches/config.json",
        &json!({"enabled": false, "digestCadence": "weekly"}),
    );
    for id in [WATCH_X, WATCH_Y, WATCH_Z] {
        fixture.old(&format!("watches/{id}.json"), &watch(id));
    }
    let mut native_x = watch(WATCH_X);
    native_x["watch"]["status"] = json!("paused");
    fixture.native(
        "watch-state.json",
        &json!({"enabled": true, "digestCadence": "daily", "records": [native_x], "recordFiles": [format!("{WATCH_Y}.json")], "skipped": [1]}),
    );
    fixture.run();
    let state = fixture.json("watch-state.json");
    assert_eq!(state["enabled"], true);
    assert_eq!(state["digestCadence"], "daily");
    assert_eq!(state["skipped"], json!([1]));
    assert_eq!(state["records"], json!([native_x, watch(WATCH_Z)]));
    let item = fixture.item("watches");
    assert_eq!(item["added"], 1);
    assert_eq!(item["existing"], 2);
    assert_eq!(item["reason"], "native-settings-kept");
}

#[test]
fn remote_documents_are_copied_only_when_absent_and_receipts_merge_by_key() {
    let fixture = Fixture::new("remote");
    let devices = json!({"version": 1, "secret": "a".repeat(64), "devices": [{"id": "phone", "name": "phone", "permission": "control", "createdAt": "2026-12-14T00:10:56.673Z", "tokenHash": "b".repeat(64)}]});
    fixture.old(
        "remote-access.json",
        &json!({"enabled": true, "port": 7445, "terminalMachines": ["machine-1"]}),
    );
    fixture.old("remote-devices.json", &devices);
    fixture.old(
        "remote-push.json",
        &json!({"version": 1, "vapid": {"publicKey": "p", "privateKey": "k"}, "subscriptions": []}),
    );
    fixture.native(
        "remote-devices.json",
        &json!({"version": 1, "secret": "c".repeat(64), "devices": []}),
    );
    let native_line = receipt("device:one", "completed");
    fixture.native_text("remote-operation-receipts.jsonl", &native_line);
    fixture.old_text(
        "remote-operation-receipts.jsonl",
        &[
            receipt("device:one", "failed"),
            receipt("device:two", "failed"),
            "{broken".to_string(),
            receipt("device:two", "completed"),
        ]
        .join("\n"),
    );
    fixture.run();
    assert_eq!(
        fixture.json("remote-access.json")["terminalMachines"],
        json!(["machine-1"])
    );
    assert_eq!(
        fixture.json("remote-devices.json")["secret"],
        "c".repeat(64)
    );
    assert_eq!(fixture.json("remote-push.json")["vapid"]["publicKey"], "p");
    assert_eq!(
        fixture.read("remote-operation-receipts.jsonl"),
        format!("{native_line}\n{}\n", receipt("device:two", "completed"))
    );
    assert_eq!(fixture.item("remoteDevices")["status"], "kept");
    let receipts = fixture.item("remoteReceipts");
    assert_eq!(
        (
            receipts["added"].clone(),
            receipts["existing"].clone(),
            receipts["dropped"].clone()
        ),
        (json!(1), json!(1), json!(1))
    );
}

#[test]
fn mesh_identity_comes_over_with_its_ledger_only_when_native_has_none() {
    let fixture = Fixture::new("mesh");
    fixture.old("doriterm-mesh.json", &mesh_store());
    fixture.old("doriterm-mesh-ledger.json", &mesh_ledger());
    fixture.run();
    assert_eq!(
        fixture.read("doriterm-mesh.json"),
        fs::read_to_string(fixture.legacy.join("doriterm-mesh.json")).unwrap()
    );
    assert_eq!(fixture.json("doriterm-mesh-ledger.json"), mesh_ledger());
    assert_eq!(fixture.item("mesh")["files"], 2);

    let kept = Fixture::new("mesh-kept");
    kept.old("doriterm-mesh.json", &mesh_store());
    kept.old("doriterm-mesh-ledger.json", &mesh_ledger());
    kept.native_text("doriterm-mesh.json", "{\"version\":1}");
    kept.run();
    assert_eq!(kept.read("doriterm-mesh.json"), "{\"version\":1}");
    assert!(!kept.exists("doriterm-mesh-ledger.json"));
    assert_eq!(kept.item("mesh")["reason"], "native-identity");
}

#[test]
fn mesh_files_the_native_store_would_reject_are_not_copied() {
    let fixture = Fixture::new("mesh-invalid");
    let mut store = mesh_store();
    store["machines"][0]["signPub"] = Value::Null;
    fixture.old("doriterm-mesh.json", &store);
    fixture.run();
    assert!(!fixture.exists("doriterm-mesh.json"));
    assert_eq!(fixture.item("mesh")["reason"], "invalid-source");

    let ledger = Fixture::new("mesh-ledger-invalid");
    ledger.old("doriterm-mesh.json", &mesh_store());
    ledger.old(
        "doriterm-mesh-ledger.json",
        &json!({"version": 1, "records": [{"body": 1}]}),
    );
    ledger.run();
    assert!(ledger.exists("doriterm-mesh.json"));
    assert!(!ledger.exists("doriterm-mesh-ledger.json"));
    assert_eq!(ledger.item("mesh")["reason"], "ledger-invalid");
}

#[test]
fn data_only_the_gjc_runtime_can_use_is_reported_but_not_copied() {
    let fixture = Fixture::new("unsupported");
    fixture.old("agent-control-sessions.json", &json!({"aliases": {GJC_A: "chat"}, "unread": {"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee": true}, "hidden": [GJC_A, "ffffffff-ffff-4fff-8fff-ffffffffffff"], "parallelGroups": {}}));
    fixture.old_text("artifacts/ns/body.txt", "body");
    fixture.old_text("productivity.sqlite", "sqlite");
    fixture.old_text("agent-hooks/token", "secret");
    fs::create_dir_all(fixture.legacy.join("automations")).unwrap();
    fixture.run();
    assert_eq!(fixture.item("gjcSessions")["status"], "unsupported");
    assert_eq!(fixture.item("gjcSessions")["count"], 3);
    assert_eq!(fixture.item("artifacts")["reason"], "no-gjc-runtime");
    assert_eq!(
        fixture.item("searchIndex")["reason"],
        "rebuilt-from-transcripts"
    );
    assert_eq!(fixture.item("agentHooks")["reason"], "regenerated");
    assert_eq!(fixture.item("automations"), Value::Null);
    assert_eq!(fixture.item("parallelGroups")["reason"], "empty");
    assert!(!fixture.exists("artifacts"));
    assert!(!fixture.exists("agent-hooks"));
    assert!(!fixture.exists("productivity.sqlite"));
    assert!(fixture.info().get("migration").is_none());
}

#[test]
fn a_marker_from_the_earlier_build_counts_as_done_for_its_steps() {
    let fixture = Fixture::new("old-marker");
    fixture.native(
        "legacy-migration.json",
        &json!({"from": "/old", "migratedAtMs": 5, "files": 2, "bytes": 30}),
    );
    fixture.old_text("agent-control-settings.json", "{\"language\":\"en\"}");
    fixture.old(
        "omp-rpc-sessions.json",
        &json!({"sessions": [omp_record(OMP_A, "alpha", "/work/a")]}),
    );
    assert_eq!(
        fixture.run(),
        Run::Ran {
            imported: vec!["ompSessions"],
            failed: vec![]
        }
    );
    assert!(!fixture.exists("preferences.json"));
    let info = fixture.info();
    assert_eq!(info["migration"]["migratedAtMs"], 5);
    assert_eq!(info["migration"]["files"], 3);
    assert_eq!(fixture.item("preferences")["status"], "imported");
}

#[test]
fn nothing_is_marked_when_there_is_nothing_to_import() {
    let fixture = Fixture::new("empty");
    assert_eq!(fixture.run(), Run::Idle);
    assert!(!fixture.exists(MARKER));
    assert_eq!(
        import(
            &fixture.legacy.join("missing"),
            &fixture.target,
            NOW,
            &|_| Some(1)
        )
        .unwrap(),
        Run::Idle
    );
    let info = fixture.info();
    assert!(info.get("migration").is_none());
    assert!(info.get("legacyImport").is_none());
    assert_eq!(
        info["legacyUserData"],
        fixture.legacy.to_string_lossy().as_ref()
    );
}

#[test]
fn oversized_sources_are_skipped_once_and_not_copied() {
    let fixture = Fixture::new("big");
    let file = fs::File::create(fixture.legacy.join("agent-control-settings.json")).unwrap();
    file.set_len(io::FILE_LIMIT + 1).unwrap();
    assert_eq!(
        fixture.run(),
        Run::Ran {
            imported: vec![],
            failed: vec![]
        }
    );
    assert!(!fixture.exists("preferences.json"));
    assert_eq!(fixture.item("preferences")["reason"], "too-large");
    assert_eq!(fixture.run(), Run::Idle);
}

#[test]
fn singleton_lock_targets_are_parsed_like_the_electron_app() {
    assert_eq!(lock_pid("meongtel-MacBookPro.local-49563"), Some(49563));
    assert_eq!(lock_pid("host-"), None);
    assert_eq!(lock_pid("host-12a"), None);
    assert_eq!(lock_pid("host-0"), None);
    assert_eq!(lock_pid("49563"), None);
    assert!(legacy_app_path(
        "/Applications/Peacock.app/Contents/MacOS/Peacock"
    ));
    assert!(legacy_app_path(
        "/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
    ));
    assert!(legacy_app_path(
        "/Applications/Gajae.app/Contents/MacOS/Gajae"
    ));
    assert!(!legacy_app_path(
        "/Applications/Peacock Native.app/Contents/MacOS/peacock-native"
    ));
    assert!(!legacy_app_path("/bin/sleep"));
}

#[cfg(unix)]
#[test]
fn a_lock_held_by_this_process_or_missing_is_not_a_running_electron_app() {
    let fixture = Fixture::new("lock");
    assert_eq!(electron_pid(&fixture.legacy), None);
    std::os::unix::fs::symlink(
        format!("host-{}", std::process::id()),
        fixture.legacy.join(LOCK_LINK),
    )
    .unwrap();
    assert_eq!(electron_pid(&fixture.legacy), None);
    fs::remove_file(fixture.legacy.join(LOCK_LINK)).unwrap();
    std::os::unix::fs::symlink("not-a-pid", fixture.legacy.join(LOCK_LINK)).unwrap();
    assert_eq!(electron_pid(&fixture.legacy), None);
}

#[test]
fn a_failed_dependency_whose_source_is_gone_no_longer_holds_back_others() {
    let fixture = Fixture::new("stale-blocker");
    fixture.native(
        MARKER,
        &json!({"from": "/old", "files": 0, "bytes": 0, "items": {"ompSessions": {"status": "failed", "atMs": 1, "error": "boom"}}}),
    );
    fixture.old(
        "terminal-sessions.json",
        &json!({"sessions": [terminal_record("terminal-one")]}),
    );
    fixture.old(
        "agent-control-sessions.json",
        &json!({"parallelGroups": {"g1": group("g1", &["terminal-one"])}}),
    );
    assert_eq!(
        fixture.run(),
        Run::Ran {
            imported: vec!["terminalSessions", "parallelGroups"],
            failed: vec![]
        }
    );
    assert_eq!(
        fixture.json("parallel-groups.json")["groups"][0]["id"],
        "g1"
    );
    assert_eq!(fixture.item("ompSessions")["status"], "failed");
}
