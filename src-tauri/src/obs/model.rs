//! The reducer: one connection's `ObsState`, updated by each parsed message.

use super::protocol::{Incoming, Stats, StreamStatus};
use super::{Connection, DROPPED_WARN_PCT, Health, Input, ObsState, STALLED_AFTER_MS};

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
    /// OBS is shutting down: its outputs are over for this connection.
    exiting: bool,
}

/// The input named `name`, keeping a known mute state when the name is unchanged.
fn special(name: Option<&String>, known: Option<&Input>) -> Option<Input> {
    name.map(|name| Input {
        name: name.clone(),
        muted: known.is_some_and(|k| k.name == *name && k.muted),
    })
}

fn set_muted(slot: &mut Option<Input>, input: &str, muted: bool) {
    if let Some(slot) = slot.as_mut().filter(|slot| slot.name == input) {
        slot.muted = muted;
    }
}

impl Model {
    /// Identified, nothing read yet. `streaming` is what OBS last reported.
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
            exiting: false,
        }
    }

    pub fn state(&self) -> &ObsState {
        &self.state
    }

    /// Apply one message received at `now_ms` (any monotonic clock).
    pub fn apply(&mut self, incoming: &Incoming, now_ms: u64) {
        let state = &mut self.state;
        match incoming {
            Incoming::Exiting => {
                self.exiting = true;
                state.recording = false;
                self.stream_stopped();
            }
            // A late answer from before the outputs were torn down.
            Incoming::Streaming(_)
            | Incoming::Reconnecting
            | Incoming::StreamStatus(_)
            | Incoming::Recording(_)
                if self.exiting => {}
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
                state.streaming = true;
                state.reconnecting = false;
                self.restart_rate();
                self.sync_health();
            }
            Incoming::Reconnecting => {
                state.streaming = true;
                state.reconnecting = true;
            }
            Incoming::Streaming(false) => self.stream_stopped(),
            Incoming::Recording(active) => state.recording = *active,
            Incoming::StreamStatus(status) if status.active => self.stream_sample(status, now_ms),
            Incoming::StreamStatus(_) => self.stream_stopped(),
            Incoming::Stats(stats) => self.stats_sample(stats),
            _ => {}
        }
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
        self.state.streaming = true;
        self.state.reconnecting = status.reconnecting;
        self.stream = StreamHealth {
            dropped_pct: pct(status.skipped_frames, status.total_frames),
            bitrate_kbps,
            stalled: self
                .zero_since_ms
                .is_some_and(|since| now_ms.saturating_sub(since) >= STALLED_AFTER_MS),
            uptime_ms: status.duration_ms as u64,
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
        // Stream Delay: active from the start, bytes unchanged until it is over.
        for held in [0.0, 5_000_000.0] {
            let mut model = sampled(&[(0, held), (1_000, held), (20_000, held)]);
            assert!(!stalled(&model), "held at {held}");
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
}
