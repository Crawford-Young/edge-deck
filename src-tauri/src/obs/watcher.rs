//! The reconnecting worker thread, the shared state it publishes and the
//! channel webview commands reach it through.

use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::config::Settings;
use super::session::{self, Carried, Outcome, Update};
use super::{Command, Connection, ObsState};

/// Timeouts, backoff and the health sample interval for the worker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Timing {
    /// Socket read timeout and handshake retry: how often the worker checks for
    /// a stop request or a command.
    pub poll: Duration,
    /// TCP connect timeout.
    pub connect_timeout: Duration,
    /// Time allowed from TCP connect to Identified.
    pub identify_timeout: Duration,
    /// First retry delay; doubles per consecutive failure.
    pub backoff_base: Duration,
    /// Retry delay cap.
    pub backoff_max: Duration,
    /// How often a connected worker samples `GetStats` and `GetStreamStatus`.
    pub stats_interval: Duration,
    /// How long OBS may send nothing after a sample it owes an answer to before
    /// the link counts as lost. Spans several samples.
    pub silence_limit: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            poll: Duration::from_millis(50),
            connect_timeout: Duration::from_secs(1),
            identify_timeout: Duration::from_secs(5),
            backoff_base: Duration::from_millis(500),
            backoff_max: Duration::from_secs(10),
            stats_interval: Duration::from_secs(1),
            silence_limit: Duration::from_secs(5),
        }
    }
}

/// Delay before the next attempt after `failures` consecutive failed attempts.
pub fn backoff(timing: &Timing, failures: u32) -> Duration {
    timing
        .backoff_base
        .saturating_mul(2u32.saturating_pow(failures))
        .min(timing.backoff_max)
}

/// Lock, recovering the data if a holder panicked: the values stay valid.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

type Sink = Box<dyn Fn(ObsState) + Send>;

struct Shared {
    state: Mutex<ObsState>,
    /// Held from a change to its delivery (taken before `state`), so the worker
    /// and a dismissal can't deliver their states out of order.
    sink: Mutex<Sink>,
    stopped: Mutex<bool>,
    wake: Condvar,
}

impl Shared {
    fn is_stopped(&self) -> bool {
        *lock(&self.stopped)
    }

    /// Sleep for `delay` unless a stop request arrives first.
    fn sleep(&self, delay: Duration) {
        let guard = lock(&self.stopped);
        let _ = self
            .wake
            .wait_timeout_while(guard, delay, |stopped| !*stopped);
    }

    fn connection(&self) -> Connection {
        lock(&self.state).connection
    }

    fn was_live(&self) -> bool {
        lock(&self.state).streaming
    }

    /// Not connected: nothing known but whether OBS was live when last heard
    /// from, since a dropped link says nothing about the stream itself.
    fn disconnected(&self, connection: Connection) -> ObsState {
        ObsState {
            streaming: self.was_live(),
            ..ObsState::only(connection)
        }
    }

    /// Store `next` and hand it to the sink, only if it changed. The "stream
    /// dropped" alarm holds from one state to the next until a stream is live.
    fn publish(&self, next: ObsState) {
        self.change(|state| ObsState {
            stream_dropped: !next.streaming && (state.stream_dropped || next.stream_dropped),
            ..next
        });
    }

    fn dismiss_drop(&self) {
        self.change(|state| ObsState {
            stream_dropped: false,
            ..state.clone()
        });
    }

    fn change(&self, next: impl FnOnce(&ObsState) -> ObsState) {
        let sink = lock(&self.sink);
        let next = {
            let mut state = lock(&self.state);
            let next = next(&state);
            if *state == next {
                return;
            }
            state.clone_from(&next);
            next
        };
        sink(next);
    }
}

fn work(
    shared: &Shared,
    config: &dyn Fn() -> Result<Settings, Connection>,
    timing: &Timing,
    commands: &Receiver<Command>,
) {
    let mut failures = 0u32;
    let mut stop_under_way = None;
    let epoch = Instant::now();
    while !shared.is_stopped() {
        let connection = match config() {
            Err(unusable) => unusable,
            Ok(settings) => match session::run(
                &settings,
                timing,
                &|| shared.is_stopped(),
                commands,
                Carried {
                    was_live: shared.was_live(),
                    stop: stop_under_way,
                    epoch,
                },
                &mut |update| match update {
                    // A retry after a rejected password stays "auth-failed"
                    // until it resolves, instead of flickering.
                    Update::Connecting if shared.connection() == Connection::AuthFailed => {}
                    Update::Connecting => {
                        shared.publish(shared.disconnected(Connection::Connecting))
                    }
                    Update::State(state, stop) => {
                        failures = 0;
                        stop_under_way = stop;
                        shared.publish(*state);
                    }
                },
            ) {
                Outcome::Stopped => return,
                Outcome::AuthFailed => Connection::AuthFailed,
                Outcome::Ended => Connection::Off,
            },
        };
        shared.publish(shared.disconnected(connection));
        shared.sleep(backoff(timing, failures));
        failures = failures.saturating_add(1);
    }
}

/// Owns the worker thread. Dropping it (or `stop`) ends the thread.
pub struct Watcher {
    shared: Arc<Shared>,
    worker: Mutex<Option<JoinHandle<()>>>,
    commands: Sender<Command>,
}

impl Watcher {
    /// Start the worker. `config` is called before every connect attempt, so a
    /// changed port or password is picked up without a restart; its error is
    /// published instead of attempting. `sink` gets
    /// each new state, only when it differs from the last one.
    pub fn spawn<C, S>(config: C, sink: S, timing: Timing) -> Self
    where
        C: Fn() -> Result<Settings, Connection> + Send + 'static,
        S: Fn(ObsState) + Send + 'static,
    {
        let shared = Arc::new(Shared {
            state: Mutex::new(ObsState::default()),
            sink: Mutex::new(Box::new(sink)),
            stopped: Mutex::new(false),
            wake: Condvar::new(),
        });
        let (commands, received) = mpsc::channel();
        let worker_shared = Arc::clone(&shared);
        let worker = thread::Builder::new()
            .name("obs-watcher".into())
            .spawn(move || work(&worker_shared, &config, &timing, &received))
            .expect("spawn the OBS watcher thread");
        Self {
            shared,
            worker: Mutex::new(Some(worker)),
            commands,
        }
    }

    pub fn current(&self) -> ObsState {
        lock(&self.shared.state).clone()
    }

    /// Queue a command for OBS. The result shows in the state once OBS reports
    /// it; an error when OBS is not connected or the worker has stopped.
    pub fn send(&self, command: Command) -> Result<(), String> {
        if self.shared.connection() != Connection::Connected {
            return Err("OBS is not connected".into());
        }
        self.commands
            .send(command)
            .map_err(|_| "the OBS watcher has stopped".into())
    }

    /// Clear the "stream dropped" alarm, connected or not.
    pub fn dismiss_drop(&self) {
        self.shared.dismiss_drop();
    }

    /// Ask the worker to stop and wait for it. Safe to call more than once.
    pub fn stop(&self) {
        *lock(&self.shared.stopped) = true;
        self.shared.wake.notify_all();
        if let Some(worker) = lock(&self.worker).take() {
            let _ = worker.join();
        }
        // Nothing is published any more, so whatever the sink holds is let go.
        *lock(&self.shared.sink) = Box::new(|_| {});
    }
}

impl Drop for Watcher {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::super::fake_server::{self as fake, Client, FakeObs};
    use super::super::{DROPPED_WARN_PCT, Input, Pending};
    use super::*;
    use serde_json::{Value, json};
    use std::sync::mpsc::RecvTimeoutError;
    use tungstenite::Message;

    const PASSWORD: &str = "synthetic-password";
    const SALT: &str = "c3ludGhldGljLXNhbHQ=";
    const CHALLENGE: &str = "c3ludGhldGljLWNoYWxsZW5nZQ==";
    // base64(sha256(base64(sha256(PASSWORD + SALT)) + CHALLENGE)), computed with Node.
    const AUTH: &str = "/Sx6qoKgtsNiZXK0LdvlJ/1JoH0HCWJh68/9dARmv6I=";
    /// Generous, so a loaded machine never fails a test that would pass;
    /// only a broken test ever waits this long.
    const WAIT: Duration = Duration::from_secs(30);
    const QUIET: Duration = Duration::from_millis(200);
    const READ: [&str; 4] = [
        "GetSceneList",
        "GetSpecialInputs",
        "GetStreamStatus",
        "GetRecordStatus",
    ];
    const SAMPLE: [&str; 3] = ["GetStats", "GetStreamStatus", "GetRecordStatus"];

    /// Short retries, no health samples or silence limit unless a test asks for them.
    fn fast() -> Timing {
        Timing {
            poll: Duration::from_millis(10),
            connect_timeout: Duration::from_secs(5),
            identify_timeout: WAIT,
            backoff_base: Duration::from_millis(10),
            backoff_max: Duration::from_millis(50),
            stats_interval: Duration::from_secs(3600),
            silence_limit: Duration::from_secs(3600),
        }
    }

    fn only(connection: Connection) -> ObsState {
        ObsState::only(connection)
    }

    fn streaming(active: bool) -> ObsState {
        ObsState {
            streaming: active,
            ..only(Connection::Connected)
        }
    }

    /// `connection` after the link dropped mid-stream.
    fn was_live(connection: Connection) -> ObsState {
        ObsState {
            streaming: true,
            ..only(connection)
        }
    }

    /// `connection` with the "stream dropped" alarm up.
    fn dropped(connection: Connection) -> ObsState {
        ObsState {
            stream_dropped: true,
            ..only(connection)
        }
    }

    type Config = Arc<Mutex<Option<Settings>>>;

    fn start(initial: Option<Settings>, timing: Timing) -> (Watcher, Receiver<ObsState>, Config) {
        let config: Config = Arc::new(Mutex::new(initial));
        let read = Arc::clone(&config);
        let (tx, rx) = mpsc::channel();
        let watcher = Watcher::spawn(
            move || read.lock().unwrap().clone().ok_or(Connection::Off),
            move |state| {
                let _ = tx.send(state);
            },
            timing,
        );
        (watcher, rx, config)
    }

    fn next(rx: &Receiver<ObsState>) -> ObsState {
        rx.recv_timeout(WAIT).expect("expected a state change")
    }

    /// The first published state that satisfies `done`, skipping the ones before it.
    fn wait_for(rx: &Receiver<ObsState>, done: impl Fn(&ObsState) -> bool) -> ObsState {
        let deadline = Instant::now() + WAIT;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(left) {
                Ok(state) if done(&state) => return state,
                Ok(_) => {}
                Err(e) => panic!("no matching state change: {e:?}"),
            }
        }
    }

    fn assert_quiet(rx: &Receiver<ObsState>) {
        match rx.recv_timeout(QUIET) {
            Err(RecvTimeoutError::Timeout) => {}
            other => panic!("expected no state change, got {other:?}"),
        }
    }

    /// Hello without auth through Identified; returns the full-read requests.
    fn handshake(c: &mut Client, rx: &Receiver<ObsState>) -> Vec<Value> {
        handshake_from(c, rx, only)
    }

    /// `handshake`, with each connection published as `expected` says.
    fn handshake_from(
        c: &mut Client,
        rx: &Receiver<ObsState>,
        expected: fn(Connection) -> ObsState,
    ) -> Vec<Value> {
        assert_eq!(next(rx), expected(Connection::Connecting));
        fake::hello(c, None);
        fake::recv(c);
        fake::identified(c);
        assert_eq!(next(rx), expected(Connection::Connected));
        let read = fake::recv_n(c, READ.len());
        assert_eq!(fake::kinds(&read), READ);
        read
    }

    /// Answer the full read: two scenes, both special inputs (mic muted), not streaming.
    fn answer_read(c: &mut Client, read: &[Value]) {
        fake::respond(
            c,
            &read[0],
            json!({"currentProgramSceneName":"Scene Two","scenes":[
                {"sceneIndex":0,"sceneName":"Scene Two","sceneUuid":"b"},
                {"sceneIndex":1,"sceneName":"Scene One","sceneUuid":"a"}]}),
        );
        fake::respond(
            c,
            &read[1],
            json!({"mic1":"Mic Placeholder","desktop1":"Desktop Placeholder","mic2":null}),
        );
        fake::stream_status(c, &read[2], false);
        fake::respond(
            c,
            &read[3],
            json!({"outputActive":false,"outputPaused":false}),
        );
        let mutes = fake::recv_n(c, 2);
        assert_eq!(fake::kinds(&mutes), ["GetInputMute", "GetInputMute"]);
        assert_eq!(mutes[0]["d"]["requestData"]["inputName"], "Mic Placeholder");
        assert_eq!(
            mutes[1]["d"]["requestData"]["inputName"],
            "Desktop Placeholder"
        );
        fake::respond(c, &mutes[0], json!({"inputMuted":true}));
        fake::respond(c, &mutes[1], json!({"inputMuted":false}));
    }

    fn read_state() -> ObsState {
        ObsState {
            scenes: vec!["Scene One".into(), "Scene Two".into()],
            program_scene: Some("Scene Two".into()),
            mic: Some(Input {
                name: "Mic Placeholder".into(),
                muted: true,
            }),
            desktop: Some(Input {
                name: "Desktop Placeholder".into(),
                muted: false,
            }),
            ..only(Connection::Connected)
        }
    }

    #[test]
    fn backoff_doubles_up_to_the_cap() {
        let timing = Timing::default();
        let delays: Vec<u64> = (0..7)
            .map(|n| backoff(&timing, n).as_millis() as u64)
            .collect();
        assert_eq!(delays, [500, 1000, 2000, 4000, 8000, 10000, 10000]);
        assert_eq!(backoff(&timing, u32::MAX), Duration::from_secs(10));
    }

    #[test]
    fn default_timing_samples_health_once_a_second() {
        assert_eq!(Timing::default().stats_interval, Duration::from_secs(1));
    }

    #[test]
    fn default_silence_limit_spans_several_samples() {
        let timing = Timing::default();
        assert_eq!(timing.silence_limit, Duration::from_secs(5));
        assert!(timing.silence_limit >= timing.stats_interval * 3);
    }

    #[test]
    fn hello_without_auth_then_follows_the_stream_and_reconnects_after_a_drop() {
        let obs = FakeObs::new();
        let (watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), fast());
        assert_eq!(watcher.current(), only(Connection::Off));

        let mut c = obs.accept();
        assert_eq!(next(&rx), only(Connection::Connecting));
        // Stream news before Identified is not trusted.
        fake::stream_changed(&mut c, true);
        fake::hello(&mut c, None);
        let identify = fake::recv(&mut c);
        assert_eq!(identify["op"], 1);
        assert_eq!(identify["d"]["rpcVersion"], 1);
        assert_eq!(identify["d"]["eventSubscriptions"], 79);
        assert!(identify["d"].get("authentication").is_none());

        fake::identified(&mut c);
        assert_eq!(next(&rx), only(Connection::Connected));
        let read = fake::recv_n(&mut c, READ.len());
        assert_eq!(fake::kinds(&read), READ);
        fake::stream_status(&mut c, &read[2], true);
        assert_eq!(next(&rx), streaming(true));

        c.send(Message::binary(vec![1, 2, 3])).unwrap();
        c.send(Message::text("not json")).unwrap();
        fake::stream_changed(&mut c, true);
        fake::stream_changed(&mut c, false);
        assert_eq!(next(&rx), dropped(Connection::Connected));
        // A new stream clears the alarm.
        fake::stream_changed(&mut c, true);
        assert_eq!(next(&rx), streaming(true));
        assert_eq!(watcher.current(), streaming(true));

        fake::stream_changed(&mut c, false);
        assert_eq!(next(&rx), dropped(Connection::Connected));

        // OBS goes away after the stream ended: off, not live, the alarm still up.
        drop(c);
        assert_eq!(next(&rx), dropped(Connection::Off));

        let mut c = obs.accept();
        handshake_from(&mut c, &rx, dropped);
    }

    /// A new connection after a mid-stream drop, up to the full read. Nothing is
    /// published past "connecting": OBS has not said whether it still streams.
    fn reconnect_unheard(c: &mut Client, rx: &Receiver<ObsState>) -> Vec<Value> {
        assert_eq!(next(rx), was_live(Connection::Connecting));
        fake::hello(c, None);
        fake::recv(c);
        fake::identified(c);
        let read = fake::recv_n(c, READ.len());
        assert_eq!(fake::kinds(&read), READ);
        read
    }

    /// A watcher that saw the stream live, then lost the link to OBS.
    fn lost_mid_stream(obs: &FakeObs) -> (Watcher, Receiver<ObsState>, Config) {
        lost_mid_stream_with(obs, fast())
    }

    fn lost_mid_stream_with(
        obs: &FakeObs,
        timing: Timing,
    ) -> (Watcher, Receiver<ObsState>, Config) {
        let (watcher, rx, config) = start(Some(Settings::new(obs.port, None)), timing);
        let mut c = obs.accept();
        let read = handshake(&mut c, &rx);
        fake::stream_status(&mut c, &read[2], true);
        assert_eq!(next(&rx), streaming(true));
        drop(c);
        assert_eq!(next(&rx), was_live(Connection::Off));
        (watcher, rx, config)
    }

    #[test]
    fn reconnecting_to_a_live_obs_never_reads_as_not_streaming() {
        let obs = FakeObs::new();
        let (watcher, rx, _config) = lost_mid_stream(&obs);

        // An attempt that fails in the handshake keeps it too.
        let mut c = obs.accept();
        assert_eq!(next(&rx), was_live(Connection::Connecting));
        fake::hello(&mut c, None);
        drop(c);
        assert_eq!(next(&rx), was_live(Connection::Off));

        // Every state through the handshake reads as the lost link does, until
        // OBS itself says it is still live.
        let mut c = obs.accept();
        let read = reconnect_unheard(&mut c, &rx);
        assert_quiet(&rx);
        fake::stream_status(&mut c, &read[2], true);
        assert_eq!(next(&rx), streaming(true));
        assert_eq!(watcher.current(), streaming(true));
    }

    #[test]
    fn a_stream_that_ended_while_the_link_was_down_ends_once_obs_says_so() {
        let obs = FakeObs::new();
        let (_watcher, rx, _config) = lost_mid_stream(&obs);
        let mut c = obs.accept();
        let read = reconnect_unheard(&mut c, &rx);
        fake::stream_status(&mut c, &read[2], false);
        assert_eq!(next(&rx), dropped(Connection::Connected));
        drop(c);
        assert_eq!(next(&rx), dropped(Connection::Off));
    }

    #[test]
    fn a_dismissed_drop_stays_gone_and_the_next_one_shows() {
        let obs = FakeObs::new();
        let (watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), fast());
        // Nothing to dismiss: nothing published.
        watcher.dismiss_drop();
        let mut c = obs.accept();
        let read = handshake(&mut c, &rx);
        fake::stream_status(&mut c, &read[2], true);
        assert_eq!(next(&rx), streaming(true));
        fake::stream_changed(&mut c, false);
        assert_eq!(next(&rx), dropped(Connection::Connected));
        watcher.dismiss_drop();
        assert_eq!(next(&rx), streaming(false));
        assert_eq!(watcher.current(), streaming(false));

        // Later news on the same connection does not bring it back, nor do
        // samples that disagree about the output just after it ended.
        fake::stream_status(&mut c, &read[2], true);
        fake::stream_status(&mut c, &read[2], false);
        assert_quiet(&rx);
        fake::event(
            &mut c,
            "CurrentProgramSceneChanged",
            json!({"sceneName":"Scene One"}),
        );
        let after = next(&rx);
        assert_eq!(after.program_scene.as_deref(), Some("Scene One"));
        assert!(!after.stream_dropped);

        fake::stream_changed(&mut c, true);
        assert!(next(&rx).streaming);
        fake::stream_changed(&mut c, false);
        assert!(next(&rx).stream_dropped);
    }

    #[test]
    fn a_drop_can_be_dismissed_while_obs_is_gone() {
        let obs = FakeObs::new();
        let (watcher, rx, config) = start(Some(Settings::new(obs.port, None)), fast());
        let mut c = obs.accept();
        let read = handshake(&mut c, &rx);
        fake::stream_status(&mut c, &read[2], true);
        assert_eq!(next(&rx), streaming(true));
        fake::stream_changed(&mut c, false);
        assert_eq!(next(&rx), dropped(Connection::Connected));
        *config.lock().unwrap() = None;
        // OBS quitting after the drop leaves the alarm up.
        fake::event(&mut c, "ExitStarted", Value::Null);
        fake::close(&mut c, 1001);
        assert_eq!(next(&rx), dropped(Connection::Off));
        assert_quiet(&rx);
        watcher.dismiss_drop();
        assert_eq!(next(&rx), only(Connection::Off));
        assert_eq!(watcher.current(), only(Connection::Off));
    }

    #[test]
    fn a_stop_that_lost_its_link_is_not_a_drop() {
        let obs = FakeObs::new();
        let (watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), fast());
        // Asked for in OBS on the first link, from here on the second.
        for ask_here in [false, true] {
            let mut c = obs.accept();
            let read = handshake(&mut c, &rx);
            fake::stream_status(&mut c, &read[2], true);
            assert_eq!(next(&rx), streaming(true));
            if ask_here {
                watcher.send(Command::Stream(false)).unwrap();
            } else {
                fake::stream_state(&mut c, "STOPPING");
            }
            assert_eq!(next(&rx).stream_pending, Some(Pending::Stopping));
            drop(c);
            assert_eq!(next(&rx), was_live(Connection::Off));
            let mut c = obs.accept();
            let read = reconnect_unheard(&mut c, &rx);
            fake::stream_status(&mut c, &read[2], false);
            assert_eq!(next(&rx), streaming(false));
            drop(c);
            assert_eq!(next(&rx), only(Connection::Off));
        }
    }

    #[test]
    fn a_carried_stop_is_timed_on_one_clock_across_links() {
        let obs = FakeObs::new();
        let (_watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), fast());
        let mut c = obs.accept();
        let read = handshake(&mut c, &rx);
        fake::stream_status(&mut c, &read[2], true);
        assert_eq!(next(&rx), streaming(true));
        fake::stream_state(&mut c, "STOPPING");
        assert_eq!(next(&rx).stream_pending, Some(Pending::Stopping));
        drop(c);
        assert_eq!(next(&rx), was_live(Connection::Off));
        // Up for less time than the retry waited: begun after that stop.
        let mut c = obs.accept();
        let read = reconnect_unheard(&mut c, &rx);
        fake::respond(
            &mut c,
            &read[2],
            json!({"outputActive":true,"outputDuration":1}),
        );
        assert_eq!(next(&rx), streaming(true));
        fake::stream_changed(&mut c, false);
        assert_eq!(next(&rx), dropped(Connection::Connected));
    }

    #[test]
    fn an_inactive_answer_overtaken_by_started_does_not_end_the_stream() {
        let obs = FakeObs::new();
        let (_watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), fast());
        let mut c = obs.accept();
        let read = handshake(&mut c, &rx);
        fake::stream_changed(&mut c, true);
        assert_eq!(next(&rx), streaming(true));
        // OBS read this before the stream was up.
        fake::stream_status(&mut c, &read[2], false);
        fake::event(
            &mut c,
            "CurrentProgramSceneChanged",
            json!({"sceneName":"Scene One"}),
        );
        let after = next(&rx);
        assert_eq!(after.program_scene.as_deref(), Some("Scene One"));
        assert!(after.streaming);
        assert!(!after.stream_dropped);
    }

    #[test]
    fn a_password_refused_after_a_mid_stream_drop_keeps_the_stream_live() {
        let obs = FakeObs::new();
        let (_watcher, rx, _config) = lost_mid_stream(&obs);
        let mut c = obs.accept();
        assert_eq!(next(&rx), was_live(Connection::Connecting));
        fake::hello(&mut c, Some((CHALLENGE, SALT)));
        fake::recv(&mut c);
        fake::close(&mut c, 4009);
        assert_eq!(next(&rx), was_live(Connection::AuthFailed));
    }

    #[test]
    fn a_stream_obs_is_reconnecting_stays_live() {
        let obs = FakeObs::new();
        let (_watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), fast());
        let mut c = obs.accept();
        handshake(&mut c, &rx);
        fake::stream_changed(&mut c, true);
        assert_eq!(next(&rx), streaming(true));
        fake::stream_state(&mut c, "RECONNECTING");
        assert_eq!(
            next(&rx),
            ObsState {
                reconnecting: true,
                ..streaming(true)
            }
        );
        fake::stream_state(&mut c, "RECONNECTED");
        assert_eq!(next(&rx), streaming(true));
        // Out of retries: STOPPED, with no STOPPING before it.
        fake::stream_changed(&mut c, false);
        assert_eq!(next(&rx), dropped(Connection::Connected));
    }

    #[test]
    fn the_full_read_fills_scenes_inputs_and_outputs() {
        let obs = FakeObs::new();
        let (watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), fast());
        let mut c = obs.accept();
        let read = handshake(&mut c, &rx);
        answer_read(&mut c, &read);
        wait_for(&rx, |s| *s == read_state());
        assert_eq!(watcher.current(), read_state());
    }

    #[test]
    fn obs_events_reach_the_state_and_structural_ones_re_read() {
        let obs = FakeObs::new();
        let (_watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), fast());
        let mut c = obs.accept();
        let read = handshake(&mut c, &rx);
        answer_read(&mut c, &read);
        wait_for(&rx, |s| *s == read_state());

        fake::event(
            &mut c,
            "CurrentProgramSceneChanged",
            json!({"sceneName":"Scene One"}),
        );
        let s = next(&rx);
        assert_eq!(s.program_scene.as_deref(), Some("Scene One"));
        fake::event(
            &mut c,
            "InputMuteStateChanged",
            json!({"inputName":"Mic Placeholder","inputMuted":false}),
        );
        assert!(!next(&rx).mic.unwrap().muted);
        fake::event(&mut c, "RecordStateChanged", json!({"outputActive":true}));
        assert!(next(&rx).recording);
        fake::stream_changed(&mut c, true);
        assert!(next(&rx).streaming);

        fake::event(
            &mut c,
            "SceneNameChanged",
            json!({"oldSceneName":"Scene One"}),
        );
        let scenes = fake::recv(&mut c);
        assert_eq!(scenes["d"]["requestType"], "GetSceneList");
        fake::respond(
            &mut c,
            &scenes,
            json!({"currentProgramSceneName":"Scene Uno","scenes":[
                {"sceneIndex":0,"sceneName":"Scene Two"},{"sceneIndex":1,"sceneName":"Scene Uno"}]}),
        );
        let s = next(&rx);
        assert_eq!(s.scenes, ["Scene Uno", "Scene Two"]);
        assert_eq!(s.program_scene.as_deref(), Some("Scene Uno"));

        fake::event(&mut c, "SceneListChanged", json!({"scenes":[]}));
        assert_eq!(fake::recv(&mut c)["d"]["requestType"], "GetSceneList");
        fake::event(
            &mut c,
            "InputRemoved",
            json!({"inputName":"Desktop Placeholder"}),
        );
        assert_eq!(fake::recv(&mut c)["d"]["requestType"], "GetSpecialInputs");
        fake::event(
            &mut c,
            "CurrentSceneCollectionChanged",
            json!({"sceneCollectionName":"Placeholder"}),
        );
        assert_eq!(
            fake::kinds(&fake::recv_n(&mut c, 2)),
            ["GetSceneList", "GetSpecialInputs"]
        );
    }

    #[test]
    fn health_is_sampled_on_the_interval_while_connected() {
        let obs = FakeObs::new();
        let timing = Timing {
            stats_interval: Duration::from_millis(50),
            ..fast()
        };
        let (_watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), timing);
        let mut c = obs.accept();
        handshake(&mut c, &rx);

        let sample = fake::recv_n(&mut c, SAMPLE.len());
        assert_eq!(fake::kinds(&sample), SAMPLE);
        fake::respond(
            &mut c,
            &sample[0],
            json!({"cpuUsage":12.5,"averageFrameRenderTime":2.25,
                "renderSkippedFrames":6,"renderTotalFrames":1200}),
        );
        fake::respond(
            &mut c,
            &sample[1],
            json!({"outputActive":true,"outputBytes":1000,"outputDuration":60000,
                "outputSkippedFrames":72,"outputTotalFrames":3600}),
        );
        let health = wait_for(&rx, |s| s.health.is_some_and(|h| h.uptime_ms == 60_000))
            .health
            .unwrap();
        assert_eq!(health.cpu_pct, 12.5);
        assert_eq!(health.render_ms, 2.25);
        assert_eq!(health.render_skipped_pct, 0.5);
        assert_eq!(health.dropped_pct, 2.0);
        assert_eq!(health.dropped_warn_pct, DROPPED_WARN_PCT);

        // The next sample measures the bitrate from the byte delta.
        let sample = fake::recv_n(&mut c, SAMPLE.len());
        assert_eq!(fake::kinds(&sample), SAMPLE);
        fake::respond(
            &mut c,
            &sample[1],
            json!({"outputActive":true,"outputBytes":5_000_000,"outputDuration":61000,
                "outputSkippedFrames":72,"outputTotalFrames":3660}),
        );
        let health = wait_for(&rx, |s| s.health.is_some_and(|h| h.uptime_ms == 61_000))
            .health
            .unwrap();
        assert!(health.bitrate_kbps > 0.0, "{health:?}");
    }

    /// Samples come often, and silence is noticed within a second.
    fn watchful() -> Timing {
        Timing {
            stats_interval: Duration::from_millis(50),
            silence_limit: Duration::from_secs(1),
            ..fast()
        }
    }

    #[test]
    fn a_frozen_obs_with_an_open_socket_is_a_lost_link() {
        let obs = FakeObs::new();
        let (_watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), watchful());
        let mut frozen = obs.accept();
        let read = handshake(&mut frozen, &rx);
        fake::stream_status(&mut frozen, &read[2], true);
        assert_eq!(next(&rx), streaming(true));

        // The socket stays open and the samples go unanswered.
        assert_eq!(next(&rx), was_live(Connection::Off));

        let mut c = obs.accept();
        reconnect_unheard(&mut c, &rx);
        drop(frozen);
    }

    #[test]
    fn an_obs_that_only_answers_samples_is_not_silent() {
        let obs = FakeObs::new();
        let timing = watchful();
        let (watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), timing);
        let mut c = obs.accept();
        handshake(&mut c, &rx);
        let until = Instant::now() + timing.silence_limit * 2;
        while Instant::now() < until {
            let request = fake::recv(&mut c);
            fake::respond(&mut c, &request, json!({"outputActive":false}));
        }
        assert_eq!(watcher.current().connection, Connection::Connected);
        let seen: Vec<_> = rx.try_iter().map(|s| s.connection).collect();
        assert!(!seen.contains(&Connection::Off), "{seen:?}");
    }

    #[test]
    fn a_read_that_outlasts_the_limit_is_not_silence_when_obs_owes_nothing() {
        let obs = FakeObs::new();
        // As after a system sleep: far more time passes in one read than OBS
        // is allowed, with every request already answered.
        let timing = Timing {
            poll: Duration::from_secs(1),
            silence_limit: Duration::from_millis(500),
            stats_interval: Duration::from_millis(300),
            ..watchful()
        };
        let (watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), timing);
        let mut c = obs.accept();
        for request in handshake(&mut c, &rx) {
            fake::respond(&mut c, &request, json!({"outputActive":false}));
        }
        for _ in 0..3 {
            for request in fake::recv_n(&mut c, SAMPLE.len()) {
                fake::respond(&mut c, &request, json!({"outputActive":false}));
            }
        }
        assert_eq!(watcher.current().connection, Connection::Connected);
        let seen: Vec<_> = rx.try_iter().map(|s| s.connection).collect();
        assert!(!seen.contains(&Connection::Off), "{seen:?}");
    }

    /// Answer any read as an OBS whose full read is `read_state`.
    fn answer(c: &mut Client, request: &Value) {
        let data = match request["d"]["requestType"].as_str().unwrap() {
            "GetSceneList" => json!({"currentProgramSceneName":"Scene Two","scenes":[
                {"sceneIndex":0,"sceneName":"Scene Two"},{"sceneIndex":1,"sceneName":"Scene One"}]}),
            "GetSpecialInputs" => {
                json!({"mic1":"Mic Placeholder","desktop1":"Desktop Placeholder"})
            }
            "GetInputMute" => {
                json!({"inputMuted":request["d"]["requestData"]["inputName"] == "Mic Placeholder"})
            }
            _ => json!({"outputActive":false}),
        };
        fake::respond(c, request, data);
    }

    /// Serve requests with `reply` until the state, health aside, is `read_state`.
    fn serve_until_read(
        c: &mut Client,
        rx: &Receiver<ObsState>,
        mut reply: impl FnMut(&mut Client, &Value),
    ) {
        let deadline = Instant::now() + WAIT;
        let is_read = |s: ObsState| ObsState { health: None, ..s } == read_state();
        while !rx.try_iter().any(is_read) {
            assert!(Instant::now() < deadline, "the full read never completed");
            let request = fake::recv(c);
            reply(c, &request);
        }
    }

    #[test]
    fn a_full_read_obs_is_not_ready_for_is_redone_until_it_answers() {
        let obs = FakeObs::new();
        let (_watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), watchful());
        let mut c = obs.accept();
        for request in handshake(&mut c, &rx) {
            fake::not_ready(&mut c, &request);
        }
        let mut refused = 0;
        serve_until_read(&mut c, &rx, |c, request| {
            if request["d"]["requestType"] == "GetSceneList" && refused < 2 {
                refused += 1;
                fake::not_ready(c, request);
            } else {
                answer(c, request);
            }
        });
        assert_eq!(refused, 2);
    }

    #[test]
    fn a_mute_read_obs_is_not_ready_for_is_redone_once() {
        let obs = FakeObs::new();
        let (_watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), watchful());
        let mut c = obs.accept();
        for request in handshake(&mut c, &rx) {
            answer(&mut c, &request);
        }
        let mut refused = false;
        serve_until_read(&mut c, &rx, |c, request| {
            if request["d"]["requestType"] == "GetInputMute" && !refused {
                refused = true;
                fake::not_ready(c, request);
            } else {
                answer(c, request);
            }
        });
        // Read once more and no further: only samples follow.
        for _ in 0..8 {
            let request = fake::recv(&mut c);
            assert_ne!(request["d"]["requestType"], "GetSceneList");
            answer(&mut c, &request);
        }
    }

    #[test]
    fn a_read_that_fails_for_another_reason_is_redone_too() {
        for kind in ["GetSceneList", "GetSpecialInputs", "GetInputMute"] {
            let obs = FakeObs::new();
            let (_watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), watchful());
            let mut c = obs.accept();
            let mut failed = false;
            let mut once = |c: &mut Client, request: &Value| {
                if request["d"]["requestType"] == kind && !failed {
                    failed = true;
                    fake::fail(c, request, 205);
                } else {
                    answer(c, request);
                }
            };
            for request in handshake(&mut c, &rx) {
                once(&mut c, &request);
            }
            serve_until_read(&mut c, &rx, once);
        }
    }

    #[test]
    fn commands_reach_obs_only_while_connected() {
        let obs = FakeObs::new();
        let (watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), fast());
        assert_eq!(
            watcher.send(Command::Stream(true)),
            Err("OBS is not connected".into())
        );
        let mut c = obs.accept();
        handshake(&mut c, &rx);

        let commands = [
            Command::SetScene("Scene One".into()),
            Command::SetMute {
                input: "Mic Placeholder".into(),
                muted: true,
            },
            Command::Stream(true),
            Command::Stream(false),
            Command::Record(true),
            Command::Record(false),
        ];
        for command in commands.clone() {
            assert_eq!(watcher.send(command), Ok(()));
        }
        let sent = fake::recv_n(&mut c, commands.len());
        assert_eq!(
            fake::kinds(&sent),
            [
                "SetCurrentProgramScene",
                "SetInputMute",
                "StartStream",
                "StopStream",
                "StartRecord",
                "StopRecord"
            ]
        );
        assert_eq!(
            sent[0]["d"]["requestData"],
            json!({"sceneName":"Scene One"})
        );
        assert_eq!(
            sent[1]["d"]["requestData"],
            json!({"inputName":"Mic Placeholder","inputMuted":true})
        );

        watcher.stop();
        assert_eq!(
            watcher.send(Command::Record(true)),
            Err("the OBS watcher has stopped".into())
        );
    }

    #[test]
    fn a_refused_command_reaches_the_state_and_goes_with_the_link() {
        let obs = FakeObs::new();
        let (watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), fast());
        let mut c = obs.accept();
        handshake(&mut c, &rx);
        assert_eq!(watcher.send(Command::Stream(true)), Ok(()));
        assert_eq!(next(&rx).stream_pending, Some(Pending::Starting));
        let sent = fake::recv(&mut c);
        assert_eq!(sent["d"]["requestType"], "StartStream");
        fake::send(
            &mut c,
            json!({"op":7,"d":{"requestType":"StartStream","requestId":sent["d"]["requestId"],
                "requestStatus":{"result":false,"code":500}}}),
        );
        let state = next(&rx);
        assert_eq!(state.stream_pending, None);
        assert_eq!(
            state.refusal.as_deref(),
            Some("Couldn't start the stream: it's already running")
        );
        drop(c);
        assert_eq!(next(&rx), only(Connection::Off));
    }

    #[test]
    fn a_command_queued_for_a_dropped_connection_is_not_replayed() {
        let obs = FakeObs::new();
        // A long poll keeps the worker inside its read when the command lands.
        let timing = Timing {
            poll: Duration::from_millis(500),
            ..fast()
        };
        let (watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), timing);
        let mut c = obs.accept();
        handshake(&mut c, &rx);
        assert_eq!(watcher.send(Command::SetScene("Stale".into())), Ok(()));
        drop(c);
        wait_for(&rx, |s| s.connection == Connection::Off);

        let mut c = obs.accept();
        handshake(&mut c, &rx);
        assert_eq!(watcher.send(Command::SetScene("Fresh".into())), Ok(()));
        let sent = fake::recv(&mut c);
        assert_eq!(sent["d"]["requestData"]["sceneName"], "Fresh");
    }

    #[test]
    fn a_drop_while_not_live_resets_everything_but_the_connection() {
        let obs = FakeObs::new();
        let (watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), fast());
        let mut c = obs.accept();
        let read = handshake(&mut c, &rx);
        answer_read(&mut c, &read);
        wait_for(&rx, |s| *s == read_state());
        drop(c);
        assert_eq!(next(&rx), ObsState::default());
        assert_eq!(watcher.current(), ObsState::default());
    }

    #[test]
    fn hello_with_auth_sends_the_challenge_response() {
        let obs = FakeObs::new();
        let (_watcher, rx, _config) = start(Some(Settings::new(obs.port, Some(PASSWORD))), fast());
        let mut c = obs.accept();
        assert_eq!(next(&rx), only(Connection::Connecting));
        fake::hello(&mut c, Some((CHALLENGE, SALT)));
        let identify = fake::recv(&mut c);
        assert_eq!(identify["d"]["authentication"], AUTH);
        assert_eq!(identify["d"]["eventSubscriptions"], 79);
        fake::identified(&mut c);
        assert_eq!(next(&rx), only(Connection::Connected));
    }

    #[test]
    fn rejected_password_holds_auth_failed_until_a_reread_config_fixes_it() {
        let obs = FakeObs::new();
        let (watcher, rx, config) = start(
            Some(Settings::new(obs.port, Some("wrong-placeholder"))),
            fast(),
        );
        let mut c = obs.accept();
        assert_eq!(next(&rx), only(Connection::Connecting));
        fake::hello(&mut c, Some((CHALLENGE, SALT)));
        assert_ne!(fake::recv(&mut c)["d"]["authentication"], AUTH);
        fake::close(&mut c, 4009);
        assert_eq!(next(&rx), only(Connection::AuthFailed));

        // Still wrong on the retry: no flicker through "connecting".
        let mut c = obs.accept();
        fake::hello(&mut c, Some((CHALLENGE, SALT)));
        assert_ne!(fake::recv(&mut c)["d"]["authentication"], AUTH);
        // The user fixes the password in OBS; the next attempt re-reads it.
        *config.lock().unwrap() = Some(Settings::new(obs.port, Some(PASSWORD)));
        fake::close(&mut c, 4009);
        assert_eq!(watcher.current(), only(Connection::AuthFailed));

        let mut c = obs.accept();
        fake::hello(&mut c, Some((CHALLENGE, SALT)));
        assert_eq!(fake::recv(&mut c)["d"]["authentication"], AUTH);
        fake::identified(&mut c);
        assert_eq!(next(&rx), only(Connection::Connected));
    }

    #[test]
    fn hello_needing_auth_without_a_known_password_is_auth_failed() {
        let obs = FakeObs::new();
        let (_watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), fast());
        let mut c = obs.accept();
        assert_eq!(next(&rx), only(Connection::Connecting));
        fake::hello(&mut c, Some((CHALLENGE, SALT)));
        assert!(fake::recv(&mut c)["d"].get("authentication").is_none());
        fake::close(&mut c, 4009);
        assert_eq!(next(&rx), only(Connection::AuthFailed));
    }

    #[test]
    fn other_close_codes_are_off() {
        let obs = FakeObs::new();
        let (_watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), fast());
        let mut c = obs.accept();
        assert_eq!(next(&rx), only(Connection::Connecting));
        fake::hello(&mut c, None);
        fake::recv(&mut c);
        fake::close(&mut c, 4010);
        assert_eq!(next(&rx), only(Connection::Off));
    }

    #[test]
    fn closing_while_streaming_is_off_and_was_live() {
        let obs = FakeObs::new();
        let (_watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), fast());
        let mut c = obs.accept();
        let read = handshake(&mut c, &rx);
        fake::stream_status(&mut c, &read[2], true);
        assert_eq!(next(&rx), streaming(true));
        fake::close(&mut c, 1001);
        assert_eq!(next(&rx), was_live(Connection::Off));
    }

    #[test]
    fn quitting_obs_while_live_is_a_stream_end_not_a_lost_link() {
        let obs = FakeObs::new();
        let (_watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), fast());
        let mut c = obs.accept();
        let read = handshake(&mut c, &rx);
        fake::stream_status(&mut c, &read[2], true);
        assert_eq!(next(&rx), streaming(true));
        fake::event(&mut c, "ExitStarted", serde_json::Value::Null);
        assert_eq!(next(&rx), streaming(false));
        // An answer sent while the output was still up must not bring it back.
        fake::stream_status(&mut c, &read[2], true);
        fake::close(&mut c, 1001);
        assert_eq!(next(&rx), only(Connection::Off));
    }

    #[test]
    fn missing_or_disabled_config_stays_off_and_is_reread() {
        let obs = FakeObs::new();
        let (watcher, rx, config) = start(None, fast());
        assert_quiet(&rx);
        assert_eq!(watcher.current(), only(Connection::Off));
        *config.lock().unwrap() = Some(Settings::new(obs.port, None));
        let _c = obs.accept();
        assert_eq!(next(&rx), only(Connection::Connecting));
    }

    #[test]
    fn unusable_settings_are_published_as_such_until_they_can_be_used() {
        let obs = FakeObs::new();
        let config = Arc::new(Mutex::new(Err(Connection::NoSettings)));
        let read = Arc::clone(&config);
        let (tx, rx) = mpsc::channel();
        let _watcher = Watcher::spawn(
            move || read.lock().unwrap().clone(),
            move |state| {
                let _ = tx.send(state);
            },
            fast(),
        );
        assert_eq!(next(&rx), only(Connection::NoSettings));
        assert_quiet(&rx);
        *config.lock().unwrap() = Ok(Settings::new(obs.port, None));
        let _c = obs.accept();
        assert_eq!(next(&rx), only(Connection::Connecting));
    }

    #[test]
    fn closed_port_stays_off_and_keeps_retrying() {
        let (watcher, rx, config) = start(Some(Settings::new(fake::CLOSED_PORT, None)), fast());
        assert_quiet(&rx);
        assert_eq!(watcher.current(), only(Connection::Off));
        let obs = FakeObs::new();
        *config.lock().unwrap() = Some(Settings::new(obs.port, None));
        let _c = obs.accept();
        assert_eq!(next(&rx), only(Connection::Connecting));
    }

    #[test]
    fn silent_server_times_out_then_retries() {
        let obs = FakeObs::new();
        let timing = Timing {
            identify_timeout: Duration::from_millis(200),
            ..fast()
        };
        let (_watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), timing);
        let _c = obs.accept();
        assert_eq!(next(&rx), only(Connection::Connecting));
        assert_eq!(next(&rx), only(Connection::Off));
        let _c2 = obs.accept();
        assert_eq!(next(&rx), only(Connection::Connecting));
    }

    #[test]
    fn stop_ends_a_connected_worker_promptly() {
        let obs = FakeObs::new();
        let (watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), Timing::default());
        let mut c = obs.accept();
        handshake(&mut c, &rx);

        let began = Instant::now();
        watcher.stop();
        assert!(
            began.elapsed() < Duration::from_secs(2),
            "{:?}",
            began.elapsed()
        );
        // The worker is gone, so its sink is dropped and nothing more arrives.
        assert_eq!(rx.recv_timeout(WAIT), Err(RecvTimeoutError::Disconnected));
        watcher.stop();
    }

    #[test]
    fn stop_interrupts_a_handshake_a_frozen_obs_never_answers() {
        // Never accepted: the system opens the socket, OBS stays mute.
        let obs = FakeObs::new();
        let (watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), Timing::default());
        assert_eq!(next(&rx), only(Connection::Connecting));
        let began = Instant::now();
        watcher.stop();
        assert!(
            began.elapsed() < Duration::from_secs(2),
            "{:?}",
            began.elapsed()
        );
    }

    #[test]
    fn a_handshake_never_answered_times_out_then_retries() {
        let obs = FakeObs::new();
        let timing = Timing {
            identify_timeout: Duration::from_millis(200),
            ..fast()
        };
        let (_watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), timing);
        assert_eq!(next(&rx), only(Connection::Connecting));
        assert_eq!(next(&rx), only(Connection::Off));
        assert_eq!(next(&rx), only(Connection::Connecting));
    }

    #[test]
    fn a_socket_dropped_in_the_handshake_is_off() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (_watcher, rx, _config) = start(Some(Settings::new(port, None)), fast());
        drop(listener.accept().unwrap());
        assert_eq!(next(&rx), only(Connection::Connecting));
        assert_eq!(next(&rx), only(Connection::Off));
    }

    #[test]
    fn dropping_the_watcher_interrupts_a_long_backoff() {
        let timing = Timing {
            backoff_base: Duration::from_secs(60),
            backoff_max: Duration::from_secs(60),
            ..fast()
        };
        let (watcher, rx, _config) = start(None, timing);
        assert_quiet(&rx);
        let began = Instant::now();
        drop(watcher);
        assert!(
            began.elapsed() < Duration::from_secs(2),
            "{:?}",
            began.elapsed()
        );
        assert_eq!(rx.recv_timeout(WAIT), Err(RecvTimeoutError::Disconnected));
    }

    /// Live check against the OBS on this machine, reading OBS's own settings
    /// file. Run by hand: `cargo test -- --ignored live_obs`.
    /// Prints only the connection state, scene count and health, never the settings.
    #[test]
    #[ignore = "needs a running OBS with its WebSocket server enabled"]
    fn live_obs_connects_with_the_local_settings() {
        let watcher = Watcher::spawn(
            || {
                crate::obs::default_config_path()
                    .map_or(Err(Connection::Off), |path| crate::obs::read_config(&path))
            },
            |_| {},
            Timing::default(),
        );
        let deadline = Instant::now() + Duration::from_secs(8);
        while watcher.current().health.is_none() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(100));
        }
        let state = watcher.current();
        watcher.stop();
        println!(
            "live OBS: {:?}, {} scenes, health {:?}",
            state.connection,
            state.scenes.len(),
            state.health
        );
        assert_eq!(state.connection, crate::obs::Connection::Connected);
    }

    #[test]
    fn a_reopened_obs_still_loading_reads_as_lost_until_it_says_about_the_stream() {
        let obs = FakeObs::new();
        let timing = Timing {
            stats_interval: Duration::from_millis(50),
            ..fast()
        };
        let (watcher, rx, _config) = lost_mid_stream_with(&obs, timing);
        let mut c = obs.accept();
        // OBS was reopened and is loading: everything is NotReady.
        for request in reconnect_unheard(&mut c, &rx) {
            fake::not_ready(&mut c, &request);
        }
        for _ in 0..12 {
            let request = fake::recv(&mut c);
            fake::not_ready(&mut c, &request);
        }
        assert_eq!(watcher.current(), was_live(Connection::Connecting));
        assert!(watcher.send(Command::Stream(false)).is_err());
        // Loaded, and not streaming: the carried stream was dropped.
        loop {
            let request = fake::recv(&mut c);
            if request["d"]["requestType"] == "GetStreamStatus" {
                fake::stream_status(&mut c, &request, false);
                break;
            }
        }
        let state = wait_for(&rx, |s| s.connection == Connection::Connected);
        assert!(!state.streaming && state.stream_dropped, "{state:?}");
    }

    /// A connected watcher sampling often, after a full read.
    fn sampling(obs: &FakeObs) -> (Watcher, Receiver<ObsState>, Client) {
        let timing = Timing {
            stats_interval: Duration::from_millis(50),
            ..fast()
        };
        let (watcher, rx, _config) = start(Some(Settings::new(obs.port, None)), timing);
        let mut c = obs.accept();
        for request in handshake(&mut c, &rx) {
            answer(&mut c, &request);
        }
        (watcher, rx, c)
    }

    fn record_event(c: &mut Client, state: &str, active: bool) {
        fake::event(
            c,
            "RecordStateChanged",
            json!({"outputActive":active,"outputState":format!("OBS_WEBSOCKET_OUTPUT_{state}")}),
        );
    }

    /// Answer requests, the record status as `active`, until the state is `done`.
    fn record_until(
        c: &mut Client,
        watcher: &Watcher,
        active: bool,
        done: impl Fn(&ObsState) -> bool,
    ) -> ObsState {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let state = watcher.current();
            if done(&state) {
                return state;
            }
            assert!(Instant::now() < deadline, "never settled: {state:?}");
            let request = fake::recv(c);
            if request["d"]["requestType"] == "GetRecordStatus" {
                fake::respond(c, &request, json!({"outputActive":active}));
            } else {
                answer(c, &request);
            }
        }
    }

    #[test]
    fn a_record_stop_whose_events_arrive_swapped_does_not_stay_stopping() {
        let obs = FakeObs::new();
        let (watcher, rx, mut c) = sampling(&obs);
        record_event(&mut c, "STARTED", true);
        wait_for(&rx, |s| s.recording);
        // obs-websocket sends from a thread pool: STOPPED overtakes STOPPING.
        record_event(&mut c, "STOPPED", false);
        record_event(&mut c, "STOPPING", false);
        wait_for(&rx, |s| s.record_pending == Some(Pending::Stopping));
        let state = record_until(&mut c, &watcher, false, |s| s.record_pending.is_none());
        assert!(!state.recording);
        assert_eq!(state.refusal, None);
    }

    #[test]
    fn a_record_start_whose_events_arrive_swapped_is_not_left_to_fail() {
        let obs = FakeObs::new();
        let (watcher, rx, mut c) = sampling(&obs);
        record_event(&mut c, "STARTED", true);
        record_event(&mut c, "STARTING", false);
        wait_for(&rx, |s| s.record_pending == Some(Pending::Starting));
        let state = record_until(&mut c, &watcher, true, |s| s.record_pending.is_none());
        assert!(state.recording);
        assert_eq!(state.refusal, None);
    }
}
