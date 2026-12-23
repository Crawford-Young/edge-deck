//! An in-process stand-in for obs-websocket, driven step by step by a test.

use std::net::{TcpListener, TcpStream};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tungstenite::protocol::CloseFrame;
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::{Message, WebSocket};

/// Generous, so a loaded machine never fails a test that would pass.
const WAIT: Duration = Duration::from_secs(30);

pub struct FakeObs {
    listener: TcpListener,
    pub port: u16,
}

pub type Client = WebSocket<TcpStream>;

impl FakeObs {
    pub fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        Self { listener, port }
    }

    /// Accept the next WebSocket client, failing the test after `WAIT`.
    pub fn accept(&self) -> Client {
        let deadline = Instant::now() + WAIT;
        loop {
            match self.listener.accept() {
                Ok((stream, _)) => {
                    stream.set_nonblocking(false).unwrap();
                    stream.set_read_timeout(Some(WAIT)).unwrap();
                    return tungstenite::accept(stream).unwrap();
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(Instant::now() < deadline, "no client connected");
                    thread::sleep(Duration::from_millis(5));
                }
                Err(e) => panic!("accept failed: {e}"),
            }
        }
    }
}

/// A port with nothing listening on it, taken until this is dropped.
pub struct ClosedPort {
    pub port: u16,
    /// A client socket bound to `port`: it keeps the system from handing the
    /// port to another test's fake, and refuses connections as it never listens.
    _holder: TcpStream,
    _peer: TcpListener,
}

pub fn closed_port() -> ClosedPort {
    let peer = TcpListener::bind("127.0.0.1:0").unwrap();
    let holder = TcpStream::connect(peer.local_addr().unwrap()).unwrap();
    ClosedPort {
        port: holder.local_addr().unwrap().port(),
        _holder: holder,
        _peer: peer,
    }
}

pub fn send(client: &mut Client, msg: Value) {
    client.send(Message::text(msg.to_string())).unwrap();
}

/// The next text message from the client, as JSON.
pub fn recv(client: &mut Client) -> Value {
    loop {
        match client.read().unwrap() {
            Message::Text(text) => return serde_json::from_str(text.as_str()).unwrap(),
            Message::Ping(_) | Message::Pong(_) => {}
            other => panic!("unexpected message: {other:?}"),
        }
    }
}

pub fn hello(client: &mut Client, auth: Option<(&str, &str)>) {
    let mut d = json!({"obsWebSocketVersion":"5.0.0-synthetic","rpcVersion":1});
    if let Some((challenge, salt)) = auth {
        d["authentication"] = json!({"challenge":challenge,"salt":salt});
    }
    send(client, json!({"op":0,"d":d}));
}

pub fn identified(client: &mut Client) {
    send(client, json!({"op":2,"d":{"negotiatedRpcVersion":1}}));
}

/// The next `n` text messages from the client.
pub fn recv_n(client: &mut Client, n: usize) -> Vec<Value> {
    (0..n).map(|_| recv(client)).collect()
}

/// The `requestType` of each request.
pub fn kinds(requests: &[Value]) -> Vec<&str> {
    requests
        .iter()
        .map(|r| r["d"]["requestType"].as_str().unwrap())
        .collect()
}

/// A successful response to `request`.
pub fn respond(client: &mut Client, request: &Value, data: Value) {
    send(
        client,
        json!({"op":7,"d":{"requestType":request["d"]["requestType"],
            "requestId":request["d"]["requestId"],
            "requestStatus":{"result":true,"code":100},"responseData":data}}),
    );
}

/// OBS answering `request` with `NotReady`: it is starting up or swapping its
/// scene collection.
pub fn not_ready(client: &mut Client, request: &Value) {
    send(
        client,
        json!({"op":7,"d":{"requestType":request["d"]["requestType"],
            "requestId":request["d"]["requestId"],
            "requestStatus":{"result":false,"code":207}}}),
    );
}

pub fn event(client: &mut Client, kind: &str, data: Value) {
    send(
        client,
        json!({"op":5,"d":{"eventType":kind,"eventIntent":1,"eventData":data}}),
    );
}

pub fn stream_status(client: &mut Client, request: &Value, active: bool) {
    respond(
        client,
        request,
        json!({"outputActive":active,"outputReconnecting":false}),
    );
}

pub fn stream_changed(client: &mut Client, active: bool) {
    stream_state(client, if active { "STARTED" } else { "STOPPED" });
}

/// `StreamStateChanged` to `OBS_WEBSOCKET_OUTPUT_<state>`, with the
/// `outputActive` obs-websocket sends for it: false while reconnecting.
pub fn stream_state(client: &mut Client, state: &str) {
    event(
        client,
        "StreamStateChanged",
        json!({"outputActive":matches!(state, "STARTED" | "RESUMED" | "RECONNECTED"),
            "outputState":format!("OBS_WEBSOCKET_OUTPUT_{state}")}),
    );
}

pub fn close(client: &mut Client, code: u16) {
    client
        .close(Some(CloseFrame {
            code: CloseCode::from(code),
            reason: "synthetic".into(),
        }))
        .unwrap();
    // Drain until the client's close reply (or the socket going away).
    while client.read().is_ok() {}
}
