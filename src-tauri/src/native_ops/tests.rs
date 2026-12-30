use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use super::dropped::*;
use super::export::*;
use super::git::*;
use super::link_preview::*;
use super::onboarding::*;
use super::pr::*;
use super::usage::*;
use super::workspace::*;
use super::*;

    fn drop_of(paths: &[&Path]) -> tauri::WebviewEvent {
        tauri::WebviewEvent::DragDrop(tauri::DragDropEvent::Drop {
            paths: paths.iter().map(|path| path.to_path_buf()).collect(),
            position: tauri::PhysicalPosition::new(0.0, 0.0),
        })
    }

    async fn read(dropped: &DroppedPaths, path: &Path) -> Result<Value, String> {
        native_read_dropped_file_impl(dropped, path.to_string_lossy().into_owned(), false).await
    }

    fn drop_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("themis-dropped-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn reads_only_the_files_the_main_webview_received_and_each_once() {
        let dir = drop_dir("once");
        let png = dir.join("shot.png");
        fs::write(&png, [137, 80, 78, 71]).unwrap();
        let note = dir.join("note.txt");
        fs::write(&note, b"hello").unwrap();
        let dropped = DroppedPaths::default();
        assert_eq!(read(&dropped, &note).await.unwrap_err(), "not-dropped");
        dropped.record("main", &drop_of(&[&png, &note]));
        let value = read(&dropped, &png).await.unwrap();
        assert_eq!(value["name"], "shot.png");
        assert_eq!(value["mimeType"], "image/png");
        assert_eq!(value["data"], "iVBORw==");
        assert_eq!(read(&dropped, &png).await.unwrap_err(), "not-dropped");
        let text = read(&dropped, &note).await.unwrap();
        assert_eq!(text["mimeType"], "text/plain");
        assert_eq!(text["data"], "aGVsbG8=");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_picked_image_attached_as_a_file_gets_the_file_limit() {
        let dir = drop_dir("picked");
        let png = dir.join("big.png");
        fs::write(&png, vec![1u8; 11 * 1024 * 1024]).unwrap();
        let dropped = DroppedPaths::default();
        dropped.grant(&[png.clone()]);
        assert_eq!(read(&dropped, &png).await.unwrap_err(), "too-large");
        dropped.grant(&[png.clone()]);
        let path = png.to_string_lossy().into_owned();
        assert!(native_read_dropped_file_impl(&dropped, path.clone(), true).await.is_ok());
        assert_eq!(native_read_dropped_file_impl(&dropped, path, true).await.unwrap_err(), "not-dropped");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn other_webviews_and_hovering_grant_nothing_and_a_new_drop_replaces_the_last() {
        let dir = drop_dir("replace");
        let first = dir.join("first.txt");
        fs::write(&first, b"a").unwrap();
        let second = dir.join("second.txt");
        fs::write(&second, b"b").unwrap();
        let dropped = DroppedPaths::default();
        dropped.record("browser-1", &drop_of(&[&first]));
        dropped.record(
            "main",
            &tauri::WebviewEvent::DragDrop(tauri::DragDropEvent::Enter {
                paths: vec![first.clone()],
                position: tauri::PhysicalPosition::new(0.0, 0.0),
            }),
        );
        assert_eq!(read(&dropped, &first).await.unwrap_err(), "not-dropped");
        dropped.record("main", &drop_of(&[&first]));
        dropped.record("main", &drop_of(&[&second]));
        assert_eq!(read(&dropped, &first).await.unwrap_err(), "not-dropped");
        assert!(read(&dropped, &second).await.is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dropped_folders_links_empty_and_oversized_files_say_why() {
        use std::os::unix::fs::symlink;
        let dir = drop_dir("refused");
        let target = dir.join("real.png");
        fs::write(&target, [137, 80, 78, 71]).unwrap();
        let link = dir.join("link.png");
        symlink(&target, &link).unwrap();
        let folder = dir.join("folder");
        fs::create_dir_all(&folder).unwrap();
        let empty = dir.join("empty.txt");
        fs::write(&empty, b"").unwrap();
        let sized = |name: &str, bytes: u64| {
            let path = dir.join(name);
            fs::File::create(&path).unwrap().set_len(bytes).unwrap();
            path
        };
        let big_image = sized("big.png", 10 * 1024 * 1024 + 1);
        let big_file = sized("big.bin", 25 * 1024 * 1024 + 1);
        let full_file = sized("full.bin", 25 * 1024 * 1024);
        let missing = dir.join("missing.txt");
        let relative = PathBuf::from("relative.png");
        let dropped = DroppedPaths::default();
        dropped.record(
            "main",
            &drop_of(&[&link, &folder, &empty, &big_image, &big_file, &full_file, &missing, &relative]),
        );
        for (path, reason) in [
            (&link, "symlink"),
            (&folder, "folder"),
            (&empty, "empty"),
            (&big_image, "too-large"),
            (&big_file, "too-large"),
            (&missing, "unreadable"),
            (&relative, "unreadable"),
        ] {
            assert_eq!(read(&dropped, path).await.unwrap_err(), reason, "{}", path.display());
        }
        assert_eq!(read(&dropped, &full_file).await.unwrap()["mimeType"], "application/octet-stream");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn saved_csv_names_lose_separators_and_control_characters() {
        assert_eq!(csv_file_name("themis-usage-model.csv"), "themis-usage-model.csv");
        assert_eq!(csv_file_name("../../etc/pass\nwd"), "-..-etc-passwd.csv");
        assert_eq!(csv_file_name("a\\b:c.CSV"), "a-b-c.csv");
        assert_eq!(csv_file_name("  .hidden\u{7f} "), "hidden.csv");
        assert_eq!(csv_file_name("\n"), "usage.csv");
        assert_eq!(csv_file_name(&"x".repeat(500)).len(), 124);
    }

    #[test]
    fn saved_csv_content_is_capped() {
        assert!(csv_within_limit(&"a".repeat(CSV_SAVE_MAX_BYTES)).is_ok());
        assert!(csv_within_limit(&"a".repeat(CSV_SAVE_MAX_BYTES + 1)).is_err());
    }

    #[test]
    fn git_skips_the_developer_tool_stub() {
        let found = find_executable("git").unwrap();
        assert!(crate::is_executable_file(&found));
        let real = std::process::Command::new("/usr/bin/xcrun").args(["--find", "git"]).output();
        if found.starts_with("/usr/bin") {
            assert!(!real.is_ok_and(|output| output.status.success()));
        }
        assert_eq!(find_executable("git"), Some(found));
    }

    #[test]
    fn tells_whether_a_folder_is_home_or_holds_it() {
        let dir = std::env::temp_dir().join(format!("themis-covers-home-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let users = dir.join("users");
        let home = users.join("me");
        let project = home.join("project");
        let sibling = users.join("other");
        fs::create_dir_all(&project).unwrap();
        fs::create_dir_all(&sibling).unwrap();
        let link = dir.join("link");
        std::os::unix::fs::symlink(&home, &link).unwrap();
        let asked = |path: &std::path::Path| covers_home(path, Some(home.as_path()));
        assert_eq!(asked(&home), Some(true));
        assert_eq!(asked(&users), Some(true));
        assert_eq!(asked(&dir), Some(true));
        assert_eq!(asked(std::path::Path::new("/")), Some(true));
        assert_eq!(asked(&link), Some(true));
        assert_eq!(asked(&project), Some(false));
        assert_eq!(asked(&sibling), Some(false));
        assert_eq!(covers_home(&project, Some(link.as_path())), Some(false));
        assert_eq!(covers_home(&home, Some(link.as_path())), Some(true));
        assert_eq!(covers_home(&home, None), None);
        assert_eq!(covers_home(&home, Some(std::path::Path::new(""))), None);
        assert_eq!(covers_home(&home, Some(dir.join("missing").as_path())), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_status_header_with_ahead_and_behind() {
        let parsed = parse_status_header("main...origin/main [ahead 2, behind 1]");
        assert_eq!(parsed.0, "main");
        assert_eq!(parsed.1.as_deref(), Some("origin/main"));
        assert_eq!(parsed.2, 2);
        assert_eq!(parsed.3, 1);
    }

    #[test]
    fn parses_status_without_upstream() {
        let parsed = parse_status_header("feature/test");
        assert_eq!(parsed.0, "feature/test");
        assert_eq!(parsed.1, None);
        assert_eq!(parsed.2, 0);
        assert_eq!(parsed.3, 0);
    }

    #[test]
    fn parses_status_snapshot_branch_and_files() {
        let snapshot = status_snapshot(
            "/tmp/repo",
            "## main...origin/main [behind 3]\0 M src/a.ts\0?? new.txt\0",
        );
        assert_eq!(snapshot["branch"], "main");
        assert_eq!(snapshot["upstream"], "origin/main");
        assert_eq!(snapshot["behind"], 3);
        let files = snapshot["files"].as_array().unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(files[0]["path"], "src/a.ts");
        assert_eq!(files[0]["workingTree"], "M");
    }

    #[test]
    fn parses_changed_files_from_diff() {
        let files = changed_files_from_diff(
            "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -0,0 +1 @@\n+x\n",
        );
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["path"], "a.txt");
    }

    #[test]
    fn rejects_unsafe_git_paths() {
        assert!(safe_git_path("src/a.ts"));
        assert!(!safe_git_path("../secret"));
        assert!(!safe_git_path("/abs"));
    }

    #[test]
    fn parses_session_text_messages_and_title() {
        let text = concat!(
            "{\"type\":\"title\",\"title\":\"Fix login\"}\n",
            "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"hello\"}]}}\n",
            "{\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"content\":\"world\"}}\n",
            "{\"type\":\"custom\",\"customType\":\"ignored\"}\n"
        );
        let parsed = parse_session_file_text(text);
        assert_eq!(parsed["title"], "Fix login");
        assert_eq!(parsed["items"].as_array().unwrap().len(), 2);
        assert_eq!(parsed["items"][0]["itemId"], "history-0");
        assert_eq!(parsed["items"][1]["text"], "world");
    }

    #[test]
    fn link_urls_accept_public_hosts_and_normalize_them() {
        let url = parse_link_url("HTTPS://Example.COM:8443/a/../b?q=1#frag").unwrap();
        assert!(url.https);
        assert_eq!(url.host, "example.com");
        assert_eq!(url.port, 8443);
        assert_eq!(url.to_url(), "https://example.com:8443/b?q=1");
        assert_eq!(parse_link_url("http://example.com").unwrap().to_url(), "http://example.com/");
        assert_eq!(parse_link_url("https://example.com:443/x").unwrap().to_url(), "https://example.com/x");
        assert_eq!(parse_link_url("https://example.com/a b").unwrap_err(), "Invalid URL");
        assert!(parse_link_url("https://8.8.8.8/").unwrap().literal.is_some());
    }

    #[test]
    fn link_urls_do_not_block_hosts_that_merely_start_with_ipv6_prefixes() {
        for host in ["fcc.gov", "fda.gov", "fdic.gov", "fe80.example.com", "fd.example.org", "fc.com"] {
            let url = format!("https://{host}/");
            assert!(parse_link_url(&url).is_ok(), "{host} should be allowed");
        }
    }

    #[test]
    fn link_urls_reject_private_and_unusual_hosts() {
        for blocked in [
            "http://localhost/",
            "http://app.localhost/",
            "http://printer.local/",
            "http://db.internal/",
            "http://router.home.arpa/",
            "http://site.test/",
            "http://site.invalid/",
            "http://site.example/",
            "http://intranet/",
            "http://[::1]/",
            "http://[2001:db8::1]/",
            "https://user:pass@example.com/",
            "https://user@example.com/",
            "https://example.com\\@127.0.0.1/",
            "ftp://example.com/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https:example.com",
            "example.com",
            "",
            "https://",
            "https://exa mple.com/",
            "https://example.com:99999/",
            "https://example.com:80a/",
            "https://exa%6dple.com/",
        ] {
            assert!(parse_link_url(blocked).is_err(), "{blocked} should be rejected");
        }
    }

    #[test]
    fn link_urls_resolve_numeric_ipv4_spellings_before_judging_them() {
        for spelled in [
            "http://127.0.0.1/",
            "http://0x7f.0.0.1/",
            "http://0x7f000001/",
            "http://2130706433/",
            "http://0177.0.0.1/",
            "http://127.1/",
            "http://127.0.1/",
            "http://0/",
            "http://169.254.169.254/latest/meta-data/",
            "http://0xa9.0xfe.0xa9.0xfe/",
            "http://10.0.0.1./",
            "http://192.168.1.1/",
        ] {
            let url = parse_link_url(spelled).unwrap_or_else(|error| panic!("{spelled}: {error}"));
            let address = url.literal.unwrap_or_else(|| panic!("{spelled} should be numeric"));
            assert!(private_address(&IpAddr::V4(address)), "{spelled} -> {address}");
        }
        assert_eq!(parse_link_url("http://0x7f.0.0.1/").unwrap().host, "127.0.0.1");
        assert_eq!(parse_link_url("http://2130706433/").unwrap().host, "127.0.0.1");
        assert_eq!(parse_link_url("http://134744072/").unwrap().host, "8.8.8.8");
        assert_eq!(parse_link_url("http://256.1.1.1/").unwrap_err(), "Invalid URL");
        assert_eq!(parse_link_url("http://1.2.3.4.5/").unwrap_err(), "Invalid URL");
        assert_eq!(parse_link_url("http://example.0x/").unwrap_err(), "Invalid URL");
        assert_eq!(parse_link_url("http://999999999999/").unwrap_err(), "Invalid URL");
    }

    #[test]
    fn private_address_covers_reserved_ranges() {
        for address in [
            "0.0.0.0", "10.1.2.3", "100.64.0.1", "100.127.255.255", "127.0.0.1", "169.254.169.254",
            "172.16.0.1", "172.31.255.255", "192.0.0.1", "192.0.2.5", "192.88.99.1", "192.168.0.1",
            "198.18.0.1", "198.19.255.255", "198.51.100.1", "203.0.113.9", "224.0.0.1", "240.0.0.1",
            "255.255.255.255", "::", "::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::7f00:1",
            "64:ff9b::7f00:1", "64:ff9b:1::1", "100::1", "2001:20::1", "2001:db8::1", "2002::1",
            "fc00::1", "fd12:3456::1", "fe80::1", "febf::1", "ff02::1",
        ] {
            let ip: IpAddr = address.parse().unwrap();
            assert!(private_address(&ip), "{address} should be private");
        }
        for address in [
            "8.8.8.8", "1.1.1.1", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1",
            "198.17.0.1", "198.20.0.1", "223.255.255.255", "::ffff:8.8.8.8", "2606:4700:4700::1111",
            "64:ff9b::808:808", "fec0::1",
        ] {
            let ip: IpAddr = address.parse().unwrap();
            assert!(!private_address(&ip), "{address} should be public");
        }
    }

    #[test]
    fn punycode_encodes_international_hostnames() {
        assert_eq!(punycode_encode("bücher").as_deref(), Some("bcher-kva"));
        assert_eq!(punycode_encode("münchen").as_deref(), Some("mnchen-3ya"));
        assert_eq!(punycode_encode("☃").as_deref(), Some("n3h"));
        assert_eq!(punycode_encode("日本語").as_deref(), Some("wgv71a119e"));
        assert_eq!(
            parse_link_url("https://Bücher.example.de/x").unwrap().host,
            "xn--bcher-kva.example.de"
        );
        assert_eq!(parse_link_url("https://日本語.jp/").unwrap().host, "xn--wgv71a119e.jp");
    }

    #[test]
    fn redirects_resolve_against_the_current_address() {
        let base = parse_link_url("https://example.com/docs/guide/index.html?x=1").unwrap();
        let go = |location: &str| resolve_link_redirect(&base, location).map(|url| url.to_url());
        assert_eq!(go("https://other.com/a"), Ok("https://other.com/a".into()));
        assert_eq!(go("//cdn.example.net/a"), Ok("https://cdn.example.net/a".into()));
        assert_eq!(go("/root"), Ok("https://example.com/root".into()));
        assert_eq!(go("next.html"), Ok("https://example.com/docs/guide/next.html".into()));
        assert_eq!(go("../up"), Ok("https://example.com/docs/up".into()));
        assert_eq!(go("?q=2"), Ok("https://example.com/docs/guide/index.html?q=2".into()));
        assert_eq!(go("#top"), Ok("https://example.com/docs/guide/index.html?x=1".into()));
        for blocked in [
            "http://127.0.0.1/admin",
            "http://localhost/",
            "ftp://example.com/",
            "javascript:alert(1)",
            "http://user:pw@example.com/",
            "http://[::1]/",
            "",
        ] {
            let result = go(blocked);
            match blocked {
                "http://127.0.0.1/admin" => assert!(result.is_ok(), "numeric hosts are judged after DNS: {result:?}"),
                _ => assert_eq!(result, Err("Invalid redirect".into()), "{blocked}"),
            }
        }
    }

    #[test]
    fn link_responses_parse_headers_and_skip_interim_blocks() {
        let raw = b"HTTP/1.1 100 Continue\r\n\r\nHTTP/2 200 \r\nContent-Type: text/html; charset=utf-8\r\nLocation: /x\r\n\r\n<html>";
        let response = parse_link_response(raw).unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(response.header("content-type"), Some("text/html; charset=utf-8"));
        assert_eq!(response.header("location"), Some("/x"));
        assert_eq!(response.body, b"<html>");
        assert!(parse_link_response(b"HTTP/1.1 200 OK\r\nno terminator").is_err());
        assert!(parse_link_response(b"garbage\r\n\r\n").is_err());
    }

    #[test]
    fn only_html_content_types_are_previewed() {
        for accepted in ["text/html", "TEXT/HTML; charset=utf-8", "text/html ;charset=x", "application/xhtml+xml", "application/xhtml+xml; charset=utf-8"] {
            assert!(html_content_type(accepted), "{accepted}");
        }
        for rejected in ["application/json", "image/png", "text/htmlx", "text/plain", "application/octet-stream", "text/html5"] {
            assert!(!html_content_type(rejected), "{rejected}");
        }
    }

    fn page(body: &str) -> LinkResponse {
        LinkResponse {
            status: 200,
            headers: vec![("content-type".into(), "text/html; charset=utf-8".into())],
            body: body.as_bytes().to_vec(),
        }
    }

    fn redirect(status: u16, location: &str) -> LinkResponse {
        LinkResponse {
            status,
            headers: vec![("location".into(), location.into())],
            body: Vec::new(),
        }
    }

    fn public_ip() -> Result<Vec<IpAddr>, String> {
        Ok(vec![IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34))])
    }

    fn resolve_like_dns(target: &LinkUrl) -> Result<Vec<IpAddr>, String> {
        match target.literal {
            Some(address) => Ok(vec![IpAddr::V4(address)]),
            None => public_ip(),
        }
    }

    async fn follow_with(
        start: &str,
        resolver: impl Fn(&LinkUrl) -> Result<Vec<IpAddr>, String>,
        pages: impl Fn(&LinkUrl) -> Result<LinkResponse, String>,
    ) -> Result<(LinkUrl, String), String> {
        follow_link(
            parse_link_url(start).unwrap(),
            |target| {
                let result = resolver(&target);
                async move { result }
            },
            |target, _addresses| {
                let result = pages(&target);
                async move { result }
            },
        )
        .await
    }

    #[tokio::test]
    async fn follow_link_returns_the_final_page() {
        let (url, html) = follow_with(
            "https://short.example.com/x",
            |_| public_ip(),
            |target| match target.hostname() {
                "short.example.com" => Ok(redirect(301, "https://www.example.com/real")),
                _ => Ok(page("<title>Real</title>")),
            },
        )
        .await
        .unwrap();
        assert_eq!(url.to_url(), "https://www.example.com/real");
        assert_eq!(html, "<title>Real</title>");
    }

    #[tokio::test]
    async fn follow_link_rechecks_every_redirect_target() {
        let loopback = follow_with(
            "https://example.com/",
            resolve_like_dns,
            |target| match target.hostname() {
                "example.com" => Ok(redirect(302, "http://127.0.0.1:8080/admin")),
                other => panic!("must not fetch {other}"),
            },
        )
        .await;
        assert_eq!(loopback.unwrap_err(), "URL resolves to a private address");

        let metadata = follow_with(
            "https://example.com/",
            resolve_like_dns,
            |target| match target.hostname() {
                "example.com" => Ok(redirect(307, "http://0xa9fea9fe/latest/meta-data/")),
                other => panic!("must not fetch {other}"),
            },
        )
        .await;
        assert_eq!(metadata.unwrap_err(), "URL resolves to a private address");

        let rebinding = follow_with(
            "https://example.com/",
            |target| match target.hostname() {
                "example.com" => public_ip(),
                _ => Ok(vec![IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5))]),
            },
            |target| match target.hostname() {
                "example.com" => Ok(redirect(302, "https://internal-looking.example.org/")),
                other => panic!("must not fetch {other}"),
            },
        )
        .await;
        assert_eq!(rebinding.unwrap_err(), "URL resolves to a private address");

        let scheme = follow_with(
            "https://example.com/",
            |_| public_ip(),
            |_| Ok(redirect(302, "file:///etc/passwd")),
        )
        .await;
        assert_eq!(scheme.unwrap_err(), "Invalid redirect");
    }

    #[tokio::test]
    async fn follow_link_rejects_a_host_with_any_private_record() {
        let mixed = follow_with(
            "https://example.com/",
            |_| Ok(vec![IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), IpAddr::V6(Ipv6Addr::LOCALHOST)]),
            |_| panic!("must not fetch"),
        )
        .await;
        assert_eq!(mixed.unwrap_err(), "URL resolves to a private address");
        let none = follow_with("https://example.com/", |_| Ok(Vec::new()), |_| panic!("must not fetch")).await;
        assert_eq!(none.unwrap_err(), "URL resolves to a private address");
        let failed = follow_with(
            "https://example.com/",
            |_| Err("Could not resolve example.com".into()),
            |_| panic!("must not fetch"),
        )
        .await;
        assert_eq!(failed.unwrap_err(), "Could not resolve example.com");
    }

    #[tokio::test]
    async fn follow_link_limits_redirects_and_checks_the_response() {
        let looping = follow_with(
            "https://example.com/a",
            |_| public_ip(),
            |_| Ok(redirect(302, "/a")),
        )
        .await;
        assert_eq!(looping.unwrap_err(), "Too many redirects");

        let json = follow_with(
            "https://example.com/",
            |_| public_ip(),
            |_| {
                Ok(LinkResponse {
                    status: 200,
                    headers: vec![("content-type".into(), "application/json".into())],
                    body: b"{}".to_vec(),
                })
            },
        )
        .await;
        assert_eq!(json.unwrap_err(), "URL did not return HTML");

        let missing = follow_with(
            "https://example.com/",
            |_| public_ip(),
            |_| Ok(LinkResponse { status: 404, headers: Vec::new(), body: Vec::new() }),
        )
        .await;
        assert_eq!(missing.unwrap_err(), "HTTP 404");

        let large = follow_with(
            "https://example.com/",
            |_| public_ip(),
            |_| Ok(page(&"x".repeat(LINK_MAX_BODY + 1))),
        )
        .await;
        assert_eq!(large.unwrap_err(), "Response too large");

        let untyped = follow_with(
            "https://example.com/",
            |_| public_ip(),
            |_| Ok(LinkResponse { status: 200, headers: Vec::new(), body: b"<title>x</title>".to_vec() }),
        )
        .await;
        assert!(untyped.is_ok());

        let redirect_without_location = follow_with(
            "https://example.com/",
            |_| public_ip(),
            |_| Ok(LinkResponse { status: 302, headers: Vec::new(), body: Vec::new() }),
        )
        .await;
        assert_eq!(redirect_without_location.unwrap_err(), "HTTP 302");
    }

    fn serve_once(
        listener: std::net::TcpListener,
        response: Vec<u8>,
    ) -> std::thread::JoinHandle<String> {
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut buffer = [0u8; 1024];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let count = stream.read(&mut buffer).unwrap();
                if count == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..count]);
            }
            let _ = stream.write_all(&response);
            let _ = stream.flush();
            String::from_utf8_lossy(&request).into_owned()
        })
    }

    fn http_response(status: &str, headers: &[&str], body: &[u8]) -> Vec<u8> {
        let mut response = format!("HTTP/1.1 {status}\r\n").into_bytes();
        for header in headers {
            response.extend_from_slice(header.as_bytes());
            response.extend_from_slice(b"\r\n");
        }
        response.extend_from_slice(format!("Content-Length: {}\r\nConnection: close\r\n\r\n", body.len()).as_bytes());
        response.extend_from_slice(body);
        response
    }

    #[tokio::test]
    async fn curl_fetch_pins_the_validated_address_and_returns_headers_and_body() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = serve_once(
            listener,
            http_response("200 OK", &["Content-Type: text/html; charset=utf-8"], b"<title>Pinned</title>"),
        );
        let target = parse_link_url(&format!("http://pinned.example.com:{port}/page?x=1")).unwrap();
        let response = fetch_link_once(target, vec![IpAddr::V4(Ipv4Addr::LOCALHOST)]).await.unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(response.header("content-type"), Some("text/html; charset=utf-8"));
        assert_eq!(response.body, b"<title>Pinned</title>");
        let request = server.join().unwrap();
        assert!(request.starts_with("GET /page?x=1 HTTP/1.1"), "{request}");
        assert!(request.to_ascii_lowercase().contains(&format!("host: pinned.example.com:{port}")), "{request}");
        assert!(request.contains("User-Agent: Themis/1.0"), "{request}");
    }

    #[tokio::test]
    async fn curl_fetch_does_not_expand_brackets_in_the_url_into_several_requests() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = serve_once(listener, http_response("200 OK", &["Content-Type: text/html"], b"once"));
        let target = parse_link_url(&format!("http://pinned.example.com:{port}/a[1-2]?b={{x}}")).unwrap();
        let response = fetch_link_once(target, vec![IpAddr::V4(Ipv4Addr::LOCALHOST)]).await.unwrap();
        assert_eq!(response.body, b"once");
        let request = server.join().unwrap();
        assert!(request.starts_with("GET /a[1-2]?b=%7Bx%7D HTTP/1.1"), "{request}");
    }

    #[tokio::test]
    async fn curl_fetch_pins_ipv6_addresses_in_brackets() {
        let Ok(listener) = std::net::TcpListener::bind("[::1]:0") else {
            return;
        };
        let port = listener.local_addr().unwrap().port();
        let server = serve_once(listener, http_response("200 OK", &["Content-Type: text/html"], b"v6"));
        let target = parse_link_url(&format!("http://pinned6.example.com:{port}/")).unwrap();
        let response = fetch_link_once(target, vec![IpAddr::V6(Ipv6Addr::LOCALHOST)]).await.unwrap();
        assert_eq!(response.body, b"v6");
        server.join().unwrap();
    }

    #[tokio::test]
    async fn curl_fetch_hands_redirects_back_instead_of_following_them() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = serve_once(
            listener,
            http_response("302 Found", &["Location: http://127.0.0.1:1/admin"], b""),
        );
        let target = parse_link_url(&format!("http://pinned.example.com:{port}/")).unwrap();
        let response = fetch_link_once(target, vec![IpAddr::V4(Ipv4Addr::LOCALHOST)]).await.unwrap();
        assert_eq!(response.status, 302);
        assert_eq!(response.header("location"), Some("http://127.0.0.1:1/admin"));
        server.join().unwrap();
    }

    #[tokio::test]
    async fn curl_fetch_refuses_bodies_over_the_limit() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let body = vec![b'a'; LINK_MAX_BODY + 4096];
        let server = serve_once(listener, http_response("200 OK", &["Content-Type: text/html"], &body));
        let target = parse_link_url(&format!("http://pinned.example.com:{port}/")).unwrap();
        let result = fetch_link_once(target, vec![IpAddr::V4(Ipv4Addr::LOCALHOST)]).await;
        assert_eq!(result.err().as_deref(), Some("Response too large"));
        let _ = server.join();
    }

    #[test]
    fn html_entities_decode_exactly_once() {
        assert_eq!(decode_html_entities("&amp;lt;b&amp;gt;"), "&lt;b&gt;");
        assert_eq!(decode_html_entities("a &amp; b &quot;c&quot; &apos;d&apos; &lt;e&gt;"), "a & b \"c\" 'd' <e>");
        assert_eq!(decode_html_entities("&#39;x&#x27; &#X41; &#65;"), "'x' A A");
        assert_eq!(decode_html_entities("&#xD800; &#1114112;"), "\u{FFFD} \u{FFFD}");
        assert_eq!(decode_html_entities("fish &chips; & more &amp"), "fish &chips; & more &amp");
        assert_eq!(decode_html_entities("한글 &amp; 日本"), "한글 & 日本");
    }

    #[test]
    fn parses_link_preview_metadata() {
        let html = concat!(
            "<html><head><meta property=\"og:title\" content=\"Hello &amp; World\">",
            "<meta name=\"description\" content=\"A test page\">",
            "<meta property=\"og:image\" content=\"https://example.com/a.png\">",
            "</head></html>"
        );
        let preview = parse_link_preview_html("https://example.com/page", "example.com", html);
        assert_eq!(preview["title"], "Hello & World");
        assert_eq!(preview["description"], "A test page");
        assert_eq!(preview["siteName"], "example.com");
        assert_eq!(preview["image"], "https://example.com/a.png");
    }

    #[test]
    fn link_preview_falls_back_like_the_electron_parser() {
        let html = "<title>\n  Plain\n  title </title><meta property=\"og:description\" content=\"\"><meta name=\"twitter:description\" content=\"Second\">";
        let preview = parse_link_preview_html("https://example.com:8443/", "example.com", html);
        assert_eq!(preview["title"], "Plain title");
        assert_eq!(preview["description"], "Second");
        assert_eq!(preview["siteName"], "example.com");
        assert!(preview.get("image").is_none());
        let bare = parse_link_preview_html("https://example.com/", "example.com", "<html></html>");
        assert_eq!(bare["title"], "example.com");
        assert_eq!(bare["description"], "");
    }

    #[test]
    fn redacts_every_github_token_flavor_and_jwts() {
        for token in ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"] {
            let text = format!("bad {token}abcdefghij0123 end");
            assert_eq!(redact_detail(&text), "bad [redacted] end", "{token}");
        }
        assert_eq!(redact_detail("ghp_short"), "ghp_short");
        assert_eq!(
            redact_detail("token github_pat_11ABCDEFG0abcdefghijklmnop_xyz failed"),
            "token [redacted] failed"
        );
        let jwt = format!("{}.{}.{}", "a".repeat(30), "b".repeat(20), "c".repeat(25));
        assert_eq!(redact_detail(&format!("auth {jwt} rejected")), "auth [redacted] rejected");
        assert_eq!(redact_detail("one.two.three"), "one.two.three");
        assert_eq!(redact_detail("  several\n\tlines   here "), "several lines here");
        let long = redact_detail(&"y".repeat(500));
        assert_eq!(long.chars().count(), DETAIL_LIMIT);
        assert!(long.ends_with('…'));
    }

    #[test]
    fn github_failures_are_classified_like_the_shared_core() {
        let state = |message: &str| classify_github_failure(message)["state"].as_str().unwrap().to_string();
        assert_eq!(state("gh: command not found (ENOENT)"), "no-cli");
        assert_eq!(state("spawn gh ENOENT"), "no-cli");
        assert_eq!(state("failed to start gh: No such file or directory (os error 2)"), "no-cli");
        assert_eq!(state("'gh' is not recognized as an internal or external command"), "no-cli");
        assert_eq!(state("HTTP 404: Not Found (https://api.github.com/repos/acme/missing)"), "error");
        assert_eq!(state("GraphQL: Could not resolve to a Repository with the name 'acme/x'. not found"), "error");
        assert_eq!(state("no such file or directory: body.md"), "error");
        assert_eq!(state("To get started with GitHub CLI, please run: gh auth login"), "unauthenticated");
        assert_eq!(state("HTTP 401: Bad credentials"), "unauthenticated");
        assert_eq!(state("dial tcp: lookup api.github.com: no such host"), "unreachable");
        assert_eq!(state("HTTP 502 Bad Gateway"), "unreachable");
        assert_eq!(state("something odd"), "error");
        assert_eq!(
            classify_github_failure("gh: command not found (ENOENT)")["detail"],
            "GitHub CLI(gh)를 찾을 수 없습니다."
        );
    }

    #[test]
    fn push_follows_an_upstream_whose_branch_name_contains_slashes() {
        assert!(pushes_to_upstream("themis/abc", Some("origin/themis/abc")));
        assert!(pushes_to_upstream("main", Some("origin/main")));
        assert!(!pushes_to_upstream("themis/abc", Some("origin/other")));
        assert!(!pushes_to_upstream("themis/abc", Some("origin/abc")));
        assert!(!pushes_to_upstream("themis/abc", None));
        assert!(!pushes_to_upstream("", Some("origin/")));
    }

    #[test]
    fn pull_request_targets_must_match_the_confirmed_one() {
        let target = json!({"repo": "a/b", "base": "main", "branch": "x", "head": "x", "fork": false});
        assert!(same_pull_request_target(&target, &target.clone()));
        assert!(same_pull_request_target(&json!({"repo": "a/b", "base": "main", "branch": "x", "head": "x"}), &target));
        assert!(!same_pull_request_target(&json!({"repo": "a/c", "base": "main", "branch": "x", "head": "x", "fork": false}), &target));
        assert!(!same_pull_request_target(&json!({"repo": "a/b", "base": "main", "branch": "x", "head": "u:x", "fork": true}), &target));
    }

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(label: &str) -> Self {
            let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let dir = std::env::temp_dir().join(format!("themis-w4-{label}-{}-{nanos}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            Scratch(fs::canonicalize(dir).unwrap())
        }

        fn path(&self) -> &Path {
            &self.0
        }

        fn text(&self, relative: &str) -> String {
            self.0.join(relative).to_string_lossy().into_owned()
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn git_ok(directory: &Path, args: &[&str]) -> String {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(directory)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .expect("git is required for these tests");
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    fn init_repo(scratch: &Scratch, name: &str) -> PathBuf {
        let repo = scratch.path().join(name);
        fs::create_dir_all(&repo).unwrap();
        git_ok(&repo, &["init", "-q", "-b", "main"]);
        for (key, value) in [
            ("user.email", "w4@example.com"),
            ("user.name", "W4"),
            ("commit.gpgsign", "false"),
        ] {
            git_ok(&repo, &["config", key, value]);
        }
        git_ok(&repo, &["config", "core.hooksPath", &repo.join(".githooks").to_string_lossy()]);
        fs::write(repo.join("README.md"), "hello\n").unwrap();
        git_ok(&repo, &["add", "README.md"]);
        git_ok(&repo, &["commit", "-q", "-m", "init"]);
        repo
    }

    fn add_themis_worktree(repo: &Path, suffix: &str, branch: &str) -> PathBuf {
        let name = repo.file_name().unwrap().to_string_lossy().into_owned();
        let home = repo.parent().unwrap().join(format!("{name}.gajae-worktrees"));
        fs::create_dir_all(&home).unwrap();
        let path = home.join(suffix);
        git_ok(repo, &["worktree", "add", "-q", "-b", branch, &path.to_string_lossy()]);
        fs::canonicalize(path).unwrap()
    }

    #[tokio::test]
    async fn managed_worktree_guard_accepts_only_themis_worktrees() {
        let scratch = Scratch::new("guard");
        let repo = init_repo(&scratch, "repo");
        let managed = add_themis_worktree(&repo, "s1", "themis/s1");
        let (root, source) = managed_worktree(&managed.to_string_lossy(), MANAGED_WORKTREE_REQUIRED)
            .await
            .unwrap();
        assert_eq!(root, managed);
        assert_eq!(source, repo);

        let denied = |result: Result<(PathBuf, PathBuf), String>| result.unwrap_err();
        assert_eq!(
            denied(managed_worktree(&repo.to_string_lossy(), MANAGED_WORKTREE_REQUIRED).await),
            MANAGED_WORKTREE_REQUIRED
        );
        fs::create_dir_all(managed.join("src")).unwrap();
        assert_eq!(
            denied(managed_worktree(&managed.join("src").to_string_lossy(), MANAGED_WORKTREE_REQUIRED).await),
            "Managed worktree path verification failed"
        );
        let elsewhere = scratch.path().join("elsewhere");
        git_ok(&repo, &["worktree", "add", "-q", "-b", "other", &elsewhere.to_string_lossy()]);
        assert_eq!(
            denied(managed_worktree(&elsewhere.to_string_lossy(), MANAGED_WORKTREE_REQUIRED).await),
            MANAGED_WORKTREE_REQUIRED
        );
        let plain = scratch.path().join("plain");
        fs::create_dir_all(&plain).unwrap();
        assert_eq!(
            denied(managed_worktree(&plain.to_string_lossy(), MANAGED_WORKTREE_REQUIRED).await),
            MANAGED_WORKTREE_REQUIRED
        );
        assert_eq!(
            denied(managed_worktree("relative/path", MANAGED_WORKTREE_REQUIRED).await),
            MANAGED_WORKTREE_REQUIRED
        );
        assert_eq!(
            denied(managed_worktree(&scratch.text("missing"), MANAGED_PULL_REQUEST_REQUIRED).await),
            MANAGED_PULL_REQUEST_REQUIRED
        );
    }

    #[tokio::test]
    async fn git_mutations_are_refused_outside_a_managed_worktree() {
        let scratch = Scratch::new("mutate-guard");
        let repo = init_repo(&scratch, "repo");
        fs::write(repo.join("a.txt"), "a\n").unwrap();
        let repo_text = repo.to_string_lossy().into_owned();
        assert_eq!(
            native_git_stage_impl(repo_text.clone(), vec!["a.txt".into()]).await.unwrap_err(),
            MANAGED_WORKTREE_REQUIRED
        );
        assert_eq!(
            native_git_unstage_impl(repo_text.clone(), vec!["a.txt".into()]).await.unwrap_err(),
            MANAGED_WORKTREE_REQUIRED
        );
        assert_eq!(
            native_git_commit_impl(repo_text.clone(), "msg".into()).await.unwrap_err(),
            MANAGED_WORKTREE_REQUIRED
        );
        assert_eq!(native_git_push_impl(repo_text.clone()).await.unwrap_err(), MANAGED_WORKTREE_REQUIRED);
        assert_eq!(native_pr_find_impl(repo_text.clone()).await.unwrap_err(), MANAGED_PULL_REQUEST_REQUIRED);
        assert_eq!(
            native_pr_create_impl(repo_text, "title".into(), "body".into(), None).await.unwrap_err(),
            MANAGED_PULL_REQUEST_REQUIRED
        );
        assert!(git_ok(&repo, &["status", "--porcelain"]).contains("?? a.txt"));
    }

    #[tokio::test]
    async fn stages_unstages_and_commits_inside_a_managed_worktree_despite_a_slow_hook() {
        let scratch = Scratch::new("mutate");
        let repo = init_repo(&scratch, "repo");
        let managed = add_themis_worktree(&repo, "s1", "themis/s1");
        let managed_text = managed.to_string_lossy().into_owned();
        let hooks = repo.join(".githooks");
        fs::create_dir_all(&hooks).unwrap();
        let hook = hooks.join("pre-commit");
        fs::write(&hook, "#!/bin/sh\nsleep 1\necho hook-ran >> \"$(git rev-parse --show-toplevel)/hook.log\"\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        }
        fs::write(managed.join("a.txt"), "a\n").unwrap();
        fs::write(managed.join("b.txt"), "b\n").unwrap();
        let staged = native_git_stage_impl(managed_text.clone(), vec!["a.txt".into()]).await.unwrap();
        let entry = |status: &Value, path: &str| {
            status["files"]
                .as_array()
                .unwrap()
                .iter()
                .find(|file| file["path"] == path)
                .cloned()
        };
        assert_eq!(entry(&staged, "a.txt").unwrap()["index"], "A");
        assert_eq!(entry(&staged, "b.txt").unwrap()["index"], "?");
        let unstaged = native_git_unstage_impl(managed_text.clone(), vec!["a.txt".into()]).await.unwrap();
        assert_eq!(entry(&unstaged, "a.txt").unwrap()["index"], "?");
        assert!(native_git_stage_impl(managed_text.clone(), vec!["../escape".into()]).await.is_err());
        native_git_stage_impl(managed_text.clone(), vec!["a.txt".into()]).await.unwrap();
        let committed = native_git_commit_impl(managed_text.clone(), "add a".into()).await.unwrap();
        assert!(entry(&committed, "a.txt").is_none());
        assert!(entry(&committed, "b.txt").is_some());
        assert_eq!(fs::read_to_string(managed.join("hook.log")).unwrap().trim(), "hook-ran");
        assert_eq!(git_ok(&managed, &["log", "-1", "--format=%s"]).trim(), "add a");
    }

    #[tokio::test]
    async fn limited_commands_time_out_and_unlimited_ones_do_not() {
        let slow = run_command_limited("sh", &["-c", "sleep 5"], None, Some(Duration::from_millis(100))).await;
        assert_eq!(slow.unwrap_err(), "sh timed out");
        let patient = run_command_limited("sh", &["-c", "sleep 0.4; echo done"], None, None).await.unwrap();
        assert_eq!(patient.0.trim(), "done");
        assert_eq!(patient.2, 0);
    }

    #[tokio::test]
    async fn workspace_file_listing_is_not_cut_at_four_mebibytes() {
        let scratch = Scratch::new("listing");
        let repo = init_repo(&scratch, "repo");
        let hash = {
            let mut child = std::process::Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(["hash-object", "-w", "--stdin"])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            use std::io::Write;
            child.stdin.take().unwrap().write_all(b"x").unwrap();
            String::from_utf8(child.wait_with_output().unwrap().stdout).unwrap().trim().to_string()
        };
        let mut index = String::new();
        let total = 70_000usize;
        for number in 0..total {
            index.push_str(&format!(
                "100644 {hash}\tgenerated/{}/file-{number:06}.txt\n",
                "d".repeat(60)
            ));
        }
        {
            use std::io::Write;
            let mut child = std::process::Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(["update-index", "--add", "--index-info"])
                .stdin(Stdio::piped())
                .spawn()
                .unwrap();
            child.stdin.take().unwrap().write_all(index.as_bytes()).unwrap();
            assert!(child.wait().unwrap().success());
        }
        let (files, truncated) = git_workspace_files(&repo.to_string_lossy(), 100_000).await.unwrap();
        assert!(!truncated);
        assert_eq!(files.len(), total + 1);
        assert!(files.iter().map(|name| name.len() + 1).sum::<usize>() > DIFF_MAX_BYTES);
        assert!(files.contains(&"README.md".to_string()));
        assert!(files.iter().any(|name| name.ends_with("file-069999.txt")));
        let (limited, was_cut) = git_workspace_files(&repo.to_string_lossy(), 10).await.unwrap();
        assert!(was_cut);
        assert_eq!(limited.len(), 10);
        assert!(git_workspace_files(&scratch.text("missing"), 10).await.is_none());
    }

    #[test]
    fn the_workspace_listing_cache_expires_after_ten_seconds() {
        let started = std::time::Instant::now();
        let key = ("/work".to_string(), 100usize);
        let mut cache = WorkspaceListCache::default();
        assert!(cache.get(&key, started).is_none());
        cache.put(key.clone(), started, json!({"files": ["a"]}));
        assert_eq!(cache.get(&key, started + Duration::from_secs(9)).unwrap()["files"][0], "a");
        assert!(cache.get(&key, started + Duration::from_secs(10)).is_none());
        assert!(cache.get(&("/work".to_string(), 5), started).is_none());
        assert!(cache.get(&("/other".to_string(), 100), started).is_none());
        cache.put(("/other".to_string(), 100), started + Duration::from_secs(11), json!({}));
        assert_eq!(cache.entries.len(), 1);
    }

    #[tokio::test]
    async fn workspace_listings_are_served_from_the_cache_within_the_window() {
        let scratch = Scratch::new("list-cache");
        let repo = init_repo(&scratch, "repo");
        let repo_text = repo.to_string_lossy().into_owned();
        let first = native_workspace_files_impl(repo_text.clone(), Some(1234)).await.unwrap();
        assert!(first["files"].as_array().unwrap().iter().any(|file| file == "README.md"));
        fs::write(repo.join("later.txt"), "x").unwrap();
        let second = native_workspace_files_impl(repo_text.clone(), Some(1234)).await.unwrap();
        assert_eq!(first, second);
        let other_limit = native_workspace_files_impl(repo_text, Some(1235)).await.unwrap();
        assert!(other_limit["files"].as_array().unwrap().iter().any(|file| file == "later.txt"));
    }

    #[tokio::test]
    async fn text_previews_tolerate_invalid_utf8_and_refuse_huge_files_like_electron() {
        let scratch = Scratch::new("preview");
        let workspace = scratch.path().join("ws");
        fs::create_dir_all(&workspace).unwrap();
        fs::write(workspace.join("legacy.txt"), [b'h', b'i', 0xff, b'!']).unwrap();
        fs::File::create(workspace.join("huge.json")).unwrap().set_len(PREVIEW_TEXT_LIMIT as u64 + 1).unwrap();
        fs::write(workspace.join("data.bin"), [1u8, 2]).unwrap();
        let workspace_text = workspace.to_string_lossy().into_owned();
        let legacy = native_preview_file_impl(workspace_text.clone(), "legacy.txt".into()).await.unwrap();
        assert_eq!(legacy["kind"], "text");
        assert_eq!(legacy["content"], "hi\u{FFFD}!");
        assert_eq!(
            native_preview_file_impl(workspace_text.clone(), "huge.json".into()).await.unwrap_err(),
            "Text preview exceeds 2 MiB"
        );
        assert_eq!(native_preview_file_impl(workspace_text, "data.bin".into()).await.unwrap()["kind"], "unsupported");
    }

    #[test]
    fn stored_attachments_keep_readable_names_within_the_file_system_limit() {
        assert_eq!(safe_attachment_name("첨부 메모.md"), "첨부 메모.md");
        assert_eq!(safe_attachment_name("../a/b\"c:d\n.md"), "b_c_d_.md");
        assert_eq!(safe_attachment_name("a\u{202e}gpj.exe"), "a_gpj.exe");
        assert_eq!(safe_attachment_name(".."), "attachment");
        assert_eq!(safe_attachment_name("  "), "attachment");
        assert_eq!(stored_attachment_file_name("첨부 메모.md", "md"), "첨부 메모.md");
        assert_eq!(stored_attachment_file_name("A.MD", "md"), "A.MD");
        assert_eq!(stored_attachment_file_name("메모", "md"), "메모.md");
        assert_eq!(stored_attachment_file_name("메모", ""), "메모");
        let long = stored_attachment_file_name(&format!("{}.md", "가".repeat(200)), "md");
        assert!(long.len() <= 180);
        assert!(long.starts_with("가가") && long.ends_with(".md"));
    }

    #[test]
    fn attachment_mime_follows_the_electron_table() {
        assert_eq!(attachment_mime(Path::new("a.scss")), "text/x-scss");
        assert_eq!(attachment_mime(Path::new("a.TS")), "text/typescript");
        assert_eq!(attachment_mime(Path::new("a.md")), "text/markdown");
        assert_eq!(attachment_mime(Path::new("a.conf")), "text/plain");
        assert_eq!(attachment_mime(Path::new("a.bin")), "application/octet-stream");
        assert_eq!(attachment_mime(Path::new("noextension")), "application/octet-stream");
    }

    #[tokio::test]
    async fn workspace_file_info_reports_the_real_size_and_type() {
        let scratch = Scratch::new("info");
        let workspace = scratch.path().join("ws");
        fs::create_dir_all(workspace.join("src")).unwrap();
        fs::write(workspace.join("src/app.ts"), "export const a = 1;\n").unwrap();
        let outside = scratch.path().join("secret.txt");
        fs::write(&outside, "secret").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, workspace.join("link.txt")).unwrap();
        let big = workspace.join("big.bin");
        fs::File::create(&big).unwrap().set_len(ATTACHMENT_MAX_BYTES + 1).unwrap();
        let workspace_text = workspace.to_string_lossy().into_owned();
        let info = native_workspace_file_info_impl(workspace_text.clone(), "src/app.ts".into()).await.unwrap();
        assert_eq!(info["size"], 20);
        assert_eq!(info["mimeType"], "text/typescript");
        assert_eq!(info["name"], "app.ts");
        assert!(info["path"].as_str().unwrap().ends_with("src/app.ts"));
        assert!(native_workspace_file_info_impl(workspace_text.clone(), "../secret.txt".into()).await.is_err());
        #[cfg(unix)]
        assert!(native_workspace_file_info_impl(workspace_text.clone(), "link.txt".into()).await.is_err());
        assert!(native_workspace_file_info_impl(workspace_text.clone(), "src".into()).await.is_err());
        assert!(native_workspace_file_info_impl(workspace_text.clone(), "missing.txt".into()).await.is_err());
        assert!(native_workspace_file_info_impl(workspace_text.clone(), "/etc/passwd".into()).await.is_err());
        assert_eq!(
            native_workspace_file_info_impl(workspace_text, "big.bin".into()).await.unwrap_err(),
            "big.bin exceeds the 25 MiB limit"
        );
    }

    #[tokio::test]
    async fn pasted_images_go_to_a_private_temporary_file() {
        let saved = native_save_pasted_image_impl("image/png".into(), STANDARD.encode([137u8, 80, 78, 71])).await.unwrap();
        let path = PathBuf::from(&saved);
        assert!(path.starts_with(std::env::temp_dir().join("themis-paste")));
        assert_eq!(path.extension().and_then(|value| value.to_str()), Some("png"));
        assert_eq!(fs::read(&path).unwrap(), vec![137u8, 80, 78, 71]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o077, 0);
        }
        let jpeg = native_save_pasted_image_impl("image/jpeg".into(), STANDARD.encode([1u8])).await.unwrap();
        assert!(jpeg.ends_with(".jpg"));
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(&jpeg);
        assert_eq!(
            native_save_pasted_image_impl("image/svg+xml".into(), STANDARD.encode([1u8])).await.unwrap_err(),
            "Pasted image type is not supported"
        );
        assert_eq!(
            native_save_pasted_image_impl("image/png".into(), "not base64!".into()).await.unwrap_err(),
            "Pasted image data is invalid"
        );
        assert_eq!(
            native_save_pasted_image_impl("image/png".into(), String::new()).await.unwrap_err(),
            "Pasted image is empty"
        );
    }

    #[tokio::test]
    async fn gjc_state_is_excluded_once_for_every_worktree() {
        let scratch = Scratch::new("exclude");
        let repo = init_repo(&scratch, "repo");
        let managed = add_themis_worktree(&repo, "s1", "themis/s1");
        let exclude = repo.join(".git/info/exclude");
        let before = fs::read_to_string(&exclude).unwrap_or_default();
        assert!(!gjc_state_ignored(&before));
        assert!(native_exclude_gjc_state_impl(managed.to_string_lossy().into_owned()).await.unwrap());
        assert!(native_exclude_gjc_state_impl(repo.to_string_lossy().into_owned()).await.unwrap());
        let after = fs::read_to_string(&exclude).unwrap();
        assert_eq!(after.lines().filter(|line| *line == ".gjc/").count(), 1);
        fs::create_dir_all(managed.join(".gjc")).unwrap();
        fs::write(managed.join(".gjc/state.json"), "{}").unwrap();
        assert!(!git_ok(&managed, &["status", "--porcelain", "-uall"]).contains(".gjc"));
        assert!(native_exclude_gjc_state_impl("relative".into()).await.is_err());
    }

    #[test]
    fn gjc_state_ignore_detection_accepts_the_usual_spellings() {
        for line in [".gjc", ".gjc/", "/.gjc", "/.gjc/", "  .gjc/  "] {
            assert!(gjc_state_ignored(&format!("# c\n{line}\n")), "{line}");
        }
        assert!(!gjc_state_ignored("# .gjc/\nnode_modules\n.gjc-other/\n"));
    }

    #[tokio::test]
    async fn gjc_state_exclusion_keeps_an_exclude_file_without_a_trailing_newline() {
        let scratch = Scratch::new("exclude-nl");
        let repo = init_repo(&scratch, "repo");
        let exclude = repo.join(".git/info/exclude");
        fs::create_dir_all(exclude.parent().unwrap()).unwrap();
        fs::write(&exclude, "target").unwrap();
        assert!(exclude_gjc_state(&repo.to_string_lossy()).await.unwrap());
        assert_eq!(fs::read_to_string(&exclude).unwrap(), "target\n.gjc/\n");
        let plain = scratch.path().join("plain");
        fs::create_dir_all(&plain).unwrap();
        assert!(!exclude_gjc_state(&plain.to_string_lossy()).await.unwrap());
    }

    #[test]
    fn copy_paths_are_normalized_like_the_project_settings() {
        assert_eq!(normalize_copy_path(" ./config//local.json ").as_deref(), Some("config/local.json"));
        assert_eq!(normalize_copy_path(".env").as_deref(), Some(".env"));
        for bad in ["", "   ", "/etc/passwd", "~/x", "dir/", "../x", "a/../b", ".git/config", "a/.GIT/x", "a\\b", "a\u{7}b", "."] {
            assert_eq!(normalize_copy_path(bad), None, "{bad:?}");
        }
        assert_eq!(normalize_copy_path(&"a".repeat(COPY_PATH_LIMIT + 1)), None);
    }

    fn reasons(report: &Value) -> Vec<(String, String)> {
        report["skipped"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| {
                (
                    entry["path"].as_str().unwrap().to_string(),
                    entry["reason"].as_str().unwrap().to_string(),
                )
            })
            .collect()
    }

    #[tokio::test]
    async fn project_files_are_copied_with_every_safety_check() {
        let scratch = Scratch::new("copy");
        let repo = init_repo(&scratch, "repo");
        let managed = add_themis_worktree(&repo, "s1", "themis/s1");
        fs::write(repo.join(".env"), "SECRET=1\n").unwrap();
        fs::create_dir_all(repo.join("config/nested")).unwrap();
        fs::write(repo.join("config/nested/local.json"), "{}").unwrap();
        fs::write(repo.join("exists.txt"), "source").unwrap();
        fs::write(managed.join("exists.txt"), "kept").unwrap();
        fs::write(repo.join("big.bin"), "x").unwrap();
        fs::File::create(repo.join("big.bin")).unwrap().set_len(COPY_FILE_MAX_BYTES + 1).unwrap();
        fs::create_dir_all(repo.join("dir")).unwrap();
        let outside = scratch.path().join("outside.txt");
        fs::write(&outside, "outside").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, repo.join("link.txt")).unwrap();
            std::os::unix::fs::symlink(&outside, repo.join("config/escape")).unwrap();
        }
        let requested: Vec<String> = [
            ".env",
            "config/nested/local.json",
            "README.md",
            "exists.txt",
            "missing.txt",
            "big.bin",
            "dir",
            "link.txt",
            "../outside.txt",
            "/abs",
            ".env",
            "config/./nested/local.json",
        ]
        .iter()
        .map(|entry| entry.to_string())
        .collect();
        let report = copy_project_files(&repo, &managed, &requested).await;
        let copied: Vec<&str> = report["copied"].as_array().unwrap().iter().map(|entry| entry.as_str().unwrap()).collect();
        assert_eq!(copied, vec![".env", "config/nested/local.json"]);
        let skipped = reasons(&report);
        for expected in [
            ("README.md", "tracked"),
            ("exists.txt", "exists"),
            ("missing.txt", "missing"),
            ("big.bin", "too-large"),
            ("dir", "not-a-file"),
            ("../outside.txt", "invalid"),
            ("/abs", "invalid"),
        ] {
            assert!(skipped.contains(&(expected.0.to_string(), expected.1.to_string())), "{expected:?} in {skipped:?}");
        }
        #[cfg(unix)]
        assert!(skipped.contains(&("link.txt".to_string(), "symlink".to_string())));
        assert_eq!(fs::read_to_string(managed.join(".env")).unwrap(), "SECRET=1\n");
        assert_eq!(fs::read_to_string(managed.join("config/nested/local.json")).unwrap(), "{}");
        assert_eq!(fs::read_to_string(managed.join("exists.txt")).unwrap(), "kept");
        assert!(!managed.join("big.bin").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn project_files_never_follow_a_symlinked_directory_out_of_the_worktree() {
        let scratch = Scratch::new("copy-escape");
        let repo = init_repo(&scratch, "repo");
        let managed = add_themis_worktree(&repo, "s1", "themis/s1");
        fs::write(repo.join(".env"), "x").unwrap();
        let outside = scratch.path().join("outside-dir");
        fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, managed.join("nested")).unwrap();
        fs::create_dir_all(repo.join("nested")).unwrap();
        fs::write(repo.join("nested/.env"), "y").unwrap();
        let report = copy_project_files(&repo, &managed, &["nested/.env".to_string()]).await;
        assert_eq!(reasons(&report), vec![("nested/.env".to_string(), "outside".to_string())]);
        assert!(!outside.join(".env").exists());
        fs::remove_file(managed.join("nested")).unwrap();
        std::os::unix::fs::symlink(&outside, managed.join("deep")).unwrap();
        fs::create_dir_all(repo.join("deep/sub")).unwrap();
        fs::write(repo.join("deep/sub/.env"), "z").unwrap();
        let second = copy_project_files(&repo, &managed, &["deep/sub/.env".to_string()]).await;
        assert_eq!(reasons(&second), vec![("deep/sub/.env".to_string(), "outside".to_string())]);
        assert!(!outside.join("sub").exists());
    }

    #[tokio::test]
    async fn setup_scripts_report_success_failure_timeout_and_a_bounded_tail() {
        let scratch = Scratch::new("setup");
        let dir = scratch.path().to_path_buf();
        let ok = run_setup_script("echo ready; echo $THEMIS_WORKTREE_BRANCH", &dir, &[("THEMIS_WORKTREE_BRANCH", "themis/s1")], Duration::from_secs(20), 1024).await;
        assert_eq!((ok.status, ok.exit_code), ("ok", Some(0)));
        assert_eq!(ok.output.trim(), "ready\nthemis/s1");

        let failed = run_setup_script("echo oops >&2; exit 3", &dir, &[], Duration::from_secs(20), 1024).await;
        assert_eq!((failed.status, failed.exit_code), ("failed", Some(3)));
        assert_eq!(failed.output.trim(), "oops");

        let tail = run_setup_script("i=0; while [ $i -lt 500 ]; do echo line-$i; i=$((i+1)); done", &dir, &[], Duration::from_secs(20), 64).await;
        assert_eq!(tail.status, "ok");
        assert!(tail.output.len() <= 64);
        assert!(tail.output.trim_end().ends_with("line-499"));

        let started = std::time::Instant::now();
        let slow = run_setup_script("echo started; sleep 30", &dir, &[], Duration::from_millis(300), 1024).await;
        assert_eq!(slow.status, "timeout");
        assert_eq!(slow.exit_code, None);
        assert!(slow.output.contains("started"));
        assert!(started.elapsed() < Duration::from_secs(10));

        let missing = run_setup_script("true", &dir.join("not-a-directory"), &[], Duration::from_secs(5), 64).await;
        assert_eq!(missing.status, "error");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_timed_out_setup_script_takes_its_children_down_with_it() {
        let scratch = Scratch::new("setup-group");
        let dir = scratch.path().to_path_buf();
        let marker = dir.join("child-survived");
        let script = format!("(sleep 2; touch '{}') & sleep 30", marker.display());
        let run = run_setup_script(&script, &dir, &[], Duration::from_millis(300), 1024).await;
        assert_eq!(run.status, "timeout");
        tokio::time::sleep(Duration::from_millis(2600)).await;
        assert!(!marker.exists(), "the background child was not stopped");
    }

    #[tokio::test]
    async fn worktree_preparation_copies_files_and_runs_the_project_script() {
        let scratch = Scratch::new("prepare");
        let repo = init_repo(&scratch, "repo");
        let managed = add_themis_worktree(&repo, "s1", "themis/s1");
        fs::write(repo.join(".env"), "TOKEN=1\n").unwrap();
        let report = native_worktree_prepare_impl(
            repo.to_string_lossy().into_owned(),
            managed.to_string_lossy().into_owned(),
            "themis/s1".into(),
            vec![".env".into(), "missing.cfg".into()],
            "pwd > where.txt; echo $THEMIS_ROOT_PATH > root.txt; echo $THEMIS_WORKTREE_PATH > wt.txt; echo $THEMIS_WORKTREE_BRANCH > br.txt; echo $PEACOCK_ROOT_PATH $PEACOCK_WORKTREE_PATH $PEACOCK_WORKTREE_BRANCH > old.txt".into(),
        )
        .await
        .unwrap();
        assert_eq!(report["copy"]["copied"], json!([".env"]));
        assert_eq!(reasons(&report["copy"]), vec![("missing.cfg".to_string(), "missing".to_string())]);
        assert_eq!(report["setup"]["status"], "ok");
        assert_eq!(report["setup"]["exitCode"], 0);
        assert_eq!(fs::read_to_string(managed.join(".env")).unwrap(), "TOKEN=1\n");
        let at = |name: &str| fs::read_to_string(managed.join(name)).unwrap().trim().to_string();
        assert_eq!(fs::canonicalize(at("where.txt")).unwrap(), managed);
        assert_eq!(at("root.txt"), repo.to_string_lossy());
        assert_eq!(at("wt.txt"), managed.to_string_lossy());
        assert_eq!(at("br.txt"), "themis/s1");
        assert_eq!(at("old.txt"), format!("{} {} themis/s1", repo.display(), managed.display()));

        let nothing = native_worktree_prepare_impl(
            repo.to_string_lossy().into_owned(),
            managed.to_string_lossy().into_owned(),
            "themis/s1".into(),
            Vec::new(),
            "   ".into(),
        )
        .await
        .unwrap();
        assert_eq!(nothing, json!({}));
    }

    #[tokio::test]
    async fn worktree_preparation_only_runs_inside_the_source_repositorys_themis_worktrees() {
        let scratch = Scratch::new("prepare-guard");
        let repo = init_repo(&scratch, "repo");
        let other = init_repo(&scratch, "other");
        let managed = add_themis_worktree(&repo, "s1", "themis/s1");
        let prepare = |source: &Path, target: &Path, script: &str, files: Vec<String>| {
            native_worktree_prepare_impl(
                source.to_string_lossy().into_owned(),
                target.to_string_lossy().into_owned(),
                "b".into(),
                files,
                script.into(),
            )
        };
        assert!(prepare(&repo, &repo, "touch ran", vec![]).await.is_err());
        assert!(!repo.join("ran").exists());
        assert!(prepare(&other, &managed, "touch ran", vec![]).await.is_err());
        assert!(!managed.join("ran").exists());
        assert!(prepare(&repo, &managed, &"x".repeat(SETUP_SCRIPT_LIMIT + 1), vec![]).await.is_err());
        assert!(prepare(&repo, &managed, "true", vec!["a".into(); COPY_FILES_LIMIT + 1]).await.is_err());
        assert!(native_worktree_prepare_impl(
            repo.to_string_lossy().into_owned(),
            managed.to_string_lossy().into_owned(),
            String::new(),
            vec![],
            "true".into()
        )
        .await
        .is_err());
    }

    #[cfg(unix)]
    fn make_executable(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(not(unix))]
    fn make_executable(_path: &Path) {}

    #[test]
    fn executables_are_also_found_in_the_bun_and_local_bin_directories() {
        let scratch = Scratch::new("home");
        let name = format!("themis-w4-tool-{}", std::process::id());
        let home = scratch.path().to_path_buf();
        assert_eq!(find_executable_for(&name, Some(home.clone())), None);
        fs::create_dir_all(home.join(".bun/bin")).unwrap();
        let bun = home.join(".bun/bin").join(&name);
        fs::write(&bun, "#!/bin/sh\n").unwrap();
        assert_eq!(find_executable_for(&name, Some(home.clone())), None);
        make_executable(&bun);
        assert_eq!(find_executable_for(&name, Some(home.clone())), Some(bun));
        fs::create_dir_all(home.join(".local/bin")).unwrap();
        let local = home.join(".local/bin").join(&name);
        fs::write(&local, "#!/bin/sh\n").unwrap();
        make_executable(&local);
        assert_eq!(find_executable_for(&name, Some(home.clone())), Some(local));
        assert_eq!(find_executable_for(&name, None), None);
    }

    #[test]
    fn executables_are_also_found_in_nvm_and_volta_directories() {
        let scratch = Scratch::new("home-interpreters");
        let name = format!("themis-w4-nvm-tool-{}", std::process::id());
        let home = scratch.path().to_path_buf();
        fs::create_dir_all(home.join(".volta/bin")).unwrap();
        let volta = home.join(".volta/bin").join(&name);
        fs::write(&volta, "#!/bin/sh\n").unwrap();
        make_executable(&volta);
        assert_eq!(find_executable_for(&name, Some(home.clone())), Some(volta));
        fs::create_dir_all(home.join(".nvm/current/bin")).unwrap();
        let nvm = home.join(".nvm/current/bin").join(&name);
        fs::write(&nvm, "#!/bin/sh\n").unwrap();
        make_executable(&nvm);
        assert_eq!(
            find_executable_for(&name, Some(home.clone())),
            Some(nvm)
        );
    }

    #[test]
    fn interpreter_path_keeps_the_order_and_appends_missing_directories_once() {
        let joined = interpreter_path("/usr/bin:/bin:/opt/homebrew/bin");
        let parts: Vec<&str> = joined.split(':').collect();
        assert_eq!(&parts[..3], ["/usr/bin", "/bin", "/opt/homebrew/bin"]);
        assert_eq!(parts.iter().filter(|part| **part == "/opt/homebrew/bin").count(), 1);
        assert!(parts.contains(&"/usr/local/bin"));
    }

    #[test]
    fn usage_sql_only_allows_readonly_select_and_schema_queries() {
        assert_eq!(validate_usage_sql(" SELECT 1 ").unwrap(), "SELECT 1");
        assert!(validate_usage_sql("select 1;").is_ok());
        assert!(validate_usage_sql("PRAGMA table_info(messages)").is_ok());
        assert!(validate_usage_sql("SELECT 1; DROP TABLE messages").is_err());
        assert!(validate_usage_sql("SELECT 1\n.shell echo PWNED").is_err());
        assert!(validate_usage_sql(".shell echo PWNED").is_err());
        assert!(validate_usage_sql("PRAGMA writable_schema = ON").is_err());
        assert!(validate_usage_sql("DELETE FROM messages").is_err());
        assert!(validate_usage_sql("SELECT 1 -- comment").is_err());
        assert!(validate_usage_sql("").is_err());
    }

    #[test]
    fn only_git_commands_that_read_take_the_direct_path() {
        for args in [
            vec!["-C", "/repo", "status", "--porcelain"],
            vec!["-c", "core.quotePath=false", "-C", "/repo", "diff"],
            vec!["--no-optional-locks", "rev-parse", "HEAD"],
        ] {
            assert!(reads_repository(&args), "{args:?}");
        }
        for args in [vec!["-C", "/repo", "commit", "-m", "status"], vec!["-C", "/repo", "push"], vec!["add", "diff"], vec!["-C"], vec![]] {
            assert!(!reads_repository(&args), "{args:?}");
        }
    }

    #[test]
    fn only_a_new_worktree_is_checked_out_in_parallel() {
        let strings = |values: &[&str]| values.iter().map(|value| value.to_string()).collect::<Vec<_>>();
        assert!(adds_worktree(&strings(&["-C", "/repo", "worktree", "add", "-b", "x", "/w"])));
        assert!(!adds_worktree(&strings(&["worktree", "list"])));
        assert!(!adds_worktree(&strings(&["branch", "add"])));
    }

    #[tokio::test]
    async fn a_checkout_worker_count_the_user_chose_is_left_alone() {
        let scratch = std::env::temp_dir().join(format!("themis-checkout-{}", random_hex(8).unwrap()));
        fs::create_dir_all(&scratch).unwrap();
        git_ok(&scratch, &["init", "-q"]);
        let git = find_executable("git").unwrap();
        git_ok(&scratch, &["config", "checkout.workers", "1"]);
        assert!(checkout_workers_chosen(&git, Some(&scratch)).await);
        git_ok(&scratch, &["config", "--unset", "checkout.workers"]);
        let elsewhere = std::process::Command::new(&git)
            .args(["config", "--get", "checkout.workers"])
            .current_dir(&scratch)
            .status()
            .unwrap()
            .success();
        assert_eq!(checkout_workers_chosen(&git, Some(&scratch)).await, elsewhere);
        fs::remove_dir_all(&scratch).unwrap();
    }

    #[test]
    fn repo_run_rejects_dangerous_git_and_gh_arguments() {
        let strings = |values: &[&str]| values.iter().map(|value| value.to_string()).collect::<Vec<_>>();
        assert!(validate_repo_run_args("git", &strings(&["worktree", "list", "--porcelain"])).is_ok());
        assert!(validate_repo_run_args("git", &strings(&["-C", "/tmp/repo", "rev-parse", "--show-toplevel"])).is_ok());
        assert!(validate_repo_run_args("git", &strings(&["config", "core.sshCommand", "id"])).is_err());
        assert!(validate_repo_run_args("git", &strings(&["-c", "core.sshCommand=id", "fetch"])).is_err());
        assert!(validate_repo_run_args("git", &strings(&["fetch", "--upload-pack=evil"])).is_err());
        assert!(validate_repo_run_args("git", &strings(&["worktree", "repair"])).is_err());
        assert!(validate_repo_run_args("gh", &strings(&["pr", "view", "1", "--json", "title"])).is_ok());
        assert!(validate_repo_run_args("gh", &strings(&["api", "repos/a/b"])).is_ok());
        assert!(validate_repo_run_args("gh", &strings(&["api", "-X", "POST", "repos/a/b"])).is_err());
        assert!(validate_repo_run_args("gh", &strings(&["pr", "create", "--title", "x"])).is_err());
        assert!(validate_repo_run_args("sh", &strings(&["-c", "id"])).is_err());
    }

    #[test]
    fn stored_project_settings_are_looked_up_by_root() {
        let document = r#"{"projects":{"/repo":{"newSessionWorktree":true,"setupScript":" make ","copyFiles":[".env"]}}}"#;
        let entry = stored_project_settings(document, "/repo").unwrap();
        assert_eq!(entry["setupScript"], " make ");
        assert_eq!(entry["copyFiles"], json!([".env"]));
        assert!(stored_project_settings(document, "/other").is_none());
        let flat = r#"{"/repo":{"setupScript":"make","copyFiles":[]}}"#;
        assert_eq!(stored_project_settings(flat, "/repo").unwrap()["setupScript"], "make");
        assert_eq!(stored_setup_scripts(document), vec![" make ".to_string()]);
        assert!(stored_setup_scripts(r#"{"projects":{"/a":{"setupScript":"  "}}}"#).is_empty());
        assert!(stored_setup_scripts("broken").is_empty());
    }

    #[test]
    fn decode_utf8_chunk_preserves_split_multibyte_characters() {
        let text = "하";
        let bytes = text.as_bytes();
        let mut carry = Vec::new();
        assert_eq!(decode_utf8_chunk(&mut carry, &bytes[..1], false), "");
        assert_eq!(decode_utf8_chunk(&mut carry, &bytes[1..2], false), "");
        assert_eq!(decode_utf8_chunk(&mut carry, &bytes[2..], false), "하");
        assert!(carry.is_empty());
        assert_eq!(decode_utf8_chunk(&mut carry, &[0xFF, b'A'], false), "\u{FFFD}A");
        assert_eq!(decode_utf8_chunk(&mut carry, &bytes[..1], true), "\u{FFFD}");
    }

    #[test]
    fn single_flight_rejects_concurrent_runs_and_releases_on_drop() {
        static FLAG: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        let first = SingleFlight::acquire(&FLAG, "busy").unwrap();
        assert_eq!(SingleFlight::acquire(&FLAG, "busy").unwrap_err(), "busy");
        drop(first);
        assert!(SingleFlight::acquire(&FLAG, "busy").is_ok());
    }
