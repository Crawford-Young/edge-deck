//! The worker thread: sign-in, the EventSub session, the viewer poll, and the
//! shared state it publishes.

use std::cell::{Cell, RefCell};
use std::mem;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::auth::{self, Device, Poll, Refreshed, User};
use super::eventsub::{self, EVENTSUB_URL, Message as EventSub};
use super::feed;
use super::helix;
use super::http::{Http, Request, Response};
use super::mark::SignOutMark;
use super::socket::{Connect, Frame, Socket};
use super::store::{TokenStore, Tokens};
use super::{Auth, Refusal, TwitchState};

/// Failed viewer polls in a row that clear the count; fewer keep the last one.
const VIEWER_POLL_FAILURES: u32 = 3;

/// Clocks for the worker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Timing {
    /// One second as Twitch counts it: the device poll interval, its
    /// `slow_down` step, the code lifetime and the keepalive timeout are in
    /// these. Tests shrink it.
    pub second: Duration,
    /// Grace past the keepalive timeout before the session counts as dead.
    pub keepalive_slack: Duration,
    /// How long a welcomed and subscribed session must hold before its errors
    /// stop counting toward the backoff; one that ends sooner reconnects after
    /// a backoff.
    pub stable_after: Duration,
    /// How long a new socket may take to send `session_welcome`.
    pub welcome_timeout: Duration,
    /// How often the viewer count is read while signed in.
    pub viewers_every: Duration,
    /// How often the access token is re-validated while signed in (Twitch
    /// asks apps to do this hourly).
    pub validate_every: Duration,
    /// First retry delay after an error; doubles per consecutive error.
    pub backoff_base: Duration,
    /// Retry delay cap.
    pub backoff_max: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            second: Duration::from_secs(1),
            keepalive_slack: Duration::from_secs(2),
            stable_after: Duration::from_secs(30),
            welcome_timeout: Duration::from_secs(10),
            viewers_every: Duration::from_secs(30),
            validate_every: Duration::from_secs(60 * 60),
            backoff_base: Duration::from_secs(1),
            backoff_max: Duration::from_secs(60),
        }
    }
}

/// Delay before the next attempt after `failures` consecutive errors.
pub fn backoff(timing: &Timing, failures: u32) -> Duration {
    timing
        .backoff_base
        .saturating_mul(2u32.saturating_pow(failures))
        .min(timing.backoff_max)
}

/// Everything the worker talks to.
pub struct Deps {
    /// `None` until the app is registered: the state stays `not-configured`.
    pub client_id: Option<String>,
    pub http: Http,
    pub connect: Connect,
    pub store: Box<dyn TokenStore>,
    /// Remembers an unfinished sign-out across restarts.
    pub mark: Arc<dyn SignOutMark>,
    /// Wall-clock milliseconds, for timestamps the webview shows.
    pub now_ms: Box<dyn Fn() -> i64 + Send>,
    pub timing: Timing,
}

/// Lock, recovering the data if a holder panicked: the values stay valid.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Command {
    SignIn,
    SignOut,
}

#[derive(Default)]
struct Control {
    stopped: bool,
    sign_out: bool,
    /// Sent after any waiting sign-out, so taken after it.
    sign_in: bool,
}

impl Control {
    /// The next command: a sign-out goes first, so a sign-in sent after it
    /// can't drop it.
    fn take(&mut self) -> Option<Command> {
        if mem::take(&mut self.sign_out) {
            Some(Command::SignOut)
        } else {
            mem::take(&mut self.sign_in).then_some(Command::SignIn)
        }
    }
}

struct Shared {
    state: Mutex<TwitchState>,
    control: Mutex<Control>,
    wake: Condvar,
}

impl Shared {
    /// Leave `command` for the worker. A sign-out cancels a waiting sign-in.
    fn command(&self, command: Command) {
        {
            let mut control = lock(&self.control);
            control.sign_in = command == Command::SignIn;
            control.sign_out |= command == Command::SignOut;
        }
        self.wake.notify_all();
    }
}

/// Owns the worker thread. Dropping it (or `stop`) ends the thread.
pub struct Twitch {
    shared: Arc<Shared>,
    worker: Mutex<Option<JoinHandle<()>>>,
    /// The worker's, for a stop with a sign-out waiting; `None` when not
    /// configured.
    mark: Option<Arc<dyn SignOutMark>>,
}

impl Twitch {
    /// Start the worker. `sink` gets each new state, only when it differs from
    /// the last one.
    pub fn spawn<S>(deps: Deps, sink: S) -> Self
    where
        S: Fn(TwitchState) + Send + 'static,
    {
        // Read the store before the thread starts, so no saved tokens reads
        // signed-out at once and saved ones read checking until they validate.
        // A sign-out left unfinished before a restart is finished instead.
        let first = deps.client_id.as_ref().map(|_| {
            if deps.mark.is_set() {
                forget(deps.store.as_ref(), deps.mark.as_ref())
            } else {
                saved(deps.store.as_ref())
            }
        });
        let initial = match &first {
            None => Auth::NotConfigured,
            Some(Phase::SignedOut) => Auth::SignedOut,
            Some(Phase::SignOutFailed(message)) => Auth::SignOutFailed {
                message: message.clone(),
            },
            Some(_) => Auth::Checking,
        };
        let shared = Arc::new(Shared {
            state: Mutex::new(TwitchState::empty(initial)),
            control: Mutex::new(Control::default()),
            wake: Condvar::new(),
        });
        let mark = first.is_some().then(|| Arc::clone(&deps.mark));
        let worker_shared = Arc::clone(&shared);
        let worker = thread::Builder::new()
            .name("twitch".into())
            .spawn(move || work(&worker_shared, deps, first, &sink))
            .expect("spawn the Twitch thread");
        Self {
            shared,
            worker: Mutex::new(Some(worker)),
            mark,
        }
    }

    pub fn current(&self) -> TwitchState {
        lock(&self.shared.state).clone()
    }

    /// Start the device code flow (or a fresh code, when one is pending);
    /// while unavailable, retry the saved tokens at once instead.
    pub fn sign_in(&self) {
        self.shared.command(Command::SignIn);
    }

    /// Forget the tokens and the feeds.
    pub fn sign_out(&self) {
        self.shared.command(Command::SignOut);
    }

    /// Ask the worker to stop and wait for it. Safe to call more than once.
    /// A Twitch call in flight finishes (or times out) first, and no other
    /// starts; then a waiting sign-out is carried out, or rotated tokens the
    /// store refused get one last save. The sign-out is marked before the wait,
    /// so the next start finishes it if the app is killed meanwhile.
    pub fn stop(&self) {
        {
            // Marked under the lock: the worker can't take the sign-out, and
            // clear the mark, before it is set.
            let mut control = lock(&self.shared.control);
            control.stopped = true;
            if control.sign_out
                && let Some(mark) = &self.mark
            {
                let _ = mark.set();
            }
        }
        self.shared.wake.notify_all();
        if let Some(worker) = lock(&self.worker).take() {
            let _ = worker.join();
        }
    }
}

impl Drop for Twitch {
    fn drop(&mut self) {
        self.stop();
    }
}

/// What woke a wait.
enum Wake {
    Stop,
    Command(Command),
    Timeout,
}

impl Shared {
    /// Wait for a stop or a command, at most `delay` (`None`: no limit).
    fn wait(&self, delay: Option<Duration>) -> Wake {
        let deadline = delay.map(|d| Instant::now() + d);
        let mut control = lock(&self.control);
        loop {
            if control.stopped {
                return Wake::Stop;
            }
            if let Some(command) = control.take() {
                return Wake::Command(command);
            }
            control = match deadline {
                None => self
                    .wake
                    .wait(control)
                    .unwrap_or_else(PoisonError::into_inner),
                Some(deadline) => {
                    let left = deadline.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        return Wake::Timeout;
                    }
                    self.wake
                        .wait_timeout(control, left)
                        .unwrap_or_else(PoisonError::into_inner)
                        .0
                }
            };
        }
    }

    /// Whether a stop or a sign-out is waiting; takes neither.
    fn leaving(&self) -> bool {
        let control = lock(&self.control);
        control.stopped || control.sign_out
    }

    /// Take a waiting sign-out, even once stopped; whether there was one.
    fn take_sign_out(&self) -> bool {
        mem::take(&mut lock(&self.control).sign_out)
    }

    /// Whether the app is exiting.
    fn stopped(&self) -> bool {
        lock(&self.control).stopped
    }

    /// A stop or command already waiting, without blocking.
    fn poll(&self) -> Wake {
        self.wait(Some(Duration::ZERO))
    }

    /// Apply `change` and hand the result to `sink`, only if it changed.
    fn update(&self, change: impl FnOnce(&mut TwitchState), sink: &dyn Fn(TwitchState)) {
        let next = {
            let mut state = lock(&self.state);
            let before = state.clone();
            change(&mut state);
            (*state != before).then(|| state.clone())
        };
        if let Some(next) = next {
            sink(next);
        }
    }
}

/// Where the worker is.
enum Phase {
    SignedOut,
    /// Ask Twitch for a device code.
    StartDevice,
    Pending(Device),
    SignedIn(Tokens),
    /// The device flow failed: sign-in starts a new code. It stays until then
    /// when no tokens are saved.
    Error(String),
    /// A session or the credential store failed: the saved tokens are kept
    /// and retried, and sign-in retries them at once.
    Unavailable(String),
    /// The store refused to delete the tokens on sign-out, or once Twitch
    /// refused them: sign-out tries again, sign-in starts a new code.
    SignOutFailed(String),
}

/// Why a call that needs the tokens gave up.
enum Fail {
    /// Twitch no longer accepts them, or the user signed out during the call:
    /// where forgetting them put us.
    Revoked(Phase),
    /// The store refused the rotated pair, now in `Worker::unsaved`. It ends
    /// the session on every path, so the failure shows and the save is retried.
    Unsaved(String),
    Error(String),
}

impl From<Fail> for Phase {
    fn from(fail: Fail) -> Self {
        match fail {
            Fail::Revoked(phase) => phase,
            Fail::Unsaved(message) | Fail::Error(message) => Phase::Unavailable(message),
        }
    }
}

struct Worker<'a> {
    shared: &'a Shared,
    sink: &'a dyn Fn(TwitchState),
    client_id: String,
    http: Http,
    connect: Connect,
    store: Box<dyn TokenStore>,
    mark: Arc<dyn SignOutMark>,
    now_ms: Box<dyn Fn() -> i64 + Send>,
    timing: Timing,
    /// Consecutive errors, for the backoff; reset once a session has held for
    /// `Timing::stable_after`.
    failures: u32,
    /// Consecutive failed viewer polls.
    viewer_failures: u32,
    /// Rotated tokens the store refused; used (and saved) before the store's.
    unsaved: RefCell<Option<Tokens>>,
    /// The user signed out, or Twitch refused the tokens, but the store kept
    /// them: every path that would read them retries the delete instead, until
    /// a new sign-in's are saved. `mark` carries it across a restart.
    forget: Cell<bool>,
}

/// Most frames read off a replaced socket before it is dropped.
const DRAIN_FRAMES: usize = 1000;

/// Twitch's `message` for a refused call, else its status.
fn refusal_reason(response: &Response) -> String {
    serde_json::from_str::<serde_json::Value>(&response.body)
        .ok()
        .and_then(|body| body.get("message")?.as_str().map(String::from))
        .unwrap_or_else(|| format!("HTTP {}", response.status))
}

/// List a revoked `subscription` with the refused ones, once however often
/// Twitch says so: it brings nothing more until the next session asks again.
fn refuse(state: &mut TwitchState, subscription: String, status: &str) {
    if !state.refused.iter().any(|r| r.subscription == subscription) {
        state.refused.push(Refusal {
            subscription,
            reason: status.replace('_', " "),
        });
    }
}

/// The socket that replaces the current one once that one is read dry.
struct Welcomed {
    socket: Box<dyn Socket>,
    /// Its keepalive window.
    window: Duration,
    /// Frames the old socket may still deliver, so one that never falls quiet
    /// cannot hold up the switch.
    left: usize,
}

/// Where the saved tokens put us.
fn saved(store: &dyn TokenStore) -> Phase {
    match store.load() {
        Ok(Some(tokens)) => Phase::SignedIn(tokens),
        Ok(None) => Phase::SignedOut,
        Err(message) => Phase::Unavailable(message),
    }
}

/// Delete the tokens: signed out, and the mark cleared; if the store refuses,
/// the mark is set so a restart retries the delete. A mark that cannot be
/// written still holds for this run (`Worker::forget`).
fn forget(store: &dyn TokenStore, mark: &dyn SignOutMark) -> Phase {
    match store.clear() {
        Ok(()) => {
            let _ = mark.clear();
            Phase::SignedOut
        }
        Err(message) => {
            let _ = mark.set();
            Phase::SignOutFailed(message)
        }
    }
}

/// `first`: where the saved tokens put us; `None` when not configured.
fn work(shared: &Shared, deps: Deps, first: Option<Phase>, sink: &dyn Fn(TwitchState)) {
    let Deps {
        client_id,
        http,
        connect,
        store,
        mark,
        now_ms,
        timing,
    } = deps;
    let (Some(client_id), Some(first)) = (client_id, first) else {
        // Not configured: nothing to do but wait for the stop.
        while !matches!(shared.wait(None), Wake::Stop) {}
        return;
    };
    let forget = matches!(first, Phase::SignOutFailed(_));
    let mut worker = Worker {
        shared,
        sink,
        client_id,
        http,
        connect,
        store,
        mark,
        now_ms,
        timing,
        failures: 0,
        viewer_failures: 0,
        unsaved: RefCell::new(None),
        forget: Cell::new(forget),
    };
    let mut phase = first;
    while let Some(next) = worker.step(phase) {
        phase = next;
    }
    worker.finish();
}

impl Worker<'_> {
    /// `n` Twitch seconds.
    fn secs(&self, n: u64) -> Duration {
        self.timing
            .second
            .saturating_mul(u32::try_from(n).unwrap_or(u32::MAX))
    }

    /// Show `auth`; any but signed in also clears the viewer count.
    fn set_auth(&self, auth: Auth) {
        self.shared.update(
            |state| {
                if !matches!(auth, Auth::SignedIn { .. }) {
                    state.viewers = None;
                }
                state.auth = auth;
            },
            self.sink,
        );
    }

    /// `auth` with the feeds and viewer count cleared.
    fn reset(&self, auth: Auth) {
        self.shared
            .update(|state| *state = TwitchState::empty(auth), self.sink);
    }

    /// Every request to Twitch goes through here: none starts once stopped.
    fn call(&self, request: &Request) -> Result<Response, String> {
        self.unless_stopped()?;
        (self.http)(request)
    }

    /// `call`, for a socket.
    fn dial(&self, url: &str) -> Result<Box<dyn Socket>, String> {
        self.unless_stopped()?;
        (self.connect)(url)
    }

    /// An error once stopped; never shown, as `step` runs no phase then.
    fn unless_stopped(&self) -> Result<(), String> {
        if self.shared.stopped() {
            return Err("edge-deck is closing".into());
        }
        Ok(())
    }

    /// Where the tokens put us: rotated ones the store could not take (saved
    /// now, or kept for the next try), else the saved ones; after a refused
    /// delete, none: it is retried.
    fn saved(&self) -> Phase {
        if self.forget.get() {
            return self.sign_out();
        }
        let unsaved = self.unsaved.take();
        match unsaved {
            Some(tokens) => match self.store.save(&tokens) {
                Ok(()) => Phase::SignedIn(tokens),
                Err(message) => {
                    *self.unsaved.borrow_mut() = Some(tokens);
                    Phase::Unavailable(message)
                }
            },
            None => saved(self.store.as_ref()),
        }
    }

    /// Forget the tokens; if the store refuses, never use them again.
    fn sign_out(&self) -> Phase {
        self.unsaved.take();
        let phase = forget(self.store.as_ref(), self.mark.as_ref());
        self.forget.set(matches!(phase, Phase::SignOutFailed(_)));
        phase
    }

    /// Lift the mark once a new sign-in's tokens are saved, unless a sign-out is
    /// waiting: `Twitch::stop` may have just set it for that one. Under the
    /// lock, so a stop can't set it between the check and the clear.
    fn clear_mark(&self) {
        let control = lock(&self.shared.control);
        if !control.sign_out {
            let _ = self.mark.clear();
        }
    }

    /// On the way out: carry out a sign-out still waiting, else try one last
    /// time to save a rotated pair the store refused, which dies with this
    /// thread while the store's is spent. Neither calls Twitch.
    fn finish(&self) {
        if self.shared.take_sign_out() {
            self.sign_out();
        } else if let Some(tokens) = self.unsaved.take() {
            let _ = self.store.save(&tokens);
        }
    }

    /// Run `phase`; the next one, or `None` once stopped.
    fn step(&mut self, phase: Phase) -> Option<Phase> {
        if self.shared.stopped() {
            return None;
        }
        match phase {
            Phase::SignedOut => {
                self.reset(Auth::SignedOut);
                loop {
                    match self.shared.wait(None) {
                        Wake::Stop => return None,
                        Wake::Command(Command::SignIn) => return Some(Phase::StartDevice),
                        Wake::Command(Command::SignOut) | Wake::Timeout => {}
                    }
                }
            }
            Phase::StartDevice => Some(
                match self
                    .call(&auth::device_request(&self.client_id))
                    .and_then(|r| auth::parse_device(&r))
                {
                    Ok(device) => Phase::Pending(device),
                    Err(message) => Phase::Error(message),
                },
            ),
            Phase::Pending(device) => self.pending(&device),
            Phase::SignedIn(tokens) => self.signed_in(tokens),
            Phase::Error(message) => self.failed(message),
            Phase::Unavailable(message) => self.unavailable(message),
            Phase::SignOutFailed(message) => {
                self.reset(Auth::SignOutFailed { message });
                match self.shared.wait(None) {
                    Wake::Stop => None,
                    Wake::Command(Command::SignIn) => Some(Phase::StartDevice),
                    Wake::Command(Command::SignOut) | Wake::Timeout => Some(self.sign_out()),
                }
            }
        }
    }

    /// The backoff for one more consecutive error.
    fn next_backoff(&mut self) -> Duration {
        let delay = backoff(&self.timing, self.failures);
        self.failures = self.failures.saturating_add(1);
        delay
    }

    /// Show the failed device flow and back off, then retry the saved tokens (or
    /// a refused delete). With none saved there is nothing to retry, so the
    /// reason stays until a command; while the store can't be read there may be
    /// some, so it stays and the read is retried. Sign-in starts a new code.
    fn failed(&mut self, message: String) -> Option<Phase> {
        self.set_auth(Auth::Error { message });
        let mut delay = Some(self.next_backoff());
        loop {
            match self.shared.wait(delay) {
                Wake::Stop => return None,
                Wake::Command(Command::SignIn) => return Some(Phase::StartDevice),
                Wake::Command(Command::SignOut) => return Some(self.sign_out()),
                Wake::Timeout => {}
            }
            let deleting = self.forget.get();
            delay = match self.saved() {
                Phase::SignedOut if !deleting => None,
                Phase::Unavailable(_) => Some(self.next_backoff()),
                next => return Some(next),
            };
        }
    }

    /// Show the outage and back off, then retry the saved tokens (or none:
    /// signed out). Sign-in retries them at once.
    fn unavailable(&mut self, message: String) -> Option<Phase> {
        self.set_auth(Auth::Unavailable { message });
        let delay = self.next_backoff();
        match self.shared.wait(Some(delay)) {
            Wake::Stop => None,
            Wake::Command(Command::SignOut) => Some(self.sign_out()),
            Wake::Command(Command::SignIn) | Wake::Timeout => Some(self.saved()),
        }
    }

    /// Show the code and poll for the tokens until the user approves, the code
    /// expires (back to the saved tokens, if any), or a command arrives.
    fn pending(&mut self, device: &Device) -> Option<Phase> {
        let lifetime_ms = i64::try_from(device.expires_in)
            .unwrap_or(i64::MAX)
            .saturating_mul(1000);
        self.reset(Auth::Pending {
            user_code: device.user_code.clone(),
            verification_uri: device.verification_uri.clone(),
            expires_at_ms: (self.now_ms)().saturating_add(lifetime_ms),
        });
        let started = Instant::now();
        let lifetime = self.secs(device.expires_in);
        let mut interval = self.secs(device.interval);
        loop {
            match self.shared.wait(Some(interval)) {
                Wake::Stop => return None,
                Wake::Command(Command::SignIn) => return Some(Phase::StartDevice),
                Wake::Command(Command::SignOut) => return Some(self.sign_out()),
                Wake::Timeout => {}
            }
            if started.elapsed() >= lifetime {
                return Some(self.saved());
            }
            let poll = auth::poll_request(&self.client_id, &device.device_code);
            match self.call(&poll).and_then(|r| auth::parse_poll(&r)) {
                // Signed out while Twitch answered: the new tokens are dropped.
                Ok(Poll::Granted(_)) if self.shared.take_sign_out() => {
                    return Some(self.sign_out());
                }
                Ok(Poll::Granted(tokens)) => {
                    self.unsaved.take();
                    return Some(match self.store.save(&tokens) {
                        Ok(()) => {
                            self.forget.set(false);
                            self.clear_mark();
                            Phase::SignedIn(tokens)
                        }
                        Err(message) => Phase::Error(message),
                    });
                }
                // A failed poll is retried at the next interval until the code expires.
                Ok(Poll::Pending) | Err(_) => {}
                Ok(Poll::SlowDown) => interval += self.secs(5),
                Ok(Poll::Expired) => return Some(self.saved()),
            }
        }
    }

    /// Twitch no longer accepts the tokens: forget them, as a sign-out does.
    fn revoked(&self) -> Fail {
        Fail::Revoked(self.sign_out())
    }

    /// Swap `tokens` for fresh ones and save them. The refresh token is one-time,
    /// so the fresh pair is taken first: a save that fails keeps it in `unsaved`
    /// for the retry instead of falling back to the spent one in the store. A
    /// sign-out that arrived during the call drops the pair instead.
    fn refresh(&self, tokens: &mut Tokens) -> Result<(), Fail> {
        let request = auth::refresh_request(&self.client_id, &tokens.refresh);
        match self.call(&request).and_then(|r| auth::parse_refresh(&r)) {
            Ok(Refreshed::Tokens(_)) if self.shared.take_sign_out() => {
                Err(Fail::Revoked(self.sign_out()))
            }
            Ok(Refreshed::Tokens(fresh)) => {
                *tokens = fresh;
                let saved = self.store.save(tokens);
                *self.unsaved.borrow_mut() = saved.is_err().then(|| tokens.clone());
                saved.map_err(Fail::Unsaved)
            }
            Ok(Refreshed::Revoked) => Err(self.revoked()),
            Err(message) => Err(Fail::Error(message)),
        }
    }

    /// Send `build(access)`; on a 401, refresh once and send it again. Any
    /// other status is the caller's to read.
    fn authed(
        &self,
        tokens: &mut Tokens,
        build: impl Fn(&str) -> Request,
    ) -> Result<Response, Fail> {
        let response = self.call(&build(&tokens.access)).map_err(Fail::Error)?;
        if response.status != 401 {
            return Ok(response);
        }
        self.refresh(tokens)?;
        let response = self.call(&build(&tokens.access)).map_err(Fail::Error)?;
        if response.status == 401 {
            return Err(self.revoked());
        }
        Ok(response)
    }

    fn validate(&self, tokens: &mut Tokens) -> Result<User, Fail> {
        let response = self.authed(tokens, auth::validate_request)?;
        match auth::parse_validate(&response) {
            Ok(Some(user)) => Ok(user),
            Ok(None) => Err(self.revoked()),
            Err(message) => Err(Fail::Error(message)),
        }
    }

    /// Read the viewer count; a failed poll keeps the last one until
    /// `VIEWER_POLL_FAILURES` in a row clear it. Only revoked tokens or a
    /// refused save are an error.
    fn viewers(&mut self, tokens: &mut Tokens, user_id: &str) -> Result<(), Fail> {
        let read = self
            .authed(tokens, |access| {
                helix::streams_request(&self.client_id, access, user_id)
            })
            .and_then(|response| helix::parse_viewers(&response).map_err(Fail::Error));
        let viewers = match read {
            Ok(viewers) => {
                self.viewer_failures = 0;
                viewers
            }
            Err(fail @ (Fail::Revoked(_) | Fail::Unsaved(_))) => return Err(fail),
            Err(Fail::Error(_)) => {
                self.viewer_failures = self.viewer_failures.saturating_add(1);
                if self.viewer_failures < VIEWER_POLL_FAILURES {
                    return Ok(());
                }
                None
            }
        };
        self.shared
            .update(|state| state.viewers = viewers, self.sink);
        Ok(())
    }

    /// Create every subscription on `session_id`; a duplicate (409) is fine. A
    /// failure that may pass (408, 429, 5xx) ends the run, so the session is
    /// dropped and retried after the backoff. Any other refusal (a missing
    /// scope, a retired type) is named in `refused`, so the webview can say why
    /// its feed is empty, and the rest are still created. The last session's
    /// list is cleared first, so a run that fails names none. A stop or a
    /// sign-out ends the loop between calls, so either waits for one call at
    /// most.
    fn subscribe(&self, tokens: &mut Tokens, session_id: &str, user_id: &str) -> Result<(), Fail> {
        self.shared.update(|state| state.refused.clear(), self.sink);
        let mut refused = Vec::new();
        for sub in eventsub::subscriptions(user_id) {
            if self.shared.leaving() {
                break;
            }
            let response = self.authed(tokens, |access| {
                helix::subscribe_request(&self.client_id, access, session_id, &sub)
            })?;
            match response.status {
                200..=299 | 409 => {}
                status @ (408 | 429 | 500..=599) => {
                    return Err(Fail::Error(format!(
                        "Twitch answered {status} to the {} subscription",
                        sub.kind
                    )));
                }
                _ => refused.push(Refusal {
                    subscription: sub.kind.to_string(),
                    reason: refusal_reason(&response),
                }),
            }
        }
        self.shared
            .update(|state| state.refused = refused, self.sink);
        Ok(())
    }

    /// Validate, then hold an EventSub session (re-dialling as Twitch asks)
    /// and poll the viewer count, until sign-out, stop, or a failure.
    fn signed_in(&mut self, mut tokens: Tokens) -> Option<Phase> {
        let user = match self.validate(&mut tokens) {
            Ok(user) => user,
            Err(fail) => return Some(fail.into()),
        };
        let signed_in = Auth::SignedIn {
            login: user.login.clone(),
        };
        // After an outage, valid tokens are not a session: stay unavailable
        // until one is subscribed, or every retry would flash signed in.
        if !matches!(lock(&self.shared.state).auth, Auth::Unavailable { .. }) {
            self.set_auth(signed_in.clone());
        }
        let mut next_viewers = Instant::now();
        let mut next_validate = Instant::now() + self.timing.validate_every;
        loop {
            let mut socket = match self.dial(EVENTSUB_URL) {
                Ok(socket) => socket,
                Err(message) => return Some(Phase::Unavailable(message)),
            };
            let mut subscribed_at: Option<Instant> = None;
            let mut window = self.timing.welcome_timeout;
            let mut deadline = Instant::now() + window;
            // The socket a `session_reconnect` named, and when its welcome is due.
            // The old socket keeps delivering until it welcomes (unless it closes
            // first), and is then read dry; the moved session keeps its
            // subscriptions.
            let mut moving: Option<(Box<dyn Socket>, Instant)> = None;
            let mut arrived: Option<Welcomed> = None;
            loop {
                match self.shared.poll() {
                    Wake::Stop => return None,
                    Wake::Command(Command::SignOut) => return Some(self.sign_out()),
                    Wake::Command(Command::SignIn) | Wake::Timeout => {}
                }
                // Calls on this thread hold up the reads, so the time they take
                // does not count against the keepalive or a welcome.
                let now = Instant::now();
                if now >= next_viewers {
                    next_viewers = now + self.timing.viewers_every;
                    if let Err(fail) = self.viewers(&mut tokens, &user.user_id) {
                        return Some(fail.into());
                    }
                }
                if now >= next_validate {
                    next_validate = now + self.timing.validate_every;
                    match self.validate(&mut tokens) {
                        // One that got no answer waits for the next.
                        Ok(_) | Err(Fail::Error(_)) => {}
                        Err(fail) => return Some(fail.into()),
                    }
                }
                let spent = now.elapsed();
                deadline += spent;
                if let Some((_, due)) = &mut moving {
                    *due += spent;
                }
                if subscribed_at.is_some_and(|at| at.elapsed() >= self.timing.stable_after) {
                    self.failures = 0;
                }
                if let Some((mut next, due)) = moving.take() {
                    match next.read() {
                        Frame::Text(text) => match eventsub::parse(&text, (self.now_ms)()) {
                            EventSub::Welcome { keepalive_secs, .. } => {
                                let window =
                                    self.secs(keepalive_secs) + self.timing.keepalive_slack;
                                // The old socket can't lapse while it is read dry.
                                deadline = Instant::now() + window;
                                arrived = Some(Welcomed {
                                    socket: next,
                                    window,
                                    left: DRAIN_FRAMES,
                                });
                                continue;
                            }
                            // Twitch sends nothing else before the welcome.
                            _ => moving = Some((next, due)),
                        },
                        Frame::Closed => {
                            return Some(Phase::Unavailable(
                                "EventSub closed before its welcome".into(),
                            ));
                        }
                        Frame::Idle | Frame::Control if Instant::now() >= due => {
                            return Some(Phase::Unavailable("EventSub sent no welcome".into()));
                        }
                        Frame::Idle | Frame::Control => moving = Some((next, due)),
                    }
                }
                if Instant::now() >= deadline {
                    if subscribed_at.is_some() {
                        // Keepalive lapsed: the session is dead.
                        break;
                    }
                    return Some(Phase::Unavailable("EventSub sent no welcome".into()));
                }
                let frame = match &mut arrived {
                    Some(welcomed) if welcomed.left == 0 => Frame::Idle,
                    Some(welcomed) => {
                        welcomed.left -= 1;
                        socket.read()
                    }
                    None => socket.read(),
                };
                if matches!(frame, Frame::Idle | Frame::Closed)
                    && let Some(welcomed) = arrived.take()
                {
                    // Switch; dropping the old socket closes it.
                    socket = welcomed.socket;
                    window = welcomed.window;
                    deadline = Instant::now() + window;
                    continue;
                }
                let text = match frame {
                    Frame::Idle | Frame::Control => continue,
                    // The old socket closed first: the new welcome is still
                    // awaited, and no keepalive is left to lapse before it is due.
                    Frame::Closed => {
                        if let Some((_, due)) = &moving {
                            deadline = *due + window;
                            continue;
                        }
                        if subscribed_at.is_some() {
                            break;
                        }
                        return Some(Phase::Unavailable(
                            "EventSub closed before its welcome".into(),
                        ));
                    }
                    Frame::Text(text) => text,
                };
                if subscribed_at.is_some() {
                    deadline = Instant::now() + window;
                }
                match eventsub::parse(&text, (self.now_ms)()) {
                    EventSub::Welcome {
                        session_id,
                        keepalive_secs,
                    } => {
                        window = self.secs(keepalive_secs) + self.timing.keepalive_slack;
                        if let Err(fail) = self.subscribe(&mut tokens, &session_id, &user.user_id) {
                            return Some(fail.into());
                        }
                        // The window opens once the socket can be read again.
                        deadline = Instant::now() + window;
                        // A sign-out waiting here is next: don't flash signed in.
                        if !self.shared.leaving() {
                            self.set_auth(signed_in.clone());
                        }
                        // Stability counts from here, not from the welcome.
                        subscribed_at = Some(Instant::now());
                    }
                    EventSub::Notification(item) => {
                        self.shared.update(
                            |state| {
                                feed::add(state, item);
                            },
                            self.sink,
                        );
                    }
                    // Already moved: a repeat read off the old socket is stale.
                    EventSub::Reconnect { .. } if arrived.is_some() => {}
                    EventSub::Reconnect { url } => {
                        let dialled = Instant::now();
                        match self.dial(&url) {
                            Ok(next) => {
                                deadline += dialled.elapsed();
                                moving = Some((next, Instant::now() + self.timing.welcome_timeout));
                            }
                            Err(message) => return Some(Phase::Unavailable(message)),
                        }
                    }
                    EventSub::Revocation { status, .. } if status == "authorization_revoked" => {
                        if let Err(fail) = self.refresh(&mut tokens) {
                            return Some(fail.into());
                        }
                        break;
                    }
                    // Only this subscription is gone, and for this session.
                    EventSub::Revocation {
                        subscription: Some(subscription),
                        status,
                    } => self
                        .shared
                        .update(|state| refuse(state, subscription, &status), self.sink),
                    EventSub::Revocation { .. } | EventSub::Keepalive | EventSub::Ignored => {}
                }
            }
            // The session ended. One that held reconnects at once; one that
            // ended sooner (a server that welcomes, then closes) backs off.
            if subscribed_at.is_some_and(|at| at.elapsed() >= self.timing.stable_after) {
                self.failures = 0;
            } else {
                let delay = self.next_backoff();
                self.set_auth(Auth::Unavailable {
                    message: "the EventSub session ended early".into(),
                });
                match self.shared.wait(Some(delay)) {
                    Wake::Stop => return None,
                    Wake::Command(Command::SignOut) => return Some(self.sign_out()),
                    Wake::Command(Command::SignIn) | Wake::Timeout => {}
                }
                // The count was cleared: don't wait out the poll interval.
                next_viewers = Instant::now();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::auth::{DEVICE_GRANT, DEVICE_URL, VALIDATE_URL};
    use super::super::fake::{Conn, FakeEventSub, FakeHttp, MemoryMark, MemoryStore, route_of};
    use super::super::helix::{STREAMS_URL, SUBSCRIPTIONS_URL};
    use super::super::http::Body;
    use super::super::{ChatMessage, EventKind, StreamEvent};
    use super::*;
    use serde_json::{Value, json};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
    use std::time::Instant;

    const REFRESH: &str = "refresh_token";
    const NOW_MS: i64 = 1_000_000;
    const WAIT: Duration = Duration::from_secs(5);
    const QUIET: Duration = Duration::from_millis(150);
    const POLL: Duration = Duration::from_millis(5);
    /// Subscription calls a session makes.
    const SUBS: usize = 10;

    /// Short waits for the worker's own timers. The welcome and keepalive
    /// windows, which the test thread has to beat, are long; a test of a lapse
    /// shortens them and scripts its frames with `FakeEventSub::greet`.
    fn fast() -> Timing {
        Timing {
            second: Duration::from_millis(10),
            keepalive_slack: Duration::from_secs(5),
            stable_after: Duration::ZERO,
            welcome_timeout: Duration::from_secs(10),
            viewers_every: Duration::from_secs(3600),
            validate_every: Duration::from_secs(3600),
            backoff_base: Duration::from_millis(10),
            backoff_max: Duration::from_millis(40),
        }
    }

    fn tokens(n: u32) -> Tokens {
        Tokens {
            access: format!("synthetic-access-{n}"),
            refresh: format!("synthetic-refresh-{n}"),
        }
    }

    fn token_body(n: u32) -> String {
        json!({"access_token":format!("synthetic-access-{n}"),
            "refresh_token":format!("synthetic-refresh-{n}"),
            "expires_in":14000,"scope":["bits:read"],"token_type":"bearer"})
        .to_string()
    }

    const USER: &str = r#"{"client_id":"synthetic-client","login":"synthetic_streamer",
        "scopes":[],"user_id":"1001","expires_in":5000}"#;
    const DEVICE: &str = r#"{"device_code":"synthetic-device","expires_in":1800,"interval":1,
        "user_code":"ABCDEFGH","verification_uri":"https://example.test/activate"}"#;
    const OFFLINE: &str = r#"{"data":[]}"#;

    fn signed_in() -> Auth {
        Auth::SignedIn {
            login: "synthetic_streamer".into(),
        }
    }

    fn pending() -> Auth {
        Auth::Pending {
            user_code: "ABCDEFGH".into(),
            verification_uri: "https://example.test/activate".into(),
            expires_at_ms: NOW_MS + 1_800_000,
        }
    }

    fn welcome(session: &str) -> String {
        json!({"metadata":{"message_id":"w","message_type":"session_welcome"},
            "payload":{"session":{"id":session,"status":"connected",
                "keepalive_timeout_seconds":10}}})
        .to_string()
    }

    /// A welcome with a 10 s window in `fast`'s seconds, plus the slack.
    fn long_welcome() -> String {
        welcome("synthetic-session").replace(
            r#""keepalive_timeout_seconds":10"#,
            r#""keepalive_timeout_seconds":1000"#,
        )
    }

    fn keepalive() -> String {
        json!({"metadata":{"message_type":"session_keepalive"},"payload":{}}).to_string()
    }

    fn notification(id: &str, kind: &str, event: Value) -> String {
        json!({"metadata":{"message_id":id,"message_type":"notification",
                "subscription_type":kind},
            "payload":{"subscription":{"type":kind},"event":event}})
        .to_string()
    }

    struct Rig {
        twitch: Twitch,
        rx: Receiver<TwitchState>,
        http: FakeHttp,
        es: FakeEventSub,
        store: MemoryStore,
        mark: MemoryMark,
    }

    impl Rig {
        fn start(client_id: Option<&str>, saved: Option<Tokens>, timing: Timing) -> Self {
            Self::with(client_id, MemoryStore::with(saved), FakeHttp::new(), timing)
        }

        fn with(
            client_id: Option<&str>,
            store: MemoryStore,
            http: FakeHttp,
            timing: Timing,
        ) -> Self {
            let (mark, es) = (MemoryMark::default(), FakeEventSub::new(POLL));
            Self::wrapped(client_id, store, mark, http, |h| h, es, timing)
        }

        /// `with`, restarted after a refused sign-out: the mark is set.
        fn marked(store: MemoryStore, http: FakeHttp, timing: Timing) -> Self {
            let mark = MemoryMark::set_already();
            let es = FakeEventSub::new(POLL);
            Self::wrapped(
                Some("synthetic-client"),
                store,
                mark,
                http,
                |h| h,
                es,
                timing,
            )
        }

        /// `with`, the fake's transport passed through `wrap` (to slow it) and
        /// the worker dialling `eventsub`, scripted before it starts.
        fn wrapped(
            client_id: Option<&str>,
            store: MemoryStore,
            mark: MemoryMark,
            http: FakeHttp,
            wrap: impl FnOnce(Http) -> Http,
            eventsub: (FakeEventSub, Connect),
            timing: Timing,
        ) -> Self {
            let (es, connect) = eventsub;
            let (tx, rx) = mpsc::channel();
            let twitch = Twitch::spawn(
                Deps {
                    client_id: client_id.map(String::from),
                    http: wrap(http.transport()),
                    connect,
                    store: Box::new(store.clone()),
                    mark: Arc::new(mark.clone()),
                    now_ms: Box::new(|| NOW_MS),
                    timing,
                },
                move |state| {
                    let _ = tx.send(state);
                },
            );
            Self {
                twitch,
                rx,
                http,
                es,
                store,
                mark,
            }
        }

        /// Scripted for a signed-in user, then started with saved tokens.
        fn signed_in(timing: Timing) -> Self {
            Self::slowed(None, timing)
        }

        /// `signed_in`, each request on `slow`'s route taking its duration.
        fn slowed(slow: Option<(&'static str, Duration)>, timing: Timing) -> Self {
            Self::signed_in_on(FakeEventSub::new(POLL), slow, timing)
        }

        /// `slowed`, dialling `eventsub`.
        fn signed_in_on(
            eventsub: (FakeEventSub, Connect),
            slow: Option<(&'static str, Duration)>,
            timing: Timing,
        ) -> Self {
            let http = FakeHttp::new();
            http.reply(VALIDATE_URL, 200, USER);
            http.reply(STREAMS_URL, 200, OFFLINE);
            http.reply(SUBSCRIPTIONS_URL, 202, "{}");
            Self::wrapped(
                Some("synthetic-client"),
                MemoryStore::with(Some(tokens(1))),
                MemoryMark::default(),
                http,
                |inner| {
                    Box::new(move |request| {
                        if let Some((route, delay)) = slow
                            && route_of(request) == route
                        {
                            thread::sleep(delay);
                        }
                        inner(request)
                    })
                },
                eventsub,
                timing,
            )
        }

        /// Wait until the worker drops its end of `conn`.
        fn until_closed(&self, conn: &Conn) {
            let deadline = Instant::now() + WAIT;
            while conn.is_open() {
                assert!(Instant::now() < deadline, "{} never closed", conn.url);
                thread::sleep(POLL);
            }
        }

        /// Drain states until one matches, failing after five seconds.
        fn until(&self, what: &str, pred: impl Fn(&TwitchState) -> bool) -> TwitchState {
            let deadline = Instant::now() + WAIT;
            loop {
                let left = deadline.saturating_duration_since(Instant::now());
                match self.rx.recv_timeout(left) {
                    Ok(state) if pred(&state) => return state,
                    Ok(_) => {}
                    Err(_) => panic!("never saw {what}; now {:?}", self.twitch.current()),
                }
            }
        }

        fn until_auth(&self, auth: &Auth) -> TwitchState {
            self.until(&format!("{auth:?}"), |s| s.auth == *auth)
        }

        fn assert_quiet(&self) {
            match self.rx.recv_timeout(QUIET) {
                Err(RecvTimeoutError::Timeout) => {}
                other => panic!("expected no state change, got {other:?}"),
            }
        }

        /// Wait until `route` has seen `n` requests.
        fn until_requests(&self, route: &str, n: usize) {
            let deadline = Instant::now() + WAIT;
            while self.http.count(route) < n {
                assert!(
                    Instant::now() < deadline,
                    "{route}: {} of {n} requests",
                    self.http.count(route)
                );
                thread::sleep(POLL);
            }
        }

        /// Accept the session socket and welcome it as `session`.
        fn welcome(&self, session: &str) -> Conn {
            let conn = self.es.accept();
            conn.send(welcome(session));
            conn
        }
    }

    #[test]
    fn backoff_doubles_up_to_the_cap() {
        let timing = Timing::default();
        let delays: Vec<u64> = (0..8).map(|n| backoff(&timing, n).as_secs()).collect();
        assert_eq!(delays, [1, 2, 4, 8, 16, 32, 60, 60]);
        assert_eq!(backoff(&timing, u32::MAX), Duration::from_secs(60));
    }

    #[test]
    fn default_timing_polls_viewers_every_thirty_seconds() {
        let timing = Timing::default();
        assert_eq!(timing.viewers_every, Duration::from_secs(30));
        assert_eq!(timing.second, Duration::from_secs(1));
        assert_eq!(timing.validate_every, Duration::from_secs(3600));
        assert_eq!(timing.stable_after, Duration::from_secs(30));
    }

    #[test]
    fn without_a_client_id_nothing_touches_the_network_or_the_store() {
        let rig = Rig::start(None, Some(tokens(1)), fast());
        assert_eq!(
            rig.twitch.current(),
            TwitchState::empty(Auth::NotConfigured)
        );
        rig.twitch.sign_in();
        rig.twitch.sign_out();
        rig.assert_quiet();
        assert_eq!(rig.twitch.current().auth, Auth::NotConfigured);
        assert_eq!(rig.http.total(), 0);
        assert_eq!(rig.es.attempts(), 0);
        assert_eq!(rig.store.calls(), 0);
        assert_eq!(rig.mark.calls(), 0);
        assert_eq!(rig.store.tokens(), Some(tokens(1)));
    }

    #[test]
    fn device_flow_signs_in_saves_the_tokens_and_subscribes() {
        let rig = Rig::start(Some("synthetic-client"), None, fast());
        assert_eq!(rig.twitch.current().auth, Auth::SignedOut);
        rig.http.reply(DEVICE_URL, 200, DEVICE);
        rig.http
            .reply(DEVICE_GRANT, 400, r#"{"message":"authorization_pending"}"#);
        rig.http
            .reply(DEVICE_GRANT, 400, r#"{"message":"slow_down"}"#);
        rig.http
            .reply(DEVICE_GRANT, 400, r#"{"message":"authorization_pending"}"#);
        rig.http.reply(DEVICE_GRANT, 200, &token_body(1));
        rig.http.reply(VALIDATE_URL, 200, USER);
        rig.http.reply(STREAMS_URL, 200, OFFLINE);
        rig.http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        rig.assert_quiet();
        assert_eq!(rig.http.total(), 0);

        rig.twitch.sign_in();
        assert_eq!(rig.until_auth(&pending()).auth, pending());
        let state = rig.until_auth(&signed_in());
        assert_eq!(state, TwitchState::empty(signed_in()));
        assert_eq!(rig.store.tokens(), Some(tokens(1)));
        assert_eq!(rig.http.count(DEVICE_GRANT), 4);
        let polls = rig.http.requests(DEVICE_GRANT);
        assert!(
            polls
                .iter()
                .all(|r| r.form_value("device_code") == Some("synthetic-device"))
        );
        let validate = &rig.http.requests(VALIDATE_URL)[0];
        assert_eq!(
            validate.header_value("Authorization"),
            Some("OAuth synthetic-access-1")
        );

        let conn = rig.welcome("synthetic-session");
        assert_eq!(conn.url, EVENTSUB_URL);
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        let subs = rig.http.requests(SUBSCRIPTIONS_URL);
        let kinds: Vec<String> = subs
            .iter()
            .map(|r| {
                let Body::Json(json) = &r.body else {
                    panic!("not JSON")
                };
                let body: Value = serde_json::from_str(json).unwrap();
                assert_eq!(body["transport"]["session_id"], "synthetic-session");
                assert_eq!(
                    r.header_value("Authorization"),
                    Some("Bearer synthetic-access-1")
                );
                assert_eq!(r.header_value("Client-Id"), Some("synthetic-client"));
                body["type"].as_str().unwrap().to_string()
            })
            .collect();
        assert_eq!(
            kinds,
            [
                "channel.chat.message",
                "channel.chat.message_delete",
                "channel.chat.clear_user_messages",
                "channel.chat.clear",
                "channel.follow",
                "channel.subscribe",
                "channel.subscription.gift",
                "channel.subscription.message",
                "channel.raid",
                "channel.cheer"
            ]
        );
    }

    #[test]
    fn slow_down_stretches_the_poll_interval() {
        let timing = Timing {
            second: Duration::from_millis(40),
            ..fast()
        };
        let rig = Rig::start(Some("synthetic-client"), None, timing);
        rig.http.reply(DEVICE_URL, 200, DEVICE);
        rig.http
            .reply(DEVICE_GRANT, 400, r#"{"message":"slow_down"}"#);
        rig.http
            .reply(DEVICE_GRANT, 400, r#"{"message":"authorization_pending"}"#);
        rig.twitch.sign_in();
        rig.until_requests(DEVICE_GRANT, 2);
        // One second plus the five-second slow_down step, in 40 ms seconds,
        // timed by when the worker asked.
        let polls = rig.http.times(DEVICE_GRANT);
        let waited = polls[1] - polls[0];
        assert!(waited >= Duration::from_millis(240), "{waited:?}");
    }

    #[test]
    fn an_expired_or_refused_code_is_signed_out_and_can_start_again() {
        let rig = Rig::start(Some("synthetic-client"), None, fast());
        rig.http.reply(DEVICE_URL, 200, DEVICE);
        rig.http
            .reply(DEVICE_GRANT, 400, r#"{"message":"invalid device code"}"#);
        rig.twitch.sign_in();
        rig.until_auth(&pending());
        rig.until_auth(&Auth::SignedOut);
        assert_eq!(rig.store.tokens(), None);

        rig.http
            .set(DEVICE_GRANT, 400, r#"{"message":"authorization_pending"}"#);
        rig.twitch.sign_in();
        rig.until_auth(&pending());
    }

    #[test]
    fn a_code_past_its_lifetime_is_signed_out_even_while_twitch_is_unreachable() {
        let rig = Rig::start(Some("synthetic-client"), None, fast());
        // Long enough (1 s) that a stalled worker still polls before it expires.
        let short = r#"{"device_code":"synthetic-device","expires_in":100,"interval":1,
            "user_code":"ABCDEFGH","verification_uri":"https://example.test/activate"}"#;
        rig.http.reply(DEVICE_URL, 200, short);
        rig.http.fail(DEVICE_GRANT, "synthetic network down");
        rig.twitch.sign_in();
        rig.until("pending", |s| matches!(s.auth, Auth::Pending { .. }));
        rig.until_auth(&Auth::SignedOut);
        assert!(rig.http.count(DEVICE_GRANT) >= 1);
    }

    #[test]
    fn sign_in_while_pending_gets_a_fresh_code_and_sign_out_cancels() {
        let rig = Rig::start(Some("synthetic-client"), None, fast());
        rig.http.reply(DEVICE_URL, 200, DEVICE);
        rig.http
            .reply(DEVICE_GRANT, 400, r#"{"message":"authorization_pending"}"#);
        rig.twitch.sign_in();
        rig.until_auth(&pending());
        rig.twitch.sign_in();
        rig.until_requests(DEVICE_URL, 2);
        rig.twitch.sign_out();
        rig.until_auth(&Auth::SignedOut);
        assert_eq!(rig.store.tokens(), None);
    }

    #[test]
    fn a_failed_device_request_with_nothing_saved_stays_an_error() {
        let rig = Rig::start(Some("synthetic-client"), None, fast());
        rig.http.fail(DEVICE_URL, "synthetic network down");
        rig.twitch.sign_in();
        let error = rig.until("error", |s| matches!(s.auth, Auth::Error { .. }));
        assert_eq!(
            error.auth,
            Auth::Error {
                message: "synthetic network down".into()
            }
        );
        // `fast` retries within milliseconds, but there are no tokens to retry.
        rig.assert_quiet();
        assert_eq!(rig.twitch.current().auth, error.auth);
    }

    #[test]
    fn saved_tokens_sign_in_without_the_device_flow() {
        let rig = Rig::signed_in(fast());
        rig.until_auth(&signed_in());
        rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        assert_eq!(rig.http.count(DEVICE_URL), 0);
        assert_eq!(rig.http.count(STREAMS_URL), 1);
    }

    #[test]
    fn saved_tokens_read_checking_until_the_first_validate_answers() {
        let fake = FakeHttp::new();
        fake.reply(VALIDATE_URL, 200, USER);
        fake.reply(STREAMS_URL, 200, OFFLINE);
        let answer = fake.transport();
        // Every request waits for the gate; dropping the sender opens it for good.
        let (open, gate) = mpsc::channel::<()>();
        let gate = Mutex::new(gate);
        let (es, connect) = FakeEventSub::new(POLL);
        let (tx, rx) = mpsc::channel();
        let twitch = Twitch::spawn(
            Deps {
                client_id: Some("synthetic-client".into()),
                http: Box::new(move |request| {
                    let _ = lock(&gate).recv();
                    answer(request)
                }),
                connect,
                store: Box::new(MemoryStore::with(Some(tokens(1)))),
                mark: Arc::new(MemoryMark::default()),
                now_ms: Box::new(|| NOW_MS),
                timing: fast(),
            },
            move |state| {
                let _ = tx.send(state);
            },
        );
        // Rebound after `twitch` so it drops first: a failed assert opens the
        // gate before the drop joins the worker.
        let open = open;
        assert_eq!(twitch.current(), TwitchState::empty(Auth::Checking));
        match rx.recv_timeout(QUIET) {
            Err(RecvTimeoutError::Timeout) => {}
            other => panic!("expected no state while validating, got {other:?}"),
        }
        drop(open);
        let first = rx.recv_timeout(WAIT).expect("a state once validated");
        assert_eq!(first.auth, signed_in());
        drop(es);
        twitch.stop();
    }

    #[test]
    fn without_saved_tokens_the_state_is_signed_out_from_the_start() {
        let rig = Rig::start(Some("synthetic-client"), None, fast());
        assert_eq!(rig.twitch.current(), TwitchState::empty(Auth::SignedOut));
        rig.assert_quiet();
        assert_eq!(rig.http.total(), 0);
    }

    #[test]
    fn rejected_saved_tokens_go_from_checking_to_signed_out() {
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 401, "");
        http.reply(REFRESH, 400, r#"{"message":"Invalid refresh token"}"#);
        let rig = Rig::with(
            Some("synthetic-client"),
            MemoryStore::with(Some(tokens(1))),
            http,
            fast(),
        );
        let out = rig.until_auth(&Auth::SignedOut);
        assert_eq!(out, TwitchState::empty(Auth::SignedOut));
        assert_eq!(rig.store.tokens(), None);
    }

    #[test]
    fn an_expired_access_token_is_refreshed_once_and_the_rotated_tokens_saved() {
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 401, "");
        http.reply(VALIDATE_URL, 200, USER);
        http.reply(REFRESH, 200, &token_body(2));
        http.reply(STREAMS_URL, 200, OFFLINE);
        let rig = Rig::with(
            Some("synthetic-client"),
            MemoryStore::with(Some(tokens(1))),
            http,
            fast(),
        );
        rig.until_auth(&signed_in());
        let refresh = &rig.http.requests(REFRESH)[0];
        assert_eq!(
            refresh.form_value("refresh_token"),
            Some("synthetic-refresh-1")
        );
        assert_eq!(refresh.form_value("client_id"), Some("synthetic-client"));
        assert_eq!(rig.store.tokens(), Some(tokens(2)));
        let validates = rig.http.requests(VALIDATE_URL);
        assert_eq!(
            validates[1].header_value("Authorization"),
            Some("OAuth synthetic-access-2")
        );
    }

    #[test]
    fn rotated_tokens_the_store_cannot_save_are_kept_unavailable_and_saved_on_the_retry() {
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 401, "");
        http.reply(VALIDATE_URL, 200, USER);
        http.reply(REFRESH, 200, &token_body(2));
        http.reply(STREAMS_URL, 200, OFFLINE);
        http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        let store = MemoryStore::with(Some(tokens(1)));
        store.fail_saves(Some("synthetic store full"));
        let rig = Rig::with(Some("synthetic-client"), store, http, fast());
        rig.until_auth(&Auth::Unavailable {
            message: "synthetic store full".into(),
        });
        rig.store.fail_saves(None);
        let _conn = rig.welcome("synthetic-session");
        rig.until_auth(&signed_in());
        // The spent refresh token is never sent again: the fresh pair is used and saved.
        assert_eq!(rig.http.count(REFRESH), 1);
        assert_eq!(rig.store.tokens(), Some(tokens(2)));
        let validate = rig.http.requests(VALIDATE_URL).pop().unwrap();
        assert_eq!(
            validate.header_value("Authorization"),
            Some("OAuth synthetic-access-2")
        );
    }

    /// Unavailable in a backoff no test waits out: the worker keeps rotated
    /// pair 2, which the store refused, and the store, now taking saves again,
    /// still holds the spent pair 1.
    fn unsaved_pair() -> Rig {
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 401, "");
        // Pair 2 is good: used again, it would sign in.
        http.reply(VALIDATE_URL, 200, USER);
        http.reply(REFRESH, 200, &token_body(2));
        let store = MemoryStore::with(Some(tokens(1)));
        store.fail_saves(Some("synthetic store full"));
        let rig = Rig::with(Some("synthetic-client"), store, http, stalled());
        rig.until_auth(&Auth::Unavailable {
            message: "synthetic store full".into(),
        });
        rig.store.fail_saves(None);
        assert_eq!(rig.store.tokens(), Some(tokens(1)));
        rig
    }

    #[test]
    fn stop_saves_a_pair_the_store_refused_before_it_returns() {
        let rig = unsaved_pair();
        rig.twitch.stop();
        assert_eq!(rig.store.tokens(), Some(tokens(2)));
    }

    /// A sign-out and a stop that both land before the worker wakes.
    fn sign_out_and_stop(rig: &Rig) {
        {
            let mut control = lock(&rig.twitch.shared.control);
            control.sign_out = true;
            control.stopped = true;
        }
        rig.twitch.stop();
    }

    #[test]
    fn stop_drops_a_refused_pair_for_a_waiting_sign_out() {
        let rig = unsaved_pair();
        let calls = rig.store.calls();
        sign_out_and_stop(&rig);
        assert_eq!(rig.store.tokens(), None);
        // The delete alone: the pair was not saved first.
        assert_eq!(rig.store.calls(), calls + 1);
        assert!(!rig.mark.is_set());
    }

    #[test]
    fn a_sign_out_waiting_at_stop_without_a_client_id_touches_nothing() {
        let rig = Rig::start(None, Some(tokens(1)), fast());
        sign_out_and_stop(&rig);
        assert_eq!(rig.store.calls(), 0);
        assert_eq!(rig.mark.calls(), 0);
    }

    /// Sign out, then stop, while a call is in flight; `release` lets the call
    /// answer once the stop is waiting for it.
    fn sign_out_and_stop_mid_call(rig: &Rig, release: &Sender<()>) {
        sign_out_and_stop_while_held(rig, || release.send(()).unwrap());
    }

    /// Sign out, then stop, while the test holds the worker up; `resume` lets
    /// it go on once the stop is waiting for it.
    fn sign_out_and_stop_while_held(rig: &Rig, resume: impl FnOnce()) {
        rig.twitch.sign_out();
        stop_while_held(rig, || {
            // Killed here, the next start still finishes it.
            assert!(rig.mark.is_set());
            resume();
        });
    }

    /// Stop while the test holds the worker up; `resume` lets it go on once the
    /// stop is waiting for it.
    fn stop_while_held(rig: &Rig, resume: impl FnOnce()) {
        let twitch = &rig.twitch;
        thread::scope(|scope| {
            scope.spawn(|| twitch.stop());
            let deadline = Instant::now() + WAIT;
            while !lock(&twitch.shared.control).stopped {
                assert!(Instant::now() < deadline, "never asked to stop");
                thread::sleep(POLL);
            }
            resume();
        });
    }

    #[test]
    fn a_sign_in_sent_after_a_waiting_sign_out_follows_it() {
        let (rig, release) = held_subscribe(1, fast());
        rig.http.reply(DEVICE_URL, 200, DEVICE);
        rig.http
            .reply(DEVICE_GRANT, 400, r#"{"message":"authorization_pending"}"#);
        let _conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, 1);
        rig.twitch.sign_out();
        rig.twitch.sign_in();
        release.send(()).unwrap();
        rig.until_auth(&Auth::SignedOut);
        rig.until_auth(&pending());
        assert_eq!(rig.store.tokens(), None);
    }

    #[test]
    fn a_sign_out_waiting_at_stop_behind_a_later_sign_in_still_happens() {
        let (rig, release) = held_subscribe(1, fast());
        let _conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, 1);
        rig.twitch.sign_out();
        rig.twitch.sign_in();
        stop_while_held(&rig, || {
            assert!(rig.mark.is_set());
            release.send(()).unwrap();
        });
        assert_eq!(rig.store.tokens(), None);
        assert_eq!(rig.http.count(DEVICE_URL), 0);
    }

    #[test]
    fn a_sign_out_cancels_a_waiting_sign_in() {
        let (rig, release) = held_subscribe(1, fast());
        let _conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, 1);
        rig.twitch.sign_in();
        rig.twitch.sign_out();
        release.send(()).unwrap();
        rig.until_auth(&Auth::SignedOut);
        rig.assert_quiet();
        assert_eq!(rig.http.count(DEVICE_URL), 0);
    }

    #[test]
    fn a_rejected_token_is_not_refreshed_once_stopping() {
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 401, "");
        http.reply(REFRESH, 200, &token_body(2));
        let store = MemoryStore::with(Some(tokens(1)));
        let (rig, release) = held(VALIDATE_URL, 1, store, http, stalled());
        rig.until_requests(VALIDATE_URL, 1);
        stop_while_held(&rig, || release.send(()).unwrap());
        assert_eq!(rig.http.total(), 1);
        assert_eq!(rig.es.attempts(), 0);
        // Nor is the skipped call shown as a failure.
        assert_eq!(rig.twitch.current().auth, Auth::Checking);
        // The refresh token is unspent: the next start uses it.
        assert_eq!(rig.store.tokens(), Some(tokens(1)));
    }

    #[test]
    fn eventsub_is_not_dialled_once_stopping() {
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 200, USER);
        let store = MemoryStore::with(Some(tokens(1)));
        let (rig, release) = held(VALIDATE_URL, 1, store, http, stalled());
        rig.until_requests(VALIDATE_URL, 1);
        stop_while_held(&rig, || release.send(()).unwrap());
        assert_eq!(rig.es.attempts(), 0);
        assert_eq!(rig.http.total(), 1);
    }

    #[test]
    fn a_grant_that_answers_once_stopping_is_saved_but_not_used() {
        let http = FakeHttp::new();
        http.reply(DEVICE_URL, 200, DEVICE);
        http.reply(DEVICE_GRANT, 200, &token_body(1));
        http.reply(VALIDATE_URL, 200, USER);
        let (rig, release) = held(DEVICE_GRANT, 1, MemoryStore::default(), http, stalled());
        rig.twitch.sign_in();
        rig.until_requests(DEVICE_GRANT, 1);
        stop_while_held(&rig, || release.send(()).unwrap());
        assert_eq!(rig.store.tokens(), Some(tokens(1)));
        assert_eq!(rig.http.total(), 2);
        assert_eq!(rig.es.attempts(), 0);
    }

    #[test]
    fn a_sign_out_waiting_behind_a_call_still_happens_on_stop() {
        let (rig, release) = held_subscribe(1, fast());
        let _conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, 1);
        let requests = rig.http.total();
        sign_out_and_stop_mid_call(&rig, &release);
        assert_eq!(rig.store.tokens(), None);
        assert!(!rig.mark.is_set());
        // It adds no call of its own to the exit.
        assert_eq!(rig.http.total(), requests);
    }

    #[test]
    fn a_sign_out_waiting_at_stop_that_the_store_refuses_leaves_its_mark() {
        let (rig, release) = held_subscribe(1, fast());
        let _conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, 1);
        rig.store.fail_clears(Some("synthetic store locked"));
        sign_out_and_stop_mid_call(&rig, &release);
        assert_eq!(rig.store.tokens(), Some(tokens(1)));
        assert!(rig.mark.is_set());
    }

    #[test]
    fn a_refresh_that_answers_after_a_sign_out_saves_nothing() {
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 401, "");
        http.reply(REFRESH, 200, &token_body(2));
        let (rig, release) = held(
            REFRESH,
            1,
            MemoryStore::with(Some(tokens(1))),
            http,
            stalled(),
        );
        rig.until_requests(REFRESH, 1);
        sign_out_and_stop_mid_call(&rig, &release);
        assert_eq!(rig.store.tokens(), None);
        assert!(!rig.mark.is_set());
        // The load at start and the delete: pair 2 was never saved, nor used.
        assert_eq!(rig.store.calls(), 2);
        assert_eq!(rig.http.total(), 2);
        assert_eq!(rig.es.attempts(), 0);
    }

    #[test]
    fn a_grant_that_answers_after_a_sign_out_saves_nothing() {
        let http = FakeHttp::new();
        http.reply(DEVICE_URL, 200, DEVICE);
        http.reply(DEVICE_GRANT, 200, &token_body(1));
        let (rig, release) = held(DEVICE_GRANT, 1, MemoryStore::default(), http, stalled());
        rig.twitch.sign_in();
        rig.until_requests(DEVICE_GRANT, 1);
        sign_out_and_stop_mid_call(&rig, &release);
        assert_eq!(rig.store.tokens(), None);
        assert!(!rig.mark.is_set());
        assert_eq!(rig.store.calls(), 2);
        assert_eq!(rig.http.total(), 2);
        assert_eq!(rig.es.attempts(), 0);
    }

    #[test]
    fn a_sign_out_during_the_save_of_a_grant_keeps_its_mark_until_the_delete() {
        let http = FakeHttp::new();
        http.reply(DEVICE_URL, 200, DEVICE);
        http.reply(DEVICE_GRANT, 200, &token_body(1));
        let store = MemoryStore::default();
        let (save_starts, release_save) = store.hold_save();
        let (clear_starts, release_clear) = store.hold_clear();
        let rig = Rig::with(Some("synthetic-client"), store, http, stalled());
        rig.twitch.sign_in();
        save_starts.recv_timeout(WAIT).expect("no save");
        sign_out_and_stop_while_held(&rig, || {
            release_save.send(()).unwrap();
            clear_starts.recv_timeout(WAIT).expect("no delete");
            // The new tokens are saved: killed here, only the mark deletes them.
            assert_eq!(rig.store.tokens(), Some(tokens(1)));
            assert!(rig.mark.is_set());
            release_clear.send(()).unwrap();
        });
        assert_eq!(rig.store.tokens(), None);
        assert!(!rig.mark.is_set());
    }

    #[test]
    fn sign_out_drops_a_pair_the_store_refused() {
        let rig = unsaved_pair();
        rig.twitch.sign_out();
        rig.until_auth(&Auth::SignedOut);
        assert_eq!(rig.store.tokens(), None);
        // A code that expires goes back to the tokens: there are none.
        rig.http.reply(DEVICE_URL, 200, DEVICE);
        rig.http
            .reply(DEVICE_GRANT, 400, r#"{"message":"invalid device code"}"#);
        rig.twitch.sign_in();
        rig.until_auth(&pending());
        rig.until_auth(&Auth::SignedOut);
        assert_eq!(rig.http.count(VALIDATE_URL), 1);
        // Nor does the save on exit bring them back.
        rig.twitch.stop();
        assert_eq!(rig.store.tokens(), None);
    }

    /// Reject the access token on `route`, which the worker calls on a timer
    /// during a live session, while the store refuses the rotated pair: the
    /// failure is shown, and the pair is saved on the retry with the session
    /// never having failed. `ok` is the route's reply once refreshed.
    fn assert_a_failed_save_is_shown_and_retried(rig: &Rig, route: &str, ok: &str) {
        let conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        rig.until_auth(&signed_in());
        rig.store.fail_saves(Some("synthetic store full"));
        rig.http.set(REFRESH, 200, &token_body(2));
        rig.http.set(route, 401, "");
        rig.until_auth(&Auth::Unavailable {
            message: "synthetic store full".into(),
        });
        rig.until_closed(&conn);
        assert_eq!(rig.store.tokens(), Some(tokens(1)));

        rig.http.set(route, 200, ok);
        rig.store.fail_saves(None);
        let _next = rig.welcome("synthetic-session-2");
        rig.until_auth(&signed_in());
        assert_eq!(rig.store.tokens(), Some(tokens(2)));
        // The spent refresh token is never sent again.
        assert_eq!(rig.http.count(REFRESH), 1);
        let validate = rig.http.requests(VALIDATE_URL).pop().unwrap();
        assert_eq!(
            validate.header_value("Authorization"),
            Some("OAuth synthetic-access-2")
        );
    }

    #[test]
    fn a_failed_save_during_a_viewer_poll_is_shown_and_retried() {
        let rig = Rig::signed_in(Timing {
            viewers_every: Duration::from_millis(30),
            ..fast()
        });
        assert_a_failed_save_is_shown_and_retried(&rig, STREAMS_URL, OFFLINE);
    }

    #[test]
    fn a_failed_save_during_the_hourly_validate_is_shown_and_retried() {
        let rig = Rig::signed_in(Timing {
            validate_every: Duration::from_millis(30),
            ..fast()
        });
        assert_a_failed_save_is_shown_and_retried(&rig, VALIDATE_URL, USER);
    }

    #[test]
    fn a_pair_whose_save_failed_never_replaces_a_newer_saved_one() {
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 200, USER);
        http.reply(STREAMS_URL, 401, "");
        http.reply(STREAMS_URL, 200, OFFLINE);
        http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        http.reply(REFRESH, 200, &token_body(2));
        http.reply(REFRESH, 200, &token_body(3));
        let store = MemoryStore::with(Some(tokens(1)));
        store.fail_saves(Some("synthetic store full"));
        let rig = Rig::with(Some("synthetic-client"), store, http, fast());
        // The first viewer poll, before the welcome is read, refreshes to pair 2,
        // which the store refuses; the retry saves it.
        let dropped = rig.es.accept();
        rig.until_auth(&Auth::Unavailable {
            message: "synthetic store full".into(),
        });
        rig.until_closed(&dropped);
        assert_eq!(rig.http.count(REFRESH), 1);
        assert_eq!(rig.store.tokens(), Some(tokens(1)));
        rig.store.fail_saves(None);
        let conn = rig.welcome("synthetic-session");
        rig.until_auth(&signed_in());
        assert_eq!(rig.store.tokens(), Some(tokens(2)));
        // The revocation refreshes to pair 3, which is saved; then the session fails.
        rig.es.refuse(Some("synthetic refused"));
        conn.send(
            json!({"metadata":{"message_type":"revocation"},
                "payload":{"subscription":{"status":"authorization_revoked"}}})
            .to_string(),
        );
        rig.until_auth(&Auth::Unavailable {
            message: "synthetic refused".into(),
        });
        rig.es.refuse(None);
        let _next = rig.welcome("synthetic-session-2");
        rig.until_auth(&signed_in());
        assert_eq!(rig.store.tokens(), Some(tokens(3)));
        let validate = rig.http.requests(VALIDATE_URL).pop().unwrap();
        assert_eq!(
            validate.header_value("Authorization"),
            Some("OAuth synthetic-access-3")
        );
        let spent: Vec<_> = rig
            .http
            .requests(REFRESH)
            .iter()
            .map(|r| r.form_value("refresh_token").map(String::from))
            .collect();
        assert_eq!(
            spent,
            [
                Some("synthetic-refresh-1".into()),
                Some("synthetic-refresh-2".into())
            ]
        );
    }

    /// Records when it is dropped. Held by the worker's transport, that is when
    /// the worker thread ends.
    struct MarkOnDrop(Arc<Mutex<Vec<Instant>>>);

    impl Drop for MarkOnDrop {
        fn drop(&mut self) {
            lock(&self.0).push(Instant::now());
        }
    }

    #[test]
    fn stop_is_not_held_up_by_the_remaining_subscription_calls() {
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 200, USER);
        http.reply(STREAMS_URL, 200, OFFLINE);
        http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        let (release, held) = mpsc::channel::<()>();
        // When the held call returned, then when the worker thread ended.
        let marks = Arc::new(Mutex::new(Vec::new()));
        let (resumed, ended) = (Arc::clone(&marks), MarkOnDrop(Arc::clone(&marks)));
        let rig = Rig::wrapped(
            Some("synthetic-client"),
            MemoryStore::with(Some(tokens(1))),
            MemoryMark::default(),
            http,
            |inner| {
                let held = Mutex::new(held);
                Box::new(move |request| {
                    let _until_the_worker_ends = &ended;
                    let reply = inner(request);
                    if route_of(request) == SUBSCRIPTIONS_URL {
                        let _ = lock(&held).recv_timeout(WAIT);
                        lock(&resumed).push(Instant::now());
                    }
                    reply
                })
            },
            FakeEventSub::new(POLL),
            fast(),
        );
        let _conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, 1);
        stop_while_held(&rig, || release.send(()).unwrap());
        assert_eq!(rig.http.count(SUBSCRIPTIONS_URL), 1);
        // Both timed on the worker thread.
        let marks = lock(&marks).clone();
        let waited = marks[1] - marks[0];
        assert!(waited < Duration::from_millis(350), "{waited:?}");
    }

    #[test]
    fn slow_viewer_polls_do_not_lapse_the_keepalive() {
        // Each poll takes longer than the 120 ms keepalive window, and one
        // comes before every read. All the frames are waiting from the start.
        let (es, connect) = FakeEventSub::new(POLL);
        let mut frames = vec![Frame::Text(welcome("synthetic-session"))];
        frames.extend(vec![Frame::Text(keepalive()); 3]);
        frames.push(Frame::Text(follow("m1")));
        es.greet(EVENTSUB_URL, frames);
        let rig = Rig::signed_in_on(
            (es, connect),
            Some((STREAMS_URL, Duration::from_millis(200))),
            Timing {
                keepalive_slack: Duration::from_millis(20),
                viewers_every: Duration::from_millis(50),
                ..no_redial()
            },
        );
        let _conn = rig.es.accept();
        rig.until("the last frame", |s| s.events.len() == 1);
        // One before the welcome and one before each frame after it.
        assert!(rig.http.count(STREAMS_URL) >= 5);
        assert_eq!(rig.es.attempts(), 1);
    }

    #[test]
    fn slow_subscribe_calls_do_not_lapse_the_keepalive() {
        // Ten calls of 50 ms outlast both the 300 ms keepalive window and the
        // 300 ms the welcome had. The chat line waits in the socket meanwhile.
        let (es, connect) = FakeEventSub::new(POLL);
        es.greet(
            EVENTSUB_URL,
            vec![
                Frame::Text(welcome("synthetic-session")),
                Frame::Text(chat_line("chat-1", "2002")),
            ],
        );
        let rig = Rig::signed_in_on(
            (es, connect),
            Some((SUBSCRIPTIONS_URL, Duration::from_millis(50))),
            Timing {
                keepalive_slack: Duration::from_millis(200),
                welcome_timeout: Duration::from_millis(300),
                ..no_redial()
            },
        );
        let _conn = rig.es.accept();
        let state = rig.until("chat", |s| s.chat.len() == 1);
        assert_eq!(state.auth, signed_in());
        assert_eq!(rig.es.attempts(), 1);
        assert_eq!(rig.http.count(SUBSCRIPTIONS_URL), SUBS);
    }

    #[test]
    fn a_slow_reconnect_dial_does_not_lapse_the_keepalive() {
        // The dial alone outlasts the 300 ms keepalive window.
        let (es, connect) = FakeEventSub::new(POLL);
        es.greet(
            EVENTSUB_URL,
            vec![
                Frame::Text(welcome("synthetic-session")),
                Frame::Text(reconnect_to("wss://example.test/ws?moved=1")),
            ],
        );
        // The ping: the welcome is not there yet when the dial returns.
        es.greet("moved", vec![Frame::Control, Frame::Text(long_welcome())]);
        let slow: Connect = Box::new(move |url| {
            if url.contains("moved") {
                thread::sleep(Duration::from_millis(400));
            }
            connect(url)
        });
        let timing = Timing {
            keepalive_slack: Duration::from_millis(200),
            ..no_redial()
        };
        let rig = Rig::signed_in_on((es, slow), None, timing);
        let old = rig.es.accept();
        let moved = rig.es.accept();
        rig.until_closed(&old);
        moved.send(chat_line("chat-1", "2002"));
        rig.until("chat on the new socket", |s| s.chat.len() == 1);
        assert_eq!(rig.es.attempts(), 2);
        assert_eq!(rig.http.count(SUBSCRIPTIONS_URL), SUBS);
    }

    #[test]
    fn a_revoked_refresh_token_signs_out_and_sign_in_recovers_without_a_restart() {
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 401, "");
        http.reply(VALIDATE_URL, 200, USER);
        http.reply(REFRESH, 400, r#"{"message":"Invalid refresh token"}"#);
        let rig = Rig::with(
            Some("synthetic-client"),
            MemoryStore::with(Some(tokens(1))),
            http,
            fast(),
        );
        rig.until_auth(&Auth::SignedOut);
        assert_eq!(rig.twitch.current(), TwitchState::empty(Auth::SignedOut));

        rig.http.reply(DEVICE_URL, 200, DEVICE);
        rig.http.reply(DEVICE_GRANT, 200, &token_body(3));
        rig.http.reply(STREAMS_URL, 200, OFFLINE);
        rig.twitch.sign_in();
        rig.until_auth(&signed_in());
        assert_eq!(rig.store.tokens(), Some(tokens(3)));
    }

    #[test]
    fn a_token_still_rejected_after_a_refresh_signs_out() {
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 401, "");
        http.reply(REFRESH, 200, &token_body(2));
        let rig = Rig::with(
            Some("synthetic-client"),
            MemoryStore::with(Some(tokens(1))),
            http,
            fast(),
        );
        rig.until_auth(&Auth::SignedOut);
        rig.assert_quiet();
        assert_eq!(rig.twitch.current().auth, Auth::SignedOut);
        assert_eq!(rig.http.count(REFRESH), 1);
    }

    #[test]
    fn an_unreachable_twitch_is_unavailable_and_retried_until_it_answers() {
        let http = FakeHttp::new();
        http.fail(VALIDATE_URL, "synthetic network down");
        http.fail(VALIDATE_URL, "synthetic network down");
        http.reply(VALIDATE_URL, 200, USER);
        http.reply(STREAMS_URL, 200, OFFLINE);
        http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        let rig = Rig::with(
            Some("synthetic-client"),
            MemoryStore::with(Some(tokens(1))),
            http,
            fast(),
        );
        rig.until_auth(&Auth::Unavailable {
            message: "synthetic network down".into(),
        });
        let _conn = rig.welcome("synthetic-session");
        rig.until_auth(&signed_in());
        assert_eq!(rig.http.count(VALIDATE_URL), 3);
        assert_eq!(rig.store.tokens(), Some(tokens(1)));
    }

    #[test]
    fn an_unreadable_credential_store_is_unavailable() {
        let store = MemoryStore::default();
        store.fail(Some("synthetic store failure"));
        let rig = Rig::with(Some("synthetic-client"), store, FakeHttp::new(), fast());
        rig.until_auth(&Auth::Unavailable {
            message: "synthetic store failure".into(),
        });
        rig.store.fail(None);
        rig.until_auth(&Auth::SignedOut);
    }

    #[test]
    fn a_store_that_cannot_save_new_tokens_is_an_error() {
        let rig = Rig::start(Some("synthetic-client"), None, fast());
        rig.http.reply(DEVICE_URL, 200, DEVICE);
        rig.http.reply(DEVICE_GRANT, 200, &token_body(1));
        // Let the worker read the (empty) store before it starts failing.
        let deadline = Instant::now() + WAIT;
        while rig.store.calls() == 0 {
            assert!(Instant::now() < deadline, "the store was never read");
            thread::sleep(POLL);
        }
        rig.store.fail(Some("synthetic store full"));
        rig.twitch.sign_in();
        rig.until_auth(&Auth::Error {
            message: "synthetic store full".into(),
        });
    }

    /// Signed out, then approved on Twitch while the store refuses saves only:
    /// the failed sign-in, with nothing saved.
    fn refused_save() -> (Rig, Auth) {
        let rig = Rig::start(Some("synthetic-client"), None, fast());
        rig.http.reply(DEVICE_URL, 200, DEVICE);
        rig.http.reply(DEVICE_GRANT, 200, &token_body(1));
        rig.store.fail_saves(Some("synthetic store full"));
        rig.twitch.sign_in();
        let failed = Auth::Error {
            message: "synthetic store full".into(),
        };
        rig.until_auth(&failed);
        (rig, failed)
    }

    #[test]
    fn a_failed_sign_in_with_nothing_saved_stays_until_a_new_try() {
        let (rig, failed) = refused_save();
        rig.assert_quiet();
        assert_eq!(rig.twitch.current().auth, failed);

        rig.http.reply(VALIDATE_URL, 200, USER);
        rig.http.reply(STREAMS_URL, 200, OFFLINE);
        rig.http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        rig.store.fail_saves(None);
        rig.twitch.sign_in();
        rig.until_auth(&pending());
        rig.until_auth(&signed_in());
        assert_eq!(rig.store.tokens(), Some(tokens(1)));
    }

    #[test]
    fn sign_out_clears_a_failed_sign_in_that_stays() {
        let (rig, _) = refused_save();
        rig.assert_quiet();
        rig.twitch.sign_out();
        rig.until_auth(&Auth::SignedOut);
    }

    #[test]
    fn a_failed_sign_in_with_tokens_saved_goes_back_to_them() {
        let rig = Rig::start(Some("synthetic-client"), None, fast());
        rig.http.fail(DEVICE_URL, "synthetic network down");
        rig.http.reply(VALIDATE_URL, 200, USER);
        rig.http.reply(STREAMS_URL, 200, OFFLINE);
        rig.http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        rig.store.save(&tokens(1)).unwrap();
        rig.twitch.sign_in();
        rig.until_auth(&Auth::Error {
            message: "synthetic network down".into(),
        });
        rig.until_auth(&signed_in());
        assert_eq!(rig.store.tokens(), Some(tokens(1)));
    }

    #[test]
    fn a_failed_sign_in_stays_while_the_store_cannot_be_read_and_is_retried() {
        let rig = Rig::start(Some("synthetic-client"), None, fast());
        rig.http.reply(DEVICE_URL, 200, DEVICE);
        rig.http.reply(DEVICE_GRANT, 200, &token_body(2));
        rig.http.reply(VALIDATE_URL, 200, USER);
        rig.http.reply(STREAMS_URL, 200, OFFLINE);
        rig.http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        rig.store.save(&tokens(1)).unwrap();
        rig.store.fail(Some("synthetic store locked"));
        rig.twitch.sign_in();
        let failed = Auth::Error {
            message: "synthetic store locked".into(),
        };
        rig.until_auth(&failed);
        // Whether tokens are saved is unknown, so it never claims they are.
        rig.assert_quiet();
        assert_eq!(rig.twitch.current().auth, failed);
        rig.store.fail(None);
        rig.until_auth(&signed_in());
        assert_eq!(rig.store.tokens(), Some(tokens(1)));
    }

    #[test]
    fn chat_and_events_join_the_state_and_viewers_follow_the_stream() {
        let timing = Timing {
            viewers_every: Duration::from_millis(50),
            ..fast()
        };
        let rig = Rig::signed_in(timing);
        rig.http
            .set(STREAMS_URL, 200, r#"{"data":[{"viewer_count":37}]}"#);
        let conn = rig.welcome("synthetic-session");
        rig.until("viewers", |s| s.viewers == Some(37));

        conn.send(notification(
            "m1",
            "channel.chat.message",
            json!({"chatter_user_name":"Viewer_One","message_id":"chat-1",
                "chatter_user_id":"2002","broadcaster_user_id":"1001",
                "message":{"text":"hello"},"color":"#1E90FF"}),
        ));
        let state = rig.until("a chat line", |s| !s.chat.is_empty());
        assert_eq!(
            state.chat,
            [ChatMessage {
                id: "chat-1".into(),
                user_id: "2002".into(),
                user: "Viewer_One".into(),
                color: Some("#1E90FF".into()),
                text: "hello".into(),
                mention: false,
                at_ms: NOW_MS,
            }]
        );
        conn.send(notification(
            "m2",
            "channel.raid",
            json!({"from_broadcaster_user_name":"Other_Channel","viewers":12}),
        ));
        let state = rig.until("an event", |s| !s.events.is_empty());
        assert_eq!(
            state.events,
            [StreamEvent {
                id: "m2".into(),
                kind: EventKind::Raid,
                user: "Other_Channel".into(),
                detail: "12 viewers".into(),
                at_ms: NOW_MS,
            }]
        );

        rig.http.set(STREAMS_URL, 200, OFFLINE);
        rig.until("offline", |s| s.viewers.is_none());
    }

    fn live(count: u64) -> String {
        json!({"data":[{"viewer_count":count}]}).to_string()
    }

    #[test]
    fn the_viewer_count_clears_after_three_failed_polls_in_a_row() {
        let down = "synthetic network down";
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 200, USER);
        http.reply(STREAMS_URL, 200, &live(5));
        // Two failures, then an answer, twice over: the count stays.
        http.fail(STREAMS_URL, down);
        http.reply(STREAMS_URL, 500, "");
        http.reply(STREAMS_URL, 200, &live(6));
        http.reply(STREAMS_URL, 200, "{}");
        http.fail(STREAMS_URL, down);
        http.reply(STREAMS_URL, 200, &live(7));
        // Three in a row: it clears, until Twitch answers again.
        http.fail(STREAMS_URL, down);
        http.reply(STREAMS_URL, 500, "");
        http.reply(STREAMS_URL, 200, "{}");
        http.reply(STREAMS_URL, 200, &live(8));
        let rig = Rig::with(
            Some("synthetic-client"),
            MemoryStore::with(Some(tokens(1))),
            http,
            // No welcome is sent: the polls run while it is awaited.
            Timing {
                viewers_every: Duration::from_millis(20),
                welcome_timeout: WAIT,
                ..fast()
            },
        );
        let counts = RefCell::new(vec![None]);
        rig.until("the last count", |s| {
            assert!(matches!(s.auth, Auth::Checking | Auth::SignedIn { .. }));
            let mut counts = counts.borrow_mut();
            if counts.last() != Some(&s.viewers) {
                counts.push(s.viewers);
            }
            s.viewers == Some(8)
        });
        assert_eq!(
            counts.into_inner(),
            [None, Some(5), Some(6), Some(7), None, Some(8)]
        );
    }

    /// Signed in to a live stream, the count scripted before the first poll.
    fn watched(timing: Timing) -> Rig {
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 200, USER);
        http.reply(STREAMS_URL, 200, &live(37));
        http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        let store = MemoryStore::with(Some(tokens(1)));
        Rig::with(Some("synthetic-client"), store, http, timing)
    }

    #[test]
    fn the_viewer_count_is_read_again_at_once_after_a_session_ends_early() {
        // Neither the next scheduled poll nor a held session comes in this test.
        let rig = watched(Timing {
            stable_after: Duration::from_secs(3600),
            ..fast()
        });
        let conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        rig.until("viewers", |s| s.viewers == Some(37));
        drop(conn);
        rig.until("cleared", |s| s.viewers.is_none());
        let _again = rig.welcome("synthetic-session-2");
        rig.until("signed in with viewers", |s| {
            s.auth == signed_in() && s.viewers == Some(37)
        });
    }

    #[test]
    fn the_viewer_count_clears_when_twitch_auth_leaves_signed_in() {
        let rig = watched(fast());
        let conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        rig.until("viewers", |s| s.viewers == Some(37));
        rig.es.refuse(Some("synthetic network down"));
        drop(conn);
        let state = rig.until("unavailable", |s| {
            matches!(s.auth, Auth::Unavailable { .. })
        });
        assert_eq!(state.viewers, None);
    }

    #[test]
    fn keepalives_hold_the_session_and_silence_reconnects_and_resubscribes() {
        let rig = Rig::signed_in(Timing {
            keepalive_slack: Duration::from_millis(1900),
            ..fast()
        });
        let conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        // Keepalive timeout: 10 seconds of 10 ms plus 1.9 s grace = 2 s, which
        // these outlast.
        for _ in 0..5 {
            thread::sleep(Duration::from_millis(500));
            conn.send(keepalive());
        }
        assert_eq!(rig.es.attempts(), 1);
        let again = rig.es.accept();
        assert_eq!(again.url, EVENTSUB_URL);
        again.send(welcome("synthetic-session-2"));
        rig.until_requests(SUBSCRIPTIONS_URL, 2 * SUBS);
        let last = rig.http.requests(SUBSCRIPTIONS_URL).pop().unwrap();
        let Body::Json(json) = &last.body else {
            panic!("not JSON")
        };
        assert!(json.contains("synthetic-session-2"));
        assert_eq!(rig.twitch.current().auth, signed_in());
        drop(conn);
    }

    #[test]
    fn a_session_that_held_reconnects_at_once_when_closed() {
        // Held: `stable_after` is zero in `fast`. A backoff would outlast the
        // five seconds `accept` allows.
        let rig = Rig::signed_in(stalled());
        let conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        conn.close();
        let closed = conn.until_close_read();
        let again = rig.welcome("synthetic-session-2");
        // Both timed on the worker thread.
        let waited = rig.es.dialled()[1] - closed;
        assert!(waited < Duration::from_millis(500), "{waited:?}");
        assert_eq!(again.url, EVENTSUB_URL);
        rig.until_requests(SUBSCRIPTIONS_URL, 2 * SUBS);
    }

    #[test]
    fn a_session_closed_soon_after_its_welcome_backs_off() {
        let rig = Rig::signed_in(Timing {
            stable_after: Duration::from_secs(3600),
            backoff_base: Duration::from_millis(150),
            backoff_max: Duration::from_millis(300),
            ..fast()
        });
        let mut gaps = Vec::new();
        let mut conn = rig.welcome("synthetic-session-0");
        for n in 1..=2 {
            rig.until_requests(SUBSCRIPTIONS_URL, SUBS * n);
            let closed = Instant::now();
            drop(conn);
            conn = rig.welcome(&format!("synthetic-session-{n}"));
            gaps.push(closed.elapsed());
        }
        assert!(gaps[0] >= Duration::from_millis(140), "{gaps:?}");
        assert!(gaps[1] >= Duration::from_millis(290), "{gaps:?}");
        rig.until_auth(&signed_in());
    }

    #[test]
    fn the_wait_after_a_session_that_closed_early_reads_unavailable() {
        let rig = Rig::signed_in(Timing {
            stable_after: Duration::from_secs(3600),
            ..stalled()
        });
        let conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        conn.send(chat_line("chat-1", "2002"));
        rig.until("chat", |s| s.chat.len() == 1);
        drop(conn);
        let lost = rig.until_auth(&Auth::Unavailable {
            message: "the EventSub session ended early".into(),
        });
        assert_eq!(lost.chat.len(), 1);
        // Sign-in retries at once, on the saved tokens.
        rig.twitch.sign_in();
        let _next = rig.welcome("synthetic-session-2");
        let back = rig.until_auth(&signed_in());
        assert_eq!(back.chat.len(), 1);
        assert_eq!(rig.http.count(DEVICE_URL), 0);
    }

    fn chat_line(id: &str, user_id: &str) -> String {
        notification(
            &format!("n-{id}"),
            "channel.chat.message",
            json!({"chatter_user_id":user_id,"chatter_user_name":format!("Viewer_{user_id}"),
                "message_id":id,"message":{"text":"hello"},"color":""}),
        )
    }

    fn chat_ids(state: &TwitchState) -> Vec<&str> {
        state.chat.iter().map(|line| line.id.as_str()).collect()
    }

    #[test]
    fn moderation_takes_the_right_lines_out_of_chat_and_leaves_events() {
        let rig = Rig::signed_in(fast());
        let conn = rig.welcome("synthetic-session");
        conn.send(notification(
            "m1",
            "channel.follow",
            json!({"user_name":"Viewer_One"}),
        ));
        for (id, user_id) in [
            ("chat-1", "2002"),
            ("chat-2", "3003"),
            ("chat-3", "2002"),
            ("chat-4", "3003"),
            ("chat-5", "4004"),
        ] {
            conn.send(chat_line(id, user_id));
        }
        rig.until("five lines", |s| s.chat.len() == 5);

        conn.send(notification(
            "m2",
            "channel.chat.message_delete",
            json!({"broadcaster_user_id":"1001","target_user_id":"3003","message_id":"chat-2"}),
        ));
        let state = rig.until("the delete", |s| s.chat.len() == 4);
        assert_eq!(chat_ids(&state), ["chat-1", "chat-3", "chat-4", "chat-5"]);

        conn.send(notification(
            "m3",
            "channel.chat.clear_user_messages",
            json!({"broadcaster_user_id":"1001","target_user_id":"2002"}),
        ));
        let state = rig.until("the user clear", |s| s.chat.len() == 2);
        assert_eq!(chat_ids(&state), ["chat-4", "chat-5"]);

        conn.send(notification(
            "m4",
            "channel.chat.clear",
            json!({"broadcaster_user_id":"1001"}),
        ));
        let state = rig.until("the chat clear", |s| s.chat.is_empty());
        assert_eq!(state.events.len(), 1);
        assert_eq!(state.auth, signed_in());

        conn.send(chat_line("chat-6", "2002"));
        let state = rig.until("chat after the clear", |s| !s.chat.is_empty());
        assert_eq!(chat_ids(&state), ["chat-6"]);
    }

    #[test]
    fn a_clear_delivered_again_spares_the_lines_sent_after_it() {
        for (kind, event) in [
            ("channel.chat.clear", json!({"broadcaster_user_id":"1001"})),
            (
                "channel.chat.clear_user_messages",
                json!({"broadcaster_user_id":"1001","target_user_id":"2002"}),
            ),
        ] {
            let rig = Rig::signed_in(fast());
            let conn = rig.welcome("synthetic-session");
            let clear = |id: &str| notification(id, kind, event.clone());
            conn.send(chat_line("chat-1", "2002"));
            rig.until("the line", |s| s.chat.len() == 1);
            conn.send(clear("m1"));
            rig.until("the clear", |s| s.chat.is_empty());
            conn.send(chat_line("chat-2", "2002"));
            conn.send(clear("m1"));
            conn.send(chat_line("chat-3", "2002"));
            let state = rig.until("the last line", |s| {
                s.chat.last().is_some_and(|line| line.id == "chat-3")
            });
            assert_eq!(chat_ids(&state), ["chat-2", "chat-3"], "{kind}");

            // Nor after an outage, which keeps the chat.
            drop(conn);
            let conn = rig.welcome("synthetic-session-2");
            conn.send(clear("m1"));
            conn.send(chat_line("chat-4", "2002"));
            let state = rig.until("a line after the outage", |s| {
                s.chat.last().is_some_and(|line| line.id == "chat-4")
            });
            assert_eq!(chat_ids(&state), ["chat-2", "chat-3", "chat-4"], "{kind}");

            // A new clear still applies.
            conn.send(clear("m2"));
            rig.until("the new clear", |s| s.chat.is_empty());
        }
    }

    #[test]
    fn an_outage_keeps_the_feeds_and_reads_unavailable_until_a_session_is_back() {
        let rig = Rig::signed_in(fast());
        let conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        conn.send(chat_line("chat-1", "2002"));
        conn.send(notification(
            "m1",
            "channel.follow",
            json!({"user_name":"Viewer_One"}),
        ));
        rig.until("both feeds", |s| s.chat.len() == 1 && s.events.len() == 1);

        rig.es.refuse(Some("synthetic refused"));
        drop(conn);
        let lost = rig.until_auth(&Auth::Unavailable {
            message: "synthetic refused".into(),
        });
        assert_eq!((lost.chat.len(), lost.events.len()), (1, 1));
        // Retries whose tokens validate but whose socket is refused never read signed in.
        let tried = rig.es.attempts();
        let deadline = Instant::now() + WAIT;
        while rig.es.attempts() < tried + 3 {
            assert!(Instant::now() < deadline, "never retried");
            thread::sleep(POLL);
        }
        for state in rig.rx.try_iter() {
            assert!(
                matches!(state.auth, Auth::Unavailable { .. }),
                "{:?}",
                state.auth
            );
        }

        rig.es.refuse(None);
        let _next = rig.welcome("synthetic-session-2");
        let back = rig.until_auth(&signed_in());
        assert_eq!((back.chat, back.events), (lost.chat, lost.events));
    }

    #[test]
    fn sign_out_during_an_outage_empties_both_feeds() {
        let rig = Rig::signed_in(stalled());
        let conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        conn.send(chat_line("chat-1", "2002"));
        conn.send(notification(
            "m1",
            "channel.follow",
            json!({"user_name":"Viewer_One"}),
        ));
        rig.until("both feeds", |s| s.chat.len() == 1 && s.events.len() == 1);
        rig.es.refuse(Some("synthetic refused"));
        drop(conn);
        let lost = rig.until("unavailable", |s| {
            matches!(s.auth, Auth::Unavailable { .. })
        });
        assert_eq!((lost.chat.len(), lost.events.len()), (1, 1));
        rig.twitch.sign_out();
        let out = rig.until_auth(&Auth::SignedOut);
        assert_eq!(out, TwitchState::empty(Auth::SignedOut));
    }

    #[test]
    fn session_reconnect_moves_to_the_new_url_and_keeps_the_subscriptions() {
        let rig = Rig::signed_in(fast());
        let conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        conn.send(
            json!({"metadata":{"message_type":"session_reconnect"},
                "payload":{"session":{"id":"synthetic-session","status":"reconnecting",
                    "reconnect_url":"wss://example.test/ws?moved=1"}}})
            .to_string(),
        );
        let moved = rig.welcome("synthetic-session");
        assert_eq!(moved.url, "wss://example.test/ws?moved=1");
        moved.send(keepalive());
        moved.send(notification(
            "m1",
            "channel.follow",
            json!({"user_name":"Viewer_One"}),
        ));
        rig.until("the follow", |s| s.events.len() == 1);
        assert_eq!(rig.http.count(SUBSCRIPTIONS_URL), SUBS);
    }

    fn reconnect_to(url: &str) -> String {
        json!({"metadata":{"message_type":"session_reconnect"},
            "payload":{"session":{"id":"synthetic-session","status":"reconnecting",
                "reconnect_url":url}}})
        .to_string()
    }

    #[test]
    fn session_reconnect_keeps_the_old_socket_until_the_new_one_welcomes() {
        let rig = Rig::signed_in(fast());
        let old = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        old.send(reconnect_to("wss://example.test/ws?moved=1"));
        let moved = rig.es.accept();
        assert_eq!(moved.url, "wss://example.test/ws?moved=1");

        // Until the new socket welcomes, the old one still delivers.
        old.send(notification(
            "m1",
            "channel.follow",
            json!({"user_name":"Viewer_One"}),
        ));
        rig.until("the follow on the old socket", |s| s.events.len() == 1);
        assert!(old.is_open());

        moved.send(welcome("synthetic-session"));
        rig.until_closed(&old);
        moved.send(notification(
            "m2",
            "channel.follow",
            json!({"user_name":"Viewer_Two"}),
        ));
        rig.until("the follow on the new socket", |s| s.events.len() == 2);
        assert_eq!(rig.http.count(SUBSCRIPTIONS_URL), SUBS);
        assert_eq!(rig.es.attempts(), 2);
    }

    #[test]
    fn a_moved_session_that_never_welcomes_is_unavailable() {
        let (es, connect) = FakeEventSub::new(POLL);
        es.greet(
            EVENTSUB_URL,
            vec![
                Frame::Text(welcome("synthetic-session")),
                Frame::Text(reconnect_to("wss://example.test/ws?moved=1")),
            ],
        );
        let timing = Timing {
            welcome_timeout: Duration::from_millis(100),
            ..stalled()
        };
        let rig = Rig::signed_in_on((es, connect), None, timing);
        let _old = rig.es.accept();
        let _moved = rig.es.accept();
        rig.until_auth(&Auth::Unavailable {
            message: "EventSub sent no welcome".into(),
        });
        assert_eq!(rig.es.attempts(), 2);
    }

    #[test]
    fn time_spent_in_calls_does_not_count_against_the_new_welcome() {
        // The first viewer poll after the move is dialled outlasts the welcome
        // timeout, and the welcome is not the first frame read after it. All
        // the frames are waiting from the start.
        let welcome_timeout = Duration::from_secs(2);
        let (es, connect) = FakeEventSub::new(POLL);
        es.greet(
            EVENTSUB_URL,
            vec![
                Frame::Text(welcome("synthetic-session")),
                Frame::Text(reconnect_to("wss://example.test/ws?moved=1")),
            ],
        );
        es.greet(
            "moved",
            vec![
                Frame::Control,
                Frame::Text(long_welcome()),
                Frame::Text(follow("m1")),
            ],
        );
        let slow_next_poll = Arc::new(AtomicBool::new(false));
        let armed = Arc::clone(&slow_next_poll);
        let pending = Arc::clone(&slow_next_poll);
        let dial: Connect = Box::new(move |url| {
            if url.contains("moved") {
                armed.store(true, Ordering::SeqCst);
            }
            connect(url)
        });
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 200, USER);
        http.reply(STREAMS_URL, 200, OFFLINE);
        http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        let rig = Rig::wrapped(
            Some("synthetic-client"),
            MemoryStore::with(Some(tokens(1))),
            MemoryMark::default(),
            http,
            |inner| {
                Box::new(move |request| {
                    if route_of(request) == STREAMS_URL
                        && slow_next_poll.swap(false, Ordering::SeqCst)
                    {
                        thread::sleep(welcome_timeout + Duration::from_millis(100));
                    }
                    inner(request)
                })
            },
            (es, dial),
            Timing {
                viewers_every: Duration::ZERO,
                welcome_timeout,
                ..no_redial()
            },
        );
        let _old = rig.es.accept();
        let _moved = rig.es.accept();
        let state = rig.until("the follow or an outage", |s| {
            !s.events.is_empty() || matches!(s.auth, Auth::Unavailable { .. })
        });
        assert_eq!(state.auth, signed_in());
        assert_eq!(event_ids(&state), ["m1"]);
        assert_eq!(rig.es.attempts(), 2);
        assert!(!pending.load(Ordering::SeqCst), "no poll was slowed");
    }

    #[test]
    fn a_moved_session_that_closes_or_is_refused_is_unavailable() {
        let rig = Rig::signed_in(fast());
        let old = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        old.send(reconnect_to("wss://example.test/ws?moved=1"));
        drop(rig.es.accept());
        rig.until_auth(&Auth::Unavailable {
            message: "EventSub closed before its welcome".into(),
        });

        let again = rig.welcome("synthetic-session-2");
        rig.until_auth(&signed_in());
        rig.es.refuse(Some("synthetic refused"));
        again.send(reconnect_to("wss://example.test/ws?moved=2"));
        rig.until_auth(&Auth::Unavailable {
            message: "synthetic refused".into(),
        });
    }

    #[test]
    fn a_socket_that_never_welcomes_is_unavailable_then_retried() {
        let rig = Rig::signed_in(Timing {
            welcome_timeout: Duration::from_millis(50),
            ..fast()
        });
        let silent = rig.es.accept();
        rig.until("unavailable", |s| {
            matches!(s.auth, Auth::Unavailable { .. })
        });
        // Scripted only now, so the first socket stayed silent.
        rig.es.greet(
            EVENTSUB_URL,
            vec![Frame::Text(welcome("synthetic-session"))],
        );
        rig.until_auth(&signed_in());
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        drop(silent);
    }

    #[test]
    fn a_socket_closed_before_its_welcome_is_unavailable() {
        let rig = Rig::signed_in(fast());
        drop(rig.es.accept());
        rig.until("unavailable", |s| {
            matches!(s.auth, Auth::Unavailable { .. })
        });
        rig.welcome("synthetic-session");
        rig.until_auth(&signed_in());
    }

    #[test]
    fn a_refused_socket_is_unavailable_then_retried() {
        // Refused before the worker starts: refusing after let the first dial
        // through under load, leaving its dead socket for `welcome` to accept.
        let (es, connect) = FakeEventSub::new(POLL);
        es.refuse(Some("synthetic refused"));
        let rig = Rig::signed_in_on((es, connect), None, fast());
        rig.until_auth(&Auth::Unavailable {
            message: "synthetic refused".into(),
        });
        rig.es.refuse(None);
        rig.welcome("synthetic-session");
        rig.until_auth(&signed_in());
    }

    #[test]
    fn a_subscription_rejected_once_is_retried_after_a_refresh() {
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 200, USER);
        http.reply(STREAMS_URL, 200, OFFLINE);
        http.reply(SUBSCRIPTIONS_URL, 401, "");
        http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        http.reply(REFRESH, 200, &token_body(2));
        let rig = Rig::with(
            Some("synthetic-client"),
            MemoryStore::with(Some(tokens(1))),
            http,
            fast(),
        );
        rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS + 1);
        let subs = rig.http.requests(SUBSCRIPTIONS_URL);
        assert_eq!(
            subs[1].header_value("Authorization"),
            Some("Bearer synthetic-access-2")
        );
        assert_eq!(subs[0].body, subs[1].body);
        assert_eq!(rig.store.tokens(), Some(tokens(2)));
        assert_eq!(rig.twitch.current().auth, signed_in());
    }

    #[test]
    fn subscriptions_twitch_refuses_are_named_in_the_state_and_the_rest_still_run() {
        let rig = Rig::signed_in(fast());
        // In request order: chat, message delete, user clear, chat clear, then the rest.
        rig.http.set(SUBSCRIPTIONS_URL, 202, "{}");
        rig.http.reply(
            SUBSCRIPTIONS_URL,
            403,
            r#"{"error":"Forbidden","message":"subscription missing proper authorization"}"#,
        );
        rig.http
            .reply(SUBSCRIPTIONS_URL, 409, r#"{"message":"already exists"}"#);
        rig.http.reply(SUBSCRIPTIONS_URL, 400, "");
        rig.http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        let conn = rig.welcome("synthetic-session");
        let state = rig.until("refusals", |s| !s.refused.is_empty());
        assert_eq!(
            state.refused,
            [
                Refusal {
                    subscription: "channel.chat.message_delete".into(),
                    reason: "subscription missing proper authorization".into(),
                },
                Refusal {
                    subscription: "channel.chat.clear".into(),
                    reason: "HTTP 400".into(),
                },
            ]
        );
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        assert_eq!(rig.http.count(REFRESH), 0);
        conn.send(notification(
            "m1",
            "channel.raid",
            json!({"from_broadcaster_user_name":"Other_Channel","viewers":3}),
        ));
        rig.until("the raid", |s| s.events.len() == 1);

        // A fresh session's subscriptions replace the list.
        drop(conn);
        rig.welcome("synthetic-session-2");
        rig.until("no refusals", |s| s.refused.is_empty());
    }

    #[test]
    fn a_subscription_call_that_fails_is_unavailable() {
        let rig = Rig::signed_in(fast());
        rig.http.set(SUBSCRIPTIONS_URL, 202, "{}");
        rig.http.fail(SUBSCRIPTIONS_URL, "synthetic network down");
        rig.http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        let _conn = rig.welcome("synthetic-session");
        rig.until_auth(&Auth::Unavailable {
            message: "synthetic network down".into(),
        });
        rig.welcome("synthetic-session-2");
        rig.until_auth(&signed_in());
    }

    #[test]
    fn a_subscription_that_fails_for_a_passing_reason_is_retried_not_counted() {
        for status in [408, 429, 500, 503] {
            let rig = Rig::signed_in(fast());
            rig.http.set(SUBSCRIPTIONS_URL, status, "");
            rig.http.reply(SUBSCRIPTIONS_URL, 202, "{}");
            let conn = rig.welcome("synthetic-session");
            let lost = rig.until_auth(&Auth::Unavailable {
                message: format!(
                    "Twitch answered {status} to the channel.chat.message subscription"
                ),
            });
            assert_eq!(lost.refused, []);
            rig.until_closed(&conn);
            let _next = rig.welcome("synthetic-session-2");
            rig.until_auth(&signed_in());
            // The failed run stopped at its first call; the next made them all.
            assert_eq!(rig.http.count(SUBSCRIPTIONS_URL), 1 + SUBS);
        }
    }

    #[test]
    fn a_repeated_429_is_retried_after_a_growing_wait() {
        let rig = Rig::signed_in(Timing {
            backoff_base: Duration::from_millis(150),
            backoff_max: Duration::from_millis(300),
            ..fast()
        });
        rig.http.set(SUBSCRIPTIONS_URL, 429, "");
        let unavailable = Auth::Unavailable {
            message: "Twitch answered 429 to the channel.chat.message subscription".into(),
        };
        let mut conn = rig.welcome("synthetic-session-0");
        rig.until_auth(&unavailable);
        for n in 1..=2 {
            conn = rig.welcome(&format!("synthetic-session-{n}"));
        }
        rig.until_closed(&conn);
        // The waits are 150 and 300 ms, timed by when the worker dialled.
        let dials = rig.es.dialled();
        let gaps = [dials[1] - dials[0], dials[2] - dials[1]];
        assert!(gaps[0] >= Duration::from_millis(150), "{gaps:?}");
        assert!(gaps[1] >= Duration::from_millis(300), "{gaps:?}");
        // One call per attempt.
        assert_eq!(rig.http.count(SUBSCRIPTIONS_URL), 3);
        for state in rig.rx.try_iter() {
            assert_eq!(state.auth, unavailable);
        }
    }

    #[test]
    fn a_passing_failure_after_earlier_subscriptions_retries_them_all() {
        let rig = Rig::signed_in(fast());
        rig.http.set(SUBSCRIPTIONS_URL, 202, "{}");
        rig.http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        rig.http.reply(SUBSCRIPTIONS_URL, 503, "");
        rig.http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        let conn = rig.welcome("synthetic-session");
        rig.until_auth(&Auth::Unavailable {
            message: "Twitch answered 503 to the channel.chat.clear_user_messages subscription"
                .into(),
        });
        rig.until_closed(&conn);
        let _next = rig.welcome("synthetic-session-2");
        rig.until_auth(&signed_in());
        assert_eq!(rig.http.count(SUBSCRIPTIONS_URL), 3 + SUBS);
    }

    #[test]
    fn a_subscription_that_can_never_succeed_is_named_and_the_rest_still_run() {
        for status in [404, 410] {
            let rig = Rig::signed_in(Timing {
                second: Duration::from_secs(1),
                ..fast()
            });
            rig.http.set(SUBSCRIPTIONS_URL, 202, "{}");
            rig.http.reply(
                SUBSCRIPTIONS_URL,
                status,
                r#"{"message":"synthetic retired type"}"#,
            );
            rig.http.reply(SUBSCRIPTIONS_URL, 202, "{}");
            let conn = rig.welcome("synthetic-session");
            let state = rig.until("a refusal", |s| !s.refused.is_empty());
            assert_eq!(
                state.refused,
                [Refusal {
                    subscription: "channel.chat.message_delete".into(),
                    reason: "synthetic retired type".into(),
                }]
            );
            rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
            conn.send(chat_line("chat-1", "2002"));
            let state = rig.until("chat", |s| s.chat.len() == 1);
            assert_eq!(state.auth, signed_in());
            assert!(conn.is_open());
        }
    }

    #[test]
    fn a_subscription_that_already_exists_counts_as_subscribed() {
        // A long second: the keepalive cannot lapse during the quiet wait.
        let rig = Rig::signed_in(Timing {
            second: Duration::from_secs(1),
            ..fast()
        });
        rig.http.set(SUBSCRIPTIONS_URL, 409, "");
        let _conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        rig.es.assert_none(QUIET);
        let state = rig.twitch.current();
        assert_eq!((state.auth, state.refused), (signed_in(), vec![]));
    }

    /// A scripted EventSub whose dial to a `moved` URL, its socket already
    /// handed to the test, returns only once the test releases it.
    fn held_dial() -> ((FakeEventSub, Connect), Sender<()>) {
        let (es, connect) = FakeEventSub::new(POLL);
        let (release, held) = mpsc::channel::<()>();
        let dial: Connect = Box::new(move |url| {
            let socket = connect(url);
            if url.contains("moved") {
                let _ = held.recv_timeout(WAIT);
            }
            socket
        });
        ((es, dial), release)
    }

    /// Signed in, the `nth` subscription call not answering until the test
    /// releases it.
    fn held_subscribe(nth: usize, timing: Timing) -> (Rig, Sender<()>) {
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 200, USER);
        http.reply(STREAMS_URL, 200, OFFLINE);
        http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        let store = MemoryStore::with(Some(tokens(1)));
        held(SUBSCRIPTIONS_URL, nth, store, http, timing)
    }

    /// Started on `store` and `http`, the `nth` call to `route` not answering
    /// until the test releases it.
    fn held(
        route: &'static str,
        nth: usize,
        store: MemoryStore,
        http: FakeHttp,
        timing: Timing,
    ) -> (Rig, Sender<()>) {
        let (release, held) = mpsc::channel::<()>();
        let rig = Rig::wrapped(
            Some("synthetic-client"),
            store,
            MemoryMark::default(),
            http,
            |inner| {
                let mut calls = 0;
                let gate = Mutex::new(move |called: &str| {
                    if called == route {
                        calls += 1;
                        if calls == nth {
                            let _ = held.recv_timeout(WAIT);
                        }
                    }
                });
                Box::new(move |request| {
                    let reply = inner(request);
                    (*lock(&gate))(&route_of(request));
                    reply
                })
            },
            FakeEventSub::new(POLL),
            timing,
        );
        (rig, release)
    }

    fn follow(id: &str) -> String {
        notification(id, "channel.follow", json!({"user_name":"Viewer_One"}))
    }

    fn event_ids(state: &TwitchState) -> Vec<&str> {
        state.events.iter().map(|event| event.id.as_str()).collect()
    }

    #[test]
    fn frames_waiting_on_the_old_socket_are_read_before_it_is_dropped() {
        let (es, release) = held_dial();
        let rig = Rig::signed_in_on(es, None, fast());
        let old = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        old.send(reconnect_to("wss://example.test/ws?moved=1"));
        let moved = rig.es.accept();
        // Both sockets have frames waiting when the dial returns.
        old.send(follow("m1"));
        old.send(follow("m2"));
        moved.send(welcome("synthetic-session"));
        release.send(()).unwrap();
        rig.until_closed(&old);
        moved.send(follow("m3"));
        let state = rig.until("the follow on the new socket", |s| {
            event_ids(s).contains(&"m3")
        });
        assert_eq!(event_ids(&state), ["m3", "m2", "m1"]);
        assert_eq!(rig.es.attempts(), 2);
        assert_eq!(rig.http.count(SUBSCRIPTIONS_URL), SUBS);
    }

    #[test]
    fn a_ping_does_not_stop_the_old_socket_being_read_dry() {
        let (es, release) = held_dial();
        let rig = Rig::signed_in_on(es, None, fast());
        let old = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        old.send(reconnect_to("wss://example.test/ws?moved=1"));
        let moved = rig.es.accept();
        // The first is read while the new socket has only pinged.
        old.ping();
        old.ping();
        old.send(follow("m1"));
        moved.ping();
        moved.send(welcome("synthetic-session"));
        release.send(()).unwrap();
        rig.until_closed(&old);
        moved.send(follow("m2"));
        let state = rig.until("the follow on the new socket", |s| {
            event_ids(s).contains(&"m2")
        });
        assert_eq!(event_ids(&state), ["m2", "m1"]);
    }

    #[test]
    fn an_old_socket_that_stays_busy_is_dropped_after_a_limit() {
        let (es, release) = held_dial();
        let rig = Rig::signed_in_on(es, None, fast());
        let old = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        old.send(reconnect_to("wss://example.test/ws?moved=1"));
        let moved = rig.es.accept();
        old.send(follow("m1"));
        // A repeat of the reconnect on the old socket is not followed again.
        old.send(reconnect_to("wss://example.test/ws?moved=2"));
        for _ in 2..DRAIN_FRAMES {
            old.send(keepalive());
        }
        old.send(follow("past-the-limit"));
        moved.send(welcome("synthetic-session"));
        release.send(()).unwrap();
        rig.until_closed(&old);
        moved.send(follow("m2"));
        let state = rig.until("the follow on the new socket", |s| {
            event_ids(s).contains(&"m2")
        });
        assert_eq!(event_ids(&state), ["m2", "m1"]);
        assert_eq!(rig.es.attempts(), 2);
    }

    #[test]
    fn an_old_socket_that_closes_first_still_waits_for_the_new_welcome() {
        let rig = Rig::signed_in(fast());
        let old = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        rig.until_auth(&signed_in());
        old.send(reconnect_to("wss://example.test/ws?moved=1"));
        let moved = rig.es.accept();
        old.send(follow("m1"));
        drop(old);
        rig.es.assert_none(QUIET);
        moved.send(welcome("synthetic-session"));
        moved.send(follow("m2"));
        let state = rig.until("the follow on the new socket", |s| {
            event_ids(s).contains(&"m2")
        });
        assert_eq!(event_ids(&state), ["m2", "m1"]);
        assert_eq!(state.auth, signed_in());
        assert_eq!(rig.es.attempts(), 2);
        assert_eq!(rig.http.count(SUBSCRIPTIONS_URL), SUBS);
    }

    /// Signed in and moving, the old socket's close already read and the new
    /// socket not yet welcomed: `(rig, old, new)`.
    fn moving_with_the_old_socket_closed(timing: Timing) -> (Rig, Conn, Conn) {
        let (es, connect) = FakeEventSub::new(POLL);
        es.greet(
            EVENTSUB_URL,
            vec![
                Frame::Text(welcome("synthetic-session")),
                Frame::Text(reconnect_to("wss://example.test/ws?moved=1")),
                Frame::Closed,
            ],
        );
        let rig = Rig::signed_in_on((es, connect), None, timing);
        let old = rig.es.accept();
        let moved = rig.es.accept();
        old.until_close_read();
        (rig, old, moved)
    }

    /// A welcome no test waits out, so only what the test does ends the wait.
    fn awaiting() -> Timing {
        Timing {
            welcome_timeout: Duration::from_secs(60),
            ..stalled()
        }
    }

    #[test]
    fn a_closed_old_socket_has_no_keepalive_left_to_lapse() {
        let (rig, _old, moved) = moving_with_the_old_socket_closed(Timing {
            keepalive_slack: Duration::from_millis(200),
            ..awaiting()
        });
        // Twice the 300 ms keepalive window.
        rig.es.assert_none(Duration::from_millis(600));
        assert_eq!(rig.twitch.current().auth, signed_in());
        moved.send(long_welcome());
        moved.send(follow("m1"));
        rig.until("the follow on the new socket", |s| s.events.len() == 1);
        assert_eq!(rig.es.attempts(), 2);
        assert_eq!(rig.http.count(SUBSCRIPTIONS_URL), SUBS);
    }

    #[test]
    fn stop_while_the_old_socket_is_closed_does_not_wait_for_the_new_welcome() {
        let (rig, _old, moved) = moving_with_the_old_socket_closed(awaiting());
        let began = Instant::now();
        rig.twitch.stop();
        assert!(began.elapsed() < WAIT, "{:?}", began.elapsed());
        assert!(!moved.is_open());
        assert_eq!(rig.twitch.current().auth, signed_in());
        assert_eq!(rig.store.tokens(), Some(tokens(1)));
    }

    #[test]
    fn a_sign_out_while_the_old_socket_is_closed_drops_the_new_one() {
        let (rig, _old, moved) = moving_with_the_old_socket_closed(awaiting());
        rig.twitch.sign_out();
        rig.until_auth(&Auth::SignedOut);
        assert_eq!(rig.store.tokens(), None);
        rig.until_closed(&moved);
        assert_eq!(rig.es.attempts(), 2);
    }

    #[test]
    fn a_new_socket_closing_after_the_old_one_is_unavailable() {
        let (rig, _old, moved) = moving_with_the_old_socket_closed(awaiting());
        let new = moved.url.clone();
        drop(moved);
        rig.until_auth(&Auth::Unavailable {
            message: "EventSub closed before its welcome".into(),
        });
        assert_eq!(new, "wss://example.test/ws?moved=1");
        assert_eq!(rig.es.attempts(), 2);
    }

    #[test]
    fn a_new_socket_that_never_welcomes_after_the_old_one_closed_is_unavailable() {
        let (rig, _old, _moved) = moving_with_the_old_socket_closed(Timing {
            keepalive_slack: Duration::from_secs(60),
            welcome_timeout: Duration::from_millis(300),
            ..stalled()
        });
        rig.until_auth(&Auth::Unavailable {
            message: "EventSub sent no welcome".into(),
        });
        assert_eq!(rig.es.attempts(), 2);
    }

    #[test]
    fn an_old_socket_closing_while_it_is_read_dry_still_switches() {
        let (es, release) = held_dial();
        let rig = Rig::signed_in_on(es, None, fast());
        let old = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        old.send(reconnect_to("wss://example.test/ws?moved=1"));
        let moved = rig.es.accept();
        // The new socket has welcomed; the old one delivers, then closes.
        moved.send(welcome("synthetic-session"));
        old.send(follow("m1"));
        drop(old);
        release.send(()).unwrap();
        moved.send(follow("m2"));
        let state = rig.until("the follow on the new socket", |s| {
            event_ids(s).contains(&"m2")
        });
        assert_eq!(event_ids(&state), ["m2", "m1"]);
        assert_eq!(rig.es.attempts(), 2);
        assert_eq!(rig.http.count(SUBSCRIPTIONS_URL), SUBS);
    }

    /// A socket whose welcome takes `delay` to read.
    struct SlowWelcome(Box<dyn Socket>, Duration);

    impl Socket for SlowWelcome {
        fn read(&mut self) -> Frame {
            let frame = self.0.read();
            if matches!(&frame, Frame::Text(text) if text.contains("session_welcome")) {
                thread::sleep(self.1);
            }
            frame
        }
    }

    #[test]
    fn the_new_welcome_restarts_the_keepalive_window() {
        let (es, connect) = FakeEventSub::new(POLL);
        es.greet(
            EVENTSUB_URL,
            vec![
                Frame::Text(welcome("synthetic-session")),
                Frame::Text(reconnect_to("wss://example.test/ws?moved=1")),
            ],
        );
        es.greet("moved", vec![Frame::Text(long_welcome())]);
        let dial: Connect = Box::new(move |url| {
            let socket = connect(url)?;
            Ok(if url.contains("moved") {
                // Longer than the 300 ms left on the old socket's keepalive.
                Box::new(SlowWelcome(socket, Duration::from_millis(600)))
            } else {
                socket
            })
        });
        let timing = Timing {
            keepalive_slack: Duration::from_millis(200),
            ..no_redial()
        };
        let rig = Rig::signed_in_on((es, dial), None, timing);
        let old = rig.es.accept();
        let moved = rig.es.accept();
        rig.until_closed(&old);
        moved.send(follow("m1"));
        rig.until("the follow on the new socket", |s| s.events.len() == 1);
        assert_eq!(rig.es.attempts(), 2);
        assert_eq!(rig.http.count(SUBSCRIPTIONS_URL), SUBS);
    }

    #[test]
    fn a_sign_out_while_a_session_returns_from_an_outage_never_reads_signed_in() {
        // Holds the first subscription call of the second session.
        let (rig, release) = held_subscribe(SUBS + 1, fast());
        let conn = rig.welcome("synthetic-session");
        rig.until_auth(&signed_in());
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        rig.es.refuse(Some("synthetic refused"));
        drop(conn);
        rig.until("unavailable", |s| {
            matches!(s.auth, Auth::Unavailable { .. })
        });
        rig.es.refuse(None);
        let _next = rig.welcome("synthetic-session-2");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS + 1);
        rig.twitch.sign_out();
        release.send(()).unwrap();
        loop {
            let state = rig.rx.recv_timeout(WAIT).expect("never signed out");
            assert_ne!(state.auth, signed_in());
            if state.auth == Auth::SignedOut {
                break;
            }
        }
    }

    #[test]
    fn a_sign_out_while_subscribing_skips_the_remaining_calls() {
        let (rig, release) = held_subscribe(1, fast());
        let conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, 1);
        rig.twitch.sign_out();
        release.send(()).unwrap();
        rig.until_auth(&Auth::SignedOut);
        assert_eq!(rig.http.count(SUBSCRIPTIONS_URL), 1);
        assert_eq!(rig.store.tokens(), None);
        rig.until_closed(&conn);
    }

    #[test]
    fn time_spent_subscribing_does_not_make_a_session_stable() {
        let (rig, release) = held_subscribe(
            1,
            Timing {
                stable_after: Duration::from_millis(300),
                ..stalled()
            },
        );
        let conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, 1);
        // Subscribing outlasts `stable_after`, and the session dies meanwhile.
        thread::sleep(Duration::from_millis(400));
        drop(conn);
        release.send(()).unwrap();
        rig.until_auth(&Auth::Unavailable {
            message: "the EventSub session ended early".into(),
        });
        rig.es.assert_none(QUIET);
    }

    #[test]
    fn a_revoked_authorization_refreshes_and_signs_out_when_twitch_refuses() {
        let rig = Rig::signed_in(fast());
        rig.http
            .reply(REFRESH, 400, r#"{"message":"Invalid refresh token"}"#);
        let conn = rig.welcome("synthetic-session");
        rig.until_auth(&signed_in());
        conn.send(notification(
            "m1",
            "channel.chat.message",
            json!({"chatter_user_name":"Viewer_One","message_id":"chat-1",
                "message":{"text":"hello"},"color":""}),
        ));
        rig.until("chat", |s| s.chat.len() == 1);
        conn.send(
            json!({"metadata":{"message_type":"revocation"},
                "payload":{"subscription":{"status":"authorization_revoked"}}})
            .to_string(),
        );
        let out = rig.until_auth(&Auth::SignedOut);
        assert_eq!(out, TwitchState::empty(Auth::SignedOut));
        assert_eq!(rig.store.tokens(), None);
    }

    #[test]
    fn a_revocation_that_refreshes_starts_a_fresh_session() {
        let rig = Rig::signed_in(fast());
        rig.http.reply(REFRESH, 200, &token_body(2));
        let conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        conn.send(
            json!({"metadata":{"message_type":"revocation"},
                "payload":{"subscription":{"status":"version_removed"}}})
            .to_string(),
        );
        conn.send(
            json!({"metadata":{"message_type":"revocation"},
                "payload":{"subscription":{"status":"authorization_revoked"}}})
            .to_string(),
        );
        let fresh = rig.welcome("synthetic-session-2");
        assert_eq!(fresh.url, EVENTSUB_URL);
        rig.until_requests(SUBSCRIPTIONS_URL, 2 * SUBS);
        assert_eq!(rig.http.count(REFRESH), 1);
        assert_eq!(rig.store.tokens(), Some(tokens(2)));
    }

    fn revocation(kind: &str, status: &str) -> String {
        json!({"metadata":{"message_type":"revocation","subscription_type":kind},
            "payload":{"subscription":{"type":kind,"status":status}}})
        .to_string()
    }

    #[test]
    fn a_revoked_subscription_is_named_as_refused_and_the_session_goes_on() {
        // A long second: the keepalive cannot lapse during the quiet wait.
        let rig = Rig::signed_in(Timing {
            second: Duration::from_secs(1),
            ..fast()
        });
        rig.http.set(SUBSCRIPTIONS_URL, 202, "{}");
        rig.http
            .reply(SUBSCRIPTIONS_URL, 403, r#"{"message":"missing scope"}"#);
        rig.http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        let conn = rig.welcome("synthetic-session");
        rig.until("the refused subscribe", |s| s.refused.len() == 1);
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);

        conn.send(revocation("channel.follow", "version_removed"));
        let state = rig.until("the revocation", |s| s.refused.len() == 2);
        let refused = [
            Refusal {
                subscription: "channel.chat.message_delete".into(),
                reason: "missing scope".into(),
            },
            Refusal {
                subscription: "channel.follow".into(),
                reason: "version removed".into(),
            },
        ];
        assert_eq!(state.refused, refused);
        assert_eq!(state.auth, signed_in());

        // Delivered again: still one line a feed.
        conn.send(revocation("channel.follow", "version_removed"));
        conn.send(revocation("channel.chat.message_delete", "user_removed"));
        conn.send(chat_line("chat-1", "2002"));
        let state = rig.until("chat", |s| s.chat.len() == 1);
        assert_eq!(state.refused, refused);
        assert_eq!(rig.http.count(REFRESH), 0);

        // A fresh session subscribes again, so Twitch says anew what it refuses.
        drop(conn);
        rig.welcome("synthetic-session-2");
        rig.until("no refusals", |s| s.refused.is_empty());
    }

    #[test]
    fn hourly_validation_signs_out_a_revoked_token() {
        let rig = Rig::signed_in(Timing {
            validate_every: Duration::from_millis(50),
            ..fast()
        });
        let _conn = rig.welcome("synthetic-session");
        rig.until_requests(VALIDATE_URL, 2);
        rig.http.set(VALIDATE_URL, 401, "");
        rig.http.set(REFRESH, 400, "");
        rig.until_auth(&Auth::SignedOut);
    }

    #[test]
    fn a_viewer_poll_rejected_after_a_refresh_signs_out() {
        let rig = Rig::signed_in(Timing {
            viewers_every: Duration::from_millis(30),
            ..fast()
        });
        let _conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        rig.http.reply(REFRESH, 401, "");
        rig.http.set(STREAMS_URL, 401, "");
        rig.until_auth(&Auth::SignedOut);
    }

    #[test]
    fn sign_out_forgets_the_tokens_and_the_feeds() {
        let rig = Rig::signed_in(fast());
        let conn = rig.welcome("synthetic-session");
        conn.send(notification(
            "m1",
            "channel.follow",
            json!({"user_name":"Viewer_One"}),
        ));
        rig.until("the follow", |s| s.events.len() == 1);
        rig.twitch.sign_in();
        rig.twitch.sign_out();
        let out = rig.until_auth(&Auth::SignedOut);
        assert_eq!(out, TwitchState::empty(Auth::SignedOut));
        assert_eq!(rig.store.tokens(), None);
        assert_eq!(rig.http.count(DEVICE_URL), 0);
        rig.es.assert_none(QUIET);
    }

    #[test]
    fn sign_out_while_unavailable_forgets_the_tokens() {
        let timing = Timing {
            backoff_base: Duration::from_secs(60),
            backoff_max: Duration::from_secs(60),
            ..fast()
        };
        let http = FakeHttp::new();
        http.fail(VALIDATE_URL, "synthetic network down");
        let rig = Rig::with(
            Some("synthetic-client"),
            MemoryStore::with(Some(tokens(1))),
            http,
            timing,
        );
        rig.until("unavailable", |s| {
            matches!(s.auth, Auth::Unavailable { .. })
        });
        rig.twitch.sign_out();
        rig.until_auth(&Auth::SignedOut);
        assert_eq!(rig.store.tokens(), None);
    }

    /// A backoff no test waits out.
    fn stalled() -> Timing {
        Timing {
            backoff_base: Duration::from_secs(60),
            backoff_max: Duration::from_secs(60),
            ..fast()
        }
    }

    /// `stalled`, and no session counts as stable: one that lapses backs off
    /// instead of redialling.
    fn no_redial() -> Timing {
        Timing {
            stable_after: Duration::from_secs(3600),
            ..stalled()
        }
    }

    #[test]
    fn sign_in_while_unavailable_retries_the_saved_tokens_not_the_device_flow() {
        let http = FakeHttp::new();
        http.fail(VALIDATE_URL, "synthetic network down");
        http.reply(VALIDATE_URL, 200, USER);
        http.reply(STREAMS_URL, 200, OFFLINE);
        http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        http.reply(DEVICE_URL, 200, DEVICE);
        let rig = Rig::with(
            Some("synthetic-client"),
            MemoryStore::with(Some(tokens(1))),
            http,
            stalled(),
        );
        rig.until("unavailable", |s| {
            matches!(s.auth, Auth::Unavailable { .. })
        });
        rig.twitch.sign_in();
        let _conn = rig.welcome("synthetic-session");
        rig.until_auth(&signed_in());
        assert_eq!(rig.http.count(DEVICE_URL), 0);
        assert_eq!(rig.store.tokens(), Some(tokens(1)));
    }

    #[test]
    fn sign_in_after_a_failed_device_request_starts_a_new_code() {
        let rig = Rig::start(Some("synthetic-client"), None, stalled());
        rig.http.fail(DEVICE_URL, "synthetic network down");
        rig.http.reply(DEVICE_URL, 200, DEVICE);
        rig.http
            .reply(DEVICE_GRANT, 400, r#"{"message":"authorization_pending"}"#);
        rig.twitch.sign_in();
        rig.until("error", |s| matches!(s.auth, Auth::Error { .. }));
        rig.twitch.sign_in();
        rig.until_auth(&pending());
    }

    #[test]
    fn a_code_that_expires_while_tokens_are_saved_goes_back_to_them() {
        // Long enough (1 s) that a stalled worker still polls before it expires.
        let short = r#"{"device_code":"synthetic-device","expires_in":100,"interval":1,
            "user_code":"ABCDEFGH","verification_uri":"https://example.test/activate"}"#;
        // Refused by Twitch, and past its lifetime while Twitch is unreachable.
        for refused in [true, false] {
            let rig = Rig::start(Some("synthetic-client"), None, fast());
            if refused {
                rig.http.reply(DEVICE_URL, 200, DEVICE);
                rig.http
                    .reply(DEVICE_GRANT, 400, r#"{"message":"invalid device code"}"#);
            } else {
                rig.http.reply(DEVICE_URL, 200, short);
                rig.http.fail(DEVICE_GRANT, "synthetic network down");
            }
            rig.http.reply(VALIDATE_URL, 200, USER);
            rig.http.reply(STREAMS_URL, 200, OFFLINE);
            rig.http.reply(SUBSCRIPTIONS_URL, 202, "{}");
            // Tokens the store still holds while a new code is pending.
            rig.store.save(&tokens(1)).unwrap();
            rig.twitch.sign_in();
            rig.until("pending", |s| matches!(s.auth, Auth::Pending { .. }));
            rig.until_auth(&signed_in());
            assert_eq!(rig.store.tokens(), Some(tokens(1)));
            assert!(rig.http.count(DEVICE_GRANT) >= 1);
        }
    }

    #[test]
    fn a_new_session_clears_the_last_ones_refusals_before_it_subscribes() {
        let rig = Rig::signed_in(fast());
        rig.http.set(
            SUBSCRIPTIONS_URL,
            403,
            r#"{"message":"synthetic missing scope"}"#,
        );
        for _ in 1..SUBS {
            rig.http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        }
        // The next session's first call fails, so it never names its own list.
        rig.http.fail(SUBSCRIPTIONS_URL, "synthetic network down");
        rig.http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        let conn = rig.welcome("synthetic-session");
        rig.until("a refusal", |s| s.refused.len() == 1);
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        drop(conn);
        let _next = rig.welcome("synthetic-session-2");
        let state = rig.until_auth(&Auth::Unavailable {
            message: "synthetic network down".into(),
        });
        assert_eq!(state.refused, []);
    }

    fn sign_out_failed(message: &str) -> Auth {
        Auth::SignOutFailed {
            message: message.into(),
        }
    }

    #[test]
    fn a_sign_out_the_store_refuses_is_stated_and_never_signs_back_in() {
        let rig = Rig::signed_in(fast());
        let conn = rig.welcome("synthetic-session");
        conn.send(notification(
            "m1",
            "channel.follow",
            json!({"user_name":"Viewer_One"}),
        ));
        rig.until("the follow", |s| s.events.len() == 1);
        rig.store.fail(Some("synthetic store locked"));
        rig.twitch.sign_out();
        let failed = rig.until_auth(&sign_out_failed("synthetic store locked"));
        assert_eq!(
            failed,
            TwitchState::empty(sign_out_failed("synthetic store locked"))
        );
        rig.until_closed(&conn);
        // The store works again, but the tokens it still holds stay unused.
        rig.store.fail(None);
        let validates = rig.http.count(VALIDATE_URL);
        rig.assert_quiet();
        assert_eq!(rig.http.count(VALIDATE_URL), validates);
        rig.es.assert_none(Duration::ZERO);
        assert_eq!(rig.store.tokens(), Some(tokens(1)));
    }

    #[test]
    fn try_again_after_a_refused_sign_out_deletes_the_tokens() {
        let rig = Rig::signed_in(fast());
        let _conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        rig.store.fail(Some("synthetic store locked"));
        rig.twitch.sign_out();
        rig.until_auth(&sign_out_failed("synthetic store locked"));
        rig.store.fail(Some("synthetic store still locked"));
        rig.twitch.sign_out();
        rig.until_auth(&sign_out_failed("synthetic store still locked"));
        rig.store.fail(None);
        rig.twitch.sign_out();
        rig.until_auth(&Auth::SignedOut);
        assert_eq!(rig.store.tokens(), None);
    }

    #[test]
    fn a_sign_out_the_store_refuses_while_unavailable_never_retries_the_tokens() {
        let http = FakeHttp::new();
        http.fail(VALIDATE_URL, "synthetic network down");
        http.reply(VALIDATE_URL, 200, USER);
        http.reply(STREAMS_URL, 200, OFFLINE);
        let rig = Rig::with(
            Some("synthetic-client"),
            MemoryStore::with(Some(tokens(1))),
            http,
            stalled(),
        );
        rig.until("unavailable", |s| {
            matches!(s.auth, Auth::Unavailable { .. })
        });
        rig.store.fail(Some("synthetic store locked"));
        rig.twitch.sign_out();
        rig.until_auth(&sign_out_failed("synthetic store locked"));
        rig.store.fail(None);
        rig.assert_quiet();
        assert_eq!(rig.http.count(VALIDATE_URL), 1);
        assert_eq!(rig.store.tokens(), Some(tokens(1)));
    }

    #[test]
    fn sign_out_while_pending_deletes_the_saved_tokens() {
        let rig = Rig::start(Some("synthetic-client"), None, fast());
        rig.http.reply(DEVICE_URL, 200, DEVICE);
        rig.http
            .reply(DEVICE_GRANT, 400, r#"{"message":"authorization_pending"}"#);
        // Tokens the store still holds while a new code is pending.
        rig.store.save(&tokens(1)).unwrap();
        rig.twitch.sign_in();
        rig.until_auth(&pending());
        rig.twitch.sign_out();
        rig.until_auth(&Auth::SignedOut);
        assert_eq!(rig.store.tokens(), None);
    }

    #[test]
    fn a_sign_out_the_store_refuses_while_pending_is_stated() {
        let rig = Rig::start(Some("synthetic-client"), None, fast());
        rig.http.reply(DEVICE_URL, 200, DEVICE);
        rig.http
            .reply(DEVICE_GRANT, 400, r#"{"message":"authorization_pending"}"#);
        rig.store.save(&tokens(1)).unwrap();
        rig.twitch.sign_in();
        rig.until_auth(&pending());
        rig.store.fail(Some("synthetic store locked"));
        rig.twitch.sign_out();
        rig.until_auth(&sign_out_failed("synthetic store locked"));
        let polls = rig.http.count(DEVICE_GRANT);
        rig.store.fail(None);
        rig.assert_quiet();
        assert_eq!(rig.http.count(DEVICE_GRANT), polls);
        assert_eq!(rig.http.count(VALIDATE_URL), 0);
    }

    #[test]
    fn after_a_refused_sign_out_a_code_that_expires_retries_the_delete_not_the_tokens() {
        let short = r#"{"device_code":"synthetic-device","expires_in":3,"interval":1,
            "user_code":"ABCDEFGH","verification_uri":"https://example.test/activate"}"#;
        let rig = Rig::signed_in(fast());
        let _conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        rig.store.fail(Some("synthetic store locked"));
        rig.twitch.sign_out();
        rig.until_auth(&sign_out_failed("synthetic store locked"));
        rig.store.fail(None);
        rig.http.reply(DEVICE_URL, 200, short);
        rig.http.fail(DEVICE_GRANT, "synthetic network down");
        let validates = rig.http.count(VALIDATE_URL);
        rig.twitch.sign_in();
        rig.until("pending", |s| matches!(s.auth, Auth::Pending { .. }));
        rig.until_auth(&Auth::SignedOut);
        assert_eq!(rig.store.tokens(), None);
        assert_eq!(rig.http.count(VALIDATE_URL), validates);
    }

    #[test]
    fn a_new_sign_in_after_a_refused_sign_out_uses_and_saves_the_new_tokens() {
        let rig = Rig::signed_in(fast());
        let _conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        rig.store.fail(Some("synthetic store locked"));
        rig.twitch.sign_out();
        rig.until_auth(&sign_out_failed("synthetic store locked"));
        assert!(rig.mark.is_set());
        rig.store.fail(None);
        rig.http.reply(DEVICE_URL, 200, DEVICE);
        rig.http.reply(DEVICE_GRANT, 200, &token_body(2));
        rig.twitch.sign_in();
        rig.until_auth(&pending());
        rig.until_auth(&signed_in());
        assert_eq!(rig.store.tokens(), Some(tokens(2)));
        // A restart would use them too.
        assert!(!rig.mark.is_set());
        // The new session fails: the retry signs back in with the new tokens,
        // the sign-out lifted rather than retried.
        let validates = rig.http.count(VALIDATE_URL);
        drop(rig.es.accept());
        rig.until_auth(&Auth::Unavailable {
            message: "EventSub closed before its welcome".into(),
        });
        let _next = rig.welcome("synthetic-session-2");
        rig.until_auth(&signed_in());
        assert_eq!(rig.store.tokens(), Some(tokens(2)));
        assert_eq!(rig.http.count(VALIDATE_URL), validates + 1);
        let validate = rig.http.requests(VALIDATE_URL).pop().unwrap();
        assert_eq!(
            validate.header_value("Authorization"),
            Some("OAuth synthetic-access-2")
        );
    }

    #[test]
    fn after_a_refused_sign_out_a_failed_device_request_retries_the_delete_not_the_tokens() {
        let rig = Rig::signed_in(fast());
        let _conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        rig.store.fail(Some("synthetic store locked"));
        rig.twitch.sign_out();
        rig.until_auth(&sign_out_failed("synthetic store locked"));
        rig.store.fail(None);
        rig.http.fail(DEVICE_URL, "synthetic network down");
        let validates = rig.http.count(VALIDATE_URL);
        rig.twitch.sign_in();
        rig.until_auth(&Auth::Error {
            message: "synthetic network down".into(),
        });
        rig.until_auth(&Auth::SignedOut);
        assert_eq!(rig.store.tokens(), None);
        assert_eq!(rig.http.count(VALIDATE_URL), validates);
    }

    #[test]
    fn a_refused_sign_out_is_marked_until_a_delete_succeeds() {
        let rig = Rig::signed_in(fast());
        let _conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        assert!(!rig.mark.is_set());
        rig.store.fail(Some("synthetic store locked"));
        rig.twitch.sign_out();
        rig.until_auth(&sign_out_failed("synthetic store locked"));
        assert!(rig.mark.is_set());
        rig.store.fail(Some("synthetic store still locked"));
        rig.twitch.sign_out();
        rig.until_auth(&sign_out_failed("synthetic store still locked"));
        assert!(rig.mark.is_set());
        rig.store.fail(None);
        rig.twitch.sign_out();
        rig.until_auth(&Auth::SignedOut);
        assert!(!rig.mark.is_set());
    }

    #[test]
    fn a_restart_after_a_refused_sign_out_deletes_the_tokens_instead_of_using_them() {
        let rig = Rig::marked(MemoryStore::with(Some(tokens(1))), FakeHttp::new(), fast());
        // Decided before the thread starts: never checking, never signed in.
        assert_eq!(rig.twitch.current(), TwitchState::empty(Auth::SignedOut));
        assert_eq!(rig.store.tokens(), None);
        assert!(!rig.mark.is_set());
        rig.assert_quiet();
        assert_eq!(rig.http.total(), 0);
        assert_eq!(rig.es.attempts(), 0);
    }

    #[test]
    fn a_restart_the_store_still_refuses_is_stated_and_never_uses_the_tokens() {
        let store = MemoryStore::with(Some(tokens(1)));
        store.fail(Some("synthetic store locked"));
        let rig = Rig::marked(store, FakeHttp::new(), fast());
        assert_eq!(
            rig.twitch.current(),
            TwitchState::empty(sign_out_failed("synthetic store locked"))
        );
        rig.store.fail(None);
        rig.assert_quiet();
        assert_eq!(rig.store.tokens(), Some(tokens(1)));
        assert!(rig.mark.is_set());
        // A sign-in whose code request fails backs off into the delete, not the tokens.
        rig.http.fail(DEVICE_URL, "synthetic network down");
        rig.twitch.sign_in();
        rig.until_auth(&Auth::Error {
            message: "synthetic network down".into(),
        });
        rig.until_auth(&Auth::SignedOut);
        assert_eq!(rig.store.tokens(), None);
        assert!(!rig.mark.is_set());
        assert_eq!(rig.http.count(VALIDATE_URL), 0);
        assert_eq!(rig.es.attempts(), 0);
    }

    /// Wait for the hold after Twitch refused tokens the store would not
    /// delete, then check that `held`, still stored, is never used again.
    fn assert_revoked_tokens_held(rig: &Rig, held: &Tokens) {
        let state = rig.until_auth(&sign_out_failed("synthetic store locked"));
        assert_eq!(
            state,
            TwitchState::empty(sign_out_failed("synthetic store locked"))
        );
        assert!(rig.mark.is_set());
        let requests = rig.http.total();
        rig.assert_quiet();
        assert_eq!(rig.http.total(), requests);
        assert_eq!(rig.store.tokens().as_ref(), Some(held));
    }

    #[test]
    fn hourly_validation_holds_a_revoked_token_the_store_will_not_delete() {
        let rig = Rig::signed_in(Timing {
            validate_every: Duration::from_millis(50),
            ..fast()
        });
        let conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        rig.store.fail_clears(Some("synthetic store locked"));
        rig.http.set(REFRESH, 400, "");
        rig.http.set(VALIDATE_URL, 401, "");
        assert_revoked_tokens_held(&rig, &tokens(1));
        rig.until_closed(&conn);
        // Try again finishes it.
        rig.store.fail_clears(None);
        rig.twitch.sign_out();
        rig.until_auth(&Auth::SignedOut);
        assert_eq!(rig.store.tokens(), None);
        assert!(!rig.mark.is_set());
    }

    #[test]
    fn a_viewer_poll_holds_a_revoked_token_the_store_will_not_delete() {
        let rig = Rig::signed_in(Timing {
            viewers_every: Duration::from_millis(30),
            ..fast()
        });
        let conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        rig.store.fail_clears(Some("synthetic store locked"));
        // The refresh is granted (and saved), but its token is rejected too.
        rig.http.set(REFRESH, 200, &token_body(2));
        rig.http.set(STREAMS_URL, 401, "");
        assert_revoked_tokens_held(&rig, &tokens(2));
        rig.until_closed(&conn);
    }

    #[test]
    fn a_revocation_holds_tokens_the_store_will_not_delete() {
        let rig = Rig::signed_in(fast());
        let conn = rig.welcome("synthetic-session");
        rig.until_requests(SUBSCRIPTIONS_URL, SUBS);
        rig.store.fail_clears(Some("synthetic store locked"));
        rig.http.set(REFRESH, 400, "");
        conn.send(
            json!({"metadata":{"message_type":"revocation"},
                "payload":{"subscription":{"status":"authorization_revoked"}}})
            .to_string(),
        );
        assert_revoked_tokens_held(&rig, &tokens(1));
    }

    #[test]
    fn saved_tokens_twitch_refuses_and_the_store_keeps_are_held_across_a_restart() {
        let store = MemoryStore::with(Some(tokens(1)));
        store.fail_clears(Some("synthetic store locked"));
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 401, "");
        http.reply(REFRESH, 400, "");
        let rig = Rig::with(Some("synthetic-client"), store, http, fast());
        assert_revoked_tokens_held(&rig, &tokens(1));
        assert_eq!(rig.http.count(VALIDATE_URL), 1);
        let (store, mark) = (rig.store.clone(), rig.mark.clone());
        drop(rig);
        store.fail_clears(None);
        let rig = Rig::wrapped(
            Some("synthetic-client"),
            store,
            mark,
            FakeHttp::new(),
            |h| h,
            FakeEventSub::new(POLL),
            fast(),
        );
        assert_eq!(rig.twitch.current(), TwitchState::empty(Auth::SignedOut));
        assert_eq!(rig.store.tokens(), None);
        assert!(!rig.mark.is_set());
        rig.assert_quiet();
        assert_eq!(rig.http.total(), 0);
    }

    #[test]
    fn a_new_sign_in_replaces_revoked_tokens_the_store_would_not_delete() {
        let store = MemoryStore::with(Some(tokens(1)));
        store.fail_clears(Some("synthetic store locked"));
        let http = FakeHttp::new();
        http.reply(VALIDATE_URL, 401, "");
        http.reply(REFRESH, 400, "");
        let rig = Rig::with(Some("synthetic-client"), store, http, fast());
        assert_revoked_tokens_held(&rig, &tokens(1));
        rig.http.set(VALIDATE_URL, 200, USER);
        rig.http.reply(STREAMS_URL, 200, OFFLINE);
        rig.http.reply(SUBSCRIPTIONS_URL, 202, "{}");
        rig.http.reply(DEVICE_URL, 200, DEVICE);
        rig.http.reply(DEVICE_GRANT, 200, &token_body(2));
        rig.twitch.sign_in();
        rig.until_auth(&signed_in());
        assert_eq!(rig.store.tokens(), Some(tokens(2)));
        assert!(!rig.mark.is_set());
    }

    #[test]
    fn sign_out_when_signed_out_stays_signed_out() {
        let rig = Rig::start(Some("synthetic-client"), None, fast());
        rig.twitch.sign_out();
        rig.assert_quiet();
        assert_eq!(rig.twitch.current().auth, Auth::SignedOut);
        assert_eq!(rig.http.total(), 0);
    }

    #[test]
    fn stop_ends_a_signed_in_worker_promptly() {
        let rig = Rig::signed_in(Timing::default());
        let _conn = rig.welcome("synthetic-session");
        rig.until_auth(&signed_in());
        let began = Instant::now();
        rig.twitch.stop();
        assert!(
            began.elapsed() < Duration::from_secs(2),
            "{:?}",
            began.elapsed()
        );
        rig.twitch.stop();
    }

    #[test]
    fn stop_interrupts_each_wait() {
        // Signed out, pending, an unavailable backoff, a refused sign-out and a
        // failed sign-in with nothing to retry all wake on stop.
        let signed_out = Rig::start(Some("synthetic-client"), None, Timing::default());
        let refused = Rig::start(Some("synthetic-client"), None, Timing::default());
        refused.http.reply(DEVICE_URL, 200, DEVICE);
        refused.twitch.sign_in();
        refused.until_auth(&pending());
        refused.store.fail(Some("synthetic store locked"));
        refused.twitch.sign_out();
        refused.until_auth(&sign_out_failed("synthetic store locked"));
        let waiting = Rig::start(Some("synthetic-client"), None, Timing::default());
        waiting.http.reply(DEVICE_URL, 200, DEVICE);
        waiting.twitch.sign_in();
        waiting.until_auth(&pending());
        let failing = Rig::start(Some("synthetic-client"), Some(tokens(1)), Timing::default());
        failing.until("unavailable", |s| {
            matches!(s.auth, Auth::Unavailable { .. })
        });
        let not_configured = Rig::start(None, None, Timing::default());
        let (held, _) = refused_save();
        held.assert_quiet();
        for rig in [signed_out, waiting, failing, refused, not_configured, held] {
            let began = Instant::now();
            drop(rig.twitch);
            assert!(
                began.elapsed() < Duration::from_secs(2),
                "{:?}",
                began.elapsed()
            );
        }
    }
}
