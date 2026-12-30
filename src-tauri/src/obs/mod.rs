//! Watches and drives OBS over obs-websocket v5: scenes, mic and desktop mute,
//! stream and record state, and once-a-second stream health.
//!
//! Pure pieces (config parsing, auth, message building and parsing, the state
//! reducer, backoff) are plain functions; `session` drives one WebSocket
//! connection and `watcher` owns the reconnecting worker thread and the command
//! channel. The Tauri glue lives in `lib.rs`.

mod config;
mod model;
mod protocol;
mod session;
mod watcher;

#[cfg(test)]
mod fake_server;

use serde::Serialize;

pub use config::{default_config_path, read_config};
pub use watcher::{Timing, Watcher};

/// Stream dropped frames above this percentage read as a warning.
pub const DROPPED_WARN_PCT: f64 = 1.0;

/// A live stream that was sending and has sent nothing for this long is `stalled`.
pub const STALLED_AFTER_MS: u64 = 3000;

/// How far the watcher has got with OBS.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Connection {
    /// OBS closed or not answering, or its settings file missing.
    #[default]
    Off,
    /// OBS's settings can't be used (server off, or the file empty, damaged or
    /// unreadable), so OBS may well be running.
    NoSettings,
    /// A socket is open and the Hello/Identify handshake is in progress, or a
    /// stream carried as live has not been heard of since.
    Connecting,
    /// Identified; the rest of the state is live.
    Connected,
    /// OBS rejected the password from its own settings file.
    AuthFailed,
}

/// One of OBS's special audio inputs (`mic1`, `desktop1`), by its OBS name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Input {
    pub name: String,
    pub muted: bool,
}

/// An output on its way up or down.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Pending {
    Starting,
    Stopping,
}

/// One of the two OBS outputs edge-deck starts and stops.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Output {
    Stream,
    Record,
}

impl Output {
    /// How a refused or unconfirmed start or stop reads in the panel.
    fn failed(self, pending: Pending) -> &'static str {
        match (self, pending) {
            (Self::Stream, Pending::Starting) => "Couldn't start the stream",
            (Self::Stream, Pending::Stopping) => "Couldn't end the stream",
            (Self::Record, Pending::Starting) => "Couldn't start the recording",
            (Self::Record, Pending::Stopping) => "Couldn't stop the recording",
        }
    }
}

/// Once-a-second stream health from `GetStats` and `GetStreamStatus`.
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    pub cpu_pct: f64,
    /// Average time OBS takes to render a frame.
    pub render_ms: f64,
    /// Frames the renderer skipped, as a share of all rendered frames.
    pub render_skipped_pct: f64,
    /// Stream frames dropped by the output, as a share of its frames; 0 when not streaming.
    pub dropped_pct: f64,
    /// `DROPPED_WARN_PCT`, so the webview reads the threshold instead of copying it.
    pub dropped_warn_pct: f64,
    /// Over the last sample interval; 0 when not streaming or on the first sample.
    pub bitrate_kbps: f64,
    /// Live and sent something before, with the bitrate at 0 for `STALLED_AFTER_MS` or longer.
    pub stalled: bool,
    /// How long the stream has been live; 0 when not streaming.
    pub uptime_ms: u64,
}

/// What the webview sees: the `obs_state` command result and `obs-state` event
/// payload. Everything but `connection`, `streaming` and `stream_dropped` is empty
/// unless connected.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObsState {
    pub connection: Connection,
    /// OBS's stream output is live, reconnecting included. When the link to OBS
    /// drops this keeps its last value until OBS itself says whether it is
    /// streaming, so a live stream is never reported as ended on a guess.
    pub streaming: bool,
    /// The stream ended without a stop from the panel or from OBS itself. Holds,
    /// whatever the connection does, until it is dismissed or a stream is live.
    pub stream_dropped: bool,
    /// OBS lost the streaming server and is trying to get it back.
    pub reconnecting: bool,
    /// OBS's recording is running, paused included.
    pub recording: bool,
    /// A start or end of the stream that OBS has not confirmed yet.
    pub stream_pending: Option<Pending>,
    /// The same for the recording.
    pub record_pending: Option<Pending>,
    /// Why the last command failed, in words for the panel; gone on the next success.
    pub refusal: Option<String>,
    /// Scene names in the current collection, in OBS's list order (top first).
    pub scenes: Vec<String>,
    pub program_scene: Option<String>,
    pub mic: Option<Input>,
    pub desktop: Option<Input>,
    /// `None` until the first stats sample of a connection.
    pub health: Option<Health>,
}

impl ObsState {
    /// Nothing known but how far the connection got.
    pub fn only(connection: Connection) -> Self {
        Self {
            connection,
            ..Self::default()
        }
    }
}

/// A change the webview asks OBS to make.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    SetScene(String),
    SetMute { input: String, muted: bool },
    Stream(bool),
    Record(bool),
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn to_json(state: &ObsState) -> Value {
        serde_json::to_value(state).unwrap()
    }

    #[test]
    fn starts_off_with_nothing_known() {
        assert_eq!(
            to_json(&ObsState::default()),
            json!({"connection":"off","streaming":false,"streamDropped":false,"reconnecting":false,
                "recording":false,"streamPending":null,
                "recordPending":null,"refusal":null,"scenes":[],
                "programScene":null,"mic":null,"desktop":null,"health":null})
        );
    }

    #[test]
    fn connection_values_keep_the_webview_spelling() {
        let cases = [
            (Connection::Off, "off"),
            (Connection::NoSettings, "no-settings"),
            (Connection::Connecting, "connecting"),
            (Connection::Connected, "connected"),
            (Connection::AuthFailed, "auth-failed"),
        ];
        for (connection, text) in cases {
            let state = ObsState::only(connection);
            assert_eq!(to_json(&state)["connection"], text);
            assert_eq!(state.scenes, Vec::<String>::new());
            assert_eq!(state.health, None);
        }
    }

    #[test]
    fn a_live_state_serializes_in_camel_case() {
        let state = ObsState {
            connection: Connection::Connected,
            streaming: true,
            stream_dropped: false,
            reconnecting: true,
            recording: true,
            stream_pending: Some(Pending::Stopping),
            record_pending: Some(Pending::Starting),
            refusal: Some("synthetic refusal".into()),
            scenes: vec!["Synthetic A".into(), "Synthetic B".into()],
            program_scene: Some("Synthetic B".into()),
            mic: Some(Input {
                name: "Mic Placeholder".into(),
                muted: true,
            }),
            desktop: None,
            health: Some(Health {
                cpu_pct: 4.5,
                render_ms: 1.25,
                render_skipped_pct: 0.5,
                dropped_pct: 2.0,
                dropped_warn_pct: DROPPED_WARN_PCT,
                bitrate_kbps: 6000.0,
                stalled: true,
                uptime_ms: 90_000,
            }),
        };
        assert_eq!(
            to_json(&state),
            json!({"connection":"connected","streaming":true,"streamDropped":false,
                "reconnecting":true,"recording":true,
                "streamPending":"stopping","recordPending":"starting","refusal":"synthetic refusal",
                "scenes":["Synthetic A","Synthetic B"],"programScene":"Synthetic B",
                "mic":{"name":"Mic Placeholder","muted":true},"desktop":null,
                "health":{"cpuPct":4.5,"renderMs":1.25,"renderSkippedPct":0.5,"droppedPct":2.0,
                    "droppedWarnPct":1.0,"bitrateKbps":6000.0,"stalled":true,"uptimeMs":90000}})
        );
    }
}
