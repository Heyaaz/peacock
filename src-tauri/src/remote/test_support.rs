use super::*;

#[derive(Clone)]
pub(super) struct FakeHost {
    pub shared: Arc<Shared>,
    handler: Arc<dyn Fn(&str, &Value) -> Result<Value, String> + Send + Sync>,
    pub calls: Arc<StdMutex<Vec<(String, Value)>>>,
    count: Arc<watch::Sender<usize>>,
    request_ids: Arc<StdMutex<Vec<String>>>,
    acknowledges: bool,
    replies: bool,
}

impl HostEmit for FakeHost {
    fn emit_host(&self, _event: &str, payload: Value) -> Result<(), String> {
        let request_id = payload["requestId"].as_str().unwrap().to_string();
        let operation = payload["operation"].as_str().unwrap().to_string();
        let params = payload["params"].clone();
        let body = payload["body"].clone();
        let outcome = self
            .replies
            .then(|| (self.handler)(&operation, &json!({ "params": params, "body": body })));
        self.request_ids.lock().unwrap().push(request_id.clone());
        let total = {
            let mut calls = self.calls.lock().unwrap();
            calls.push((operation, json!({ "params": params, "body": body })));
            calls.len()
        };
        if self.acknowledges {
            self.shared.acknowledge(&request_id, "test-host");
        }
        if let Some(outcome) = outcome {
            if let Some(sender) = lock(&self.shared.waiters).remove(&request_id) {
                let _ = sender.send(outcome);
            }
        }
        self.count.send_replace(total);
        Ok(())
    }
}

impl FakeHost {
    pub(super) fn new(
        shared: &Arc<Shared>,
        handler: impl Fn(&str, &Value) -> Result<Value, String> + Send + Sync + 'static,
    ) -> Self {
        let (count, _) = watch::channel(0usize);
        Self {
            shared: Arc::clone(shared),
            handler: Arc::new(handler),
            calls: Arc::new(StdMutex::new(Vec::new())),
            count: Arc::new(count),
            request_ids: Arc::new(StdMutex::new(Vec::new())),
            acknowledges: true,
            replies: true,
        }
    }

    pub(super) fn acknowledging(shared: &Arc<Shared>) -> Self {
        let mut host = Self::new(shared, |_operation, _call| Ok(Value::Null));
        host.replies = false;
        host
    }

    pub(super) fn unresponsive(shared: &Arc<Shared>) -> Self {
        let mut host = Self::acknowledging(shared);
        host.acknowledges = false;
        host
    }

    pub(super) fn request_ids(&self) -> Vec<String> {
        self.request_ids.lock().unwrap().clone()
    }

    pub(super) async fn wait_for_call(&self, operation: &str) -> Value {
        let mut receiver = self.count.subscribe();
        loop {
            if let Some((_, call)) = self
                .calls
                .lock()
                .unwrap()
                .iter()
                .find(|(name, _)| name == operation)
            {
                return call["params"].clone();
            }
            tokio::time::timeout(Duration::from_secs(10), receiver.changed())
                .await
                .expect("the host was never asked to run the operation")
                .unwrap();
        }
    }

    pub(super) fn count_of(&self, operation: &str) -> usize {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, _)| name == operation)
            .count()
    }

    pub(super) fn first_call(&self, operation: &str) -> Option<Value> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .find(|(name, _)| name == operation)
            .map(|(_, call)| call.clone())
    }
}

pub(super) fn temp_dir(name: &str) -> PathBuf {
    let directory = std::env::temp_dir().join(format!(
        "peacock-remote-{name}-{}-{}",
        std::process::id(),
        uuid_v4()
    ));
    fs::create_dir_all(&directory).unwrap();
    directory
}

pub(super) fn raw_request(method: &str, target: &str, body: &str) -> String {
    format!(
        "{method} {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

pub(super) async fn exchange(address: SocketAddr, raw: String) -> (u16, Value) {
    let mut client = TcpStream::connect(address).await.unwrap();
    client.write_all(raw.as_bytes()).await.unwrap();
    let mut response = Vec::new();
    tokio::time::timeout(Duration::from_secs(10), client.read_to_end(&mut response))
        .await
        .expect("the response never finished")
        .unwrap();
    let text = String::from_utf8(response).unwrap();
    let status = text[9..12].parse::<u16>().unwrap();
    let body = text
        .split_once("\r\n\r\n")
        .map(|(_, body)| body.trim())
        .unwrap_or("");
    let value = if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_str(body).unwrap_or(Value::Null)
    };
    (status, value)
}

pub(super) async fn read_until(client: &mut TcpStream, buffer: &mut String, marker: &str) {
    let mut chunk = [0u8; 4096];
    while !buffer.contains(marker) {
        let count = tokio::time::timeout(Duration::from_secs(10), client.read(&mut chunk))
            .await
            .expect("the stream never produced the expected frame")
            .unwrap();
        assert!(count > 0, "the stream ended before {marker:?}: {buffer}");
        buffer.push_str(&String::from_utf8_lossy(&chunk[..count]));
    }
}
