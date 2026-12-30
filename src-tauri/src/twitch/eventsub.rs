//! EventSub over WebSocket: the subscriptions a session needs and what each
//! incoming message means. No I/O here.

use serde_json::{Value, json};

use super::{ChatMessage, EventKind, StreamEvent};

pub const EVENTSUB_URL: &str = "wss://eventsub.wss.twitch.tv/ws";

/// One subscription to create once a session is welcomed.
#[derive(Debug, Clone, PartialEq)]
pub struct Subscription {
    pub kind: &'static str,
    pub version: &'static str,
    pub condition: Value,
}

/// A chat line, a channel event or a moderation removal, ready for the feed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Item {
    Chat(ChatMessage),
    Event(StreamEvent),
    Removal(Removal),
}

/// Which chat lines a moderator (or a bot) took down.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Removal {
    /// The line with this ID.
    Line(String),
    /// Every line so far of the chatter `user_id` (a ban or timeout). `id` is
    /// the message's own, to tell a clear delivered again from a new one.
    User { id: String, user_id: String },
    /// The whole chat so far; `id` as for `User`.
    All { id: String },
}

/// What one WebSocket text message means.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Message {
    /// The session is open: subscribe with `session_id` within ten seconds.
    Welcome {
        session_id: String,
        keepalive_secs: u64,
    },
    Keepalive,
    Notification(Item),
    /// Twitch is moving the session: connect to `url`; subscriptions carry over.
    Reconnect {
        url: String,
    },
    /// Twitch dropped the `subscription` type (`authorization_revoked`,
    /// `user_removed`, `version_removed`).
    Revocation {
        subscription: Option<String>,
        status: String,
    },
    /// Unreadable, or nothing the feed shows (e.g. a gifted sub's recipient).
    Ignored,
}

/// Chat, the moderation that takes its lines down, follows, subs, gifts, resubs,
/// raids into the channel, and cheers, all on the signed-in user's own channel.
/// Moderation comes right after chat, so few lines can arrive before it.
pub fn subscriptions(user_id: &str) -> Vec<Subscription> {
    let own = json!({ "broadcaster_user_id": user_id });
    let reader = json!({ "broadcaster_user_id": user_id, "user_id": user_id });
    let sub = |kind, version, condition| Subscription {
        kind,
        version,
        condition,
    };
    vec![
        sub("channel.chat.message", "1", reader.clone()),
        sub("channel.chat.message_delete", "1", reader.clone()),
        sub("channel.chat.clear_user_messages", "1", reader.clone()),
        sub("channel.chat.clear", "1", reader),
        sub(
            "channel.follow",
            "2",
            json!({ "broadcaster_user_id": user_id, "moderator_user_id": user_id }),
        ),
        sub("channel.subscribe", "1", own.clone()),
        sub("channel.subscription.gift", "1", own.clone()),
        sub("channel.subscription.message", "1", own.clone()),
        sub(
            "channel.raid",
            "1",
            json!({ "to_broadcaster_user_id": user_id }),
        ),
        sub("channel.cheer", "1", own),
    ]
}

/// Read one message; `at_ms` stamps a chat line or event with its arrival.
pub fn parse(text: &str, at_ms: i64) -> Message {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return Message::Ignored;
    };
    let string = |pointer: &str| value.pointer(pointer).and_then(Value::as_str);
    let message = match string("/metadata/message_type") {
        Some("session_welcome") => {
            string("/payload/session/id").map(|session_id| Message::Welcome {
                session_id: session_id.to_string(),
                keepalive_secs: value
                    .pointer("/payload/session/keepalive_timeout_seconds")
                    .and_then(Value::as_u64)
                    .unwrap_or(10),
            })
        }
        Some("session_keepalive") => Some(Message::Keepalive),
        Some("session_reconnect") => {
            string("/payload/session/reconnect_url").map(|url| Message::Reconnect {
                url: url.to_string(),
            })
        }
        Some("revocation") => {
            string("/payload/subscription/status").map(|status| Message::Revocation {
                subscription: string("/payload/subscription/type").map(String::from),
                status: status.to_string(),
            })
        }
        Some("notification") => notification(&value, at_ms).map(Message::Notification),
        _ => None,
    };
    message.unwrap_or(Message::Ignored)
}

/// `"Tier 1"` for `"1000"`; an unknown tier keeps its raw name.
fn tier(raw: &str) -> String {
    let n = match raw {
        "1000" => "1",
        "2000" => "2",
        "3000" => "3",
        other => other,
    };
    format!("Tier {n}")
}

/// `"1 bit"`, `"5 bits"`.
fn count(n: u64, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// Whether a chat line names the broadcaster, who is the signed-in user (only
/// their own channel is subscribed): a mention Twitch resolved, or their login or
/// display name as a word, in any case. Their own lines never count.
fn mentions_broadcaster(event: &Value) -> bool {
    let string = |key: &str| event.get(key).and_then(Value::as_str);
    let Some(id) = string("broadcaster_user_id") else {
        return false;
    };
    if string("chatter_user_id") == Some(id) {
        return false;
    }
    let tagged = event
        .pointer("/message/fragments")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .any(|f| f.pointer("/mention/user_id").and_then(Value::as_str) == Some(id));
    let names = [
        string("broadcaster_user_login"),
        string("broadcaster_user_name"),
    ];
    tagged
        || event
            .pointer("/message/text")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .split(|c: char| !(c.is_alphanumeric() || c == '_'))
            .filter(|word| !word.is_empty())
            .any(|word| {
                names
                    .iter()
                    .flatten()
                    .any(|name| name.eq_ignore_ascii_case(word))
            })
}

fn notification(value: &Value, at_ms: i64) -> Option<Item> {
    let kind = value.pointer("/metadata/subscription_type")?.as_str()?;
    let id = value.pointer("/metadata/message_id")?.as_str()?.to_string();
    let event = value.pointer("/payload/event")?;
    let string = |key: &str| event.get(key).and_then(Value::as_str);
    let number = |key: &str| event.get(key).and_then(Value::as_u64);
    // Gifts and cheers can be anonymous: no user name.
    let giver = || string("user_name").unwrap_or("Anonymous").to_string();
    let item = |kind, user: String, detail: String| {
        Some(Item::Event(StreamEvent {
            id: id.clone(),
            kind,
            user,
            detail,
            at_ms,
        }))
    };
    match kind {
        "channel.chat.message" => Some(Item::Chat(ChatMessage {
            id: string("message_id")?.to_string(),
            user_id: string("chatter_user_id").unwrap_or_default().to_string(),
            user: string("chatter_user_name")?.to_string(),
            color: string("color").filter(|c| !c.is_empty()).map(String::from),
            text: event.pointer("/message/text")?.as_str()?.to_string(),
            mention: mentions_broadcaster(event),
            at_ms,
        })),
        "channel.chat.message_delete" => Some(Item::Removal(Removal::Line(
            string("message_id")?.to_string(),
        ))),
        "channel.chat.clear_user_messages" => Some(Item::Removal(Removal::User {
            user_id: string("target_user_id")?.to_string(),
            id,
        })),
        "channel.chat.clear" => Some(Item::Removal(Removal::All { id })),
        "channel.follow" => item(
            EventKind::Follow,
            string("user_name")?.to_string(),
            "followed".into(),
        ),
        // A gifted sub is told once, by the gifter's own event.
        "channel.subscribe" if event.get("is_gift").and_then(Value::as_bool) == Some(true) => None,
        "channel.subscribe" => item(
            EventKind::Sub,
            string("user_name")?.to_string(),
            tier(string("tier")?),
        ),
        "channel.subscription.gift" => {
            let what = format!("{} sub", tier(string("tier")?));
            let detail = count(number("total")?, &what, &format!("{what}s"));
            item(EventKind::Gift, giver(), detail)
        }
        "channel.subscription.message" => {
            let months = count(number("cumulative_months")?, "month", "months");
            let mut detail = format!("{}, {months}", tier(string("tier")?));
            if let Some(text) = event
                .pointer("/message/text")
                .and_then(Value::as_str)
                .filter(|t| !t.is_empty())
            {
                detail = format!("{detail}: {text}");
            }
            item(EventKind::Resub, string("user_name")?.to_string(), detail)
        }
        "channel.raid" => item(
            EventKind::Raid,
            string("from_broadcaster_user_name")?.to_string(),
            count(number("viewers")?, "viewer", "viewers"),
        ),
        "channel.cheer" => item(
            EventKind::Cheer,
            giver(),
            count(number("bits")?, "bit", "bits"),
        ),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notification(kind: &str, event: Value) -> String {
        json!({
            "metadata":{"message_id":"meta-1","message_type":"notification",
                "message_timestamp":"2026-01-01T00:00:00Z","subscription_type":kind,
                "subscription_version":"1"},
            "payload":{"subscription":{"id":"sub-1","type":kind},"event":event}
        })
        .to_string()
    }

    fn event(kind: EventKind, user: &str, detail: &str) -> Message {
        Message::Notification(Item::Event(StreamEvent {
            id: "meta-1".into(),
            kind,
            user: user.into(),
            detail: detail.into(),
            at_ms: 77,
        }))
    }

    #[test]
    fn subscribes_to_the_ten_types_on_the_own_channel() {
        let subs = subscriptions("1001");
        let own = json!({"broadcaster_user_id":"1001"});
        let reader = json!({"broadcaster_user_id":"1001","user_id":"1001"});
        let expected = [
            ("channel.chat.message", "1", reader.clone()),
            ("channel.chat.message_delete", "1", reader.clone()),
            ("channel.chat.clear_user_messages", "1", reader.clone()),
            ("channel.chat.clear", "1", reader.clone()),
            (
                "channel.follow",
                "2",
                json!({"broadcaster_user_id":"1001","moderator_user_id":"1001"}),
            ),
            ("channel.subscribe", "1", own.clone()),
            ("channel.subscription.gift", "1", own.clone()),
            ("channel.subscription.message", "1", own.clone()),
            (
                "channel.raid",
                "1",
                json!({"to_broadcaster_user_id":"1001"}),
            ),
            ("channel.cheer", "1", own),
        ];
        assert_eq!(subs.len(), expected.len());
        for (sub, (kind, version, condition)) in subs.iter().zip(expected) {
            assert_eq!(
                (sub.kind, sub.version, &sub.condition),
                (kind, version, &condition)
            );
        }
    }

    #[test]
    fn reads_session_messages() {
        let welcome = json!({"metadata":{"message_id":"m","message_type":"session_welcome"},
            "payload":{"session":{"id":"synthetic-session","status":"connected",
                "keepalive_timeout_seconds":10,"reconnect_url":null}}});
        assert_eq!(
            parse(&welcome.to_string(), 0),
            Message::Welcome {
                session_id: "synthetic-session".into(),
                keepalive_secs: 10
            }
        );
        let keepalive = json!({"metadata":{"message_type":"session_keepalive"},"payload":{}});
        assert_eq!(parse(&keepalive.to_string(), 0), Message::Keepalive);
        let reconnect = json!({"metadata":{"message_type":"session_reconnect"},
            "payload":{"session":{"id":"synthetic-session","status":"reconnecting",
                "reconnect_url":"wss://example.test/ws?id=2"}}});
        assert_eq!(
            parse(&reconnect.to_string(), 0),
            Message::Reconnect {
                url: "wss://example.test/ws?id=2".into()
            }
        );
        let revocation = json!({"metadata":{"message_type":"revocation",
                "subscription_type":"channel.follow"},
            "payload":{"subscription":{"status":"authorization_revoked","type":"channel.follow"}}});
        assert_eq!(
            parse(&revocation.to_string(), 0),
            Message::Revocation {
                subscription: Some("channel.follow".into()),
                status: "authorization_revoked".into()
            }
        );
        let untyped = json!({"metadata":{"message_type":"revocation"},
            "payload":{"subscription":{"status":"user_removed"}}});
        assert_eq!(
            parse(&untyped.to_string(), 0),
            Message::Revocation {
                subscription: None,
                status: "user_removed".into()
            }
        );
    }

    #[test]
    fn unreadable_or_incomplete_messages_are_ignored() {
        for text in [
            "not json".to_string(),
            "{}".into(),
            json!({"metadata":{"message_type":"session_welcome"},"payload":{}}).to_string(),
            json!({"metadata":{"message_type":"session_reconnect"},"payload":{}}).to_string(),
            json!({"metadata":{"message_type":"revocation"},"payload":{}}).to_string(),
            json!({"metadata":{"message_type":"something_new"}}).to_string(),
            notification("channel.unknown", json!({})),
            notification("channel.follow", json!({})),
            notification("channel.chat.message", json!({"chatter_user_name":"a"})),
            notification("channel.chat.message_delete", json!({})),
            notification("channel.chat.clear_user_messages", json!({})),
            json!({"metadata":{"message_type":"notification","subscription_type":"channel.follow"},
                "payload":{"event":{"user_name":"a"}}})
            .to_string(),
        ] {
            assert_eq!(parse(&text, 0), Message::Ignored, "{text}");
        }
    }

    #[test]
    fn reads_a_chat_line_with_and_without_a_colour() {
        let line = |color: &str| {
            notification(
                "channel.chat.message",
                json!({"broadcaster_user_id":"1001","chatter_user_id":"2002",
                    "chatter_user_login":"viewer_one","chatter_user_name":"Viewer_One",
                    "message_id":"chat-1","message":{"text":"hello there","fragments":[]},
                    "color":color}),
            )
        };
        let expected = |color: Option<&str>| {
            Message::Notification(Item::Chat(ChatMessage {
                id: "chat-1".into(),
                user_id: "2002".into(),
                user: "Viewer_One".into(),
                color: color.map(String::from),
                text: "hello there".into(),
                mention: false,
                at_ms: 77,
            }))
        };
        assert_eq!(parse(&line("#1E90FF"), 77), expected(Some("#1E90FF")));
        assert_eq!(parse(&line(""), 77), expected(None));
    }

    /// Whether a line from `chatter` on Synthetic_Streamer's channel names them.
    fn mentions(chatter: &str, message: Value) -> bool {
        let text = notification(
            "channel.chat.message",
            json!({"broadcaster_user_id":"1001","broadcaster_user_login":"synthetic_streamer",
                "broadcaster_user_name":"Synthetic_Streamer","chatter_user_id":chatter,
                "chatter_user_name":"Viewer_One","message_id":"chat-1","message":message}),
        );
        match parse(&text, 77) {
            Message::Notification(Item::Chat(line)) => line.mention,
            other => panic!("not a chat line: {other:?}"),
        }
    }

    #[test]
    fn a_line_naming_the_signed_in_user_is_a_mention() {
        for (text, expected) in [
            ("hi @synthetic_streamer", true),
            ("Synthetic_Streamer: nice one", true),
            ("SYNTHETIC_STREAMER!", true),
            ("hello there", false),
            ("not_synthetic_streamer", false),
            ("synthetic_streamer2 is someone else", false),
            ("", false),
        ] {
            assert_eq!(mentions("2002", json!({"text":text})), expected, "{text}");
        }
        // The streamer's own lines don't call for their attention.
        assert!(!mentions("1001", json!({"text":"I am synthetic_streamer"})));
    }

    #[test]
    fn a_mention_twitch_resolved_counts_whatever_its_text() {
        let tagged = |user_id: &str| {
            json!({"text":"@Localised hi","fragments":[
                {"type":"mention","text":"@Localised","mention":{"user_id":user_id}},
                {"type":"text","text":" hi","mention":null}]})
        };
        assert!(mentions("2002", tagged("1001")));
        assert!(!mentions("2002", tagged("3003")));
    }

    #[test]
    fn a_line_with_no_broadcaster_mentions_no_one() {
        let text = notification(
            "channel.chat.message",
            json!({"chatter_user_name":"Viewer_One","message_id":"chat-1",
                "message":{"text":"hello","fragments":[{"type":"text","text":"hello"}]}}),
        );
        assert!(matches!(
            parse(&text, 77),
            Message::Notification(Item::Chat(ChatMessage { mention: false, .. }))
        ));
    }

    #[test]
    fn reads_moderation() {
        let removal = |kind: &str, event: Value| parse(&notification(kind, event), 77);
        assert_eq!(
            removal(
                "channel.chat.message_delete",
                json!({"broadcaster_user_id":"1001","target_user_id":"2002","message_id":"chat-1"})
            ),
            Message::Notification(Item::Removal(Removal::Line("chat-1".into())))
        );
        assert_eq!(
            removal(
                "channel.chat.clear_user_messages",
                json!({"broadcaster_user_id":"1001","target_user_id":"2002"})
            ),
            Message::Notification(Item::Removal(Removal::User {
                id: "meta-1".into(),
                user_id: "2002".into()
            }))
        );
        assert_eq!(
            removal("channel.chat.clear", json!({"broadcaster_user_id":"1001"})),
            Message::Notification(Item::Removal(Removal::All {
                id: "meta-1".into()
            }))
        );
    }

    #[test]
    fn reads_a_follow() {
        let text = notification(
            "channel.follow",
            json!({"user_id":"2002","user_login":"viewer_one","user_name":"Viewer_One",
                "broadcaster_user_id":"1001","followed_at":"2026-01-01T00:00:00Z"}),
        );
        assert_eq!(
            parse(&text, 77),
            event(EventKind::Follow, "Viewer_One", "followed")
        );
    }

    #[test]
    fn reads_subs_by_tier_and_skips_gifted_ones() {
        let sub = |tier: &str, gift: bool| {
            notification(
                "channel.subscribe",
                json!({"user_name":"Viewer_One","tier":tier,"is_gift":gift}),
            )
        };
        assert_eq!(
            parse(&sub("1000", false), 77),
            event(EventKind::Sub, "Viewer_One", "Tier 1")
        );
        assert_eq!(
            parse(&sub("2000", false), 77),
            event(EventKind::Sub, "Viewer_One", "Tier 2")
        );
        assert_eq!(
            parse(&sub("3000", false), 77),
            event(EventKind::Sub, "Viewer_One", "Tier 3")
        );
        assert_eq!(
            parse(&sub("prime", false), 77),
            event(EventKind::Sub, "Viewer_One", "Tier prime")
        );
        // The gifter's own event says it; each recipient's would repeat it.
        assert_eq!(parse(&sub("1000", true), 77), Message::Ignored);
    }

    #[test]
    fn reads_gifts_named_or_anonymous() {
        let named = notification(
            "channel.subscription.gift",
            json!({"user_name":"Viewer_Two","total":5,"tier":"1000","is_anonymous":false}),
        );
        assert_eq!(
            parse(&named, 77),
            event(EventKind::Gift, "Viewer_Two", "5 Tier 1 subs")
        );
        let anonymous = notification(
            "channel.subscription.gift",
            json!({"user_name":null,"total":1,"tier":"2000","is_anonymous":true}),
        );
        assert_eq!(
            parse(&anonymous, 77),
            event(EventKind::Gift, "Anonymous", "1 Tier 2 sub")
        );
    }

    #[test]
    fn reads_a_resub_with_and_without_a_message() {
        let resub = |text: &str| {
            notification(
                "channel.subscription.message",
                json!({"user_name":"Viewer_Three","tier":"1000","cumulative_months":14,
                    "message":{"text":text,"emotes":[]}}),
            )
        };
        assert_eq!(
            parse(&resub("still here"), 77),
            event(
                EventKind::Resub,
                "Viewer_Three",
                "Tier 1, 14 months: still here"
            )
        );
        assert_eq!(
            parse(&resub(""), 77),
            event(EventKind::Resub, "Viewer_Three", "Tier 1, 14 months")
        );
        let one_month = notification(
            "channel.subscription.message",
            json!({"user_name":"Viewer_Three","tier":"1000","cumulative_months":1}),
        );
        assert_eq!(
            parse(&one_month, 77),
            event(EventKind::Resub, "Viewer_Three", "Tier 1, 1 month")
        );
    }

    #[test]
    fn reads_a_raid() {
        let raid = |viewers: u64| {
            notification(
                "channel.raid",
                json!({"from_broadcaster_user_name":"Other_Channel",
                    "to_broadcaster_user_id":"1001","viewers":viewers}),
            )
        };
        assert_eq!(
            parse(&raid(42), 77),
            event(EventKind::Raid, "Other_Channel", "42 viewers")
        );
        assert_eq!(
            parse(&raid(1), 77),
            event(EventKind::Raid, "Other_Channel", "1 viewer")
        );
    }

    #[test]
    fn reads_cheers_named_or_anonymous() {
        let named = notification(
            "channel.cheer",
            json!({"is_anonymous":false,"user_name":"Viewer_Four","bits":100,"message":"Cheer100"}),
        );
        assert_eq!(
            parse(&named, 77),
            event(EventKind::Cheer, "Viewer_Four", "100 bits")
        );
        let anonymous = notification(
            "channel.cheer",
            json!({"is_anonymous":true,"user_name":null,"bits":1,"message":"Cheer1"}),
        );
        assert_eq!(
            parse(&anonymous, 77),
            event(EventKind::Cheer, "Anonymous", "1 bit")
        );
    }
}
