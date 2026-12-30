//! How chat lines and events join the published state.

use super::eventsub::{Item, Removal};
use super::{EventKind, TwitchState};

/// Chat lines kept, oldest first.
pub const CHAT_LIMIT: usize = 200;
/// Clears remembered, so one delivered again is known.
pub const CLEARS_LIMIT: usize = 200;
/// Follows kept, and as many of every other kind together, newest first: a
/// burst of follows never drops a raid or a gift.
pub const EVENTS_LIMIT: usize = 50;

/// Add `ids` to `memory`, keeping its last `limit`.
fn remember(memory: &mut Vec<String>, ids: impl IntoIterator<Item = String>, limit: usize) {
    memory.extend(ids);
    let excess = memory.len().saturating_sub(limit);
    memory.drain(..excess);
}

/// Take the lines `removal` names out of the chat and remember their IDs, also
/// one for a line that has not arrived; `false` when it took nothing out. A
/// clear applies once: delivered again, it would take the lines sent since.
fn remove(state: &mut TwitchState, removal: Removal) -> bool {
    if let Removal::User { id, .. } | Removal::All { id } = &removal {
        if state.cleared.contains(id) {
            return false;
        }
        remember(&mut state.cleared, [id.clone()], CLEARS_LIMIT);
    }
    let known = |id: &String| state.removed.contains(id);
    let gone: Vec<String> = match &removal {
        Removal::Line(id) => (!known(id)).then(|| id.clone()).into_iter().collect(),
        Removal::User { user_id, .. } => state
            .chat
            .iter()
            .filter(|line| line.user_id == *user_id)
            .map(|line| line.id.clone())
            .collect(),
        Removal::All { .. } => state.chat.iter().map(|line| line.id.clone()).collect(),
    };
    state.chat.retain(|line| !gone.contains(&line.id));
    let changed = !gone.is_empty();
    remember(&mut state.removed, gone, CHAT_LIMIT);
    changed
}

/// Bring `item` into `state`; `false` when the feeds stay as they are: it is
/// already there (EventSub can deliver a message twice), a chat line moderation
/// removed, or a clear with nothing to take out.
pub fn add(state: &mut TwitchState, item: Item) -> bool {
    match item {
        Item::Chat(line) => {
            if state.chat.iter().any(|c| c.id == line.id) || state.removed.contains(&line.id) {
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
        Item::Removal(removal) => return remove(state, removal),
    }
    true
}

#[cfg(test)]
mod tests {
    use super::super::{Auth, ChatMessage, StreamEvent};
    use super::*;

    fn chat(id: usize) -> Item {
        chat_from("2002", id)
    }

    fn chat_from(user_id: &str, id: usize) -> Item {
        Item::Chat(ChatMessage {
            id: format!("c{id}"),
            user_id: user_id.into(),
            user: "viewer".into(),
            color: None,
            text: format!("line {id}"),
            mention: false,
            at_ms: id as i64,
        })
    }

    fn delete(id: usize) -> Item {
        Item::Removal(Removal::Line(format!("c{id}")))
    }

    fn clear_user(id: &str, user_id: &str) -> Item {
        Item::Removal(Removal::User {
            id: id.into(),
            user_id: user_id.into(),
        })
    }

    fn clear_all(id: &str) -> Item {
        Item::Removal(Removal::All { id: id.into() })
    }

    fn ids(state: &TwitchState) -> Vec<&str> {
        state.chat.iter().map(|line| line.id.as_str()).collect()
    }

    /// Lines 1 to 4, odd ones from 2002 and even ones from 3003, and an event.
    fn busy() -> TwitchState {
        let mut state = state();
        for id in 1..=4 {
            add(
                &mut state,
                chat_from(if id % 2 == 1 { "2002" } else { "3003" }, id),
            );
        }
        add(&mut state, event(1));
        state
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

    #[test]
    fn a_delete_removes_its_line_only() {
        let mut state = busy();
        assert!(add(&mut state, delete(2)));
        assert_eq!(ids(&state), ["c1", "c3", "c4"]);
        assert_eq!(state.events.len(), 1);
    }

    #[test]
    fn a_user_clear_removes_every_line_of_theirs_and_no_one_elses() {
        let mut state = busy();
        assert!(add(&mut state, clear_user("m1", "2002")));
        assert_eq!(ids(&state), ["c2", "c4"]);
        assert_eq!(state.events.len(), 1);
        // Someone with no lines here: nothing to do.
        assert!(!add(&mut state, clear_user("m2", "4004")));
        assert_eq!(ids(&state), ["c2", "c4"]);
        // They may chat again after a timeout.
        assert!(add(&mut state, chat_from("2002", 5)));
        assert_eq!(ids(&state), ["c2", "c4", "c5"]);
    }

    #[test]
    fn a_chat_clear_removes_every_line_and_no_event() {
        let mut state = busy();
        assert!(add(&mut state, clear_all("m1")));
        assert!(state.chat.is_empty());
        assert_eq!(state.events.len(), 1);
        assert!(!add(&mut state, clear_all("m2")));
    }

    #[test]
    fn a_clear_delivered_again_spares_the_lines_since() {
        for clear in [clear_all("m1"), clear_user("m1", "2002")] {
            let mut state = state();
            add(&mut state, chat(1));
            assert!(add(&mut state, clear.clone()));
            add(&mut state, chat(2));
            let before = state.clone();
            assert!(!add(&mut state, clear));
            assert_eq!(state, before);
        }
    }

    #[test]
    fn a_clear_that_found_no_line_is_remembered_too() {
        let mut state = state();
        assert!(!add(&mut state, clear_user("m1", "2002")));
        assert!(!add(&mut state, clear_all("m2")));
        add(&mut state, chat(1));
        assert!(!add(&mut state, clear_user("m1", "2002")));
        assert!(!add(&mut state, clear_all("m2")));
        assert_eq!(ids(&state), ["c1"]);
    }

    #[test]
    fn the_lines_a_clear_removes_never_push_it_out_of_memory() {
        let mut state = state();
        for id in 0..CHAT_LIMIT {
            add(&mut state, chat(id));
        }
        assert!(add(&mut state, clear_all("m1")));
        for id in 0..CHAT_LIMIT {
            add(&mut state, delete(CHAT_LIMIT + id));
        }
        add(&mut state, chat(CHAT_LIMIT * 2));
        assert!(!add(&mut state, clear_all("m1")));
        assert_eq!(state.chat.len(), 1);
    }

    #[test]
    fn only_the_latest_clears_are_remembered() {
        let mut state = state();
        for id in 0..CLEARS_LIMIT + 5 {
            add(&mut state, clear_user(&format!("m{id}"), "2002"));
        }
        assert_eq!(state.cleared.len(), CLEARS_LIMIT);
        assert_eq!(state.cleared.first().unwrap(), "m5");
    }

    #[test]
    fn a_removed_line_delivered_again_stays_removed() {
        let mut state = busy();
        add(&mut state, delete(1));
        add(&mut state, clear_user("m1", "3003"));
        add(&mut state, clear_all("m2"));
        for id in 1..=4 {
            assert!(!add(&mut state, chat(id)), "c{id}");
        }
        assert!(state.chat.is_empty());
    }

    #[test]
    fn a_delete_that_beats_its_line_still_removes_it() {
        // Separate subscriptions: a bot's delete can arrive first.
        let mut state = state();
        assert!(add(&mut state, delete(1)));
        assert!(!add(&mut state, delete(1)));
        assert!(!add(&mut state, chat(1)));
        assert!(add(&mut state, chat(2)));
        assert_eq!(ids(&state), ["c2"]);
    }

    #[test]
    fn only_the_latest_removals_are_remembered() {
        let mut state = state();
        for id in 0..CHAT_LIMIT + 5 {
            add(&mut state, delete(id));
        }
        assert_eq!(state.removed.len(), CHAT_LIMIT);
        assert_eq!(state.removed.first().unwrap(), "c5");
    }
}
