//! How chat lines and events join the published state.

use super::eventsub::Item;
use super::{EventKind, TwitchState};

/// Chat lines kept, oldest first.
pub const CHAT_LIMIT: usize = 200;
/// Follows kept, and as many of every other kind together, newest first: a
/// burst of follows never drops a raid or a gift.
pub const EVENTS_LIMIT: usize = 50;

/// Add `item` to `state`; `false` when it is already there (EventSub can
/// deliver a message twice) and nothing changed.
pub fn add(state: &mut TwitchState, item: Item) -> bool {
    match item {
        Item::Chat(line) => {
            if state.chat.iter().any(|c| c.id == line.id) {
                return false;
            }
            state.chat.push(line);
            let excess = state.chat.len().saturating_sub(CHAT_LIMIT);
            state.chat.drain(..excess);
        }
        Item::Event(event) => {
            if state.events.iter().any(|e| e.id == event.id) {
                return false;
            }
            state.events.insert(0, event);
            let (mut follows, mut others) = (0, 0);
            state.events.retain(|e| {
                let kept = match e.kind {
                    EventKind::Follow => &mut follows,
                    _ => &mut others,
                };
                *kept += 1;
                *kept <= EVENTS_LIMIT
            });
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::super::{Auth, ChatMessage, StreamEvent};
    use super::*;

    fn chat(id: usize) -> Item {
        Item::Chat(ChatMessage {
            id: format!("c{id}"),
            user: "viewer".into(),
            color: None,
            text: format!("line {id}"),
            at_ms: id as i64,
        })
    }

    fn event(id: usize) -> Item {
        event_of(EventKind::Follow, id)
    }

    fn event_of(kind: EventKind, id: usize) -> Item {
        Item::Event(StreamEvent {
            id: format!("e{id}"),
            kind,
            user: "viewer".into(),
            detail: "followed".into(),
            at_ms: id as i64,
        })
    }

    fn state() -> TwitchState {
        TwitchState::empty(Auth::SignedIn {
            login: "synthetic_streamer".into(),
        })
    }

    #[test]
    fn chat_keeps_the_last_two_hundred_oldest_first() {
        let mut state = state();
        for id in 0..205 {
            assert!(add(&mut state, chat(id)));
        }
        assert_eq!(state.chat.len(), CHAT_LIMIT);
        assert_eq!(state.chat.first().unwrap().id, "c5");
        assert_eq!(state.chat.last().unwrap().id, "c204");
        assert!(state.events.is_empty());
    }

    #[test]
    fn follows_keep_the_last_fifty_newest_first() {
        let mut state = state();
        for id in 0..55 {
            assert!(add(&mut state, event(id)));
        }
        assert_eq!(state.events.len(), EVENTS_LIMIT);
        assert_eq!(state.events.first().unwrap().id, "e54");
        assert_eq!(state.events.last().unwrap().id, "e5");
        assert!(state.chat.is_empty());
    }

    #[test]
    fn a_burst_of_follows_never_drops_another_kind() {
        let mut state = state();
        let others = [
            EventKind::Raid,
            EventKind::Gift,
            EventKind::Sub,
            EventKind::Resub,
            EventKind::Cheer,
        ];
        for (id, kind) in others.into_iter().enumerate() {
            assert!(add(&mut state, event_of(kind, id)));
        }
        for id in 100..200 {
            assert!(add(&mut state, event(id)));
        }
        assert_eq!(state.events.len(), EVENTS_LIMIT + others.len());
        assert_eq!(state.events.first().unwrap().id, "e199");
        let kept: Vec<_> = state.events[EVENTS_LIMIT..]
            .iter()
            .map(|e| e.kind)
            .collect();
        assert_eq!(kept, others.into_iter().rev().collect::<Vec<_>>());
    }

    #[test]
    fn the_other_kinds_share_a_limit_and_leave_the_follows_alone() {
        let mut state = state();
        assert!(add(&mut state, event(0)));
        for id in 1..=55 {
            let kind = if id % 2 == 0 {
                EventKind::Cheer
            } else {
                EventKind::Raid
            };
            assert!(add(&mut state, event_of(kind, id)));
        }
        assert_eq!(state.events.len(), EVENTS_LIMIT + 1);
        assert_eq!(state.events.first().unwrap().id, "e55");
        assert_eq!(state.events[EVENTS_LIMIT - 1].id, "e6");
        assert_eq!(state.events.last().unwrap().id, "e0");
    }

    #[test]
    fn a_redelivered_item_is_not_added_twice() {
        let mut state = state();
        assert!(add(&mut state, chat(1)));
        assert!(add(&mut state, event(1)));
        let before = state.clone();
        assert!(!add(&mut state, chat(1)));
        assert!(!add(&mut state, event(1)));
        assert_eq!(state, before);
    }
}
