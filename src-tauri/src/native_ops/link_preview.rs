use serde_json::{json, Value};
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::process::Stdio;
use std::time::Duration;
use tauri::WebviewWindow;
use tokio::process::Command;

use super::ensure_main;
use super::pr::redact_detail;

pub(super) const LINK_MAX_URL: usize = 2048;
pub(super) const LINK_MAX_BODY: usize = 512 * 1024;
pub(super) const LINK_HEADER_ALLOWANCE: usize = 64 * 1024;
pub(super) const LINK_MAX_REDIRECTS: usize = 5;
pub(super) const LINK_HOP_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct LinkUrl {
    pub(super) https: bool,
    pub(super) host: String,
    pub(super) literal: Option<Ipv4Addr>,
    pub(super) port: u16,
    pub(super) path: String,
}

impl LinkUrl {
    pub(super) fn default_port(&self) -> bool {
        self.port == if self.https { 443 } else { 80 }
    }

    pub(super) fn scheme(&self) -> &'static str {
        if self.https {
            "https"
        } else {
            "http"
        }
    }

    pub(super) fn authority(&self) -> String {
        if self.default_port() {
            self.host.clone()
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }

    pub(super) fn to_url(&self) -> String {
        format!("{}://{}{}", self.scheme(), self.authority(), self.path)
    }

    pub(super) fn hostname(&self) -> &str {
        self.host.trim_end_matches('.')
    }
}

pub(super) struct LinkResponse {
    pub(super) status: u16,
    pub(super) headers: Vec<(String, String)>,
    pub(super) body: Vec<u8>,
}

impl LinkResponse {
    pub(super) fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }
}

pub(super) fn private_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    a == 0
        || a == 10
        || (a == 100 && (64..=127).contains(&b))
        || a == 127
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 192 && b == 88 && c == 99)
        || (a == 192 && b == 168)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224
}

pub(super) fn private_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return private_ipv4(mapped);
    }
    let s = ip.segments();
    if s[..6].iter().all(|segment| *segment == 0) {
        return true;
    }
    if s[0] == 0x64 && s[1] == 0xff9b {
        if s[2..6].iter().all(|segment| *segment == 0) {
            let embedded = Ipv4Addr::new((s[6] >> 8) as u8, (s[6] & 0xff) as u8, (s[7] >> 8) as u8, (s[7] & 0xff) as u8);
            return private_ipv4(embedded);
        }
        if s[2] == 1 {
            return true;
        }
    }
    (s[0] == 0x100 && s[1] == 0 && s[2] == 0 && s[3] == 0)
        || (s[0] == 0x2001 && (s[1] & 0xfff0) == 0x20)
        || (s[0] == 0x2001 && s[1] == 0xdb8)
        || s[0] == 0x2002
        || (s[0] & 0xfe00) == 0xfc00
        || (s[0] & 0xffc0) == 0xfe80
        || (s[0] & 0xff00) == 0xff00
}

pub(super) fn private_address(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(value) => private_ipv4(*value),
        IpAddr::V6(value) => private_ipv6(*value),
    }
}

pub(super) fn ipv4_number(part: &str) -> Option<u64> {
    if part.is_empty() {
        return None;
    }
    let (digits, radix) = if let Some(hex) = part.strip_prefix("0x").or_else(|| part.strip_prefix("0X")) {
        (hex, 16)
    } else if part.len() > 1 && part.starts_with('0') {
        (&part[1..], 8)
    } else {
        (part, 10)
    };
    if digits.is_empty() {
        return Some(0);
    }
    if !digits.chars().all(|ch| ch.is_digit(radix)) {
        return None;
    }
    u64::from_str_radix(digits, radix).ok()
}

pub(super) fn host_ends_in_number(host: &str) -> bool {
    let mut labels: Vec<&str> = host.split('.').collect();
    if labels.len() > 1 && labels.last() == Some(&"") {
        labels.pop();
    }
    let Some(last) = labels.last() else {
        return false;
    };
    if last.is_empty() {
        return false;
    }
    if last.chars().all(|ch| ch.is_ascii_digit()) {
        return true;
    }
    last.strip_prefix("0x")
        .or_else(|| last.strip_prefix("0X"))
        .is_some_and(|rest| rest.chars().all(|ch| ch.is_ascii_hexdigit()))
}

pub(super) fn parse_ipv4_host(host: &str) -> Option<Ipv4Addr> {
    let mut parts: Vec<&str> = host.split('.').collect();
    if parts.len() > 1 && parts.last() == Some(&"") {
        parts.pop();
    }
    if parts.is_empty() || parts.len() > 4 {
        return None;
    }
    let numbers: Vec<u64> = parts.iter().map(|part| ipv4_number(part)).collect::<Option<Vec<_>>>()?;
    let (last, head) = numbers.split_last()?;
    if head.iter().any(|value| *value > 255) {
        return None;
    }
    if *last >= 256u64.pow((5 - numbers.len()) as u32) {
        return None;
    }
    let mut address = *last;
    for (index, value) in head.iter().enumerate() {
        address += value * 256u64.pow((3 - index) as u32);
    }
    Some(Ipv4Addr::from(address as u32))
}

pub(super) fn punycode_digit(value: u32) -> char {
    if value < 26 {
        (b'a' + value as u8) as char
    } else {
        (b'0' + (value - 26) as u8) as char
    }
}

pub(super) fn punycode_adapt(delta: u32, points: u32, first: bool) -> u32 {
    const BASE: u32 = 36;
    const T_MIN: u32 = 1;
    const T_MAX: u32 = 26;
    const SKEW: u32 = 38;
    const DAMP: u32 = 700;
    let mut delta = if first { delta / DAMP } else { delta / 2 };
    delta += delta / points;
    let mut k = 0;
    while delta > ((BASE - T_MIN) * T_MAX) / 2 {
        delta /= BASE - T_MIN;
        k += BASE;
    }
    k + (BASE - T_MIN + 1) * delta / (delta + SKEW)
}

pub(super) fn punycode_encode(input: &str) -> Option<String> {
    const BASE: u32 = 36;
    const T_MIN: u32 = 1;
    const T_MAX: u32 = 26;
    let chars: Vec<u32> = input.chars().map(|ch| ch as u32).collect();
    let mut output: String = input.chars().filter(char::is_ascii).collect();
    let basic = output.len() as u32;
    let mut handled = basic;
    if basic > 0 {
        output.push('-');
    }
    let mut n: u32 = 128;
    let mut delta: u32 = 0;
    let mut bias: u32 = 72;
    while (handled as usize) < chars.len() {
        let next = chars.iter().copied().filter(|value| *value >= n).min()?;
        delta = delta.checked_add((next - n).checked_mul(handled + 1)?)?;
        n = next;
        for &value in &chars {
            if value < n {
                delta = delta.checked_add(1)?;
            }
            if value == n {
                let mut q = delta;
                let mut k = BASE;
                loop {
                    let threshold = if k <= bias {
                        T_MIN
                    } else if k >= bias + T_MAX {
                        T_MAX
                    } else {
                        k - bias
                    };
                    if q < threshold {
                        break;
                    }
                    output.push(punycode_digit(threshold + (q - threshold) % (BASE - threshold)));
                    q = (q - threshold) / (BASE - threshold);
                    k += BASE;
                }
                output.push(punycode_digit(q));
                bias = punycode_adapt(delta, handled + 1, handled == basic);
                delta = 0;
                handled += 1;
            }
        }
        delta = delta.checked_add(1)?;
        n += 1;
    }
    Some(output)
}

pub(super) fn link_host_ascii(host: &str) -> Option<String> {
    let mut labels = Vec::new();
    for label in host.split('.') {
        if label.is_ascii() {
            labels.push(label.to_ascii_lowercase());
        } else {
            labels.push(format!("xn--{}", punycode_encode(&label.to_lowercase())?));
        }
    }
    Some(labels.join("."))
}

pub(super) fn public_link_hostname(host: &str) -> bool {
    let trimmed = host.trim_end_matches('.');
    trimmed.contains('.')
        && trimmed != "localhost"
        && ![".localhost", ".local", ".internal", ".home.arpa", ".test", ".invalid", ".example"]
            .iter()
            .any(|suffix| trimmed.ends_with(suffix))
}

pub(super) fn encode_link_path(path: &str) -> String {
    let mut encoded = String::with_capacity(path.len());
    for byte in path.bytes() {
        match byte {
            b'"' => encoded.push_str("%22"),
            b'<' => encoded.push_str("%3C"),
            b'>' => encoded.push_str("%3E"),
            b'`' => encoded.push_str("%60"),
            b'{' => encoded.push_str("%7B"),
            b'}' => encoded.push_str("%7D"),
            0x80..=0xff => encoded.push_str(&format!("%{byte:02X}")),
            _ => encoded.push(byte as char),
        }
    }
    encoded
}

pub(super) fn remove_dot_segments(path: &str) -> String {
    let mut output: Vec<&str> = Vec::new();
    let segments: Vec<&str> = path.split('/').collect();
    let last = segments.len().saturating_sub(1);
    for (index, segment) in segments.iter().enumerate().skip(1) {
        match *segment {
            "." => {
                if index == last {
                    output.push("");
                }
            }
            ".." => {
                output.pop();
                if index == last {
                    output.push("");
                }
            }
            other => output.push(other),
        }
    }
    format!("/{}", output.join("/"))
}

pub(super) fn parse_link_url(input: &str) -> Result<LinkUrl, String> {
    if input.is_empty() || input.len() > LINK_MAX_URL {
        return Err("Invalid URL".into());
    }
    let text = input.trim_matches(|ch: char| ch <= ' ');
    if text.is_empty() || text.chars().any(|ch| ch.is_control() || ch.is_whitespace() || ch == '\\') {
        return Err("Invalid URL".into());
    }
    let Some(colon) = text.find(':') else {
        return Err("Invalid URL".into());
    };
    let scheme = text[..colon].to_ascii_lowercase();
    if scheme.is_empty()
        || !scheme.starts_with(|ch: char| ch.is_ascii_alphabetic())
        || !scheme.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '-' | '.'))
    {
        return Err("Invalid URL".into());
    }
    if scheme != "http" && scheme != "https" {
        return Err("URL is not public".into());
    }
    let Some(rest) = text[colon + 1..].strip_prefix("//") else {
        return Err("Invalid URL".into());
    };
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let remainder = &rest[authority_end..];
    let remainder = remainder.split('#').next().unwrap_or_default();
    if authority.contains('@') {
        return Err("URL is not public".into());
    }
    if authority.starts_with('[') {
        return Err("URL is not public".into());
    }
    let https = scheme == "https";
    let (host_part, port_part) = match authority.rsplit_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    if host_part.contains(':') || host_part.contains('%') || host_part.is_empty() {
        return Err("Invalid URL".into());
    }
    let port = match port_part {
        None | Some("") => {
            if https {
                443
            } else {
                80
            }
        }
        Some(value) => {
            if !value.chars().all(|ch| ch.is_ascii_digit()) {
                return Err("Invalid URL".into());
            }
            value.parse::<u16>().map_err(|_| "Invalid URL".to_string())?
        }
    };
    let host = link_host_ascii(host_part).ok_or_else(|| "Invalid URL".to_string())?;
    if host.len() > 253 || host.starts_with('.') || host.contains("..") {
        return Err("Invalid URL".into());
    }
    if !host.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.')) {
        return Err("Invalid URL".into());
    }
    if host.trim_end_matches('.').split('.').any(|label| label.len() > 63) {
        return Err("Invalid URL".into());
    }
    let (host, literal) = if host_ends_in_number(&host) {
        let address = parse_ipv4_host(&host).ok_or_else(|| "Invalid URL".to_string())?;
        (address.to_string(), Some(address))
    } else {
        (host, None)
    };
    if !public_link_hostname(&host) {
        return Err("URL is not public".into());
    }
    let (path_part, query_part) = match remainder.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (remainder, None),
    };
    let path_text = if path_part.is_empty() { "/" } else { path_part };
    let mut path = encode_link_path(&remove_dot_segments(path_text));
    if let Some(query) = query_part {
        path.push('?');
        path.push_str(&encode_link_path(query));
    }
    Ok(LinkUrl { https, host, literal, port, path })
}

pub(super) fn resolve_link_redirect(base: &LinkUrl, location: &str) -> Result<LinkUrl, String> {
    let location = location.trim();
    if location.is_empty() {
        return Err("Invalid redirect".into());
    }
    let scheme_end = location.find(|ch: char| !(ch.is_ascii_alphanumeric() || matches!(ch, '+' | '-' | '.')));
    let has_scheme = location.starts_with(|ch: char| ch.is_ascii_alphabetic())
        && scheme_end.is_some_and(|index| location[index..].starts_with(':'));
    let absolute = if has_scheme {
        location.to_string()
    } else if let Some(rest) = location.strip_prefix("//") {
        format!("{}://{}", base.scheme(), rest)
    } else if location.starts_with('/') {
        format!("{}://{}{}", base.scheme(), base.authority(), location)
    } else if location.starts_with('?') {
        let path = base.path.split('?').next().unwrap_or("/");
        format!("{}://{}{}{}", base.scheme(), base.authority(), path, location)
    } else if location.starts_with('#') {
        base.to_url()
    } else {
        let path = base.path.split('?').next().unwrap_or("/");
        let directory = &path[..path.rfind('/').map(|index| index + 1).unwrap_or(0)];
        format!("{}://{}{}{}", base.scheme(), base.authority(), directory, location)
    };
    parse_link_url(&absolute).map_err(|_| "Invalid redirect".to_string())
}

pub(super) fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|window| window == needle)
}

pub(super) fn parse_link_response(raw: &[u8]) -> Result<LinkResponse, String> {
    let mut offset = 0;
    loop {
        let end = find_subslice(&raw[offset..], b"\r\n\r\n")
            .map(|position| position + offset)
            .ok_or_else(|| "Invalid response".to_string())?;
        let head = String::from_utf8_lossy(&raw[offset..end]).into_owned();
        let mut lines = head.split("\r\n");
        let status = lines
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse::<u16>().ok())
            .ok_or_else(|| "Invalid response".to_string())?;
        let headers: Vec<(String, String)> = lines
            .filter_map(|line| {
                line.split_once(':')
                    .map(|(key, value)| (key.trim().to_ascii_lowercase(), value.trim().to_string()))
            })
            .collect();
        offset = end + 4;
        if (100..200).contains(&status) && status != 101 {
            continue;
        }
        return Ok(LinkResponse { status, headers, body: raw[offset..].to_vec() });
    }
}

pub(super) fn html_content_type(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    ["text/html", "application/xhtml+xml"].iter().any(|prefix| {
        lower
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.is_empty() || rest.trim_start().starts_with(';'))
    })
}

pub(super) async fn follow_link<R, RF, F, FF>(
    start: LinkUrl,
    resolve: R,
    fetch: F,
) -> Result<(LinkUrl, String), String>
where
    R: Fn(LinkUrl) -> RF,
    RF: Future<Output = Result<Vec<IpAddr>, String>>,
    F: Fn(LinkUrl, Vec<IpAddr>) -> FF,
    FF: Future<Output = Result<LinkResponse, String>>,
{
    let mut current = start;
    let mut redirects = 0usize;
    loop {
        let hop = async {
            let addresses = resolve(current.clone()).await?;
            if addresses.is_empty() || addresses.iter().any(private_address) {
                return Err("URL resolves to a private address".to_string());
            }
            fetch(current.clone(), addresses).await
        };
        let response = tokio::time::timeout(LINK_HOP_TIMEOUT, hop)
            .await
            .map_err(|_| "Link preview timed out".to_string())??;
        if (300..400).contains(&response.status) {
            if let Some(location) = response.header("location") {
                if redirects >= LINK_MAX_REDIRECTS {
                    return Err("Too many redirects".into());
                }
                current = resolve_link_redirect(&current, location)?;
                redirects += 1;
                continue;
            }
        }
        if !(200..300).contains(&response.status) {
            return Err(format!("HTTP {}", response.status));
        }
        if let Some(content_type) = response.header("content-type") {
            if !html_content_type(content_type) {
                return Err("URL did not return HTML".into());
            }
        }
        if response.body.len() > LINK_MAX_BODY {
            return Err("Response too large".into());
        }
        let html = String::from_utf8_lossy(&response.body).into_owned();
        return Ok((current, html));
    }
}

pub(super) async fn resolve_link_host(target: LinkUrl) -> Result<Vec<IpAddr>, String> {
    if let Some(address) = target.literal {
        return Ok(vec![IpAddr::V4(address)]);
    }
    let host = target.hostname().to_string();
    let resolved = tokio::net::lookup_host((host.as_str(), target.port))
        .await
        .map_err(|error| format!("Could not resolve {host}: {error}"))?;
    let mut addresses: Vec<IpAddr> = Vec::new();
    for socket in resolved {
        let address = socket.ip();
        if !addresses.contains(&address) {
            addresses.push(address);
        }
    }
    Ok(addresses)
}

pub(super) async fn fetch_link_once(target: LinkUrl, addresses: Vec<IpAddr>) -> Result<LinkResponse, String> {
    use tokio::io::AsyncReadExt;
    let mut command = Command::new("/usr/bin/curl");
    command.args([
        "-q",
        "-sS",
        "-g",
        "--noproxy",
        "*",
        "--proto",
        "=http,https",
        "--max-time",
        "8",
        "--max-filesize",
        "524288",
        "-A",
        "Peacock/1.0",
        "-D",
        "-",
        "-o",
        "-",
    ]);
    if target.literal.is_none() {
        let pinned: Vec<String> = addresses
            .iter()
            .map(|address| match address {
                IpAddr::V4(value) => value.to_string(),
                IpAddr::V6(value) => format!("[{value}]"),
            })
            .collect();
        command.arg("--resolve");
        command.arg(format!("{}:{}:{}", target.host, target.port, pinned.join(",")));
    }
    command.arg("--url").arg(target.to_url());
    command
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|error| format!("failed to start curl: {error}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "curl stdout unavailable".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "curl stderr unavailable".to_string())?;
    let stderr_reader = tokio::spawn(async move {
        let mut collected = Vec::new();
        let _ = stderr.take(16_000).read_to_end(&mut collected).await;
        collected
    });
    let cap = LINK_MAX_BODY + LINK_HEADER_ALLOWANCE;
    let mut raw = Vec::new();
    stdout
        .take(cap as u64 + 1)
        .read_to_end(&mut raw)
        .await
        .map_err(|error| format!("curl output: {error}"))?;
    if raw.len() > cap {
        let _ = child.kill().await;
        return Err("Response too large".into());
    }
    let status = child
        .wait()
        .await
        .map_err(|error| format!("curl failed: {error}"))?;
    let detail = String::from_utf8_lossy(&stderr_reader.await.unwrap_or_default()).into_owned();
    match status.code() {
        Some(0) => parse_link_response(&raw),
        Some(63) => Err("Response too large".into()),
        Some(28) => Err("Link preview timed out".into()),
        code => Err(if detail.trim().is_empty() {
            format!("link preview failed with exit {}", code.unwrap_or(-1))
        } else {
            redact_detail(&detail)
        }),
    }
}

pub(super) fn decode_code_point(value: Option<u32>) -> char {
    value.and_then(char::from_u32).unwrap_or('\u{FFFD}')
}

pub(super) fn decode_html_entities(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(amp) = rest.find('&') {
        output.push_str(&rest[..amp]);
        let tail = &rest[amp..];
        let semicolon = tail
            .char_indices()
            .take(12)
            .find(|(_, ch)| *ch == ';')
            .map(|(index, _)| index);
        let decoded = semicolon.and_then(|end| {
            let entity = &tail[1..end];
            let lower = entity.to_ascii_lowercase();
            let character = match lower.as_str() {
                "amp" => Some('&'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "lt" => Some('<'),
                "gt" => Some('>'),
                _ => {
                    if let Some(hex) = lower.strip_prefix("#x") {
                        (!hex.is_empty() && hex.chars().all(|ch| ch.is_ascii_hexdigit()))
                            .then(|| decode_code_point(u32::from_str_radix(hex, 16).ok()))
                    } else if let Some(decimal) = lower.strip_prefix('#') {
                        (!decimal.is_empty() && decimal.chars().all(|ch| ch.is_ascii_digit()))
                            .then(|| decode_code_point(decimal.parse::<u32>().ok()))
                    } else {
                        None
                    }
                }
            };
            character.map(|value| (value, end + 1))
        });
        match decoded {
            Some((character, consumed)) => {
                output.push(character);
                rest = &tail[consumed..];
            }
            None => {
                output.push('&');
                rest = &tail[1..];
            }
        }
    }
    output.push_str(rest);
    output
}

pub(super) fn html_text(raw: &str) -> String {
    decode_html_entities(&raw.split_whitespace().collect::<Vec<_>>().join(" "))
}

pub(super) fn html_attribute(tag: &str, name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let needle = format!("{name}=");
    let start = lower.find(&needle)?;
    let rest = &tag[start + needle.len()..];
    let quote = rest.chars().next()?;
    if quote == '"' || quote == '\'' {
        let end = rest[1..].find(quote)?;
        Some(rest[1..1 + end].to_string())
    } else {
        let end = rest.find(|ch: char| ch.is_whitespace() || ch == '>').unwrap_or(rest.len());
        Some(rest[..end].to_string())
    }
}

pub(super) fn html_meta(html: &str, key: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let mut search_from = 0usize;
    while let Some(offset) = lower[search_from..].find("<meta") {
        let start = search_from + offset;
        let end = lower[start..].find('>').map(|value| start + value + 1).unwrap_or(html.len());
        let tag = &html[start..end];
        let matches = html_attribute(tag, "property")
            .or_else(|| html_attribute(tag, "name"))
            .is_some_and(|value| value.eq_ignore_ascii_case(key));
        if matches {
            if let Some(content) = html_attribute(tag, "content") {
                return Some(html_text(&content));
            }
        }
        search_from = end;
        if search_from >= html.len() {
            break;
        }
    }
    None
}

pub(super) fn first_meta(html: &str, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| html_meta(html, key).filter(|value| !value.is_empty()))
}

pub(super) fn parse_link_preview_html(url: &str, hostname: &str, html: &str) -> Value {
    let lower = html.to_ascii_lowercase();
    let title_tag = lower.find("<title").and_then(|start| {
        let content_start = lower[start..].find('>').map(|value| start + value + 1)?;
        let end = lower[content_start..].find("</title").map(|value| content_start + value)?;
        Some(html_text(&html[content_start..end]))
    });
    let title = first_meta(html, &["og:title", "twitter:title"])
        .or(title_tag.filter(|value| !value.is_empty()))
        .unwrap_or_else(|| hostname.to_string());
    let description = first_meta(html, &["og:description", "twitter:description", "description"])
        .unwrap_or_default();
    let site_name = first_meta(html, &["og:site_name"]).unwrap_or_else(|| hostname.to_string());
    let mut value = json!({
        "url": url,
        "title": title,
        "description": description,
        "siteName": site_name,
    });
    if let Some(image) = first_meta(html, &["og:image", "twitter:image"]) {
        value["image"] = Value::String(image);
    }
    value
}


#[tauri::command]
pub async fn native_link_preview(
    window: WebviewWindow,
    url: String,
) -> Result<Value, String> {
    ensure_main(&window)?;
    let start = parse_link_url(&url)?;
    let (resolved, html) = follow_link(start, resolve_link_host, fetch_link_once).await?;
    Ok(parse_link_preview_html(&resolved.to_url(), resolved.hostname(), &html))
}

