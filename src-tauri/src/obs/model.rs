//! The reducer: one connection's `ObsState`, updated by each parsed message.

use super::protocol::{Incoming, Stats, StreamStatus};
use super::{Connection, DROPPED_WARN_PCT, Health, Input, ObsState};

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

/// The health fields that come from `GetStreamStatus`; all 0 when not streaming.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
struct StreamHealth {
    dropped_pct: f64,
    bitrate_kbps: f64,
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
    /// Identified, nothing read yet.
    pub fn connected() -> Self {
        Self {
            state: ObsState::only(Connection::Connected),
            stream: StreamHealth::default(),
            last: None,
        }
    }

    pub fn state(&self) -> &ObsState {
        &self.state
    }

    /// Apply one message received at `now_ms` (any monotonic clock).
    pub fn apply(&mut self, incoming: &Incoming, now_ms: u64) {
        let state = &mut self.state;
        match incoming {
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
            Incoming::Streaming(true) => state.streaming = true,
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
        self.stream = StreamHealth::default();
        self.last = None;
        self.sync_health();
    }

    fn stream_sample(&mut self, status: &StreamStatus, now_ms: u64) {
        let bitrate_kbps = match self.last {
            Some(last) if status.bytes >= last.bytes => {
                bitrate_kbps(status.bytes - last.bytes, now_ms.saturating_sub(last.at_ms))
            }
            _ => 0.0,
        };
        self.state.streaming = true;
        self.stream = StreamHealth {
            dropped_pct: pct(status.skipped_frames, status.total_frames),
            bitrate_kbps,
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
            health.uptime_ms = self.stream.uptime_ms;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::protocol::{Stats, StreamStatus};
    use super::super::{DROPPED_WARN_PCT, Health, Input};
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
            *Model::connected().state(),
            ObsState::only(Connection::Connected)
        );
    }

    #[test]
    fn scene_list_and_program_scene() {
        let mut model = Model::connected();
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
        let mut model = Model::connected();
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
        let mut model = Model::connected();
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
        let mut model = Model::connected();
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
                uptime_ms: 1000,
            })
        );
    }

    #[test]
    fn stream_samples_give_bitrate_over_the_receive_interval() {
        let mut model = Model::connected();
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
        let mut model = Model::connected();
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
    fn handshake_and_re_read_triggers_change_nothing() {
        let mut model = Model::connected();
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
