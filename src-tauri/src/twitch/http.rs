//! The HTTP transport the worker is handed: a request in, the status and body
//! out. Production is `ureq_http`; tests pass a scripted fake.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use rustls::crypto::ring;
use ureq::tls::TlsConfig;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    Get,
    Post,
}

#[derive(Clone, PartialEq, Eq)]
pub enum Body {
    None,
    /// `application/x-www-form-urlencoded`.
    Form(Vec<(&'static str, String)>),
    /// `application/json`, already serialized.
    Json(String),
}

#[derive(Clone, PartialEq, Eq)]
pub struct Request {
    pub method: Method,
    pub url: String,
    pub headers: Vec<(&'static str, String)>,
    pub body: Body,
}

const REDACTED: &str = "<redacted>";
/// Form fields that carry a token or a one-time code.
const SECRET_FIELDS: [&str; 3] = ["refresh_token", "device_code", "access_token"];

/// `pairs` with the value of each `secret` name replaced.
fn redacted<'a>(
    pairs: &'a [(&'static str, String)],
    secret: impl Fn(&str) -> bool + 'a,
) -> impl Iterator<Item = (&'static str, &'a str)> + 'a {
    pairs.iter().map(move |(name, value)| {
        (
            *name,
            if secret(name) {
                REDACTED
            } else {
                value.as_str()
            },
        )
    })
}

// Debug never prints a token: requests end up in error messages and logs.
impl fmt::Debug for Body {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Body::None => f.write_str("None"),
            Body::Form(fields) => f
                .debug_tuple("Form")
                .field(&redacted(fields, |n| SECRET_FIELDS.contains(&n)).collect::<Vec<_>>())
                .finish(),
            Body::Json(json) => f.debug_tuple("Json").field(json).finish(),
        }
    }
}

impl fmt::Debug for Request {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let headers: Vec<_> =
            redacted(&self.headers, |n| n.eq_ignore_ascii_case("authorization")).collect();
        f.debug_struct("Request")
            .field("method", &self.method)
            .field("url", &self.url)
            .field("headers", &headers)
            .field("body", &self.body)
            .finish()
    }
}

impl Request {
    pub fn get(url: impl Into<String>) -> Self {
        Self {
            method: Method::Get,
            url: url.into(),
            headers: Vec::new(),
            body: Body::None,
        }
    }

    pub fn post(url: impl Into<String>, body: Body) -> Self {
        Self {
            method: Method::Post,
            url: url.into(),
            headers: Vec::new(),
            body,
        }
    }

    pub fn header(mut self, name: &'static str, value: impl Into<String>) -> Self {
        self.headers.push((name, value.into()));
        self
    }

    /// The value of the first `name` header, if any.
    #[cfg(test)]
    pub fn header_value(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    /// The value of the form field `name`, if the body is a form that has it.
    #[cfg(test)]
    pub fn form_value(&self, name: &str) -> Option<&str> {
        match &self.body {
            Body::Form(fields) => fields
                .iter()
                .find(|(n, _)| *n == name)
                .map(|(_, v)| v.as_str()),
            _ => None,
        }
    }
}

/// Any status the server sent, with its body. Only a transport failure (no
/// connection, timeout, unreadable body) is an `Err`.
#[derive(Clone, PartialEq, Eq)]
pub struct Response {
    pub status: u16,
    pub body: String,
}

/// `value` with every secret field, at any depth, replaced.
fn redact_json(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(fields) => {
            for (name, field) in fields {
                if SECRET_FIELDS.contains(&name.as_str()) {
                    *field = REDACTED.into();
                } else {
                    redact_json(field);
                }
            }
        }
        serde_json::Value::Array(items) => items.iter_mut().for_each(redact_json),
        _ => {}
    }
}

// Token replies carry the tokens in the body: a JSON one shows with its secret
// fields redacted, any other shows none of its body.
impl fmt::Debug for Response {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let body = match serde_json::from_str::<serde_json::Value>(&self.body) {
            Ok(mut json) => {
                redact_json(&mut json);
                json.to_string()
            }
            Err(_) => REDACTED.to_string(),
        };
        f.debug_struct("Response")
            .field("status", &self.status)
            .field("body", &body)
            .finish()
    }
}

pub type Http = Box<dyn Fn(&Request) -> Result<Response, String> + Send>;

/// The real transport: a blocking `ureq` agent over rustls, every request
/// bounded by `timeout`.
pub fn ureq_http(timeout: Duration) -> Http {
    let agent = agent(timeout);
    Box::new(move |request| send(&agent, request).map_err(|e| e.to_string()))
}

/// An agent that carries its own ring provider: ureq is built without one, and
/// panics on the first https call when neither it nor the process has any.
#[expect(
    deprecated,
    reason = "rustls 0.23.48 deprecates ring for lacking post-quantum key exchange; aws-lc-rs would add a C and CMake build"
)]
fn agent(timeout: Duration) -> ureq::Agent {
    let tls = TlsConfig::builder()
        .unversioned_rustls_crypto_provider(Arc::new(ring::default_provider()))
        .build();
    ureq::Agent::config_builder()
        .tls_config(tls)
        .timeout_global(Some(timeout))
        .http_status_as_error(false)
        .build()
        .into()
}

fn send(agent: &ureq::Agent, request: &Request) -> Result<Response, ureq::Error> {
    let mut response = match (request.method, &request.body) {
        (Method::Get, _) => {
            let mut builder = agent.get(&request.url);
            for (name, value) in &request.headers {
                builder = builder.header(*name, value);
            }
            builder.call()?
        }
        (Method::Post, body) => {
            let mut builder = agent.post(&request.url);
            for (name, value) in &request.headers {
                builder = builder.header(*name, value);
            }
            match body {
                Body::None => builder.send_empty()?,
                Body::Form(fields) => {
                    builder.send_form(fields.iter().map(|(n, v)| (*n, v.as_str())))?
                }
                Body::Json(json) => builder
                    .header("Content-Type", "application/json")
                    .send(json.as_str())?,
            }
        }
    };
    let status = response.status().as_u16();
    let body = response.body_mut().read_to_string()?;
    Ok(Response { status, body })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;
    use std::thread;

    /// What a one-shot local server saw: request line, lower-cased headers, body.
    #[derive(Debug)]
    struct Seen {
        line: String,
        headers: Vec<(String, String)>,
        body: String,
    }

    impl Seen {
        fn header(&self, name: &str) -> Option<&str> {
            self.headers
                .iter()
                .find(|(n, _)| n == name)
                .map(|(_, v)| v.as_str())
        }
    }

    /// Serve one request with `status` and `body`; returns the base URL and
    /// what the server saw.
    fn serve_once(status: u16, body: &'static str) -> (String, mpsc::Receiver<Seen>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let mut headers = Vec::new();
            loop {
                let mut header = String::new();
                reader.read_line(&mut header).unwrap();
                let header = header.trim_end();
                if header.is_empty() {
                    break;
                }
                let (name, value) = header.split_once(':').unwrap();
                headers.push((name.trim().to_ascii_lowercase(), value.trim().to_string()));
            }
            let length = headers
                .iter()
                .find(|(n, _)| n == "content-length")
                .map_or(0, |(_, v)| v.parse::<usize>().unwrap());
            let mut bytes = vec![0; length];
            reader.read_exact(&mut bytes).unwrap();
            let mut stream = stream;
            write!(
                stream,
                "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
            let _ = tx.send(Seen {
                line: line.trim_end().to_string(),
                headers,
                body: String::from_utf8(bytes).unwrap(),
            });
        });
        (url, rx)
    }

    fn http() -> Http {
        ureq_http(Duration::from_secs(5))
    }

    #[test]
    fn get_sends_the_headers_and_returns_the_body() {
        let (url, seen) = serve_once(200, r#"{"data":[]}"#);
        let request = Request::get(format!("{url}/helix/streams?user_id=42"))
            .header("Client-Id", "synthetic-client")
            .header("Authorization", "Bearer synthetic-access");
        let response = http()(&request).unwrap();
        assert_eq!(
            response,
            Response {
                status: 200,
                body: r#"{"data":[]}"#.into()
            }
        );
        let seen = seen.recv().unwrap();
        assert_eq!(seen.line, "GET /helix/streams?user_id=42 HTTP/1.1");
        assert_eq!(seen.header("client-id"), Some("synthetic-client"));
        assert_eq!(
            seen.header("authorization"),
            Some("Bearer synthetic-access")
        );
    }

    #[test]
    fn a_form_post_is_url_encoded_and_an_error_status_is_still_a_response() {
        let (url, seen) = serve_once(400, r#"{"status":400,"message":"authorization_pending"}"#);
        let request = Request::post(
            format!("{url}/oauth2/token"),
            Body::Form(vec![
                ("client_id", "synthetic-client".into()),
                ("scopes", "user:read:chat bits:read".into()),
            ]),
        );
        let response = http()(&request).unwrap();
        assert_eq!(response.status, 400);
        assert!(response.body.contains("authorization_pending"));
        let seen = seen.recv().unwrap();
        assert_eq!(seen.line, "POST /oauth2/token HTTP/1.1");
        assert_eq!(
            seen.header("content-type"),
            Some("application/x-www-form-urlencoded")
        );
        assert_eq!(
            seen.body,
            "client_id=synthetic-client&scopes=user%3Aread%3Achat+bits%3Aread"
        );
    }

    #[test]
    fn a_json_post_carries_the_json_content_type() {
        let (url, seen) = serve_once(202, "{}");
        let request = Request::post(
            format!("{url}/helix/eventsub/subscriptions"),
            Body::Json(r#"{"type":"channel.follow"}"#.into()),
        );
        assert_eq!(http()(&request).unwrap().status, 202);
        let seen = seen.recv().unwrap();
        assert_eq!(seen.header("content-type"), Some("application/json"));
        assert_eq!(seen.body, r#"{"type":"channel.follow"}"#);
    }

    #[test]
    fn an_empty_post_sends_no_body() {
        let (url, seen) = serve_once(204, "");
        let request = Request::post(format!("{url}/x"), Body::None);
        assert_eq!(http()(&request).unwrap().status, 204);
        assert_eq!(seen.recv().unwrap().body, "");
    }

    #[test]
    fn nothing_listening_is_a_transport_error() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/x", listener.local_addr().unwrap());
        drop(listener);
        assert!(http()(&Request::get(url)).is_err());
    }

    #[test]
    fn the_agent_carries_its_own_ring_provider() {
        // Asserted on the config, not by a handshake: a process-wide default
        // left by another test (rustls installs one for wss) would hide a
        // missing provider here, and in the app the first call would panic.
        let agent = agent(Duration::from_secs(5));
        let provider = agent
            .config()
            .tls_config()
            .unversioned_rustls_crypto_provider()
            .as_ref()
            .expect("no crypto provider on the agent");
        assert_eq!(format!("{:?}", provider.secure_random), "Ring");
    }

    #[test]
    fn https_runs_a_tls_handshake_that_fails_cleanly_against_a_plain_server() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("https://{}/x", listener.local_addr().unwrap());
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut first = [0; 1];
            stream.read_exact(&mut first).unwrap();
            let _ = tx.send(first[0]);
        });
        assert!(http()(&Request::get(url)).is_err());
        // 0x16 opens a TLS handshake record: the client hello went out.
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok(0x16));
    }

    #[test]
    fn request_helpers_find_headers_and_form_fields() {
        let request = Request::post("u", Body::Form(vec![("a", "1".into())])).header("X-A", "b");
        assert_eq!(request.header_value("x-a"), Some("b"));
        assert_eq!(request.header_value("x-b"), None);
        assert_eq!(request.form_value("a"), Some("1"));
        assert_eq!(request.form_value("b"), None);
        assert_eq!(Request::get("u").form_value("a"), None);
    }

    #[test]
    fn debug_redacts_the_token_header_and_the_secret_form_fields() {
        let request = Request::post(
            "https://example.test/token",
            Body::Form(vec![
                ("client_id", "synthetic-client".into()),
                ("grant_type", "refresh_token".into()),
                ("refresh_token", "synthetic-refresh-secret".into()),
                ("device_code", "synthetic-device-secret".into()),
                ("access_token", "synthetic-access-secret".into()),
            ]),
        )
        .header("Authorization", "Bearer synthetic-bearer-secret")
        .header("Client-Id", "synthetic-client");
        let shown = format!("{request:?}");
        for secret in [
            "synthetic-refresh-secret",
            "synthetic-device-secret",
            "synthetic-access-secret",
            "synthetic-bearer-secret",
        ] {
            assert!(!shown.contains(secret), "{secret} in {shown}");
        }
        assert!(shown.contains("synthetic-client"), "{shown}");
        assert!(shown.contains("https://example.test/token"), "{shown}");
        assert!(shown.contains("grant_type"), "{shown}");
        assert!(shown.contains("<redacted>"), "{shown}");
        // A lower-case header name is the same header.
        let lower = Request::get("u").header("authorization", "OAuth synthetic-oauth-secret");
        assert!(!format!("{lower:?}").contains("synthetic-oauth-secret"));
        // A body shown on its own is redacted too.
        let body = Body::Form(vec![("refresh_token", "synthetic-refresh-secret".into())]);
        assert!(!format!("{body:?}").contains("synthetic-refresh-secret"));
    }

    #[test]
    fn response_debug_redacts_the_tokens_in_its_body() {
        let reply = Response {
            status: 200,
            body: r#"{"access_token":"synthetic-access-secret","expires_in":14000,
                "refresh_token":"synthetic-refresh-secret","token_type":"bearer",
                "data":[{"device_code":"synthetic-device-secret"}]}"#
                .into(),
        };
        let shown = format!("{reply:?}");
        for secret in [
            "synthetic-access-secret",
            "synthetic-refresh-secret",
            "synthetic-device-secret",
        ] {
            assert!(!shown.contains(secret), "{secret} in {shown}");
        }
        assert!(shown.contains("200"), "{shown}");
        assert!(shown.contains("bearer"), "{shown}");
        assert!(shown.contains("<redacted>"), "{shown}");
        // A body that is not JSON cannot be checked field by field: none of it shows.
        let raw = Response {
            status: 500,
            body: "access_token=synthetic-raw-secret".into(),
        };
        let shown = format!("{raw:?}");
        assert!(!shown.contains("synthetic-raw-secret"), "{shown}");
        assert!(shown.contains("500"), "{shown}");
    }
}
