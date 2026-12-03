//! How chat lines and events join the published state.

use super::TwitchState;
use super::eventsub::Item;

/// Chat lines kept, oldest first.
pub const CHAT_LIMIT: usize = 200;
/// Events kept, newest first.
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
            state.events.truncate(EVENTS_LIMIT);
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::super::{Auth, ChatMessage, EventKind, StreamEvent};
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
        Item::Event(StreamEvent {
            id: format!("e{id}"),
            kind: EventKind::Follow,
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
    fn events_keep_the_last_fifty_newest_first() {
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
