//! One connection to OBS: TCP, WebSocket handshake, Hello/Identify, the full
//! read, then events, health samples and webview commands until the socket
//! ends or the watcher stops.

use std::io::ErrorKind;
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::sync::mpsc::Receiver;
use std::thread;
use std::time::Instant;

use tungstenite::{HandshakeError, Message, WebSocket};

use super::config::Settings;
use super::model::{Model, Stop};
use super::protocol::{self, Incoming};
use super::watcher::Timing;
use super::{Command, ObsState};

/// Progress reported while the session runs.
#[derive(Debug, Clone, PartialEq)]
pub enum Update {
    /// The TCP socket is open; the handshake is in progress.
    Connecting,
    /// Identified; the connected state after the latest message, and the stream
    /// stop on its way then, for the next `run` should this link be lost.
    State(Box<ObsState>, Option<Stop>),
}

/// What the last connection knew, for the next one to start from.
#[derive(Debug, Clone, Copy)]
pub struct Carried {
    /// OBS was streaming when last heard from: the new connection starts from it
    /// instead of "not streaming", as `Model::connected` says.
    pub was_live: bool,
    /// The stop that was on its way then.
    pub stop: Option<Stop>,
    /// What every connection's times count from, the stop's included.
    pub epoch: Instant,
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

pub fn run(
    settings: &Settings,
    timing: &Timing,
    stop: &dyn Fn() -> bool,
    commands: &Receiver<Command>,
    carried: Carried,
    report: &mut dyn FnMut(Update),
) -> Outcome {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, settings.port));
    let Ok(stream) = TcpStream::connect_timeout(&addr, timing.connect_timeout) else {
        return Outcome::Ended;
    };
    report(Update::Connecting);
    let elapsed_ms = |at: Instant| at.duration_since(carried.epoch).as_millis() as u64;
    let began = Instant::now();
    let deadline = began + timing.identify_timeout;
    let mut ws = match open(stream, settings.port, timing, stop, deadline) {
        Ok(ws) => ws,
        Err(outcome) => return outcome,
    };
    // Commands queued for an earlier connection are stale.
    while commands.try_recv().is_ok() {}
    let mut model: Option<Model> = None;
    let mut next_sample = began;
    // When the oldest sample OBS has sent nothing since went out. Not the time
    // it was last heard: a system sleep makes that old with nothing owed.
    let mut owed_since: Option<Instant> = None;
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
                let number = model.ask_status();
                out.extend(if std::mem::take(&mut reread) {
                    protocol::reread_requests(number)
                } else {
                    protocol::health_requests(number)
                });
                next_sample = now + timing.stats_interval;
                owed_since.get_or_insert(now);
            }
            let now_ms = elapsed_ms(now);
            for command in commands.try_iter() {
                if model.begin(&command, now_ms) {
                    out.push(protocol::command_request(&command));
                    report(Update::State(Box::new(model.report()), model.stop()));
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
            owed_since = None;
        }
        let replies = match received {
            Ok(Message::Text(text)) => {
                let incoming = protocol::parse_incoming(text.as_str());
                let now_ms = elapsed_ms(Instant::now());
                match (&incoming, model.as_mut()) {
                    (Incoming::Hello(challenge), _) => vec![protocol::identify(
                        settings.password.as_deref(),
                        challenge.as_ref(),
                    )],
                    (Incoming::Identified, _) => {
                        let mut fresh = Model::connected(carried.was_live).with_stop(carried.stop);
                        report(Update::State(Box::new(fresh.report()), fresh.stop()));
                        next_sample = Instant::now() + timing.stats_interval;
                        let read = protocol::full_read(fresh.ask_status());
                        model = Some(fresh);
                        read
                    }
                    // News before Identified is not trusted.
                    (_, None) => Vec::new(),
                    (_, Some(model)) => {
                        reread |= incoming == Incoming::NotReady;
                        model.apply(&incoming, now_ms);
                        report(Update::State(Box::new(model.report()), model.stop()));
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
                // Checked only once nothing is waiting to be read, so an answer
                // that arrived while this thread was held up still counts.
                if owed_since.is_some_and(|since| since.elapsed() >= timing.silence_limit) {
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

/// WebSocket handshake, given up on at `deadline` or on a stop request, then
/// reads on the short poll interval so a stop or a command is noticed promptly.
fn open(
    stream: TcpStream,
    port: u16,
    timing: &Timing,
    stop: &dyn Fn() -> bool,
    deadline: Instant,
) -> Result<Socket, Outcome> {
    let ended = |_| Outcome::Ended;
    stream
        .set_read_timeout(Some(timing.poll))
        .and_then(|()| stream.set_write_timeout(Some(timing.identify_timeout)))
        // Not a short read timeout: Windows reports that as `TimedOut`, and
        // tungstenite can resume a handshake only after `WouldBlock`.
        .and_then(|()| stream.set_nonblocking(true))
        .map_err(ended)?;
    let mut attempt = tungstenite::client(format!("ws://127.0.0.1:{port}"), stream);
    loop {
        match attempt {
            Ok((ws, _)) => {
                ws.get_ref().set_nonblocking(false).map_err(ended)?;
                return Ok(ws);
            }
            Err(HandshakeError::Failure(_)) => return Err(Outcome::Ended),
            Err(HandshakeError::Interrupted(_)) if stop() => return Err(Outcome::Stopped),
            Err(HandshakeError::Interrupted(_)) if Instant::now() >= deadline => {
                return Err(Outcome::Ended);
            }
            Err(HandshakeError::Interrupted(unfinished)) => {
                thread::sleep(timing.poll);
                attempt = unfinished.handshake();
            }
        }
    }
}
