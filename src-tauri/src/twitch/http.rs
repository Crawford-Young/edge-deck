//! The HTTP transport the worker is handed: a request in, the status and body
//! out. Production is `ureq_http`; tests pass a scripted fake.

use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    Get,
    Post,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Body {
    None,
    /// `application/x-www-form-urlencoded`.
    Form(Vec<(&'static str, String)>),
    /// `application/json`, already serialized.
    Json(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    pub method: Method,
    pub url: String,
    pub headers: Vec<(&'static str, String)>,
    pub body: Body,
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
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Response {
    pub status: u16,
    pub body: String,
}

pub type Http = Box<dyn Fn(&Request) -> Result<Response, String> + Send>;

/// The real transport: a blocking `ureq` agent over rustls, every request
/// bounded by `timeout`.
pub fn ureq_http(timeout: Duration) -> Http {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(timeout))
        .http_status_as_error(false)
        .build()
        .into();
    Box::new(move |request| send(&agent, request).map_err(|e| e.to_string()))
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
    fn request_helpers_find_headers_and_form_fields() {
        let request = Request::post("u", Body::Form(vec![("a", "1".into())])).header("X-A", "b");
        assert_eq!(request.header_value("x-a"), Some("b"));
        assert_eq!(request.header_value("x-b"), None);
        assert_eq!(request.form_value("a"), Some("1"));
        assert_eq!(request.form_value("b"), None);
        assert_eq!(Request::get("u").form_value("a"), None);
    }
}
