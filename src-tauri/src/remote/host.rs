use super::*;

pub(super) const HOST_READY_WAIT: Duration = Duration::from_secs(3);
pub(super) const HOST_ACK_TIMEOUT: Duration = Duration::from_secs(5);
const EXPIRED_ACK_MEMORY: usize = 32;
const GENERATION_MAX_LEN: usize = 128;
pub(super) const HOST_NOT_READY: &str = "The Peacock window is not ready yet";
pub(super) const HOST_NOT_RESPONDING: &str = "The Peacock window is not responding";
pub(super) const HOST_RELOADED: &str = "The Peacock window reloaded before it could answer";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum HostPhase {
    Starting,
    Ready,
    Leaving,
    Unresponsive,
}

pub(super) struct HostLink {
    generation: Option<String>,
    ready_wait: Duration,
    ack_timeout: Duration,
    pending: HashMap<String, oneshot::Sender<()>>,
    owners: HashMap<String, String>,
    expired: VecDeque<String>,
}

impl Default for HostLink {
    fn default() -> Self {
        Self {
            generation: None,
            ready_wait: HOST_READY_WAIT,
            ack_timeout: HOST_ACK_TIMEOUT,
            pending: HashMap::new(),
            owners: HashMap::new(),
            expired: VecDeque::new(),
        }
    }
}

impl HostLink {
    fn take_owned_by(&mut self, generation: &str) -> Vec<String> {
        let ids: Vec<String> = self
            .owners
            .iter()
            .filter(|(_, owner)| owner.as_str() == generation)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &ids {
            self.owners.remove(id);
        }
        ids
    }

    fn remember_expired(&mut self, request_id: &str) {
        if self.expired.len() >= EXPIRED_ACK_MEMORY {
            self.expired.pop_front();
        }
        self.expired.push_back(request_id.to_string());
    }
}

pub(super) fn is_unavailable(message: &str) -> bool {
    message == HOST_NOT_READY
        || message == HOST_NOT_RESPONDING
        || message.starts_with("remote host unavailable")
}

pub(super) fn failure_status(message: &str) -> u16 {
    if is_unavailable(message) {
        503
    } else {
        502
    }
}

pub(super) fn valid_generation(value: &str) -> bool {
    !value.is_empty() && value.len() <= GENERATION_MAX_LEN
}

impl Shared {
    pub(super) fn host_signal(&self, generation: &str, ready: bool) {
        let abandoned = {
            let mut host = lock(&self.host);
            let current = host.generation.clone();
            if ready {
                let taken = match current.as_deref() {
                    Some(old) if old != generation => host.take_owned_by(old),
                    _ => Vec::new(),
                };
                host.generation = Some(generation.to_string());
                taken
            } else if current.as_deref() == Some(generation) {
                host.take_owned_by(generation)
            } else {
                return;
            }
        };
        self.host_phase.send_replace(if ready {
            HostPhase::Ready
        } else {
            HostPhase::Leaving
        });
        self.fail_waiters(&abandoned, HOST_RELOADED);
    }

    fn fail_waiters(&self, ids: &[String], message: &str) {
        for id in ids {
            let sender = lock(&self.waiters).remove(id);
            if let Some(sender) = sender {
                let _ = sender.send(Err(message.to_string()));
            }
        }
    }

    pub(super) fn acknowledge(&self, request_id: &str, generation: &str) -> bool {
        let (sender, revived) = {
            let mut host = lock(&self.host);
            match host.pending.remove(request_id) {
                Some(sender) => {
                    host.owners
                        .insert(request_id.to_string(), generation.to_string());
                    (Some(sender), false)
                }
                None => {
                    let revived = host.generation.as_deref() == Some(generation)
                        && host.expired.iter().any(|id| id == request_id);
                    (None, revived)
                }
            }
        };
        if revived {
            self.host_phase.send_if_modified(|phase| {
                if *phase == HostPhase::Unresponsive {
                    *phase = HostPhase::Ready;
                    true
                } else {
                    false
                }
            });
        }
        match sender {
            Some(sender) => {
                let _ = sender.send(());
                true
            }
            None => false,
        }
    }

    pub(super) fn expect_ack(&self, request_id: &str) -> oneshot::Receiver<()> {
        let (sender, receiver) = oneshot::channel();
        lock(&self.host)
            .pending
            .insert(request_id.to_string(), sender);
        receiver
    }

    pub(super) async fn await_host(&self) -> Result<Option<String>, String> {
        let wait = lock(&self.host).ready_wait;
        let mut phase = self.host_phase.subscribe();
        let outcome = tokio::time::timeout(wait, async {
            loop {
                let current = *phase.borrow_and_update();
                match current {
                    HostPhase::Ready => return Ok(()),
                    HostPhase::Unresponsive => return Err(HOST_NOT_RESPONDING),
                    HostPhase::Starting | HostPhase::Leaving => {}
                }
                if phase.changed().await.is_err() {
                    return Err(HOST_NOT_READY);
                }
            }
        })
        .await;
        match outcome {
            Ok(Ok(())) => Ok(lock(&self.host).generation.clone()),
            Ok(Err(message)) => Err(message.to_string()),
            Err(_) => Err(HOST_NOT_READY.to_string()),
        }
    }

    pub(super) async fn await_ack(
        &self,
        request_id: &str,
        mut receiver: oneshot::Receiver<()>,
        generation: Option<String>,
    ) -> Result<(), String> {
        let timeout = lock(&self.host).ack_timeout;
        if let Ok(Ok(())) = tokio::time::timeout(timeout, &mut receiver).await {
            return Ok(());
        }
        let (acknowledged, abandoned) = {
            let mut host = lock(&self.host);
            let still_pending = host.pending.remove(request_id).is_some();
            if still_pending {
                host.remember_expired(request_id);
            }
            let abandoned = match generation.as_deref() {
                Some(current) if still_pending && host.generation.as_deref() == Some(current) => {
                    Some(host.take_owned_by(current))
                }
                _ => None,
            };
            (!still_pending, abandoned)
        };
        if acknowledged {
            return Ok(());
        }
        if let Some(abandoned) = abandoned {
            self.host_phase.send_replace(HostPhase::Unresponsive);
            self.fail_waiters(&abandoned, HOST_NOT_RESPONDING);
        }
        Err(HOST_NOT_RESPONDING.to_string())
    }

    pub(super) fn forget_request(&self, request_id: &str) {
        {
            let mut host = lock(&self.host);
            host.pending.remove(request_id);
            host.owners.remove(request_id);
        }
        lock(&self.waiters).remove(request_id);
    }

    pub(super) fn release_request(&self, request_id: &str) {
        lock(&self.host).owners.remove(request_id);
    }

    #[cfg(test)]
    pub(super) fn set_host_timing(&self, ready_wait: Duration, ack_timeout: Duration) {
        let mut host = lock(&self.host);
        host.ready_wait = ready_wait;
        host.ack_timeout = ack_timeout;
    }

    #[cfg(test)]
    pub(super) fn host_phase_now(&self) -> HostPhase {
        *self.host_phase.borrow()
    }
}

#[cfg(test)]
mod tests {
    use super::super::test_support::{exchange, raw_request, temp_dir, FakeHost};
    use super::*;
    use tokio::net::TcpListener;

    struct Fixture {
        shared: Arc<Shared>,
        access: Access,
        directory: PathBuf,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.directory);
        }
    }

    fn fixture(name: &str) -> Fixture {
        let directory = temp_dir(name);
        let shared = Shared::open(&directory).unwrap();
        Fixture {
            shared,
            access: Access {
                id: "device-1".to_string(),
                name: "Phone".to_string(),
                permission: "control".to_string(),
                identity: false,
            },
            directory,
        }
    }

    fn answering(_operation: &str, _call: &Value) -> Result<Value, String> {
        Ok(json!({ "answer": 1 }))
    }

    async fn ask(fixture: &Fixture, host: &FakeHost) -> Result<Value, String> {
        dispatch_host_operation(
            host,
            &fixture.shared,
            &fixture.access,
            "state",
            json!({}),
            Value::Null,
        )
        .await
    }

    #[tokio::test]
    async fn a_ready_host_answers_the_operation() {
        let fixture = fixture("host-ready");
        let host = FakeHost::new(&fixture.shared, answering);
        assert_eq!(ask(&fixture, &host).await.unwrap(), json!({ "answer": 1 }));
        assert_eq!(fixture.shared.host_phase_now(), HostPhase::Ready);
    }

    #[tokio::test]
    async fn requests_wait_for_a_window_that_is_still_starting() {
        let fixture = fixture("host-starting");
        fixture.shared.host_signal("test-host", false);
        let host = FakeHost::new(&fixture.shared, answering);
        let shared = Arc::clone(&fixture.shared);
        let waiting = {
            let host = host.clone();
            let shared = Arc::clone(&shared);
            let access = fixture.access.clone();
            tokio::spawn(async move {
                dispatch_host_operation(&host, &shared, &access, "state", json!({}), Value::Null)
                    .await
            })
        };
        while shared.host_phase.receiver_count() < 1 && !waiting.is_finished() {
            tokio::task::yield_now().await;
        }
        assert_eq!(host.count_of("state"), 0);
        shared.host_signal("next-host", true);
        assert_eq!(waiting.await.unwrap().unwrap(), json!({ "answer": 1 }));
        assert_eq!(host.count_of("state"), 1);
    }

    #[tokio::test]
    async fn requests_fail_with_an_explicit_error_when_the_window_never_becomes_ready() {
        let fixture = fixture("host-never");
        fixture.shared.host_signal("test-host", false);
        fixture
            .shared
            .set_host_timing(Duration::from_millis(30), Duration::from_secs(5));
        let host = FakeHost::new(&fixture.shared, answering);
        let error = ask(&fixture, &host).await.unwrap_err();
        assert_eq!(error, HOST_NOT_READY);
        assert!(is_unavailable(&error));
        assert_eq!(host.count_of("state"), 0);
    }

    #[tokio::test]
    async fn a_window_that_never_acknowledges_is_reported_unresponsive_and_then_refused_at_once() {
        let fixture = fixture("host-silent");
        fixture
            .shared
            .set_host_timing(Duration::from_secs(60), Duration::from_millis(30));
        let host = FakeHost::unresponsive(&fixture.shared);
        let error = ask(&fixture, &host).await.unwrap_err();
        assert_eq!(error, HOST_NOT_RESPONDING);
        assert_eq!(fixture.shared.host_phase_now(), HostPhase::Unresponsive);
        let again = tokio::time::timeout(Duration::from_secs(5), ask(&fixture, &host))
            .await
            .expect("an unresponsive window must be refused without waiting");
        assert_eq!(again.unwrap_err(), HOST_NOT_RESPONDING);
        assert_eq!(host.count_of("state"), 1);
    }

    #[tokio::test]
    async fn a_late_acknowledgement_refuses_the_request_and_revives_the_window() {
        let fixture = fixture("host-late");
        fixture
            .shared
            .set_host_timing(Duration::from_secs(60), Duration::from_millis(30));
        let host = FakeHost::unresponsive(&fixture.shared);
        ask(&fixture, &host).await.unwrap_err();
        let request_id = host.request_ids().remove(0);
        assert!(!fixture.shared.acknowledge(&request_id, "test-host"));
        assert_eq!(fixture.shared.host_phase_now(), HostPhase::Ready);
        let answering_host = FakeHost::new(&fixture.shared, answering);
        assert_eq!(
            ask(&fixture, &answering_host).await.unwrap(),
            json!({ "answer": 1 })
        );
    }

    #[tokio::test]
    async fn an_acknowledgement_from_another_window_does_not_revive_an_unresponsive_one() {
        let fixture = fixture("host-foreign");
        fixture
            .shared
            .set_host_timing(Duration::from_secs(60), Duration::from_millis(30));
        let host = FakeHost::unresponsive(&fixture.shared);
        ask(&fixture, &host).await.unwrap_err();
        let request_id = host.request_ids().remove(0);
        assert!(!fixture.shared.acknowledge(&request_id, "someone-else"));
        assert_eq!(fixture.shared.host_phase_now(), HostPhase::Unresponsive);
        assert!(!fixture.shared.acknowledge("remote-unknown", "test-host"));
    }

    #[tokio::test]
    async fn a_request_the_window_already_acknowledged_can_still_be_answered() {
        let fixture = fixture("host-acked");
        let host = FakeHost::acknowledging(&fixture.shared);
        let waiting = {
            let host = host.clone();
            let shared = Arc::clone(&fixture.shared);
            let access = fixture.access.clone();
            tokio::spawn(async move {
                dispatch_host_operation(&host, &shared, &access, "state", json!({}), Value::Null)
                    .await
            })
        };
        host.wait_for_call("state").await;
        let request_id = host.request_ids().remove(0);
        let sender = lock(&fixture.shared.waiters).remove(&request_id).unwrap();
        sender.send(Ok(json!({ "late": true }))).unwrap();
        assert_eq!(waiting.await.unwrap().unwrap(), json!({ "late": true }));
    }

    #[tokio::test]
    async fn a_new_window_generation_fails_operations_the_old_one_was_running() {
        let fixture = fixture("host-reload");
        let host = FakeHost::acknowledging(&fixture.shared);
        let waiting = {
            let host = host.clone();
            let shared = Arc::clone(&fixture.shared);
            let access = fixture.access.clone();
            tokio::spawn(async move {
                dispatch_host_operation(&host, &shared, &access, "prompt", json!({}), Value::Null)
                    .await
            })
        };
        host.wait_for_call("prompt").await;
        fixture.shared.host_signal("reloaded-host", true);
        assert_eq!(waiting.await.unwrap().unwrap_err(), HOST_RELOADED);
        assert_eq!(fixture.shared.host_phase_now(), HostPhase::Ready);
    }

    #[tokio::test]
    async fn a_window_that_announces_it_is_leaving_fails_its_running_operations() {
        let fixture = fixture("host-leaving");
        let host = FakeHost::acknowledging(&fixture.shared);
        let waiting = {
            let host = host.clone();
            let shared = Arc::clone(&fixture.shared);
            let access = fixture.access.clone();
            tokio::spawn(async move {
                dispatch_host_operation(&host, &shared, &access, "prompt", json!({}), Value::Null)
                    .await
            })
        };
        host.wait_for_call("prompt").await;
        fixture.shared.host_signal("test-host", false);
        assert_eq!(waiting.await.unwrap().unwrap_err(), HOST_RELOADED);
        assert_eq!(fixture.shared.host_phase_now(), HostPhase::Leaving);
    }

    #[tokio::test]
    async fn a_departure_notice_from_a_stale_window_is_ignored() {
        let fixture = fixture("host-stale");
        fixture.shared.host_signal("older-host", false);
        assert_eq!(fixture.shared.host_phase_now(), HostPhase::Ready);
        let host = FakeHost::new(&fixture.shared, answering);
        assert!(ask(&fixture, &host).await.is_ok());
    }

    #[tokio::test]
    async fn finished_requests_leave_no_bookkeeping_behind() {
        let fixture = fixture("host-clean");
        let host = FakeHost::new(&fixture.shared, answering);
        ask(&fixture, &host).await.unwrap();
        let link = lock(&fixture.shared.host);
        assert!(link.pending.is_empty());
        assert!(link.owners.is_empty());
        assert!(lock(&fixture.shared.waiters).is_empty());
    }

    async fn serve_control(
        shared: &Arc<Shared>,
        host: &FakeHost,
        access: &Access,
    ) -> SocketAddr {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let shared = Arc::clone(shared);
        let host = host.clone();
        let access = access.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let shared = Arc::clone(&shared);
                let host = host.clone();
                let access = access.clone();
                tokio::spawn(async move {
                    let request = read_request(&mut socket).await.unwrap();
                    run_control(&mut socket, &host, &shared, &access, "prompt", Map::new(), &request)
                        .await;
                });
            }
        });
        address
    }

    #[tokio::test]
    async fn a_control_operation_the_window_never_received_is_not_recorded_and_can_be_retried() {
        let fixture = fixture("host-control");
        fixture
            .shared
            .set_host_timing(Duration::from_secs(60), Duration::from_millis(30));
        let silent = FakeHost::unresponsive(&fixture.shared);
        let address = serve_control(&fixture.shared, &silent, &fixture.access).await;
        let body = json!({ "operationId": "operation-0001" }).to_string();
        let (status, payload) = exchange(address, raw_request("POST", "/api/control", &body)).await;
        assert_eq!(status, 503);
        assert_eq!(payload["error"]["message"], json!(HOST_NOT_RESPONDING));
        assert!(log_get(&fixture.shared, "device-1:operation-0001").is_none());

        let request_id = silent.request_ids().remove(0);
        fixture.shared.acknowledge(&request_id, "test-host");
        let healthy = FakeHost::new(&fixture.shared, answering);
        let address = serve_control(&fixture.shared, &healthy, &fixture.access).await;
        let (status, payload) = exchange(address, raw_request("POST", "/api/control", &body)).await;
        assert_eq!(status, 200);
        assert_eq!(payload["state"], json!("completed"));
        assert_eq!(healthy.count_of("prompt"), 1);
        let (status, payload) = exchange(address, raw_request("POST", "/api/control", &body)).await;
        assert_eq!(status, 200);
        assert_eq!(payload["state"], json!("completed"));
        assert_eq!(healthy.count_of("prompt"), 1);
    }

    #[tokio::test]
    async fn a_control_operation_that_failed_inside_the_window_stays_recorded() {
        let fixture = fixture("host-control-failed");
        let host = FakeHost::new(&fixture.shared, |_operation, _call| {
            Err("The session is busy".to_string())
        });
        let address = serve_control(&fixture.shared, &host, &fixture.access).await;
        let body = json!({ "operationId": "operation-0002" }).to_string();
        let (status, payload) = exchange(address, raw_request("POST", "/api/control", &body)).await;
        assert_eq!(status, 200);
        assert_eq!(payload["state"], json!("failed"));
        assert!(log_get(&fixture.shared, "device-1:operation-0002").is_some());
        let (_, again) = exchange(address, raw_request("POST", "/api/control", &body)).await;
        assert_eq!(again["state"], json!("failed"));
        assert_eq!(host.count_of("prompt"), 1);
    }

    #[test]
    fn only_liveness_failures_count_as_unavailable() {
        assert_eq!(failure_status(HOST_NOT_READY), 503);
        assert_eq!(failure_status(HOST_NOT_RESPONDING), 503);
        assert_eq!(failure_status("remote host unavailable: closed"), 503);
        assert_eq!(failure_status("The host did not answer"), 502);
        assert_eq!(failure_status(HOST_RELOADED), 502);
    }

    #[test]
    fn generation_labels_are_bounded() {
        assert!(valid_generation("gen-1"));
        assert!(!valid_generation(""));
        assert!(!valid_generation(&"x".repeat(129)));
    }
}
