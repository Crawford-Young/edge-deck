//! The OAuth device code grant for a public client (no secret): requests to
//! build and replies to read. No I/O here.

use serde::Deserialize;

use super::SCOPES;
use super::http::{Body, Request, Response};
use super::store::Tokens;

pub const DEVICE_URL: &str = "https://id.twitch.tv/oauth2/device";
pub const TOKEN_URL: &str = "https://id.twitch.tv/oauth2/token";
pub const VALIDATE_URL: &str = "https://id.twitch.tv/oauth2/validate";
pub const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";

/// A started device flow.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Device {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    /// Seconds until the codes expire.
    pub expires_in: u64,
    /// Seconds to wait between token polls.
    pub interval: u64,
}

/// One token poll's answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Poll {
    Granted(Tokens),
    /// The user has not entered the code yet.
    Pending,
    /// Polling too fast: wait longer between polls.
    SlowDown,
    /// The code expired or was refused: start over.
    Expired,
}

/// A refresh's answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refreshed {
    /// New tokens; the refresh token rotates, so both are saved.
    Tokens(Tokens),
    /// Twitch no longer accepts the refresh token: sign in again.
    Revoked,
}

/// Who the access token belongs to.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct User {
    pub login: String,
    pub user_id: String,
}

pub fn device_request(client_id: &str) -> Request {
    Request::post(
        DEVICE_URL,
        Body::Form(vec![
            ("client_id", client_id.into()),
            ("scopes", SCOPES.into()),
        ]),
    )
}

/// `body` as `T`, without echoing it (it may hold tokens).
fn read<T: serde::de::DeserializeOwned>(response: &Response) -> Result<T, String> {
    serde_json::from_str(&response.body).map_err(|_| "Twitch sent an unreadable reply".into())
}

fn unexpected(response: &Response) -> String {
    format!("Twitch answered {}", response.status)
}

pub fn parse_device(response: &Response) -> Result<Device, String> {
    match response.status {
        200 => read(response),
        _ => Err(unexpected(response)),
    }
}

pub fn poll_request(client_id: &str, device_code: &str) -> Request {
    Request::post(
        TOKEN_URL,
        Body::Form(vec![
            ("client_id", client_id.into()),
            ("scopes", SCOPES.into()),
            ("device_code", device_code.into()),
            ("grant_type", DEVICE_GRANT.into()),
        ]),
    )
}

#[derive(Deserialize)]
struct Granted {
    access_token: String,
    refresh_token: String,
}

impl From<Granted> for Tokens {
    fn from(granted: Granted) -> Self {
        Self {
            access: granted.access_token,
            refresh: granted.refresh_token,
        }
    }
}

#[derive(Deserialize)]
struct Refusal {
    message: String,
}

pub fn parse_poll(response: &Response) -> Result<Poll, String> {
    match response.status {
        200 => read::<Granted>(response).map(|g| Poll::Granted(g.into())),
        400 => Ok(match read::<Refusal>(response).map(|r| r.message) {
            Ok(m) if m == "authorization_pending" => Poll::Pending,
            Ok(m) if m == "slow_down" => Poll::SlowDown,
            _ => Poll::Expired,
        }),
        _ => Err(unexpected(response)),
    }
}

pub fn refresh_request(client_id: &str, refresh: &str) -> Request {
    Request::post(
        TOKEN_URL,
        Body::Form(vec![
            ("client_id", client_id.into()),
            ("grant_type", "refresh_token".into()),
            ("refresh_token", refresh.into()),
        ]),
    )
}

pub fn parse_refresh(response: &Response) -> Result<Refreshed, String> {
    match response.status {
        200 => read::<Granted>(response).map(|g| Refreshed::Tokens(g.into())),
        400 | 401 => Ok(Refreshed::Revoked),
        _ => Err(unexpected(response)),
    }
}

pub fn validate_request(access: &str) -> Request {
    Request::get(VALIDATE_URL).header("Authorization", format!("OAuth {access}"))
}

/// `None` when Twitch rejects the access token (401).
pub fn parse_validate(response: &Response) -> Result<Option<User>, String> {
    match response.status {
        200 => read(response).map(Some),
        401 => Ok(None),
        _ => Err(unexpected(response)),
    }
}

#[cfg(test)]
mod tests {
    use super::super::http::Method;
    use super::*;

    fn response(status: u16, body: &str) -> Response {
        Response {
            status,
            body: body.into(),
        }
    }

    fn tokens(access: &str, refresh: &str) -> Tokens {
        Tokens {
            access: access.into(),
            refresh: refresh.into(),
        }
    }

    #[test]
    fn the_device_request_names_the_client_and_scopes() {
        let request = device_request("synthetic-client");
        assert_eq!(request.method, Method::Post);
        assert_eq!(request.url, "https://id.twitch.tv/oauth2/device");
        assert_eq!(request.form_value("client_id"), Some("synthetic-client"));
        assert_eq!(request.form_value("scopes"), Some(SCOPES));
        assert_eq!(request.header_value("Authorization"), None);
    }

    #[test]
    fn reads_a_started_device_flow() {
        let body = r#"{"device_code":"synthetic-device","expires_in":1800,"interval":5,
            "user_code":"ABCDEFGH","verification_uri":"https://example.test/activate?device-code=ABCDEFGH"}"#;
        assert_eq!(
            parse_device(&response(200, body)),
            Ok(Device {
                device_code: "synthetic-device".into(),
                user_code: "ABCDEFGH".into(),
                verification_uri: "https://example.test/activate?device-code=ABCDEFGH".into(),
                expires_in: 1800,
                interval: 5,
            })
        );
        assert!(parse_device(&response(200, "{}")).is_err());
        let refused = parse_device(&response(400, r#"{"message":"invalid client"}"#));
        assert!(refused.unwrap_err().contains("400"));
    }

    #[test]
    fn the_poll_request_uses_the_device_grant() {
        let request = poll_request("synthetic-client", "synthetic-device");
        assert_eq!(request.method, Method::Post);
        assert_eq!(request.url, "https://id.twitch.tv/oauth2/token");
        assert_eq!(request.form_value("client_id"), Some("synthetic-client"));
        assert_eq!(request.form_value("device_code"), Some("synthetic-device"));
        assert_eq!(request.form_value("scopes"), Some(SCOPES));
        assert_eq!(
            request.form_value("grant_type"),
            Some("urn:ietf:params:oauth:grant-type:device_code")
        );
        assert_eq!(request.form_value("client_secret"), None);
    }

    #[test]
    fn reads_each_poll_answer() {
        let granted = r#"{"access_token":"synthetic-access","expires_in":14000,
            "refresh_token":"synthetic-refresh","scope":["bits:read"],"token_type":"bearer"}"#;
        let pending = r#"{"status":400,"message":"authorization_pending"}"#;
        let slow = r#"{"status":400,"message":"slow_down"}"#;
        let invalid = r#"{"status":400,"message":"invalid device code"}"#;
        assert_eq!(
            parse_poll(&response(200, granted)),
            Ok(Poll::Granted(tokens(
                "synthetic-access",
                "synthetic-refresh"
            )))
        );
        assert_eq!(parse_poll(&response(400, pending)), Ok(Poll::Pending));
        assert_eq!(parse_poll(&response(400, slow)), Ok(Poll::SlowDown));
        assert_eq!(parse_poll(&response(400, invalid)), Ok(Poll::Expired));
        assert_eq!(parse_poll(&response(400, "not json")), Ok(Poll::Expired));
        assert!(parse_poll(&response(200, "{}")).is_err());
        assert!(parse_poll(&response(503, "")).unwrap_err().contains("503"));
    }

    #[test]
    fn the_refresh_request_is_a_public_client_refresh() {
        let request = refresh_request("synthetic-client", "synthetic-refresh");
        assert_eq!(request.method, Method::Post);
        assert_eq!(request.url, "https://id.twitch.tv/oauth2/token");
        assert_eq!(request.form_value("grant_type"), Some("refresh_token"));
        assert_eq!(
            request.form_value("refresh_token"),
            Some("synthetic-refresh")
        );
        assert_eq!(request.form_value("client_id"), Some("synthetic-client"));
        assert_eq!(request.form_value("client_secret"), None);
    }

    #[test]
    fn reads_each_refresh_answer() {
        let rotated = r#"{"access_token":"synthetic-access-2","refresh_token":"synthetic-refresh-2",
            "scope":["bits:read"],"token_type":"bearer"}"#;
        assert_eq!(
            parse_refresh(&response(200, rotated)),
            Ok(Refreshed::Tokens(tokens(
                "synthetic-access-2",
                "synthetic-refresh-2"
            )))
        );
        let invalid = r#"{"status":400,"message":"Invalid refresh token"}"#;
        assert_eq!(
            parse_refresh(&response(400, invalid)),
            Ok(Refreshed::Revoked)
        );
        assert_eq!(parse_refresh(&response(401, "")), Ok(Refreshed::Revoked));
        assert!(parse_refresh(&response(200, "{}")).is_err());
        assert!(
            parse_refresh(&response(500, ""))
                .unwrap_err()
                .contains("500")
        );
    }

    #[test]
    fn the_validate_request_sends_the_token_as_oauth() {
        let request = validate_request("synthetic-access");
        assert_eq!(request.method, Method::Get);
        assert_eq!(request.url, "https://id.twitch.tv/oauth2/validate");
        assert_eq!(
            request.header_value("Authorization"),
            Some("OAuth synthetic-access")
        );
    }

    #[test]
    fn reads_who_the_token_belongs_to() {
        let body = r#"{"client_id":"synthetic-client","login":"synthetic_streamer",
            "scopes":["bits:read"],"user_id":"1001","expires_in":5000}"#;
        assert_eq!(
            parse_validate(&response(200, body)),
            Ok(Some(User {
                login: "synthetic_streamer".into(),
                user_id: "1001".into()
            }))
        );
        assert_eq!(parse_validate(&response(401, "")), Ok(None));
        assert!(parse_validate(&response(200, "{}")).is_err());
        assert!(
            parse_validate(&response(502, ""))
                .unwrap_err()
                .contains("502")
        );
    }

    #[test]
    fn error_messages_never_carry_the_reply_body() {
        let secret_ish = r#"{"access_token":"synthetic-access""#;
        for message in [
            parse_device(&response(200, secret_ish)).unwrap_err(),
            parse_poll(&response(200, secret_ish)).unwrap_err(),
            parse_refresh(&response(200, secret_ish)).unwrap_err(),
            parse_validate(&response(200, secret_ish)).unwrap_err(),
        ] {
            assert!(!message.contains("synthetic-access"), "{message}");
        }
    }
}
