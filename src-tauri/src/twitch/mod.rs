//! Twitch: device-code sign-in, chat and channel events over EventSub, and
//! the viewer count.
//!
//! Pure pieces (request bodies, response and message parsing, the feed rules)
//! are plain functions; `http` and `socket` are the transports the worker is
//! handed, `store` keeps the tokens in the OS credential store, and `worker`
//! owns the thread that drives it all. The Tauri glue lives in `lib.rs`.

mod auth;
mod eventsub;
mod feed;
mod helix;
mod http;
mod mark;
mod socket;
mod store;
mod worker;

#[cfg(test)]
mod fake;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;

pub use worker::Twitch;
use worker::{Deps, Timing};

/// The app's Twitch client ID (a public client: no secret). `None` until the
/// owner registers the application; while it is `None` the state is
/// `not-configured` and nothing touches the network or the credential store.
pub const TWITCH_CLIENT_ID: Option<&str> = None;

/// Longest a single OAuth or Helix call may take.
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);
/// Longest the EventSub TCP, TLS and WebSocket handshakes may take.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a socket read waits before the worker checks its clocks and commands.
const READ_POLL: Duration = Duration::from_millis(200);

pub use mark::FILE_NAME as SIGN_OUT_MARK;

/// Start the worker on the real transports, the OS credential store and the
/// compiled-in client ID. `mark_path` is where a sign-out the store refused, or
/// one unfinished at exit, is remembered (`SIGN_OUT_MARK` in the app data dir).
/// `sink` gets each new state.
pub fn start(
    now_ms: fn() -> i64,
    mark_path: Result<PathBuf, String>,
    sink: impl Fn(TwitchState) + Send + 'static,
) -> Twitch {
    Twitch::spawn(
        Deps {
            client_id: TWITCH_CLIENT_ID.map(String::from),
            http: http::ureq_http(HTTP_TIMEOUT),
            connect: socket::connect(CONNECT_TIMEOUT, READ_POLL),
            store: Box::new(store::KeyringStore::platform()),
            mark: Arc::new(mark::FileMark::new(mark_path)),
            now_ms: Box::new(now_ms),
            timing: Timing::default(),
        },
        sink,
    )
}

/// Read chat, follows (as moderator of the own channel), subs and bits.
pub const SCOPES: &str =
    "user:read:chat moderator:read:followers channel:read:subscriptions bits:read";

/// Where sign-in stands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "status",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Auth {
    /// No client ID compiled in.
    NotConfigured,
    /// Saved tokens are being validated; ends at the first validate's answer.
    Checking,
    /// No tokens, or Twitch no longer accepts them.
    SignedOut,
    /// Waiting for the user to enter `user_code` at `verification_uri`.
    Pending {
        user_code: String,
        verification_uri: String,
        expires_at_ms: i64,
    },
    SignedIn {
        login: String,
    },
    /// The device flow failed (no code, or the store refused the new tokens).
    /// The saved tokens are retried; with none it stays. Sign-in starts a new
    /// code.
    Error {
        message: String,
    },
    /// A signed-in session (or the credential store) failed; the saved tokens
    /// are kept and retried on the backoff. Sign-in retries them at once.
    Unavailable {
        message: String,
    },
    /// The user signed out, or Twitch refused the tokens, but the credential
    /// store kept them. They are never used again: sign-out retries the delete,
    /// and only a new sign-in's tokens replace them.
    SignOutFailed {
        message: String,
    },
}

/// One chat line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub id: String,
    /// The chatter's Twitch ID, for a clear of all their lines.
    #[serde(skip)]
    pub user_id: String,
    pub user: String,
    /// The chatter's name colour (`#RRGGBB`), when they set one.
    pub color: Option<String>,
    pub text: String,
    /// It names the signed-in user.
    pub mention: bool,
    pub at_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EventKind {
    Follow,
    Sub,
    Gift,
    Resub,
    Raid,
    Cheer,
}

/// One follow, sub, gift, resub, raid or cheer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamEvent {
    pub id: String,
    pub kind: EventKind,
    pub user: String,
    pub detail: String,
    pub at_ms: i64,
}

/// A subscription Twitch refused for good, or revoked, so its feed gets nothing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Refusal {
    /// The EventSub type, e.g. `channel.follow`.
    pub subscription: String,
    /// Twitch's message, or the status when it sent none; for a revoked one,
    /// the revocation's status in words.
    pub reason: String,
}

/// What the webview sees: the `twitch_state` command result and the
/// `twitch-state` event payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TwitchState {
    pub auth: Auth,
    /// The last `feed::CHAT_LIMIT` lines, oldest first.
    pub chat: Vec<ChatMessage>,
    /// The last `feed::EVENTS_LIMIT` follows and as many other events, newest first.
    pub events: Vec<StreamEvent>,
    /// Viewers of the live stream; `None` when offline or not signed in.
    pub viewers: Option<u64>,
    /// Subscriptions the current session was refused, in request order, then
    /// those it lost.
    pub refused: Vec<Refusal>,
    /// IDs of the last `feed::CHAT_LIMIT` lines moderation removed, oldest
    /// first, so one delivered late or twice stays out.
    #[serde(skip)]
    pub removed: Vec<String>,
    /// Message IDs of the last `feed::CLEARS_LIMIT` user and chat clears, oldest
    /// first, so one delivered again spares the lines sent since. Dropped only
    /// with the chat: an outage keeps both.
    #[serde(skip)]
    pub cleared: Vec<String>,
}

impl TwitchState {
    /// `auth` with empty feeds and no viewer count.
    pub fn empty(auth: Auth) -> Self {
        Self {
            auth,
            chat: Vec::new(),
            events: Vec::new(),
            viewers: None,
            refused: Vec::new(),
            removed: Vec::new(),
            cleared: Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_client_id_is_unset_until_the_app_is_registered() {
        assert_eq!(TWITCH_CLIENT_ID, None);
    }

    #[test]
    fn the_live_worker_is_not_configured_and_publishes_nothing() {
        let (tx, rx) = std::sync::mpsc::channel();
        // Not configured, so the mark is never read: a path that cannot exist.
        let twitch = start(
            || 0,
            Err("no app data dir in this test".into()),
            move |state| {
                let _ = tx.send(state);
            },
        );
        assert_eq!(twitch.current(), TwitchState::empty(Auth::NotConfigured));
        twitch.sign_in();
        assert!(rx.recv_timeout(Duration::from_millis(100)).is_err());
        twitch.stop();
    }

    #[test]
    fn scopes_are_the_four_read_scopes() {
        assert_eq!(
            SCOPES.split(' ').collect::<Vec<_>>(),
            [
                "user:read:chat",
                "moderator:read:followers",
                "channel:read:subscriptions",
                "bits:read"
            ]
        );
    }

    #[test]
    fn auth_serializes_with_a_kebab_status_and_camel_case_fields() {
        let cases = [
            (Auth::NotConfigured, json!({"status":"not-configured"})),
            (Auth::SignedOut, json!({"status":"signed-out"})),
            (Auth::Checking, json!({"status":"checking"})),
            (
                Auth::Pending {
                    user_code: "ABCD-EFGH".into(),
                    verification_uri: "https://example.test/activate".into(),
                    expires_at_ms: 1_800_000,
                },
                json!({"status":"pending","userCode":"ABCD-EFGH",
                    "verificationUri":"https://example.test/activate","expiresAtMs":1_800_000}),
            ),
            (
                Auth::SignedIn {
                    login: "synthetic_streamer".into(),
                },
                json!({"status":"signed-in","login":"synthetic_streamer"}),
            ),
            (
                Auth::Error {
                    message: "no network".into(),
                },
                json!({"status":"error","message":"no network"}),
            ),
            (
                Auth::Unavailable {
                    message: "no network".into(),
                },
                json!({"status":"unavailable","message":"no network"}),
            ),
            (
                Auth::SignOutFailed {
                    message: "store locked".into(),
                },
                json!({"status":"sign-out-failed","message":"store locked"}),
            ),
        ];
        for (auth, expected) in cases {
            assert_eq!(serde_json::to_value(&auth).unwrap(), expected);
        }
    }

    #[test]
    fn state_serializes_to_the_webview_shape() {
        let state = TwitchState {
            auth: Auth::SignedIn {
                login: "synthetic_streamer".into(),
            },
            chat: vec![ChatMessage {
                id: "c1".into(),
                user_id: "2002".into(),
                user: "viewer_one".into(),
                color: None,
                text: "hello".into(),
                mention: true,
                at_ms: 5,
            }],
            events: vec![StreamEvent {
                id: "e1".into(),
                kind: EventKind::Resub,
                user: "viewer_two".into(),
                detail: "Tier 1, 3 months".into(),
                at_ms: 6,
            }],
            viewers: Some(12),
            refused: vec![Refusal {
                subscription: "channel.follow".into(),
                reason: "missing scope".into(),
            }],
            removed: vec!["c0".into()],
            cleared: vec!["m0".into()],
        };
        assert_eq!(
            serde_json::to_value(&state).unwrap(),
            json!({
                "auth":{"status":"signed-in","login":"synthetic_streamer"},
                "chat":[{"id":"c1","user":"viewer_one","color":null,"text":"hello",
                    "mention":true,"atMs":5}],
                "events":[{"id":"e1","kind":"resub","user":"viewer_two",
                    "detail":"Tier 1, 3 months","atMs":6}],
                "viewers":12,
                "refused":[{"subscription":"channel.follow","reason":"missing scope"}]
            })
        );
        assert_eq!(
            serde_json::to_value(TwitchState::empty(Auth::SignedOut)).unwrap(),
            json!({"auth":{"status":"signed-out"},"chat":[],"events":[],"viewers":null,"refused":[]})
        );
        for (kind, text) in [
            (EventKind::Follow, "follow"),
            (EventKind::Sub, "sub"),
            (EventKind::Gift, "gift"),
            (EventKind::Raid, "raid"),
            (EventKind::Cheer, "cheer"),
        ] {
            assert_eq!(serde_json::to_value(kind).unwrap(), text);
        }
    }
}
