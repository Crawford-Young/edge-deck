//! Scripted stand-ins for the worker's transports, token store and sign-out mark.

use std::collections::VecDeque;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use super::http::{Http, Request, Response};
use super::mark::SignOutMark;
use super::socket::{Connect, Frame, Socket};
use super::store::{TokenStore, Tokens};

const WAIT: Duration = Duration::from_secs(5);

/// The route a request is answered from: its `grant_type` for token calls,
/// otherwise its URL without the query.
pub fn route_of(request: &Request) -> String {
    match request.form_value("grant_type") {
        Some(grant) => grant.to_string(),
        None => request
            .url
            .split('?')
            .next()
            .unwrap_or_default()
            .to_string(),
    }
}

type Reply = Result<Response, String>;

#[derive(Default)]
struct HttpInner {
    routes: Vec<(String, VecDeque<Reply>)>,
    /// Each request with when the worker made it.
    log: Vec<(Instant, Request)>,
}

impl HttpInner {
    fn push(&mut self, route: &str, reply: Reply) {
        match self.routes.iter_mut().find(|(r, _)| r == route) {
            Some((_, queue)) => queue.push_back(reply),
            None => self
                .routes
                .push((route.to_string(), VecDeque::from([reply]))),
        }
    }
}

fn response(status: u16, body: &str) -> Reply {
    Ok(Response {
        status,
        body: body.into(),
    })
}

/// Answers each route from its queue; the last reply repeats once the queue
/// is down to one. A route with no replies is a transport error.
#[derive(Clone, Default)]
pub struct FakeHttp {
    inner: Arc<Mutex<HttpInner>>,
}

impl FakeHttp {
    pub fn new() -> Self {
        Self::default()
    }

    fn push(&self, route: &str, reply: Reply) {
        self.inner.lock().unwrap().push(route, reply);
    }

    /// Queue `status` and `body` on `route`.
    pub fn reply(&self, route: &str, status: u16, body: &str) {
        self.push(route, response(status, body));
    }

    /// Queue a transport failure on `route`.
    pub fn fail(&self, route: &str, message: &str) {
        self.push(route, Err(message.into()));
    }

    /// Drop every queued reply on `route`, then queue `status` and `body`, with
    /// no request answered in between.
    pub fn set(&self, route: &str, status: u16, body: &str) {
        let mut inner = self.inner.lock().unwrap();
        inner.routes.retain(|(r, _)| r != route);
        inner.push(route, response(status, body));
    }

    pub fn transport(&self) -> Http {
        let inner = Arc::clone(&self.inner);
        Box::new(move |request| {
            let mut inner = inner.lock().unwrap();
            inner.log.push((Instant::now(), request.clone()));
            let route = route_of(request);
            match inner.routes.iter_mut().find(|(r, _)| *r == route) {
                Some((_, queue)) if queue.len() > 1 => queue.pop_front().unwrap(),
                Some((_, queue)) => queue.front().cloned().unwrap(),
                None => Err(format!("no reply scripted for {route}")),
            }
        })
    }

    /// Every request so far on `route`.
    pub fn requests(&self, route: &str) -> Vec<Request> {
        self.inner
            .lock()
            .unwrap()
            .log
            .iter()
            .filter(|(_, r)| route_of(r) == route)
            .map(|(_, r)| r.clone())
            .collect()
    }

    /// When each request on `route` was made.
    pub fn times(&self, route: &str) -> Vec<Instant> {
        self.inner
            .lock()
            .unwrap()
            .log
            .iter()
            .filter(|(_, r)| route_of(r) == route)
            .map(|(at, _)| *at)
            .collect()
    }

    pub fn count(&self, route: &str) -> usize {
        self.requests(route).len()
    }

    pub fn total(&self) -> usize {
        self.inner.lock().unwrap().log.len()
    }
}

/// One socket the worker opened: the URL it asked for and the server's end.
pub struct Conn {
    pub url: String,
    tx: Sender<Frame>,
    /// Dies with the worker's end of the socket.
    alive: Weak<()>,
    /// Told when the worker first reads the close.
    close_read: Receiver<Instant>,
}

impl Conn {
    pub fn send(&self, text: impl Into<String>) {
        let _ = self.tx.send(Frame::Text(text.into()));
    }

    /// Send a control frame, as a server's ping is read.
    pub fn ping(&self) {
        let _ = self.tx.send(Frame::Control);
    }

    /// Close from the server's end, keeping the `Conn` to watch the close.
    pub fn close(&self) {
        let _ = self.tx.send(Frame::Closed);
    }

    /// Wait until the worker has read this socket's close: when it did, on its
    /// own thread.
    pub fn until_close_read(&self) -> Instant {
        self.close_read
            .recv_timeout(WAIT)
            .expect("the close was never read")
    }

    /// Whether the worker still holds its end.
    pub fn is_open(&self) -> bool {
        self.alive.strong_count() > 0
    }
}

struct FakeSocket {
    rx: Receiver<Frame>,
    poll: Duration,
    _alive: Arc<()>,
    /// `None` once the close was read: it stays closed.
    close_read: Option<Sender<Instant>>,
}

impl Socket for FakeSocket {
    fn read(&mut self) -> Frame {
        if self.close_read.is_none() {
            return Frame::Closed;
        }
        match self.rx.recv_timeout(self.poll) {
            Ok(Frame::Closed) | Err(RecvTimeoutError::Disconnected) => {
                if let Some(read) = self.close_read.take() {
                    let _ = read.send(Instant::now());
                }
                Frame::Closed
            }
            Ok(frame) => frame,
            Err(RecvTimeoutError::Timeout) => Frame::Idle,
        }
    }
}

/// Frames waiting on each socket opened to a URL containing the text.
type Greetings = Arc<Mutex<Vec<(String, Vec<Frame>)>>>;

/// Hands each socket the worker opens to the test; dropping a `Conn` closes it.
pub struct FakeEventSub {
    conns: Receiver<Conn>,
    refuse: Arc<Mutex<Option<String>>>,
    /// When each dial was made.
    attempts: Arc<Mutex<Vec<Instant>>>,
    greetings: Greetings,
}

impl FakeEventSub {
    pub fn new(poll: Duration) -> (Self, Connect) {
        let (tx, conns) = mpsc::channel();
        let refuse = Arc::new(Mutex::new(None::<String>));
        let attempts = Arc::new(Mutex::new(Vec::new()));
        let greetings = Greetings::default();
        let (refused, tried) = (Arc::clone(&refuse), Arc::clone(&attempts));
        let greeted = Arc::clone(&greetings);
        let tx = Mutex::new(tx);
        let connect: Connect = Box::new(move |url| {
            tried.lock().unwrap().push(Instant::now());
            if let Some(message) = refused.lock().unwrap().clone() {
                return Err(message);
            }
            let (server, rx) = mpsc::channel();
            let alive = Arc::new(());
            let (read, close_read) = mpsc::channel();
            for (part, frames) in greeted.lock().unwrap().iter() {
                if url.contains(part.as_str()) {
                    for frame in frames {
                        let _ = server.send(frame.clone());
                    }
                }
            }
            let _ = tx.lock().unwrap().send(Conn {
                url: url.to_string(),
                tx: server,
                alive: Arc::downgrade(&alive),
                close_read,
            });
            Ok(Box::new(FakeSocket {
                rx,
                poll,
                _alive: alive,
                close_read: Some(read),
            }) as Box<dyn Socket>)
        });
        (
            Self {
                conns,
                refuse,
                attempts,
                greetings,
            },
            connect,
        )
    }

    /// Put `frames` on each socket opened from now on to a URL containing
    /// `part`, so the worker reads them however late the test thread runs.
    pub fn greet(&self, part: &str, frames: Vec<Frame>) {
        self.greetings
            .lock()
            .unwrap()
            .push((part.to_string(), frames));
    }

    /// The next socket the worker opens, failing the test after five seconds.
    pub fn accept(&self) -> Conn {
        self.conns.recv_timeout(WAIT).expect("no socket opened")
    }

    /// No socket opened within `wait`.
    pub fn assert_none(&self, wait: Duration) {
        if let Ok(conn) = self.conns.recv_timeout(wait) {
            panic!("unexpected socket to {}", conn.url);
        }
    }

    /// Refuse connections with `message` (or accept again with `None`).
    pub fn refuse(&self, message: Option<&str>) {
        *self.refuse.lock().unwrap() = message.map(String::from);
    }

    pub fn attempts(&self) -> usize {
        self.attempts.lock().unwrap().len()
    }

    /// When each dial was made.
    pub fn dialled(&self) -> Vec<Instant> {
        self.attempts.lock().unwrap().clone()
    }
}

/// Told when a held call starts, and what lets it finish.
type Hold = (Sender<()>, Receiver<()>);

#[derive(Default)]
struct StoreInner {
    tokens: Option<Tokens>,
    fail: Option<String>,
    fail_saves: Option<String>,
    fail_clears: Option<String>,
    held_save: Option<Hold>,
    held_clear: Option<Hold>,
    calls: usize,
}

/// In-memory tokens; clones share them, so a test can look inside.
#[derive(Clone, Default)]
pub struct MemoryStore {
    inner: Arc<Mutex<StoreInner>>,
}

impl MemoryStore {
    pub fn with(tokens: Option<Tokens>) -> Self {
        let store = Self::default();
        store.inner.lock().unwrap().tokens = tokens;
        store
    }

    pub fn tokens(&self) -> Option<Tokens> {
        self.inner.lock().unwrap().tokens.clone()
    }

    /// Fail every call with `message` (or stop failing with `None`).
    pub fn fail(&self, message: Option<&str>) {
        self.inner.lock().unwrap().fail = message.map(String::from);
    }

    /// Fail only `save` with `message` (or stop failing with `None`).
    pub fn fail_saves(&self, message: Option<&str>) {
        self.inner.lock().unwrap().fail_saves = message.map(String::from);
    }

    /// Hold the next `save`: the receiver hears it start, and it finishes once
    /// the sender is used.
    pub fn hold_save(&self) -> (Receiver<()>, Sender<()>) {
        let (started, starts) = mpsc::channel();
        let (release, held) = mpsc::channel();
        self.inner.lock().unwrap().held_save = Some((started, held));
        (starts, release)
    }

    /// `hold_save`, for the next `clear`.
    pub fn hold_clear(&self) -> (Receiver<()>, Sender<()>) {
        let (started, starts) = mpsc::channel();
        let (release, held) = mpsc::channel();
        self.inner.lock().unwrap().held_clear = Some((started, held));
        (starts, release)
    }

    /// Fail only `clear` with `message` (or stop failing with `None`).
    pub fn fail_clears(&self, message: Option<&str>) {
        self.inner.lock().unwrap().fail_clears = message.map(String::from);
    }

    pub fn calls(&self) -> usize {
        self.inner.lock().unwrap().calls
    }

    fn call<T>(&self, f: impl FnOnce(&mut Option<Tokens>) -> T) -> Result<T, String> {
        let mut inner = self.inner.lock().unwrap();
        inner.calls += 1;
        match inner.fail.clone() {
            Some(message) => Err(message),
            None => Ok(f(&mut inner.tokens)),
        }
    }
}

/// Say a held call has started, and wait for its release.
fn wait_out(hold: Option<Hold>) {
    if let Some((started, held)) = hold {
        let _ = started.send(());
        let _ = held.recv_timeout(WAIT);
    }
}

impl TokenStore for MemoryStore {
    fn load(&self) -> Result<Option<Tokens>, String> {
        self.call(|tokens| tokens.clone())
    }

    fn save(&self, tokens: &Tokens) -> Result<(), String> {
        let held = self.inner.lock().unwrap().held_save.take();
        wait_out(held);
        if let Some(message) = self.inner.lock().unwrap().fail_saves.clone() {
            return Err(message);
        }
        self.call(|stored| *stored = Some(tokens.clone()))
    }

    fn clear(&self) -> Result<(), String> {
        let held = self.inner.lock().unwrap().held_clear.take();
        wait_out(held);
        if let Some(message) = self.inner.lock().unwrap().fail_clears.clone() {
            return Err(message);
        }
        self.call(|stored| *stored = None)
    }
}

#[derive(Default)]
struct MarkInner {
    set: bool,
    calls: usize,
}

/// An in-memory sign-out mark; clones share it, so a test can look inside or
/// set it before the worker starts (a restart).
#[derive(Clone, Default)]
pub struct MemoryMark {
    inner: Arc<Mutex<MarkInner>>,
}

impl MemoryMark {
    /// A mark a refused sign-out left set.
    pub fn set_already() -> Self {
        let mark = Self::default();
        mark.inner.lock().unwrap().set = true;
        mark
    }

    pub fn calls(&self) -> usize {
        self.inner.lock().unwrap().calls
    }

    fn call<T>(&self, f: impl FnOnce(&mut bool) -> T) -> T {
        let mut inner = self.inner.lock().unwrap();
        inner.calls += 1;
        f(&mut inner.set)
    }
}

impl SignOutMark for MemoryMark {
    fn is_set(&self) -> bool {
        self.call(|set| *set)
    }

    fn set(&self) -> Result<(), String> {
        self.call(|set| *set = true);
        Ok(())
    }

    fn clear(&self) -> Result<(), String> {
        self.call(|set| *set = false);
        Ok(())
    }
}
