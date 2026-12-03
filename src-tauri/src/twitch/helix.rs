//! Helix API calls: EventSub subscriptions and the viewer count. Requests to
//! build and replies to read; no I/O here.

use serde::Deserialize;
use serde_json::json;

use super::eventsub::Subscription;
use super::http::{Body, Request, Response};

pub const SUBSCRIPTIONS_URL: &str = "https://api.twitch.tv/helix/eventsub/subscriptions";
pub const STREAMS_URL: &str = "https://api.twitch.tv/helix/streams";

fn authed(request: Request, client_id: &str, access: &str) -> Request {
    request
        .header("Client-Id", client_id)
        .header("Authorization", format!("Bearer {access}"))
}

/// Create `sub` on the WebSocket session `session_id`.
pub fn subscribe_request(
    client_id: &str,
    access: &str,
    session_id: &str,
    sub: &Subscription,
) -> Request {
    let body = json!({
        "type": sub.kind,
        "version": sub.version,
        "condition": sub.condition,
        "transport": { "method": "websocket", "session_id": session_id },
    });
    authed(
        Request::post(SUBSCRIPTIONS_URL, Body::Json(body.to_string())),
        client_id,
        access,
    )
}

/// The user's live stream, if any. Twitch user IDs are digits, so the query
/// needs no escaping.
pub fn streams_request(client_id: &str, access: &str, user_id: &str) -> Request {
    authed(
        Request::get(format!("{STREAMS_URL}?user_id={user_id}")),
        client_id,
        access,
    )
}

#[derive(Deserialize)]
struct Streams {
    data: Vec<Stream>,
}

#[derive(Deserialize)]
struct Stream {
    viewer_count: u64,
}

/// The live stream's viewer count; `None` when offline.
pub fn parse_viewers(response: &Response) -> Result<Option<u64>, String> {
    if response.status != 200 {
        return Err(format!("Twitch answered {}", response.status));
    }
    let streams: Streams = serde_json::from_str(&response.body)
        .map_err(|_| "Twitch sent an unreadable reply".to_string())?;
    Ok(streams.data.first().map(|s| s.viewer_count))
}

#[cfg(test)]
mod tests {
    use super::super::http::Method;
    use super::*;
    use serde_json::{Value, json};

    fn response(status: u16, body: &str) -> Response {
        Response {
            status,
            body: body.into(),
        }
    }

    #[test]
    fn a_subscription_names_the_websocket_session() {
        let sub = Subscription {
            kind: "channel.follow",
            version: "2",
            condition: json!({"broadcaster_user_id":"1001","moderator_user_id":"1001"}),
        };
        let request = subscribe_request(
            "synthetic-client",
            "synthetic-access",
            "synthetic-session",
            &sub,
        );
        assert_eq!(request.method, Method::Post);
        assert_eq!(
            request.url,
            "https://api.twitch.tv/helix/eventsub/subscriptions"
        );
        assert_eq!(request.header_value("Client-Id"), Some("synthetic-client"));
        assert_eq!(
            request.header_value("Authorization"),
            Some("Bearer synthetic-access")
        );
        let Body::Json(json) = &request.body else {
            panic!("expected a JSON body, got {:?}", request.body);
        };
        assert_eq!(
            serde_json::from_str::<Value>(json).unwrap(),
            json!({"type":"channel.follow","version":"2",
                "condition":{"broadcaster_user_id":"1001","moderator_user_id":"1001"},
                "transport":{"method":"websocket","session_id":"synthetic-session"}})
        );
    }

    #[test]
    fn the_streams_request_asks_for_the_users_stream() {
        let request = streams_request("synthetic-client", "synthetic-access", "1001");
        assert_eq!(request.method, Method::Get);
        assert_eq!(
            request.url,
            "https://api.twitch.tv/helix/streams?user_id=1001"
        );
        assert_eq!(request.header_value("Client-Id"), Some("synthetic-client"));
        assert_eq!(
            request.header_value("Authorization"),
            Some("Bearer synthetic-access")
        );
    }

    #[test]
    fn reads_the_viewer_count_or_offline() {
        let live = r#"{"data":[{"id":"s1","user_id":"1001","type":"live","viewer_count":37}],
            "pagination":{}}"#;
        assert_eq!(parse_viewers(&response(200, live)), Ok(Some(37)));
        let offline = r#"{"data":[],"pagination":{}}"#;
        assert_eq!(parse_viewers(&response(200, offline)), Ok(None));
        assert!(parse_viewers(&response(200, "{}")).is_err());
        assert!(parse_viewers(&response(200, r#"{"data":[{}]}"#)).is_err());
        assert!(
            parse_viewers(&response(500, ""))
                .unwrap_err()
                .contains("500")
        );
    }
}
