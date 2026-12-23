//! One connection to OBS: TCP, WebSocket handshake, Hello/Identify, the full
//! read, then events, health samples and webview commands until the socket
//! ends or the watcher stops.

use std::io::ErrorKind;
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::sync::mpsc::Receiver;
use std::time::Instant;

use tungstenite::{Message, WebSocket};

use super::config::Settings;
use super::model::Model;
use super::protocol::{self, Incoming};
use super::watcher::Timing;
use super::{Command, ObsState};

/// Progress reported while the session runs.
#[derive(Debug, Clone, PartialEq)]
pub enum Update {
    /// The TCP socket is open; the handshake is in progress.
    Connecting,
    /// Identified; the connected state after the latest message.
    State(Box<ObsState>),
}

/// Why the session returned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// Refused, timed out, gone silent, closed or dropped.
    Ended,
    /// OBS closed the socket with `AuthenticationFailed`.
    AuthFailed,
    /// The watcher asked to stop.
    Stopped,
}

type Socket = WebSocket<TcpStream>;

fn send_all(ws: &mut Socket, texts: Vec<String>) -> bool {
    texts
        .into_iter()
        .all(|text| ws.send(Message::text(text)).is_ok())
}

/// `was_live` is whether OBS was streaming when last heard from: the new
/// connection starts from it instead of "not streaming".
pub fn run(
    settings: &Settings,
    timing: &Timing,
    stop: &dyn Fn() -> bool,
    commands: &Receiver<Command>,
    was_live: bool,
    report: &mut dyn FnMut(Update),
) -> Outcome {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, settings.port));
    let Ok(stream) = TcpStream::connect_timeout(&addr, timing.connect_timeout) else {
        return Outcome::Ended;
    };
    report(Update::Connecting);
    let began = Instant::now();
    let deadline = began + timing.identify_timeout;
    let Some(mut ws) = open(stream, settings.port, timing) else {
        return Outcome::Ended;
    };
    // Commands queued for an earlier connection are stale.
    while commands.try_recv().is_ok() {}
    let mut model: Option<Model> = None;
    let mut next_sample = began;
    let mut last_heard = began;
    // OBS was not ready for a read: redo them all with the next sample.
    let mut reread = false;
    loop {
        if stop() {
            return Outcome::Stopped;
        }
        let now = Instant::now();
        let mut out = Vec::new();
        if let Some(model) = model.as_mut() {
            if now >= next_sample {
                out.extend(if std::mem::take(&mut reread) {
                    protocol::reread_requests()
                } else {
                    protocol::health_requests()
                });
                next_sample = now + timing.stats_interval;
            }
            let now_ms = now.duration_since(began).as_millis() as u64;
            for command in commands.try_iter() {
                if model.begin(&command, now_ms) {
                    out.push(protocol::command_request(&command));
                    report(Update::State(Box::new(model.state().clone())));
                }
            }
        } else if now >= deadline {
            return Outcome::Ended;
        }
        if !send_all(&mut ws, out) {
            return Outcome::Ended;
        }
        let received = ws.read();
        if received.is_ok() {
            last_heard = Instant::now();
        }
        let replies = match received {
            Ok(Message::Text(text)) => {
                let incoming = protocol::parse_incoming(text.as_str());
                let now_ms = began.elapsed().as_millis() as u64;
                match (&incoming, model.as_mut()) {
                    (Incoming::Hello(challenge), _) => vec![protocol::identify(
                        settings.password.as_deref(),
                        challenge.as_ref(),
                    )],
                    (Incoming::Identified, _) => {
                        let fresh = Model::connected(was_live);
                        report(Update::State(Box::new(fresh.state().clone())));
                        model = Some(fresh);
                        next_sample = Instant::now() + timing.stats_interval;
                        protocol::follow_ups(&incoming)
                    }
                    // News before Identified is not trusted.
                    (_, None) => Vec::new(),
                    (_, Some(model)) => {
                        reread |= incoming == Incoming::NotReady;
                        model.apply(&incoming, now_ms);
                        report(Update::State(Box::new(model.state().clone())));
                        protocol::follow_ups(&incoming)
                    }
                }
            }
            Ok(Message::Close(frame)) => {
                let auth_failed =
                    frame.is_some_and(|f| u16::from(f.code) == protocol::AUTH_FAILED_CLOSE);
                return if auth_failed {
                    Outcome::AuthFailed
                } else {
                    Outcome::Ended
                };
            }
            Ok(_) => Vec::new(),
            Err(tungstenite::Error::Io(e))
                if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
            {
                // Checked only once nothing is waiting to be read, so news that
                // arrived while this thread was held up still counts.
                if model.is_some() && last_heard.elapsed() >= timing.silence_limit {
                    return Outcome::Ended;
                }
                Vec::new()
            }
            Err(_) => return Outcome::Ended,
        };
        if !send_all(&mut ws, replies) {
            return Outcome::Ended;
        }
    }
}

/// WebSocket handshake under the identify timeout, then switch reads to the
/// short poll interval so a stop request or a command is noticed promptly.
fn open(stream: TcpStream, port: u16, timing: &Timing) -> Option<Socket> {
    stream
        .set_read_timeout(Some(timing.identify_timeout))
        .ok()?;
    stream
        .set_write_timeout(Some(timing.identify_timeout))
        .ok()?;
    let (ws, _) = tungstenite::client(format!("ws://127.0.0.1:{port}"), stream).ok()?;
    ws.get_ref().set_read_timeout(Some(timing.poll)).ok()?;
    Some(ws)
}
