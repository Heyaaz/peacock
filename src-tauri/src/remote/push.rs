use super::*;

const PUSH_PUBLIC_KEY_PATH: &str = "/api/push/public-key";
const PUSH_SUBSCRIBE_PATH: &str = "/api/push/subscribe";
const MAX_ENDPOINT_LENGTH: usize = 2048;
const PUSH_SERVICE_HOSTS: [(&str, bool); 4] = [
    ("push.apple.com", true),
    ("fcm.googleapis.com", false),
    ("updates.push.services.mozilla.com", false),
    ("notify.windows.com", true),
];
const PUSH_HEADERS: [&str; 6] = [
    "authorization",
    "content-encoding",
    "content-type",
    "content-length",
    "ttl",
    "urgency",
];
const MAX_PUSH_BODY_BYTES: usize = 4096 + 128;
const PUSH_SEND_TIMEOUT_SECONDS: &str = "10";

pub(super) fn allowed_push_endpoint(value: &str) -> bool {
    if value.is_empty()
        || value.len() > MAX_ENDPOINT_LENGTH
        || value
            .chars()
            .any(|character| character.is_control() || character.is_whitespace() || character == '\\')
    {
        return false;
    }
    let Some(rest) = value.strip_prefix("https://") else {
        return false;
    };
    let authority_end = rest
        .find(|character| matches!(character, '/' | '?' | '#'))
        .unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty()
        || authority.contains('@')
        || authority.contains(':')
        || rest.contains('#')
    {
        return false;
    }
    let host = authority.to_ascii_lowercase();
    PUSH_SERVICE_HOSTS.iter().any(|(allowed, subdomains)| {
        host == *allowed || (*subdomains && host.ends_with(&format!(".{allowed}")))
    })
}

pub(super) async fn handle<H: HostEmit>(
    stream: &mut TcpStream,
    request: &HttpRequest,
    path: &str,
    shared: &Arc<Shared>,
    host: &H,
    access: &Access,
) {
    let method = request.method.as_str();
    let head_only = method == "HEAD";
    if path != PUSH_PUBLIC_KEY_PATH && path != PUSH_SUBSCRIBE_PATH {
        let _ = send_error(stream, 404, "not-found", "Unknown endpoint", head_only).await;
        return;
    }
    if access.identity {
        let _ = send_error(
            stream,
            403,
            "forbidden",
            "Pair this device with a code to receive notifications",
            head_only,
        )
        .await;
        return;
    }
    if path == PUSH_PUBLIC_KEY_PATH {
        if method != "GET" && !head_only {
            let _ = send_error(
                stream,
                405,
                "invalid",
                "Method is not supported for this endpoint",
                false,
            )
            .await;
            return;
        }
        match dispatch_host_operation(host, shared, access, "push-public-key", json!({}), Value::Null).await {
            Ok(result) => match result.get("publicKey").and_then(Value::as_str) {
                Some(key) if !key.is_empty() => {
                    let _ = send_json(stream, 200, Some(&json!({ "publicKey": key })), head_only).await;
                }
                _ => {
                    let _ = send_error(
                        stream,
                        502,
                        "unavailable",
                        "Notifications are not available right now",
                        head_only,
                    )
                    .await;
                }
            },
            Err(message) => {
                let _ = send_error(
                    stream,
                    host::failure_status(&message),
                    "unavailable",
                    &message,
                    head_only,
                )
                .await;
            }
        }
        return;
    }
    if method != "POST" && method != "DELETE" {
        let _ = send_error(
            stream,
            405,
            "invalid",
            "Method is not supported for this endpoint",
            false,
        )
        .await;
        return;
    }
    let body = match parse_json_body(&request.body) {
        Ok(body) => body,
        Err(message) => {
            let _ = send_error(stream, 400, "invalid", &message, false).await;
            return;
        }
    };
    if lock(&shared.devices).get(&access.id).is_none() {
        let _ = send_error(
            stream,
            401,
            "revoked",
            "This device is not authorized; pair it again",
            false,
        )
        .await;
        return;
    }
    let subscribing = method == "POST";
    let operation = if subscribing { "push-subscribe" } else { "push-unsubscribe" };
    match dispatch_host_operation(host, shared, access, operation, json!({}), body).await {
        Ok(result) if result.get("accepted").and_then(Value::as_bool) == Some(true) => {
            let _ = send_json(stream, 204, None, false).await;
        }
        Ok(_) => {
            eprintln!(
                "remote push {} refused ({})",
                if subscribing { "subscription" } else { "unsubscription" },
                access.name
            );
            let message = if subscribing {
                "This notification subscription was not accepted"
            } else {
                "This notification subscription could not be removed"
            };
            let _ = send_error(stream, 400, "invalid", message, false).await;
        }
        Err(message) => {
            let _ = send_error(
                stream,
                host::failure_status(&message),
                "unavailable",
                &message,
                false,
            )
            .await;
        }
    }
}

fn config_quote(value: &str) -> String {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('"');
    for character in value.chars() {
        match character {
            '"' => quoted.push_str("\\\""),
            '\\' => quoted.push_str("\\\\"),
            other => quoted.push(other),
        }
    }
    quoted.push('"');
    quoted
}

fn curl_push_config(url: &str, headers: &[(String, String)]) -> String {
    let mut config = format!("url = {}\n", config_quote(url));
    for (name, value) in headers {
        config.push_str(&format!("header = {}\n", config_quote(&format!("{name}: {value}"))));
    }
    config
}

fn push_headers(headers: HashMap<String, String>) -> Result<Vec<(String, String)>, String> {
    let mut checked = Vec::new();
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if !PUSH_HEADERS.contains(&lower.as_str()) {
            return Err("unsupported push header".into());
        }
        if value.is_empty() || value.len() > 1024 || value.chars().any(char::is_control) {
            return Err("invalid push header value".into());
        }
        checked.push((name, value));
    }
    Ok(checked)
}

#[tauri::command]
pub async fn native_remote_push_post(
    url: String,
    headers: HashMap<String, String>,
    body_b64: String,
) -> Result<Value, String> {
    if !allowed_push_endpoint(&url) {
        return Err("This push service is not supported".into());
    }
    let headers = push_headers(headers)?;
    let body = STANDARD
        .decode(body_b64.as_bytes())
        .map_err(|error| format!("invalid push body: {error}"))?;
    if body.is_empty() || body.len() > MAX_PUSH_BODY_BYTES {
        return Err("push body has an unsupported size".into());
    }
    let body_path = std::env::temp_dir().join(format!("peacock-push-{}.bin", uuid_v4()));
    let outcome = post_with_curl(&url, &headers, &body, &body_path).await;
    let _ = fs::remove_file(&body_path);
    outcome
}

fn write_body_file(path: &Path, body: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|error| format!("write push body: {error}"))?;
    file.write_all(body)
        .map_err(|error| format!("write push body: {error}"))
}

async fn post_with_curl(
    url: &str,
    headers: &[(String, String)],
    body: &[u8],
    body_path: &Path,
) -> Result<Value, String> {
    write_body_file(body_path, body)?;
    let config = curl_push_config(url, headers);
    let data_argument = format!("@{}", body_path.display());
    let mut child = Command::new("curl")
        .args([
            "--silent",
            "--show-error",
            "--max-time",
            PUSH_SEND_TIMEOUT_SECONDS,
            "--proto",
            "=https",
            "--max-redirs",
            "0",
            "--request",
            "POST",
            "--data-binary",
            data_argument.as_str(),
            "--output",
            "/dev/null",
            "--write-out",
            "%{http_code}",
            "--config",
            "-",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| format!("push request failed: {error}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(config.as_bytes()).await;
    }
    let output = child
        .wait_with_output()
        .await
        .map_err(|error| format!("push request failed: {error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "push request failed".to_string()
        } else {
            format!("push request failed: {stderr}")
        });
    }
    let status = String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<u16>()
        .map_err(|_| "push response status is invalid".to_string())?;
    Ok(json!({ "status": status }))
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

    fn fixture(name: &str, identity: bool) -> Fixture {
        let directory = temp_dir(name);
        let shared = Shared::open(&directory).unwrap();
        let (device, _token) = lock(&shared.devices)
            .add("Phone", "view", Some("100.64.0.9"))
            .unwrap();
        let access = Access {
            id: if identity { "tailscale:owner@example.com".to_string() } else { device.id },
            name: device.name,
            permission: "view".to_string(),
            identity,
        };
        Fixture {
            shared,
            access,
            directory,
        }
    }

    async fn serve(shared: &Arc<Shared>, host: &FakeHost, access: &Access) -> SocketAddr {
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
                    let (path, _query) = split_target(&request.target);
                    handle(&mut socket, &request, path, &shared, &host, &access).await;
                });
            }
        });
        address
    }

    fn accepting(operation: &str, _call: &Value) -> Result<Value, String> {
        match operation {
            "push-public-key" => Ok(json!({ "publicKey": "BPublicKey" })),
            _ => Ok(json!({ "accepted": true })),
        }
    }

    #[tokio::test]
    async fn the_public_key_comes_from_the_host() {
        let fixture = fixture("push-key", false);
        let host = FakeHost::new(&fixture.shared, accepting);
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let (status, body) = exchange(address, raw_request("GET", "/api/push/public-key", "")).await;
        assert_eq!((status, body), (200, json!({ "publicKey": "BPublicKey" })));
        let (status, _) = exchange(address, raw_request("POST", "/api/push/public-key", "{}")).await;
        assert_eq!(status, 405);
        assert_eq!(host.count_of("push-public-key"), 1);
    }

    #[tokio::test]
    async fn the_public_key_reports_an_unresponsive_window_as_unavailable() {
        let fixture = fixture("push-key-silent", false);
        fixture
            .shared
            .set_host_timing(Duration::from_secs(60), Duration::from_millis(30));
        let host = FakeHost::unresponsive(&fixture.shared);
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let (status, body) = exchange(address, raw_request("GET", "/api/push/public-key", "")).await;
        assert_eq!(status, 503);
        assert_eq!(body["error"]["message"], json!("The Peacock window is not responding"));
        let (status, _) = exchange(address, raw_request("GET", "/api/push/public-key", "")).await;
        assert_eq!(status, 503);
        assert_eq!(host.count_of("push-public-key"), 1);
    }

    #[tokio::test]
    async fn a_subscription_reports_a_window_that_is_not_ready_as_unavailable() {
        let fixture = fixture("push-subscribe-starting", false);
        fixture.shared.host_signal("test-host", false);
        fixture
            .shared
            .set_host_timing(Duration::from_millis(30), Duration::from_secs(5));
        let host = FakeHost::new(&fixture.shared, accepting);
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let (status, body) = exchange(
            address,
            raw_request(
                "POST",
                "/api/push/subscribe",
                "{\"endpoint\":\"https://web.push.apple.com/x\",\"keys\":{\"p256dh\":\"a\",\"auth\":\"b\"}}",
            ),
        )
        .await;
        assert_eq!(status, 503);
        assert_eq!(body["error"]["message"], json!("The Peacock window is not ready yet"));
        assert_eq!(host.count_of("push-subscribe"), 0);
    }

    #[tokio::test]
    async fn the_public_key_reports_an_unavailable_host() {
        let fixture = fixture("push-key-down", false);
        let host = FakeHost::new(&fixture.shared, |_operation, _call| Err("The host did not answer".to_string()));
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let (status, body) = exchange(address, raw_request("GET", "/api/push/public-key", "")).await;
        assert_eq!(status, 502);
        assert_eq!(body["error"]["message"], json!("The host did not answer"));
        let host = FakeHost::new(&fixture.shared, |_operation, _call| Ok(json!({})));
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let (status, _) = exchange(address, raw_request("GET", "/api/push/public-key", "")).await;
        assert_eq!(status, 502);
    }

    #[tokio::test]
    async fn subscriptions_are_forwarded_to_the_host_with_the_request_body() {
        let fixture = fixture("push-subscribe", false);
        let host = FakeHost::new(&fixture.shared, accepting);
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let body = json!({ "endpoint": "https://web.push.apple.com/x", "keys": { "p256dh": "a", "auth": "b" } });
        let (status, _) = exchange(address, raw_request("POST", "/api/push/subscribe", &body.to_string())).await;
        assert_eq!(status, 204);
        let call = host.first_call("push-subscribe").unwrap();
        assert_eq!(call["body"], body);
        let (status, _) = exchange(address, raw_request("DELETE", "/api/push/subscribe", &json!({ "endpoint": "e" }).to_string())).await;
        assert_eq!(status, 204);
        assert_eq!(host.count_of("push-unsubscribe"), 1);
        let (status, _) = exchange(address, raw_request("PUT", "/api/push/subscribe", "{}")).await;
        assert_eq!(status, 405);
        let (status, _) = exchange(address, raw_request("GET", "/api/push/subscribe", "")).await;
        assert_eq!(status, 405);
    }

    #[tokio::test]
    async fn a_refused_subscription_is_reported_to_the_device() {
        let fixture = fixture("push-refused", false);
        let host = FakeHost::new(&fixture.shared, |_operation, _call| Ok(json!({ "accepted": false })));
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let (status, body) = exchange(address, raw_request("POST", "/api/push/subscribe", "{}")).await;
        assert_eq!(status, 400);
        assert_eq!(body["error"]["message"], json!("This notification subscription was not accepted"));
        let (status, body) = exchange(address, raw_request("DELETE", "/api/push/subscribe", "{}")).await;
        assert_eq!(status, 400);
        assert_eq!(body["error"]["message"], json!("This notification subscription could not be removed"));
    }

    #[tokio::test]
    async fn only_paired_devices_may_manage_subscriptions() {
        let identity = fixture("push-identity", true);
        let host = FakeHost::new(&identity.shared, accepting);
        let address = serve(&identity.shared, &host, &identity.access).await;
        for (method, path) in [("GET", "/api/push/public-key"), ("POST", "/api/push/subscribe")] {
            let (status, body) = exchange(address, raw_request(method, path, "{}")).await;
            assert_eq!(status, 403, "{path}");
            assert_eq!(
                body["error"]["message"],
                json!("Pair this device with a code to receive notifications")
            );
        }
        assert!(host.calls.lock().unwrap().is_empty());

        let removed = fixture("push-removed", false);
        let host = FakeHost::new(&removed.shared, accepting);
        let mut access = removed.access.clone();
        access.id = "device-that-was-forgotten".to_string();
        let address = serve(&removed.shared, &host, &access).await;
        let (status, body) = exchange(address, raw_request("POST", "/api/push/subscribe", "{}")).await;
        assert_eq!(status, 401);
        assert_eq!(body["error"]["code"], json!("revoked"));
        assert_eq!(host.count_of("push-subscribe"), 0);
    }

    #[tokio::test]
    async fn unknown_push_paths_and_bad_bodies_are_rejected() {
        let fixture = fixture("push-bad", false);
        let host = FakeHost::new(&fixture.shared, accepting);
        let address = serve(&fixture.shared, &host, &fixture.access).await;
        let (status, _) = exchange(address, raw_request("GET", "/api/push/other", "")).await;
        assert_eq!(status, 404);
        let (status, _) = exchange(address, raw_request("POST", "/api/push/subscribe", "not json")).await;
        assert_eq!(status, 400);
        assert!(host.calls.lock().unwrap().is_empty());
    }

    #[test]
    fn only_known_push_services_over_plain_https_are_allowed() {
        assert!(allowed_push_endpoint("https://web.push.apple.com/abc"));
        assert!(allowed_push_endpoint("https://push.apple.com/abc"));
        assert!(allowed_push_endpoint("https://fcm.googleapis.com/fcm/send/abc"));
        assert!(allowed_push_endpoint("https://updates.push.services.mozilla.com/wpush/v2/abc"));
        assert!(allowed_push_endpoint("https://wns2-by3p.notify.windows.com/?token=abc"));
        assert!(!allowed_push_endpoint("http://web.push.apple.com/abc"));
        assert!(!allowed_push_endpoint("https://web.push.apple.com:8443/abc"));
        assert!(!allowed_push_endpoint("https://user@web.push.apple.com/abc"));
        assert!(!allowed_push_endpoint("https://web.push.apple.com/abc#frag"));
        assert!(!allowed_push_endpoint("https://evilpush.apple.com.example.com/abc"));
        assert!(!allowed_push_endpoint("https://notpush.apple.com/abc"));
        assert!(!allowed_push_endpoint("https://fcm.googleapis.com.evil.test/abc"));
        assert!(!allowed_push_endpoint("https://sub.fcm.googleapis.com/abc"));
        assert!(!allowed_push_endpoint("https://127.0.0.1/abc"));
        assert!(!allowed_push_endpoint("https://web.push.apple.com/a b"));
        assert!(!allowed_push_endpoint(""));
        assert!(!allowed_push_endpoint(&format!("https://push.apple.com/{}", "a".repeat(2048))));
    }

    #[test]
    fn curl_config_quotes_each_header_without_leaking_it_to_arguments() {
        let headers = vec![
            ("Authorization".to_string(), "vapid t=a.b.c, k=key".to_string()),
            ("TTL".to_string(), "21600".to_string()),
        ];
        let config = curl_push_config("https://web.push.apple.com/x", &headers);
        assert_eq!(
            config,
            "url = \"https://web.push.apple.com/x\"\nheader = \"Authorization: vapid t=a.b.c, k=key\"\nheader = \"TTL: 21600\"\n"
        );
        assert_eq!(config_quote("a\"b\\c"), "\"a\\\"b\\\\c\"");
    }

    #[test]
    fn only_the_push_header_set_is_forwarded() {
        let mut headers = HashMap::new();
        headers.insert("Authorization".to_string(), "vapid t=x, k=y".to_string());
        headers.insert("TTL".to_string(), "10".to_string());
        assert_eq!(push_headers(headers).unwrap().len(), 2);
        let mut extra = HashMap::new();
        extra.insert("X-Evil".to_string(), "1".to_string());
        assert!(push_headers(extra).is_err());
        let mut injected = HashMap::new();
        injected.insert("TTL".to_string(), "1\r\nX-Evil: 1".to_string());
        assert!(push_headers(injected).is_err());
    }
}
