//! The WebSocket transport the worker is handed. EventSub only ever talks to
//! us, so a socket here just reads; production is `connect`, tests pass a
//! scripted fake.

use std::io::ErrorKind;
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use tungstenite::client::IntoClientRequest;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

/// One read's worth of news.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Frame {
    Text(String),
    /// Nothing within the poll interval.
    Idle,
    /// A ping, pong or binary frame: nothing to read, but more may be waiting.
    Control,
    /// The server closed the socket or it broke.
    Closed,
}

pub trait Socket: Send {
    /// Wait at most the poll interval for the next frame.
    fn read(&mut self) -> Frame;
}

/// Open a socket to a `ws://` or `wss://` URL.
pub type Connect = Box<dyn Fn(&str) -> Result<Box<dyn Socket>, String> + Send>;

/// The real transport: DNS and TCP within `timeout` together, the TLS and
/// WebSocket handshakes within `timeout`, then reads that wait at most `poll` so the worker can
/// check its clocks and commands.
pub fn connect(timeout: Duration, poll: Duration) -> Connect {
    Box::new(move |url| {
        open(url, timeout, poll)
            .map(|ws| Box::new(Tungstenite(ws)) as Box<dyn Socket>)
            .map_err(|e| format!("EventSub: {e}"))
    })
}

fn open(
    url: &str,
    timeout: Duration,
    poll: Duration,
) -> Result<WebSocket<MaybeTlsStream<TcpStream>>, String> {
    let request = url.into_client_request().map_err(|e| e.to_string())?;
    let uri = request.uri();
    let host = uri.host().filter(|h| !h.is_empty()).ok_or("no host")?;
    let port = uri
        .port_u16()
        .unwrap_or(if uri.scheme_str() == Some("wss") {
            443
        } else {
            80
        });
    // DNS and every TCP attempt share one `timeout`, so a stalled network
    // can't hold the worker (and app exit) for a timeout per address.
    let deadline = Instant::now() + timeout;
    let target = (host.to_string(), port);
    let addrs = resolve_within(
        move || target.to_socket_addrs().map(Vec::from_iter),
        timeout,
    )?;
    let mut last = String::from("no address");
    for addr in addrs {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err("connect timed out".into());
        }
        match TcpStream::connect_timeout(&addr, left) {
            Ok(stream) => {
                stream
                    .set_read_timeout(Some(timeout))
                    .map_err(|e| e.to_string())?;
                stream
                    .set_write_timeout(Some(timeout))
                    .map_err(|e| e.to_string())?;
                let (ws, _) =
                    tungstenite::client_tls(request, stream).map_err(|e| e.to_string())?;
                tcp(ws.get_ref())
                    .ok_or("unexpected stream type")?
                    .set_read_timeout(Some(poll))
                    .map_err(|e| e.to_string())?;
                return Ok(ws);
            }
            Err(e) => last = e.to_string(),
        }
    }
    Err(last)
}

/// Run the DNS `lookup`, giving up after `timeout`. The system resolver has no
/// timeout of its own, so it runs on a thread that is left to finish alone.
fn resolve_within<F>(lookup: F, timeout: Duration) -> Result<Vec<SocketAddr>, String>
where
    F: FnOnce() -> std::io::Result<Vec<SocketAddr>> + Send + 'static,
{
    let (tx, rx) = mpsc::channel();
    thread::Builder::new()
        .name("twitch-dns".into())
        .spawn(move || {
            let _ = tx.send(lookup());
        })
        .map_err(|e| e.to_string())?;
    match rx.recv_timeout(timeout) {
        Ok(found) => found.map_err(|e| e.to_string()),
        Err(_) => Err("DNS lookup timed out".into()),
    }
}

/// The TCP socket under a plain or rustls stream (the only two built here;
/// the enum is non-exhaustive).
fn tcp(stream: &MaybeTlsStream<TcpStream>) -> Option<&TcpStream> {
    match stream {
        MaybeTlsStream::Rustls(tls) => Some(tls.get_ref()),
        MaybeTlsStream::Plain(tcp) => Some(tcp),
        _ => None,
    }
}

struct Tungstenite(WebSocket<MaybeTlsStream<TcpStream>>);

impl Socket for Tungstenite {
    fn read(&mut self) -> Frame {
        match self.0.read() {
            Ok(Message::Text(text)) => Frame::Text(text.as_str().to_string()),
            Ok(Message::Close(_)) => Frame::Closed,
            Ok(_) => Frame::Control,
            Err(tungstenite::Error::Io(e))
                if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
            {
                Frame::Idle
            }
            Err(_) => Frame::Closed,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use tungstenite::protocol::CloseFrame;
    use tungstenite::protocol::frame::coding::CloseCode;

    const POLL: Duration = Duration::from_millis(20);

    fn open(url: &str) -> Result<Box<dyn Socket>, String> {
        connect(Duration::from_secs(2), POLL)(url)
    }

    /// Accept one WebSocket client and hand it to `script`.
    fn serve(
        script: impl FnOnce(&mut WebSocket<TcpStream>) + Send + 'static,
    ) -> (String, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            let mut ws = tungstenite::accept(accept_within(&listener)).unwrap();
            script(&mut ws);
        });
        (url, server)
    }

    /// Accept one client, panicking after five seconds instead of blocking: a
    /// client that never arrives fails the test rather than hanging its join.
    fn accept_within(listener: &TcpListener) -> TcpStream {
        listener.set_nonblocking(true).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match listener.accept() {
                Ok((stream, _)) => {
                    // Windows hands an accepted socket the listener's non-blocking mode.
                    stream.set_nonblocking(false).unwrap();
                    return stream;
                }
                Err(e) if e.kind() == ErrorKind::WouldBlock => {
                    assert!(Instant::now() < deadline, "no client connected");
                    thread::sleep(Duration::from_millis(5));
                }
                Err(e) => panic!("accept failed: {e}"),
            }
        }
    }

    /// Read until something other than `Idle`, failing after five seconds.
    fn next(socket: &mut Box<dyn Socket>) -> Frame {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match socket.read() {
                Frame::Idle => assert!(Instant::now() < deadline, "nothing arrived"),
                frame => return frame,
            }
        }
    }

    #[test]
    fn reads_text_skips_control_and_binary_frames_then_sees_the_close() {
        let (go_tx, go_rx) = mpsc::channel::<()>();
        let (url, server) = serve(move |ws| {
            go_rx.recv().unwrap();
            ws.send(Message::Ping(vec![1].into())).unwrap();
            ws.send(Message::binary(vec![1, 2])).unwrap();
            ws.send(Message::text(r#"{"metadata":{}}"#)).unwrap();
            ws.close(Some(CloseFrame {
                code: CloseCode::Away,
                reason: "synthetic".into(),
            }))
            .unwrap();
            while ws.read().is_ok() {}
        });
        let mut socket = open(&url).unwrap();
        // Nothing sent yet: a read returns Idle within the poll interval.
        let began = Instant::now();
        assert_eq!(socket.read(), Frame::Idle);
        assert!(began.elapsed() < Duration::from_secs(1));
        go_tx.send(()).unwrap();
        // The ping and the binary frame.
        assert_eq!(next(&mut socket), Frame::Control);
        assert_eq!(next(&mut socket), Frame::Control);
        assert_eq!(next(&mut socket), Frame::Text(r#"{"metadata":{}}"#.into()));
        assert_eq!(next(&mut socket), Frame::Closed);
        drop(socket);
        server.join().unwrap();
    }

    #[test]
    fn a_dropped_connection_is_closed() {
        let (url, server) = serve(|_ws| {});
        let mut socket = open(&url).unwrap();
        server.join().unwrap();
        assert_eq!(next(&mut socket), Frame::Closed);
    }

    #[test]
    fn nothing_listening_is_an_error() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/ws", listener.local_addr().unwrap());
        drop(listener);
        assert!(open(&url).is_err());
    }

    #[test]
    fn a_dns_lookup_that_stalls_gives_up_at_the_timeout() {
        let began = Instant::now();
        let stalled = resolve_within(
            || {
                thread::sleep(Duration::from_secs(3));
                Ok(Vec::new())
            },
            Duration::from_millis(50),
        );
        assert!(
            began.elapsed() < Duration::from_secs(1),
            "{:?}",
            began.elapsed()
        );
        assert_eq!(stalled, Err("DNS lookup timed out".to_string()));

        let local: SocketAddr = "127.0.0.1:4455".parse().unwrap();
        assert_eq!(
            resolve_within(move || Ok(vec![local]), Duration::from_secs(1)),
            Ok(vec![local])
        );
        assert_eq!(
            resolve_within(
                || Err(std::io::Error::other("synthetic no such host")),
                Duration::from_secs(1)
            ),
            Err("synthetic no such host".to_string())
        );
    }

    #[test]
    fn a_bad_url_is_an_error() {
        assert!(open("not a url").is_err());
        assert!(open("ws:///no-host").is_err());
        assert!(open("ws://name.invalid./ws").is_err());
    }

    #[test]
    fn wss_runs_a_tls_handshake_that_fails_cleanly_against_a_plain_server() {
        // Proves the rustls client builds (its crypto provider is present):
        // a missing provider panics here instead of returning an error.
        // An IP, not `localhost`: Windows resolves that to ::1 first, which
        // this IPv4 listener never hears.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("wss://{}/ws", listener.local_addr().unwrap());
        let server = thread::spawn(move || drop(accept_within(&listener)));
        assert!(open(&url).is_err());
        server.join().unwrap();
    }
}
