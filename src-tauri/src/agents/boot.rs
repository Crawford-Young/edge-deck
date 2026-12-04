//! The Code engine's start, off the Tauri setup thread.
//!
//! `Engine::start` opens the store, and a store open can re-read every
//! rollup once (a strate-core `ROLLUP_VERSION` bump), so the start runs on a
//! thread of its own and the window is placed meanwhile. Until it settles,
//! [`Boot::reader`] is `Ok(None)`, which `code_snapshot` returns as `null`:
//! the webview's loading state. Once it settles, `on_settled` runs after the
//! new state is published, so the `code-changed` it emits makes the webview
//! read the engine's store, or its start error.

use std::any::Any;
use std::io;
use std::panic::{self, AssertUnwindSafe};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;

use strate_core::engine::Engine;

use super::Reader;

/// An engine the app stops on exit.
pub trait Halt: Send + 'static {
    fn halt(self);
}

impl Halt for Engine {
    fn halt(self) {
        self.stop();
    }
}

/// Where the start stands.
enum State<E> {
    /// The engine is still starting (its store may be re-reading rollups).
    Starting,
    /// Up: its store's reader, and the engine until [`Boot::stop`] takes it.
    Up {
        reader: Arc<Reader>,
        engine: Option<E>,
    },
    /// It did not start; the message is every read's error.
    Failed(String),
}

struct Inner<E> {
    state: State<E>,
    /// Set by [`Boot::stop`]; an engine that arrives later is halted at once.
    stopped: bool,
}

/// The engine's start, shared by its start thread and the app's commands.
pub struct Boot<E> {
    inner: Arc<Mutex<Inner<E>>>,
}

impl<E> Clone for Boot<E> {
    fn clone(&self) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
        }
    }
}

impl<E: Halt> Default for Boot<E> {
    fn default() -> Self {
        Self::new()
    }
}

impl<E: Halt> Boot<E> {
    /// Not started yet: reads are `Ok(None)`.
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                state: State::Starting,
                stopped: false,
            })),
        }
    }

    /// Runs `start` (the engine and its store's path) on a thread of its own
    /// and returns at once. When it returns, its engine or error is
    /// published and then `on_settled` runs, so a read it prompts sees the
    /// new state. A `start` that panics, or a thread that does not spawn,
    /// settles the same way as an error. After a [`stop`](Self::stop),
    /// nothing is published: an engine that arrives is halted at once and
    /// `on_settled` never runs.
    pub fn start<S, F>(&self, start: S, on_settled: F)
    where
        S: FnOnce() -> Result<(PathBuf, E), String> + Send + 'static,
        F: Fn() + Send + Sync + 'static,
    {
        self.start_on(
            |job| {
                thread::Builder::new()
                    .name("code-engine-start".into())
                    .spawn(job)
                    .map(drop)
            },
            start,
            on_settled,
        );
    }

    /// [`start`](Self::start) with the thread spawn passed in.
    fn start_on<S, F>(
        &self,
        spawn: impl FnOnce(Box<dyn FnOnce() + Send>) -> io::Result<()>,
        start: S,
        on_settled: F,
    ) where
        S: FnOnce() -> Result<(PathBuf, E), String> + Send + 'static,
        F: Fn() + Send + Sync + 'static,
    {
        // Shared, because a spawn that fails drops the job holding it.
        let on_settled = Arc::new(on_settled);
        let settled = Arc::clone(&on_settled);
        let boot = self.clone();
        let job = move || {
            let started = panic::catch_unwind(AssertUnwindSafe(start))
                .unwrap_or_else(|payload| Err(panic_message(&*payload)));
            boot.settle(started, &*settled);
        };
        if let Err(error) = spawn(Box::new(job)) {
            let error = format!("the Code engine did not start: no thread for it: {error}");
            self.settle(Err(error), &*on_settled);
        }
    }

    fn settle(&self, started: Result<(PathBuf, E), String>, on_settled: impl FnOnce()) {
        let mut inner = self.lock();
        if inner.stopped {
            drop(inner);
            if let Ok((_, engine)) = started {
                engine.halt();
            }
            return;
        }
        inner.state = match started {
            Ok((db, engine)) => State::Up {
                reader: Arc::new(Reader::new(db)),
                engine: Some(engine),
            },
            Err(error) => State::Failed(error),
        };
        drop(inner);
        on_settled();
    }

    /// The reader for the engine's store: `Ok(None)` while it starts, the
    /// start error once it failed.
    pub fn reader(&self) -> Result<Option<Arc<Reader>>, String> {
        match &self.lock().state {
            State::Starting => Ok(None),
            State::Up { reader, .. } => Ok(Some(Arc::clone(reader))),
            State::Failed(error) => Err(error.clone()),
        }
    }

    /// Halts an engine that is up, or marks a start in flight to halt its
    /// engine when it arrives; it does not wait for that start. Safe to call
    /// more than once.
    pub fn stop(&self) {
        let engine = {
            let mut inner = self.lock();
            inner.stopped = true;
            match &mut inner.state {
                State::Up { engine, .. } => engine.take(),
                State::Starting | State::Failed(_) => None,
            }
        };
        if let Some(engine) = engine {
            engine.halt();
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner<E>> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// A panicked start's error: its message when it has one.
fn panic_message(payload: &(dyn Any + Send)) -> String {
    let prefix = "the Code engine did not start: its start panicked";
    match payload
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
    {
        Some(detail) => format!("{prefix}: {detail}"),
        None => prefix.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
    use std::time::Duration;

    const WAIT: Duration = Duration::from_secs(5);
    const QUIET: Duration = Duration::from_millis(200);

    /// A fake engine that reports its halt.
    struct Fake(Sender<&'static str>);

    impl Halt for Fake {
        fn halt(self) {
            let _ = self.0.send("halted");
        }
    }

    fn db() -> PathBuf {
        PathBuf::from("/app-data/edge-deck/edge-deck-agents.db")
    }

    /// A start that waits for `release` before it returns `result`.
    fn gated(
        result: Result<(), String>,
        events: Sender<&'static str>,
    ) -> (
        Sender<()>,
        impl FnOnce() -> Result<(PathBuf, Fake), String> + Send + 'static,
    ) {
        let (release, gate) = mpsc::channel::<()>();
        let start = move || {
            gate.recv_timeout(WAIT)
                .expect("the test releases the start");
            result.map(|()| (db(), Fake(events)))
        };
        (release, start)
    }

    fn next(rx: &Receiver<&'static str>) -> &'static str {
        rx.recv_timeout(WAIT).expect("an event within WAIT")
    }

    /// No event within QUIET; every sender gone means none can come either.
    fn quiet(rx: &Receiver<&'static str>) {
        match rx.recv_timeout(QUIET) {
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => {}
            Ok(event) => panic!("unexpected {event}"),
        }
    }

    #[test]
    fn a_new_boot_reads_nothing_yet() {
        let boot: Boot<Fake> = Boot::default();
        assert_eq!(boot.reader().map(|r| r.is_some()), Ok(false));
    }

    #[test]
    fn the_start_returns_at_once_and_reads_nothing_until_the_engine_is_up() {
        let (tx, rx) = mpsc::channel();
        let (release, start) = gated(Ok(()), tx.clone());
        let boot = Boot::new();
        boot.start(start, move || {
            let _ = tx.send("settled");
        });
        assert_eq!(
            boot.reader().map(|r| r.is_some()),
            Ok(false),
            "a read while the engine starts is the loading state, not an error"
        );
        quiet(&rx);
        release.send(()).expect("start is waiting");
        assert_eq!(next(&rx), "settled");
        assert_eq!(boot.reader().map(|r| r.is_some()), Ok(true));
    }

    #[test]
    fn on_settled_runs_after_the_reader_is_published() {
        let (tx, rx) = mpsc::channel();
        let (release, start) = gated(Ok(()), tx.clone());
        let boot = Boot::new();
        let seen = boot.clone();
        boot.start(start, move || {
            // The read this event prompts must already see the engine.
            let up = seen.reader().map(|r| r.is_some());
            let _ = tx.send(if up == Ok(true) { "up" } else { "not up" });
        });
        release.send(()).expect("start is waiting");
        assert_eq!(next(&rx), "up");
    }

    #[test]
    fn a_failed_start_is_every_later_reads_error() {
        let (tx, rx) = mpsc::channel();
        let (release, start) = gated(Err("the Code engine did not start: no".into()), tx.clone());
        let boot = Boot::new();
        boot.start(start, move || {
            let _ = tx.send("settled");
        });
        release.send(()).expect("start is waiting");
        assert_eq!(
            next(&rx),
            "settled",
            "a failure settles too, so the error shows"
        );
        for _ in 0..2 {
            assert_eq!(
                boot.reader().map(|r| r.is_some()),
                Err("the Code engine did not start: no".to_string())
            );
        }
        boot.stop();
        quiet(&rx);
    }

    #[test]
    fn stop_halts_an_engine_that_is_up_once() {
        let (tx, rx) = mpsc::channel();
        let (release, start) = gated(Ok(()), tx.clone());
        let boot = Boot::new();
        boot.start(start, move || {
            let _ = tx.send("settled");
        });
        release.send(()).expect("start is waiting");
        assert_eq!(next(&rx), "settled");
        boot.stop();
        assert_eq!(next(&rx), "halted");
        boot.stop();
        quiet(&rx);
    }

    #[test]
    fn a_stop_while_starting_halts_the_engine_when_it_arrives_and_never_settles() {
        let (tx, rx) = mpsc::channel();
        let (release, start) = gated(Ok(()), tx.clone());
        let boot = Boot::new();
        boot.start(start, move || {
            let _ = tx.send("settled");
        });
        boot.stop();
        release.send(()).expect("start is waiting");
        assert_eq!(next(&rx), "halted");
        quiet(&rx);
        assert_eq!(boot.reader().map(|r| r.is_some()), Ok(false));
    }

    #[test]
    fn a_stop_while_starting_then_a_failed_start_neither_halts_nor_settles() {
        let (tx, rx) = mpsc::channel();
        let (release, start) = gated(Err("no".into()), tx.clone());
        let boot = Boot::new();
        boot.start(start, move || {
            let _ = tx.send("settled");
        });
        boot.stop();
        release.send(()).expect("start is waiting");
        quiet(&rx);
        assert_eq!(boot.reader().map(|r| r.is_some()), Ok(false));
    }

    #[test]
    fn a_start_that_panics_fails_with_its_message_and_settles() {
        let (tx, rx) = mpsc::channel();
        let boot: Boot<Fake> = Boot::new();
        boot.start(
            || panic!("the store exploded"),
            move || {
                let _ = tx.send("settled");
            },
        );
        assert_eq!(
            next(&rx),
            "settled",
            "a panic settles too, so the error shows"
        );
        assert_eq!(
            boot.reader().map(|r| r.is_some()),
            Err(
                "the Code engine did not start: its start panicked: the store exploded".to_string()
            )
        );
    }

    #[test]
    fn a_start_thread_that_does_not_spawn_fails_with_its_error_and_settles() {
        let (tx, rx) = mpsc::channel();
        let ran = tx.clone();
        let boot: Boot<Fake> = Boot::new();
        boot.start_on(
            |_job| Err(io::Error::other("no threads left")),
            move || {
                let _ = ran.send("ran");
                Err("unreachable".into())
            },
            move || {
                let _ = tx.send("settled");
            },
        );
        assert_eq!(next(&rx), "settled");
        assert_eq!(
            boot.reader().map(|r| r.is_some()),
            Err("the Code engine did not start: no thread for it: no threads left".to_string())
        );
        quiet(&rx);
    }

    #[test]
    fn a_panic_message_reads_a_formatted_or_unknown_payload() {
        let detail = String::from("a formatted panic");
        let formatted: Box<dyn Any + Send> = Box::new(detail);
        assert_eq!(
            panic_message(&*formatted),
            "the Code engine did not start: its start panicked: a formatted panic"
        );
        let unknown: Box<dyn Any + Send> = Box::new(7_u8);
        assert_eq!(
            panic_message(&*unknown),
            "the Code engine did not start: its start panicked"
        );
    }
}
