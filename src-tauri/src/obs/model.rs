//! The reducer: one connection's `ObsState`, updated by each parsed message.

use super::protocol::{Incoming, Stats, StreamStatus};
use super::{
    Command, Connection, DROPPED_WARN_PCT, Health, Input, ObsState, Output, Pending,
    STALLED_AFTER_MS,
};

/// Kilobits per second from a byte count over `elapsed_ms`; 0 when no time
/// passed or the count is negative.
pub fn bitrate_kbps(bytes: f64, elapsed_ms: u64) -> f64 {
    if elapsed_ms == 0 || bytes < 0.0 {
        return 0.0;
    }
    // bytes * 8 bits / (ms / 1000) s / 1000 = bytes * 8 / ms kilobits per second.
    bytes * 8.0 / elapsed_ms as f64
}

/// `part` as a percentage of `total`; 0 when `total` is 0.
pub fn pct(part: f64, total: f64) -> f64 {
    if total > 0.0 {
        part / total * 100.0
    } else {
        0.0
    }
}

/// Below this the webview's whole-number bitrate reads 0.
const ZERO_BELOW_KBPS: f64 = 0.5;

/// How long OBS gets to confirm a start, or to begin a stop. It can fail either
/// with nothing but a dialog of its own, such as for a missing stream key.
const CONFIRM_TIMEOUT_MS: u64 = 10_000;

/// The health fields that come from `GetStreamStatus`; all 0 when not streaming.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
struct StreamHealth {
    dropped_pct: f64,
    bitrate_kbps: f64,
    stalled: bool,
    uptime_ms: u64,
}

/// A stream byte count and when it was received.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Sample {
    bytes: f64,
    at_ms: u64,
}

/// A stream stop that is on its way, so the end it leads to is no drop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    /// Asked for here; OBS has not begun it.
    Asked,
    /// OBS said it is stopping, whoever asked. A Stream Delay can hold it for minutes.
    /// `at_ms` is when it said so. `link_lost` holds from a lost link until a stream
    /// is sampled on the next one, since that may be another stream.
    Begun { at_ms: u64, link_lost: bool },
}

/// A connected session's state plus what health needs between samples.
#[derive(Debug, Clone, PartialEq)]
pub struct Model {
    state: ObsState,
    stream: StreamHealth,
    last: Option<Sample>,
    /// The byte count has gone up in this stream. Until it does, silence can be
    /// OBS's Stream Delay, which is active with nothing sent yet.
    has_sent: bool,
    /// When the current run of zero bitrate began.
    zero_since_ms: Option<u64>,
    /// When an unconfirmed stream or record request is given up on; `None` once
    /// OBS is stopping, which a Stream Delay can make take minutes.
    stream_due: Option<u64>,
    record_due: Option<u64>,
    /// The stream was carried over as live and this connection has not heard of
    /// it yet, so it reads as the lost link did.
    unheard: bool,
    /// OBS is shutting down: its outputs are over for this connection.
    exiting: bool,
    /// OBS reports the end alone, so what led to it is remembered here.
    stop: Option<Stop>,
    /// The stream ended and no other has begun. OBS can still answer a sample
    /// with "active" just after STOPPED, which must not read as a new stream.
    ended: bool,
    /// How many `GetStreamStatus` requests have gone out.
    asked: u64,
    /// `asked` when OBS last reported the stream up: an "inactive" answer to one
    /// of the requests before it can predate the stream.
    asked_before_live: u64,
}

/// The input named `name`, keeping a known mute state when the name is unchanged.
fn special(name: Option<&String>, known: Option<&Input>) -> Option<Input> {
    name.map(|name| Input {
        name: name.clone(),
        muted: known.is_some_and(|k| k.name == *name && k.muted),
    })
}

/// Whether `incoming` says if the stream is up. STARTING does not: nothing is yet.
fn speaks_of_the_stream(incoming: &Incoming) -> bool {
    matches!(
        incoming,
        Incoming::Streaming(_)
            | Incoming::Reconnecting
            | Incoming::StreamStatus(_)
            | Incoming::Pending(Output::Stream, Pending::Stopping)
            | Incoming::Exiting
    )
}

fn set_muted(slot: &mut Option<Input>, input: &str, muted: bool) {
    if let Some(slot) = slot.as_mut().filter(|slot| slot.name == input) {
        slot.muted = muted;
    }
}

impl Model {
    /// Identified, nothing read yet. `streaming` is what OBS last reported;
    /// while true, `report` says "connecting" until OBS speaks of the stream.
    pub fn connected(streaming: bool) -> Self {
        Self {
            state: ObsState {
                streaming,
                ..ObsState::only(Connection::Connected)
            },
            stream: StreamHealth::default(),
            last: None,
            has_sent: false,
            zero_since_ms: None,
            stream_due: None,
            record_due: None,
            unheard: streaming,
            exiting: false,
            stop: None,
            ended: false,
            asked: 0,
            asked_before_live: 0,
        }
    }

    /// Carry over a stop that was on its way when the last connection was lost.
    /// Every connection's times have to be on the same clock.
    pub fn with_stop(self, stop: Option<Stop>) -> Self {
        let stop = stop.map(|stop| match stop {
            Stop::Begun { at_ms, .. } => Stop::Begun {
                at_ms,
                link_lost: true,
            },
            Stop::Asked => stop,
        });
        Self { stop, ..self }
    }

    /// The number for a `GetStreamStatus` request about to be sent.
    pub fn ask_status(&mut self) -> u64 {
        let number = self.asked;
        self.asked += 1;
        number
    }

    pub fn stop(&self) -> Option<Stop> {
        self.stop
    }

    #[cfg(test)]
    pub fn state(&self) -> &ObsState {
        &self.state
    }

    /// The state to publish. A drop shows in one report only: whoever publishes
    /// it holds the alarm, so a dismissed one is not raised again.
    pub fn report(&mut self) -> ObsState {
        if self.unheard {
            return ObsState {
                streaming: true,
                ..ObsState::only(Connection::Connecting)
            };
        }
        let state = self.state.clone();
        self.state.stream_dropped = false;
        state
    }

    /// Note a command about to be sent. False when OBS is already doing it, so
    /// a bounced tap is not sent twice.
    pub fn begin(&mut self, command: &Command, now_ms: u64) -> bool {
        let (output, active) = match command {
            Command::Stream(active) => (Output::Stream, *active),
            Command::Record(active) => (Output::Record, *active),
            Command::SetScene(_) | Command::SetMute { .. } => return true,
        };
        let wanted = if active {
            Pending::Starting
        } else {
            Pending::Stopping
        };
        let (pending, due) = self.waiting(output);
        if *pending == Some(wanted) {
            return false;
        }
        *pending = Some(wanted);
        *due = Some(now_ms + CONFIRM_TIMEOUT_MS);
        if *command == Command::Stream(false) {
            self.stop.get_or_insert(Stop::Asked);
        }
        true
    }

    fn waiting(&mut self, output: Output) -> (&mut Option<Pending>, &mut Option<u64>) {
        match output {
            Output::Stream => (&mut self.state.stream_pending, &mut self.stream_due),
            Output::Record => (&mut self.state.record_pending, &mut self.record_due),
        }
    }

    /// Stop waiting on `output`, returning what it was waiting for. A stream
    /// stop OBS has not begun by then is not coming.
    fn settle(&mut self, output: Output) -> Option<Pending> {
        if output == Output::Stream && self.stop == Some(Stop::Asked) {
            self.stop = None;
        }
        let (pending, due) = self.waiting(output);
        *due = None;
        pending.take()
    }

    /// OBS reported `output` up or down, having been `was`.
    fn confirm(&mut self, output: Output, was: bool, active: bool) {
        let (pending, _) = self.waiting(output);
        match (*pending, active) {
            // Still on its way down: a resume or a recovery is not an answer.
            (Some(Pending::Stopping), true) => {}
            (Some(Pending::Starting), false) => {
                self.settle(output);
                let failed = output.failed(Pending::Starting);
                self.state.refusal = Some(format!("{failed}: OBS stopped it, check OBS"));
            }
            (waited, _) => {
                self.settle(output);
                if waited.is_some() || was != active {
                    self.state.refusal = None;
                }
            }
        }
    }

    /// Give up on requests OBS has not confirmed in time.
    fn expire(&mut self, now_ms: u64) {
        for output in [Output::Stream, Output::Record] {
            let (_, due) = self.waiting(output);
            if due.is_some_and(|due| now_ms >= due)
                && let Some(pending) = self.settle(output)
            {
                let failed = output.failed(pending);
                self.state.refusal = Some(format!("{failed}: OBS didn't confirm it, check OBS"));
            }
        }
    }

    /// Apply one message received at `now_ms` (any monotonic clock).
    pub fn apply(&mut self, incoming: &Incoming, now_ms: u64) {
        self.update(incoming, now_ms);
        self.expire(now_ms);
    }

    fn update(&mut self, incoming: &Incoming, now_ms: u64) {
        self.unheard &= !speaks_of_the_stream(incoming);
        let state = &mut self.state;
        match incoming {
            Incoming::Exiting => {
                self.exiting = true;
                state.recording = false;
                self.stop = None;
                self.stream_stopped();
                self.settle(Output::Stream);
                self.settle(Output::Record);
            }
            // A late answer from before the outputs were torn down.
            Incoming::Streaming(_)
            | Incoming::Reconnecting
            | Incoming::StreamStatus(_)
            | Incoming::Recording(_)
            | Incoming::RecordStatus(_)
            | Incoming::Pending(..)
                if self.exiting => {}
            Incoming::StreamStatus(status) if self.ended && status.active => {}
            // Can be from before the stream was up. If it did end, OBS says so
            // itself, and the next sample does.
            Incoming::StreamStatus(status)
                if !status.active && status.number < self.asked_before_live => {}
            Incoming::SceneList { scenes, program } => {
                state.scenes.clone_from(scenes);
                state.program_scene.clone_from(program);
            }
            Incoming::ProgramScene(scene) => state.program_scene = Some(scene.clone()),
            Incoming::SpecialInputs { mic, desktop } => {
                state.mic = special(mic.as_ref(), state.mic.as_ref());
                state.desktop = special(desktop.as_ref(), state.desktop.as_ref());
            }
            Incoming::Muted { input, muted } => {
                set_muted(&mut state.mic, input, *muted);
                set_muted(&mut state.desktop, input, *muted);
            }
            Incoming::Streaming(true) => {
                let was = std::mem::replace(&mut state.streaming, true);
                state.reconnecting = false;
                self.ended = false;
                self.asked_before_live = self.asked;
                self.restart_rate();
                self.sync_health();
                self.confirm(Output::Stream, was, true);
            }
            Incoming::Reconnecting => {
                state.streaming = true;
                state.reconnecting = true;
                self.ended = false;
            }
            Incoming::Streaming(false) => {
                let was = state.streaming;
                self.stream_ended();
                // A failed start too, which was never live.
                self.ended = true;
                self.confirm(Output::Stream, was, false);
            }
            Incoming::Recording(active) => {
                let was = std::mem::replace(&mut state.recording, *active);
                self.confirm(Output::Record, was, *active);
            }
            Incoming::RecordStatus(active) => {
                let was = std::mem::replace(&mut state.recording, *active);
                // A read taken while the recording is still starting settles nothing.
                if *active || state.record_pending != Some(Pending::Starting) {
                    self.confirm(Output::Record, was, *active);
                }
            }
            Incoming::StreamStatus(status) => {
                let was = state.streaming;
                if status.active {
                    self.stream_sample(status, now_ms);
                } else {
                    self.stream_ended();
                }
                // A sample taken while the stream is still connecting settles nothing.
                if status.active || self.state.stream_pending != Some(Pending::Starting) {
                    self.confirm(Output::Stream, was, status.active);
                }
            }
            Incoming::Pending(output, pending) => {
                if *output == Output::Stream {
                    if *pending == Pending::Starting {
                        // OBS starts a stream only once the last one is over, so a
                        // carried one that was asked to stop has ended as asked.
                        if self.unheard && self.stop.is_some() {
                            self.unheard = false;
                            self.stream_ended();
                        }
                    }
                    self.stop = (*pending == Pending::Stopping).then_some(Stop::Begun {
                        at_ms: now_ms,
                        link_lost: false,
                    });
                    self.ended &= *pending == Pending::Stopping;
                }
                let (waiting, due) = self.waiting(*output);
                *waiting = Some(*pending);
                *due = (*pending == Pending::Starting).then_some(now_ms + CONFIRM_TIMEOUT_MS);
            }
            Incoming::Accepted => state.refusal = None,
            Incoming::Refused { output, message } => {
                state.refusal = Some(message.clone());
                if let Some(output) = output {
                    self.settle(*output);
                }
            }
            Incoming::Stats(stats) => self.stats_sample(stats),
            _ => {}
        }
    }

    /// OBS says the stream is down. Its own STOPPING comes before every stop
    /// someone asked for, so a live stream that ends without one was dropped.
    fn stream_ended(&mut self) {
        self.state.stream_dropped |= self.state.streaming && self.stop.is_none();
        self.ended |= self.state.streaming;
        self.stop = None;
        self.stream_stopped();
    }

    fn stream_stopped(&mut self) {
        self.state.streaming = false;
        self.state.reconnecting = false;
        self.stream = StreamHealth::default();
        self.restart_rate();
        self.has_sent = false;
        self.sync_health();
    }

    /// Judge the bitrate afresh, from the next sample on.
    fn restart_rate(&mut self) {
        self.last = None;
        self.zero_since_ms = None;
        self.stream.stalled = false;
    }

    fn stream_sample(&mut self, status: &StreamStatus, now_ms: u64) {
        // Uptime with bytes out has sent. A Stream Delay hold reads no uptime,
        // though the last stream's byte count can remain.
        self.has_sent |= status.duration_ms > 0.0 && status.bytes > 0.0;
        if self.state.reconnecting && !status.reconnecting {
            self.restart_rate();
        }
        let bitrate_kbps = match self.last {
            Some(last) if status.bytes >= last.bytes => {
                let rate =
                    bitrate_kbps(status.bytes - last.bytes, now_ms.saturating_sub(last.at_ms));
                self.has_sent |= status.bytes > last.bytes;
                self.zero_since_ms = (self.has_sent && rate < ZERO_BELOW_KBPS)
                    .then(|| self.zero_since_ms.unwrap_or(last.at_ms));
                rate
            }
            // The first sample, or OBS restarted its count: no rate to judge yet.
            _ => {
                self.zero_since_ms = None;
                0.0
            }
        };
        let uptime_ms = status.duration_ms as u64;
        if let Some(Stop::Begun {
            at_ms,
            link_lost: true,
        }) = self.stop
        {
            // A stream begun after the stop has been up for less time than has
            // passed since. Not judged by the old stream's uptime: that starts
            // over when OBS reconnects.
            self.stop = (uptime_ms >= now_ms.saturating_sub(at_ms)).then_some(Stop::Begun {
                at_ms,
                link_lost: false,
            });
        }
        self.state.streaming = true;
        self.state.reconnecting = status.reconnecting;
        self.stream = StreamHealth {
            dropped_pct: pct(status.skipped_frames, status.total_frames),
            bitrate_kbps,
            stalled: self
                .zero_since_ms
                .is_some_and(|since| now_ms.saturating_sub(since) >= STALLED_AFTER_MS),
            uptime_ms,
        };
        self.last = Some(Sample {
            bytes: status.bytes,
            at_ms: now_ms,
        });
        self.sync_health();
    }

    fn stats_sample(&mut self, stats: &Stats) {
        self.state.health = Some(Health {
            cpu_pct: stats.cpu_pct,
            render_ms: stats.render_ms,
            render_skipped_pct: pct(stats.render_skipped_frames, stats.render_total_frames),
            dropped_warn_pct: DROPPED_WARN_PCT,
            ..Health::default()
        });
        self.sync_health();
    }

    /// Copy the stream part into health, once health exists.
    fn sync_health(&mut self) {
        if let Some(health) = self.state.health.as_mut() {
            health.dropped_pct = self.stream.dropped_pct;
            health.bitrate_kbps = self.stream.bitrate_kbps;
            health.stalled = self.stream.stalled;
            health.uptime_ms = self.stream.uptime_ms;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::protocol::{Stats, StreamStatus};
    use super::super::{DROPPED_WARN_PCT, Health, Input, STALLED_AFTER_MS};
    use super::*;

    fn input(name: &str, muted: bool) -> Option<Input> {
        Some(Input {
            name: name.into(),
            muted,
        })
    }

    fn apply_all(model: &mut Model, messages: &[Incoming]) {
        for msg in messages {
            model.apply(msg, 0);
        }
    }

    fn live(bytes: f64, duration_ms: f64, skipped_frames: f64, total_frames: f64) -> Incoming {
        Incoming::StreamStatus(StreamStatus {
            number: 0,
            active: true,
            reconnecting: false,
            bytes,
            duration_ms,
            skipped_frames,
            total_frames,
        })
    }

    fn stats(cpu_pct: f64, render_ms: f64, skipped: f64, total: f64) -> Incoming {
        Incoming::Stats(Stats {
            cpu_pct,
            render_ms,
            render_skipped_frames: skipped,
            render_total_frames: total,
        })
    }

    #[test]
    fn bitrate_is_bits_per_millisecond() {
        // 750 000 bytes in 1 s = 6 000 000 bits/s = 6000 kbps.
        assert_eq!(bitrate_kbps(750_000.0, 1000), 6000.0);
        assert_eq!(bitrate_kbps(125.0, 2), 500.0);
        assert_eq!(bitrate_kbps(1000.0, 0), 0.0);
        assert_eq!(bitrate_kbps(-5.0, 1000), 0.0);
    }

    #[test]
    fn pct_of_a_total() {
        assert_eq!(pct(3.0, 300.0), 1.0);
        assert_eq!(pct(1.0, 8.0), 12.5);
        assert_eq!(pct(0.0, 0.0), 0.0);
        assert_eq!(pct(4.0, 0.0), 0.0);
    }

    #[test]
    fn starts_connected_with_nothing_read() {
        assert_eq!(
            *Model::connected(false).state(),
            ObsState::only(Connection::Connected)
        );
    }

    #[test]
    fn scene_list_and_program_scene() {
        let mut model = Model::connected(false);
        model.apply(
            &Incoming::SceneList {
                scenes: vec!["Scene One".into(), "Scene Two".into()],
                program: Some("Scene One".into()),
            },
            0,
        );
        assert_eq!(model.state().scenes, ["Scene One", "Scene Two"]);
        assert_eq!(model.state().program_scene.as_deref(), Some("Scene One"));
        model.apply(&Incoming::ProgramScene("Scene Two".into()), 0);
        assert_eq!(model.state().program_scene.as_deref(), Some("Scene Two"));
        // A re-read after a rename replaces both.
        model.apply(
            &Incoming::SceneList {
                scenes: vec!["Scene Uno".into()],
                program: None,
            },
            0,
        );
        assert_eq!(model.state().scenes, ["Scene Uno"]);
        assert_eq!(model.state().program_scene, None);
    }

    #[test]
    fn special_inputs_then_their_mute_state() {
        let mut model = Model::connected(false);
        apply_all(
            &mut model,
            &[Incoming::SpecialInputs {
                mic: Some("Mic Placeholder".into()),
                desktop: Some("Desktop Placeholder".into()),
            }],
        );
        assert_eq!(model.state().mic, input("Mic Placeholder", false));
        assert_eq!(model.state().desktop, input("Desktop Placeholder", false));

        let muted = |input: &str, muted| Incoming::Muted {
            input: input.into(),
            muted,
        };
        apply_all(
            &mut model,
            &[
                muted("Mic Placeholder", true),
                muted("Some Other Source", true),
            ],
        );
        assert_eq!(model.state().mic, input("Mic Placeholder", true));
        assert_eq!(model.state().desktop, input("Desktop Placeholder", false));
        model.apply(&muted("Desktop Placeholder", true), 0);
        assert_eq!(model.state().desktop, input("Desktop Placeholder", true));

        // A re-read keeps the known mute state of an unchanged input; a new
        // input starts unmuted until its own mute read lands; a gone one is None.
        model.apply(
            &Incoming::SpecialInputs {
                mic: Some("Mic Placeholder".into()),
                desktop: Some("Desktop Renamed".into()),
            },
            0,
        );
        assert_eq!(model.state().mic, input("Mic Placeholder", true));
        assert_eq!(model.state().desktop, input("Desktop Renamed", false));
        model.apply(
            &Incoming::SpecialInputs {
                mic: None,
                desktop: None,
            },
            0,
        );
        assert_eq!(model.state().mic, None);
        assert_eq!(model.state().desktop, None);
        model.apply(&muted("Mic Placeholder", false), 0);
        assert_eq!(model.state().mic, None);
    }

    #[test]
    fn stream_and_record_flags() {
        let mut model = Model::connected(false);
        model.apply(&Incoming::Streaming(true), 0);
        model.apply(&Incoming::Recording(true), 0);
        assert!(model.state().streaming);
        assert!(model.state().recording);
        model.apply(&Incoming::Recording(false), 0);
        assert!(!model.state().recording);
        model.apply(&live(0.0, 0.0, 0.0, 0.0), 0);
        assert!(model.state().streaming);
        model.apply(&Incoming::StreamStatus(StreamStatus::default()), 0);
        assert!(!model.state().streaming);
    }

    #[test]
    fn health_appears_with_the_first_stats_sample() {
        let mut model = Model::connected(false);
        model.apply(&live(1_000.0, 1_000.0, 2.0, 100.0), 0);
        assert_eq!(model.state().health, None);
        model.apply(&stats(12.5, 2.25, 6.0, 1200.0), 0);
        assert_eq!(
            model.state().health,
            Some(Health {
                cpu_pct: 12.5,
                render_ms: 2.25,
                render_skipped_pct: 0.5,
                dropped_pct: 2.0,
                dropped_warn_pct: DROPPED_WARN_PCT,
                bitrate_kbps: 0.0,
                stalled: false,
                uptime_ms: 1000,
            })
        );
    }

    #[test]
    fn stream_samples_give_bitrate_over_the_receive_interval() {
        let mut model = Model::connected(false);
        model.apply(&stats(1.0, 1.0, 0.0, 0.0), 0);
        model.apply(&live(1_000_000.0, 60_000.0, 0.0, 3600.0), 5_000);
        let health = model.state().health.unwrap();
        assert_eq!(
            health.bitrate_kbps, 0.0,
            "first sample has nothing to compare"
        );
        assert_eq!(health.uptime_ms, 60_000);
        assert_eq!(health.dropped_pct, 0.0);

        model.apply(&live(1_750_000.0, 61_000.0, 72.0, 3660.0), 6_000);
        let health = model.state().health.unwrap();
        assert_eq!(health.bitrate_kbps, 6000.0);
        assert_eq!(health.uptime_ms, 61_000);
        assert!((health.dropped_pct - 72.0 / 3660.0 * 100.0).abs() < 1e-9);

        // A new stats sample keeps the stream part.
        model.apply(&stats(9.0, 3.0, 0.0, 10.0), 6_500);
        let health = model.state().health.unwrap();
        assert_eq!(health.cpu_pct, 9.0);
        assert_eq!(health.bitrate_kbps, 6000.0);

        // Bytes going backwards is a new stream: no rate until the next sample.
        model.apply(&live(10_000.0, 500.0, 0.0, 30.0), 7_500);
        assert_eq!(model.state().health.unwrap().bitrate_kbps, 0.0);
        model.apply(&live(260_000.0, 1_500.0, 0.0, 90.0), 8_500);
        assert_eq!(model.state().health.unwrap().bitrate_kbps, 2000.0);
    }

    #[test]
    fn stopping_the_stream_zeroes_its_health_and_restarts_the_rate() {
        let mut model = Model::connected(false);
        model.apply(&stats(1.0, 1.0, 0.0, 0.0), 0);
        model.apply(&live(0.0, 0.0, 0.0, 0.0), 0);
        model.apply(&live(125_000.0, 1_000.0, 5.0, 60.0), 1_000);
        assert_eq!(model.state().health.unwrap().bitrate_kbps, 1000.0);

        model.apply(&Incoming::Streaming(false), 1_500);
        let health = model.state().health.unwrap();
        assert!(!model.state().streaming);
        assert_eq!(
            (health.bitrate_kbps, health.dropped_pct, health.uptime_ms),
            (0.0, 0.0, 0)
        );
        assert_eq!(health.cpu_pct, 1.0);

        // The status OBS reports for a stopped output carries no stream numbers.
        model.apply(
            &Incoming::StreamStatus(StreamStatus {
                number: 0,
                active: false,
                reconnecting: false,
                bytes: 999.0,
                duration_ms: 999.0,
                skipped_frames: 9.0,
                total_frames: 10.0,
            }),
            2_000,
        );
        let health = model.state().health.unwrap();
        assert_eq!(
            (health.bitrate_kbps, health.dropped_pct, health.uptime_ms),
            (0.0, 0.0, 0)
        );

        // The rate after a restart is not measured against the old stream.
        model.apply(&Incoming::Streaming(true), 2_900);
        model.apply(&live(0.0, 0.0, 0.0, 0.0), 3_000);
        model.apply(&live(250_000.0, 1_000.0, 0.0, 60.0), 4_000);
        assert_eq!(model.state().health.unwrap().bitrate_kbps, 2000.0);
    }

    #[test]
    fn a_reconnect_to_a_live_obs_starts_out_live() {
        let mut model = Model::connected(true);
        assert_eq!(model.state().connection, Connection::Connected);
        assert!(model.state().streaming);
        // OBS's own answer decides from here on.
        model.apply(&Incoming::StreamStatus(StreamStatus::default()), 0);
        assert!(!model.state().streaming);
    }

    #[test]
    fn a_reconnecting_stream_stays_live_until_it_recovers_or_stops() {
        let reconnecting = |model: &Model| (model.state().streaming, model.state().reconnecting);
        let status = |reconnecting| {
            Incoming::StreamStatus(StreamStatus {
                active: true,
                reconnecting,
                ..StreamStatus::default()
            })
        };
        let mut model = Model::connected(false);
        model.apply(&Incoming::Streaming(true), 0);
        assert_eq!(reconnecting(&model), (true, false));

        model.apply(&Incoming::Reconnecting, 0);
        assert_eq!(reconnecting(&model), (true, true));
        model.apply(&Incoming::Streaming(true), 0);
        assert_eq!(reconnecting(&model), (true, false), "the recovered event");

        model.apply(&status(true), 0);
        assert_eq!(reconnecting(&model), (true, true));
        model.apply(&status(false), 0);
        assert_eq!(reconnecting(&model), (true, false), "a recovered sample");

        model.apply(&Incoming::Reconnecting, 0);
        model.apply(&Incoming::Streaming(false), 0);
        assert_eq!(reconnecting(&model), (false, false));
    }

    /// Live from t=0 with stats read, then one sample per `(at_ms, bytes)`.
    fn sampled(samples: &[(u64, f64)]) -> Model {
        let mut model = Model::connected(false);
        model.apply(&stats(1.0, 1.0, 0.0, 0.0), 0);
        for (at_ms, bytes) in samples {
            model.apply(&live(*bytes, *at_ms as f64, 0.0, 60.0), *at_ms);
        }
        model
    }

    fn stalled(model: &Model) -> bool {
        model.state().health.unwrap().stalled
    }

    #[test]
    fn a_live_stream_that_sends_nothing_for_several_seconds_is_stalled() {
        let sent = 125_000.0;
        let last = 1_000 + STALLED_AFTER_MS;
        let mut model = sampled(&[(0, 0.0), (1_000, sent), (2_000, sent), (last - 1, sent)]);
        assert!(!stalled(&model), "not yet: {:?}", model.state().health);
        model.apply(&live(sent, 0.0, 0.0, 60.0), last);
        assert!(stalled(&model));
        // It holds through a stats sample and for as long as nothing is sent.
        model.apply(&stats(2.0, 1.0, 0.0, 0.0), last + 500);
        assert!(stalled(&model));
        model.apply(&live(sent, 0.0, 0.0, 60.0), last + 60_000);
        assert!(stalled(&model));

        model.apply(&live(sent * 2.0, 0.0, 0.0, 60.0), last + 61_000);
        assert!(!stalled(&model), "sending again");
        model.apply(&live(sent * 2.0, 0.0, 0.0, 60.0), last + 62_000);
        assert!(!stalled(&model), "the wait starts over");
    }

    #[test]
    fn a_trickle_the_display_rounds_to_0_counts_as_nothing_sent() {
        // 50 bytes a second is 0.4 kb/s, shown as 0; 125 is 1 kb/s.
        let at = |step: f64| -> Vec<(u64, f64)> {
            (0..=4).map(|n| (n * 1_000, n as f64 * step)).collect()
        };
        assert!(stalled(&sampled(&at(50.0))));
        assert!(!stalled(&sampled(&at(125.0))));
    }

    /// Sent once, then nothing until it counts as stalled at 5 s.
    const STALL: [(u64, f64); 3] = [(0, 0.0), (1_000, 900.0), (5_000, 900.0)];

    #[test]
    fn a_byte_count_reset_clears_the_stall_at_once_and_restarts_the_wait() {
        let mut model = sampled(&STALL);
        assert!(stalled(&model));
        model.apply(&live(0.0, 0.0, 0.0, 0.0), 6_000);
        assert!(!stalled(&model));
        model.apply(&live(0.0, 0.0, 0.0, 0.0), 6_000 + STALLED_AFTER_MS - 1);
        assert!(!stalled(&model));
        // The stream had sent before, so silence after the reset still counts.
        model.apply(&live(0.0, 0.0, 0.0, 0.0), 6_000 + STALLED_AFTER_MS);
        assert!(stalled(&model));
    }

    #[test]
    fn a_recovered_reconnect_clears_the_stall_at_once_and_restarts_the_wait() {
        let mut model = sampled(&STALL);
        model.apply(&Incoming::Reconnecting, 5_500);
        assert!(stalled(&model), "still nothing sent");
        model.apply(&Incoming::Streaming(true), 7_500);
        assert!(!stalled(&model));
        model.apply(&live(900.0, 0.0, 0.0, 0.0), 8_000);
        model.apply(&live(900.0, 0.0, 0.0, 0.0), 8_000 + STALLED_AFTER_MS - 1);
        assert!(!stalled(&model));
        model.apply(&live(900.0, 0.0, 0.0, 0.0), 8_000 + STALLED_AFTER_MS);
        assert!(stalled(&model));
    }

    #[test]
    fn a_recovery_first_seen_in_a_status_sample_clears_the_stall_too() {
        // obs-websocket before 5.1 has no RECONNECTED event.
        let mut model = sampled(&STALL);
        model.apply(&Incoming::Reconnecting, 5_500);
        model.apply(&live(900.0, 0.0, 0.0, 0.0), 6_000);
        assert!(!model.state().reconnecting);
        assert!(!stalled(&model));
    }

    #[test]
    fn a_stream_delay_is_not_a_stall() {
        // Stream Delay: active from the start with no uptime and nothing sent, while
        // the last stream's byte count can remain. Joined mid-delay, no STARTING shows.
        for (seen_start, held) in [
            (true, 0.0),
            (true, 5_000_000.0),
            (false, 0.0),
            (false, 5_000_000.0),
        ] {
            let mut model = sampled(&[]);
            if seen_start {
                model.apply(&Incoming::Pending(Output::Stream, Pending::Starting), 0);
            }
            for at_ms in [0, 1_000, 20_000] {
                model.apply(&live(held, 0.0, 0.0, 60.0), at_ms);
            }
            assert!(!stalled(&model), "held at {held}, start seen {seen_start}");
            let sent = held + 750_000.0;
            model.apply(&live(sent, 0.0, 0.0, 0.0), 21_000);
            assert!(!stalled(&model));
            model.apply(&live(sent, 0.0, 0.0, 0.0), 21_000 + STALLED_AFTER_MS);
            assert!(stalled(&model), "sent once, then stopped sending");
        }
    }

    #[test]
    fn obs_shutting_down_ends_the_stream_and_the_recording_for_good() {
        let mut model = sampled(&STALL);
        model.apply(&Incoming::Recording(true), 5_000);
        model.apply(&Incoming::Exiting, 5_100);
        let ended = model.clone();
        assert!(!ended.state().streaming);
        assert!(!ended.state().recording);
        assert!(!stalled(&ended));
        // Answers already on their way, from outputs not torn down yet.
        apply_all(
            &mut model,
            &[
                live(900.0, 0.0, 0.0, 0.0),
                Incoming::Streaming(true),
                Incoming::Reconnecting,
                Incoming::Recording(true),
            ],
        );
        assert_eq!(model, ended);
    }

    #[test]
    fn a_stopped_stream_is_not_stalled_and_the_next_one_starts_fresh() {
        let mut model = sampled(&STALL);
        assert!(stalled(&model));
        model.apply(&Incoming::Streaming(false), 10_500);
        assert!(!stalled(&model));
        // The next stream has to send something of its own first.
        model.apply(&live(0.0, 0.0, 0.0, 0.0), 11_000);
        model.apply(&live(0.0, 0.0, 0.0, 0.0), 30_000);
        assert!(!stalled(&model));
    }

    fn status(active: bool) -> Incoming {
        Incoming::StreamStatus(StreamStatus {
            active,
            ..StreamStatus::default()
        })
    }

    fn refused(output: Option<Output>) -> Incoming {
        Incoming::Refused {
            output,
            message: "synthetic refusal".into(),
        }
    }

    #[test]
    fn a_start_is_pending_until_obs_confirms_it() {
        let mut model = Model::connected(false);
        assert!(model.begin(&Command::Stream(true), 0));
        assert_eq!(model.state().stream_pending, Some(Pending::Starting));
        assert!(!model.begin(&Command::Stream(true), 0), "a bounced tap");
        // OBS takes the request, then connects: still not active.
        for msg in [
            Incoming::Accepted,
            Incoming::Pending(Output::Stream, Pending::Starting),
            status(false),
        ] {
            model.apply(&msg, 1_000);
            assert_eq!(model.state().stream_pending, Some(Pending::Starting));
            assert!(!model.state().streaming);
        }
        let mut sampled = model.clone();
        for (model, confirm) in [
            (&mut model, Incoming::Streaming(true)),
            (&mut sampled, status(true)),
        ] {
            model.apply(&confirm, 2_000);
            assert!(model.state().streaming);
            assert_eq!(model.state().stream_pending, None);
            assert_eq!(model.state().refusal, None);
        }
    }

    #[test]
    fn a_stop_stays_live_and_pending_until_the_output_is_down() {
        for confirm in [Incoming::Streaming(false), status(false)] {
            let mut model = Model::connected(true);
            assert!(model.begin(&Command::Stream(false), 0));
            model.apply(&Incoming::Pending(Output::Stream, Pending::Stopping), 0);
            // A Stream Delay can hold the stop far past any timeout.
            model.apply(&status(true), CONFIRM_TIMEOUT_MS * 10);
            assert!(model.state().streaming);
            assert_eq!(model.state().stream_pending, Some(Pending::Stopping));
            model.apply(&confirm, CONFIRM_TIMEOUT_MS * 10);
            assert!(!model.state().streaming);
            assert_eq!(model.state().stream_pending, None);
            assert_eq!(model.state().refusal, None);
        }
    }

    #[test]
    fn a_recording_is_pending_until_it_starts_and_until_it_stops() {
        let mut model = Model::connected(false);
        for active in [true, false] {
            assert!(model.begin(&Command::Record(active), 0));
            assert!(model.state().record_pending.is_some());
            assert_eq!(model.state().recording, !active);
            model.apply(&Incoming::Recording(active), 0);
            assert_eq!(model.state().record_pending, None);
            assert_eq!(model.state().recording, active);
        }
        assert_eq!(model.state().refusal, None);
    }

    #[test]
    fn a_refusal_ends_the_wait_and_holds_until_the_next_success() {
        let mut model = Model::connected(false);
        model.begin(&Command::Stream(true), 0);
        model.begin(&Command::Record(true), 0);
        model.apply(&refused(Some(Output::Stream)), 0);
        assert_eq!(model.state().stream_pending, None);
        assert_eq!(model.state().record_pending, Some(Pending::Starting));
        // Health polls are not the user's success.
        model.apply(&stats(1.0, 1.0, 0.0, 0.0), 1_000);
        model.apply(&status(false), 1_000);
        assert!(model.begin(&Command::SetScene("Scene One".into()), 1_000));
        assert_eq!(model.state().refusal.as_deref(), Some("synthetic refusal"));
        model.apply(&Incoming::Accepted, 1_000);
        assert_eq!(model.state().refusal, None);
        model.apply(&refused(None), 1_000);
        assert!(model.state().refusal.is_some());
    }

    #[test]
    fn a_start_obs_gives_up_on_says_so() {
        for (command, stopped, what) in [
            (
                Command::Stream(true),
                Incoming::Streaming(false),
                "the stream",
            ),
            (
                Command::Record(true),
                Incoming::Recording(false),
                "the recording",
            ),
        ] {
            let mut model = Model::connected(false);
            model.begin(&command, 0);
            model.apply(&stopped, 1_000);
            assert_eq!(model.state().stream_pending, None);
            assert_eq!(model.state().record_pending, None);
            let want = format!("Couldn't start {what}: OBS stopped it, check OBS");
            assert_eq!(model.state().refusal, Some(want));
        }
    }

    #[test]
    fn a_request_obs_never_confirms_times_out_and_a_late_confirm_clears_it() {
        // No stream key: OBS accepts, shows its own dialog and sends no event.
        for (command, want) in [
            (Command::Stream(true), "Couldn't start the stream"),
            (Command::Stream(false), "Couldn't end the stream"),
            (Command::Record(true), "Couldn't start the recording"),
            (Command::Record(false), "Couldn't stop the recording"),
        ] {
            let mut model = Model::connected(false);
            model.begin(&command, 500);
            model.apply(&Incoming::Accepted, 500);
            model.apply(&Incoming::Ignored, 500 + CONFIRM_TIMEOUT_MS - 1);
            assert_eq!(model.state().refusal, None);
            model.apply(&Incoming::Ignored, 500 + CONFIRM_TIMEOUT_MS);
            let state = model.state();
            assert_eq!((state.stream_pending, state.record_pending), (None, None));
            let want = format!("{want}: OBS didn't confirm it, check OBS");
            assert_eq!(state.refusal, Some(want));
            model.apply(&Incoming::Streaming(true), 60_000);
            assert_eq!(model.state().refusal, None);
        }
    }

    #[test]
    fn a_start_that_fails_after_obs_announced_it_still_times_out() {
        let mut model = Model::connected(false);
        model.begin(&Command::Stream(true), 0);
        let announced = Incoming::Pending(Output::Stream, Pending::Starting);
        model.apply(&announced, 4_000);
        model.apply(&status(false), 4_000 + CONFIRM_TIMEOUT_MS - 1);
        assert_eq!(model.state().stream_pending, Some(Pending::Starting));
        model.apply(&status(false), 4_000 + CONFIRM_TIMEOUT_MS);
        assert_eq!(model.state().stream_pending, None);
        let refusal = model.state().refusal.clone();
        assert!(refusal.is_some());
        // The connect attempt giving up later keeps the message up.
        model.apply(&Incoming::Streaming(false), 30_000);
        assert_eq!(model.state().refusal, refusal);
    }

    #[test]
    fn a_stop_confirmed_after_the_timeout_clears_its_message() {
        let mut model = Model::connected(true);
        model.begin(&Command::Stream(false), 0);
        model.apply(&status(true), CONFIRM_TIMEOUT_MS);
        assert!(model.state().refusal.is_some());
        model.apply(&Incoming::Streaming(false), 20_000);
        assert_eq!(model.state().refusal, None);
    }

    fn stopping() -> Incoming {
        Incoming::Pending(Output::Stream, Pending::Stopping)
    }

    fn refused_stop() -> Incoming {
        refused(Some(Output::Stream))
    }

    #[test]
    fn a_stream_that_ends_without_a_stop_is_a_drop() {
        // OBS's event for it, or a sample that finds the output already gone.
        for end in [Incoming::Streaming(false), status(false)] {
            for before in [status(true), Incoming::Reconnecting] {
                let mut model = Model::connected(true);
                apply_all(&mut model, &[before, end.clone()]);
                assert!(!model.state().streaming);
                assert!(model.state().stream_dropped);
            }
        }
    }

    #[test]
    fn a_stop_obs_announced_is_not_a_drop() {
        for end in [Incoming::Streaming(false), status(false)] {
            // Reconnecting, or a refused command on top, does not take the stop back.
            for between in [
                status(true),
                Incoming::Reconnecting,
                Incoming::Streaming(true),
                refused_stop(),
            ] {
                let mut model = Model::connected(true);
                apply_all(&mut model, &[stopping(), between]);
                model.apply(&end, CONFIRM_TIMEOUT_MS * 10);
                assert!(!model.state().streaming);
                assert!(!model.state().stream_dropped);
            }
        }
    }

    #[test]
    fn a_stop_asked_here_is_not_a_drop() {
        for end in [Incoming::Streaming(false), status(false)] {
            let mut model = Model::connected(true);
            model.begin(&Command::Stream(false), 0);
            apply_all(&mut model, &[Incoming::Accepted, status(true), end]);
            assert!(!model.state().streaming);
            assert!(!model.state().stream_dropped);
        }
    }

    #[test]
    fn a_stop_that_never_happened_does_not_excuse_a_later_end() {
        let mut refused = Model::connected(true);
        refused.begin(&Command::Stream(false), 0);
        refused.apply(&refused_stop(), 0);
        let mut timed_out = Model::connected(true);
        timed_out.begin(&Command::Stream(false), 0);
        timed_out.apply(&status(true), CONFIRM_TIMEOUT_MS);
        for mut model in [refused, timed_out] {
            model.apply(&Incoming::Streaming(false), CONFIRM_TIMEOUT_MS);
            assert!(model.state().stream_dropped);
        }
    }

    #[test]
    fn a_stop_covers_only_the_stream_it_ended() {
        let start = Incoming::Pending(Output::Stream, Pending::Starting);
        for ended in [vec![Incoming::Streaming(false)], vec![]] {
            let mut model = Model::connected(true);
            model.apply(&stopping(), 0);
            apply_all(&mut model, &ended);
            apply_all(&mut model, &[start.clone(), Incoming::Streaming(true)]);
            assert!(!model.state().stream_dropped);
            model.apply(&Incoming::Streaming(false), 0);
            assert!(model.state().stream_dropped);
        }
    }

    #[test]
    fn recording_stops_say_nothing_about_the_stream() {
        let mut model = Model::connected(true);
        model.begin(&Command::Record(false), 0);
        model.apply(&Incoming::Pending(Output::Record, Pending::Stopping), 0);
        model.apply(&Incoming::Recording(false), 0);
        assert!(!model.state().stream_dropped);
        model.apply(&Incoming::Streaming(false), 0);
        assert!(model.state().stream_dropped);
    }

    #[test]
    fn a_start_that_fails_or_obs_exiting_is_not_a_drop() {
        let mut failed = Model::connected(false);
        failed.begin(&Command::Stream(true), 0);
        let start = Incoming::Pending(Output::Stream, Pending::Starting);
        apply_all(&mut failed, &[start, Incoming::Streaming(false)]);
        assert!(!failed.state().stream_dropped);

        let mut exiting = Model::connected(true);
        let late = [Incoming::Exiting, Incoming::Streaming(false), status(false)];
        apply_all(&mut exiting, &late);
        assert!(!exiting.state().streaming);
        assert!(!exiting.state().stream_dropped);
    }

    #[test]
    fn a_late_active_sample_does_not_bring_an_ended_stream_back() {
        let start = Incoming::Pending(Output::Stream, Pending::Starting);
        for end in [Incoming::Streaming(false), status(false)] {
            // libobs can still answer "active" just after STOPPED.
            let mut asked = Model::connected(true);
            apply_all(&mut asked, &[stopping(), end.clone(), status(true)]);
            assert!(!asked.state().streaming);
            assert_eq!(asked.stop(), None);
            asked.apply(&status(false), 0);
            assert!(!asked.state().stream_dropped);

            let mut dropped = Model::connected(true);
            dropped.apply(&end, 0);
            assert!(dropped.report().stream_dropped);
            apply_all(&mut dropped, &[status(true), status(false)]);
            assert!(!dropped.report().stream_dropped);

            // A new stream counts from its first event on.
            for begun in [start.clone(), Incoming::Streaming(true)] {
                let mut again = asked.clone();
                apply_all(&mut again, &[begun, status(true)]);
                assert!(again.state().streaming);
                again.apply(&Incoming::Streaming(false), 0);
                assert!(again.state().stream_dropped);
            }
        }
    }

    #[test]
    fn an_inactive_answer_that_can_predate_the_stream_does_not_end_it() {
        let inactive = |number| {
            Incoming::StreamStatus(StreamStatus {
                number,
                ..StreamStatus::default()
            })
        };
        let mut model = Model::connected(false);
        // OBS can be slow enough to owe more than one.
        let early = [model.ask_status(), model.ask_status()];
        model.apply(&Incoming::Streaming(true), 0);
        let later = model.ask_status();
        for number in early {
            model.apply(&inactive(number), 100);
            assert!(model.state().streaming);
            assert!(!model.state().stream_dropped);
        }
        model.apply(&live(0.0, 1_000.0, 0.0, 0.0), 1_000);
        assert!(model.state().streaming);
        // Asked with the stream up, so this one is its end.
        model.apply(&inactive(later), 2_000);
        assert!(!model.state().streaming);
        assert!(model.state().stream_dropped);
    }

    #[test]
    fn a_late_active_sample_after_a_failed_start_is_not_a_drop() {
        let mut model = Model::connected(false);
        let start = Incoming::Pending(Output::Stream, Pending::Starting);
        let late = [
            start,
            Incoming::Streaming(false),
            status(true),
            status(false),
        ];
        apply_all(&mut model, &late);
        assert!(!model.state().stream_dropped);
    }

    /// The next connection's model, given what `model` knew when its link was lost.
    fn relinked(model: &Model) -> Model {
        Model::connected(true).with_stop(model.stop())
    }

    #[test]
    fn a_stop_carried_over_does_not_cover_a_stream_begun_meanwhile() {
        let mut old = Model::connected(true);
        old.apply(&live(0.0, 60_000.0, 0.0, 0.0), 0);
        old.apply(&stopping(), 500);
        old.apply(&live(0.0, 61_000.0, 0.0, 0.0), 1_000);
        // Five minutes on: only a stream that was up when the stop began can have
        // run for longer than that.
        let back_ms = 300_500;
        for (uptime_ms, dropped) in [(5_000.0, true), (299_000.0, true), (360_500.0, false)] {
            // The link can be lost again before OBS says anything of the stream.
            for mut model in [relinked(&old), relinked(&relinked(&old))] {
                model.apply(&live(0.0, uptime_ms, 0.0, 0.0), back_ms);
                model.apply(&Incoming::Streaming(false), back_ms + 500);
                assert_eq!(model.state().stream_dropped, dropped, "{uptime_ms}");
            }
        }
    }

    #[test]
    fn a_stop_just_after_obs_reconnected_is_not_a_drop() {
        for asked_here in [false, true] {
            let mut model = Model::connected(true);
            model.apply(&live(0.0, 60_000.0, 0.0, 0.0), 0);
            model.apply(&Incoming::Reconnecting, 100);
            model.apply(&Incoming::Streaming(true), 500);
            if asked_here {
                model.begin(&Command::Stream(false), 800);
            }
            model.apply(&stopping(), 900);
            // OBS counts the uptime from the reconnect.
            for mut model in [relinked(&model), model] {
                model.apply(&live(0.0, 600.0, 0.0, 0.0), 1_100);
                assert!(model.state().streaming);
                model.apply(&Incoming::Streaming(false), 1_200);
                assert!(!model.state().streaming);
                assert!(!model.state().stream_dropped);
            }
        }
    }

    #[test]
    fn a_stop_on_the_same_link_is_not_judged_by_elapsed_time() {
        // A Stream Delay holds the stop, and the uptime is below the time since STOPPING.
        let mut model = Model::connected(true);
        model.apply(&live(0.0, 30_000.0, 0.0, 0.0), 0);
        model.apply(&stopping(), 0);
        model.apply(&live(0.0, 30_000.0, 0.0, 0.0), 40_000);
        model.apply(&Incoming::Streaming(false), 60_000);
        assert!(!model.state().stream_dropped);
    }

    #[test]
    fn a_carried_stop_is_judged_once_per_link() {
        let mut old = Model::connected(true);
        old.apply(&live(0.0, 60_000.0, 0.0, 0.0), 0);
        old.apply(&stopping(), 0);
        let mut model = relinked(&old);
        model.apply(&live(0.0, 61_000.0, 0.0, 0.0), 1_000);
        // OBS would have announced another stream on this link.
        model.apply(&live(0.0, 100.0, 0.0, 0.0), 2_000);
        model.apply(&Incoming::Streaming(false), 2_500);
        assert!(!model.state().stream_dropped);
    }

    #[test]
    fn a_start_after_a_carried_stop_ends_the_old_stream_quietly() {
        for asked_here in [false, true] {
            let mut old = Model::connected(true);
            if asked_here {
                old.begin(&Command::Stream(false), 0);
            } else {
                old.apply(&stopping(), 0);
            }
            let mut model = relinked(&old);
            // OBS starts a stream only once the last one is over.
            model.apply(&Incoming::Pending(Output::Stream, Pending::Starting), 100);
            let report = model.report();
            assert_eq!(report.connection, Connection::Connected);
            assert!(!report.streaming && !report.stream_dropped, "{report:?}");
            model.apply(&status(false), 200);
            assert!(!model.report().stream_dropped, "{asked_here}");
        }
    }

    #[test]
    fn a_start_with_no_stop_carried_still_reports_the_lost_stream_as_dropped() {
        let mut model = Model::connected(true);
        model.apply(&Incoming::Pending(Output::Stream, Pending::Starting), 100);
        model.apply(&status(false), 200);
        assert!(model.report().stream_dropped);
    }

    #[test]
    fn a_stall_already_under_way_at_connect_is_flagged() {
        let sent = 5_000_000.0;
        let model = sampled(&[(0, sent), (1_000, sent), (STALLED_AFTER_MS, sent)]);
        assert!(stalled(&model));
    }

    #[test]
    fn a_stream_joined_with_uptime_and_nothing_sent_is_not_stalled() {
        let model = sampled(&[(0, 0.0), (1_000, 0.0), (20_000, 0.0)]);
        assert!(!stalled(&model));
    }

    #[test]
    fn a_start_on_a_link_that_has_heard_the_stream_does_not_end_it() {
        let mut model = Model::connected(true);
        apply_all(&mut model, &[status(true), stopping()]);
        // STARTING can overtake STOPPED: the end is OBS's to report.
        model.apply(&Incoming::Pending(Output::Stream, Pending::Starting), 100);
        assert!(model.state().streaming);
    }

    #[test]
    fn a_drop_is_reported_once() {
        let mut model = Model::connected(true);
        model.apply(&Incoming::Streaming(false), 0);
        assert!(model.report().stream_dropped);
        model.apply(&stats(1.0, 1.0, 0.0, 0.0), 0);
        assert!(!model.report().stream_dropped);
    }

    #[test]
    fn a_stop_under_way_is_carried_to_the_next_connection() {
        let resume = |model: &Model| Model::connected(true).with_stop(model.stop());
        let mut begun = Model::connected(true);
        begun.apply(&stopping(), 0);
        // A Stream Delay still holds it once the link is back, then it is down.
        let mut model = resume(&begun);
        apply_all(&mut model, &[status(true), status(false)]);
        assert!(!model.state().stream_dropped);

        let mut asked = Model::connected(true);
        asked.begin(&Command::Stream(false), 0);
        let mut model = resume(&asked);
        model.apply(&status(false), 0);
        assert!(!model.state().stream_dropped);
        // Still live once the link is back: the request never got through.
        let mut model = resume(&asked);
        apply_all(&mut model, &[status(true), Incoming::Streaming(false)]);
        assert!(model.state().stream_dropped);

        let mut exited = begun;
        exited.apply(&Incoming::Exiting, 0);
        assert_eq!(exited.stop(), None);
    }

    #[test]
    fn obs_shutting_down_ends_every_wait_without_a_refusal() {
        let mut model = Model::connected(false);
        model.begin(&Command::Stream(true), 0);
        model.begin(&Command::Record(true), 0);
        model.apply(&Incoming::Exiting, 0);
        model.apply(&Incoming::Pending(Output::Record, Pending::Stopping), 0);
        assert_eq!(*model.state(), ObsState::only(Connection::Connected));
    }

    #[test]
    fn handshake_and_re_read_triggers_change_nothing() {
        let mut model = Model::connected(false);
        let before = model.clone();
        apply_all(
            &mut model,
            &[
                Incoming::Hello(None),
                Incoming::Identified,
                Incoming::CollectionChanged,
                Incoming::ScenesChanged,
                Incoming::InputsChanged,
                Incoming::Ignored,
            ],
        );
        assert_eq!(model, before);
    }

    #[test]
    fn a_record_read_follows_obs_but_never_fails_a_start_still_on_its_way() {
        let mut model = Model::connected(false);
        model.apply(&Incoming::RecordStatus(true), 0);
        assert!(model.state().recording);
        model.apply(&Incoming::RecordStatus(false), 0);
        assert!(!model.state().recording);

        assert!(model.begin(&Command::Record(true), 0));
        model.apply(&Incoming::RecordStatus(false), 0);
        assert_eq!(model.state().record_pending, Some(Pending::Starting));
        assert_eq!(model.state().refusal, None);
        model.apply(&Incoming::RecordStatus(true), 0);
        assert_eq!(model.state().record_pending, None);
        assert!(model.state().recording);

        assert!(model.begin(&Command::Record(false), 0));
        model.apply(&Incoming::RecordStatus(false), 0);
        assert_eq!(model.state().record_pending, None);
        assert_eq!(model.state().refusal, None);

        // A late answer after OBS began shutting down changes nothing.
        model.apply(&Incoming::Exiting, 0);
        model.apply(&Incoming::RecordStatus(true), 0);
        assert!(!model.state().recording);
    }

    /// What a connection that began with the stream carried as live publishes
    /// after `message`.
    fn after_carried_live(message: Incoming) -> ObsState {
        let mut model = Model::connected(true);
        model.apply(&message, 0);
        model.report()
    }

    #[test]
    fn a_carried_stream_reads_as_still_connecting_until_obs_speaks_of_it() {
        let unheard = ObsState {
            streaming: true,
            ..ObsState::only(Connection::Connecting)
        };
        assert_eq!(Model::connected(true).report(), unheard);
        for message in [
            stats(1.0, 1.0, 0.0, 0.0),
            Incoming::SceneList {
                scenes: vec!["Scene One".into()],
                program: None,
            },
            Incoming::Recording(true),
            Incoming::RecordStatus(true),
            Incoming::ReadFailed,
            // Not up yet, so no word that the carried stream is.
            Incoming::Pending(Output::Stream, Pending::Starting),
            Incoming::Pending(Output::Record, Pending::Stopping),
        ] {
            assert_eq!(after_carried_live(message.clone()), unheard, "{message:?}");
        }
    }

    #[test]
    fn any_word_on_the_stream_ends_the_wait() {
        for message in [
            live(0.0, 0.0, 0.0, 0.0),
            Incoming::StreamStatus(StreamStatus::default()),
            Incoming::Streaming(true),
            Incoming::Streaming(false),
            Incoming::Reconnecting,
            Incoming::Pending(Output::Stream, Pending::Stopping),
            Incoming::Exiting,
        ] {
            let state = after_carried_live(message.clone());
            assert_eq!(state.connection, Connection::Connected, "{message:?}");
        }
    }

    #[test]
    fn what_was_read_while_waiting_shows_once_the_stream_is_heard() {
        let mut model = Model::connected(true);
        model.apply(&Incoming::RecordStatus(true), 0);
        model.apply(&live(0.0, 0.0, 0.0, 0.0), 0);
        assert!(model.report().recording);
    }
}
