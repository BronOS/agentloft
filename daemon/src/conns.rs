//! The TCP connections of the front door: accepting them, how many there may be, and cutting them.
//!
//! A connection from elsewhere is counted apart from this computer's, so nobody outside can use up the owner's. One
//! that arrived at another address than loopback is from elsewhere at once; one from a proxy on this computer is known
//! only by its first request's `Host` ([`Conn::elsewhere`]). A connection stays in the table until its socket is
//! dropped, a WebSocket's included, so cutting one ends whatever runs on it.

use std::collections::HashMap;
use std::io;
use std::net::IpAddr;
use std::os::fd::{AsRawFd, RawFd};
use std::pin::Pin;
use std::sync::{Arc, Mutex, RwLock};
use std::task::{Context, Poll};
use std::time::Duration;

use axum::body::Body;
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tower_service::Service;

use crate::network::allowed::Allowed;
use crate::ports::{Clock, SystemClock, Time};

/// Connections from elsewhere, all together.
pub const MAX_ELSEWHERE: usize = 256;
/// From one address elsewhere. Not for loopback: a proxy there brings everybody's.
pub const MAX_PER_PEER: usize = 32;
/// On loopback and not known to be from elsewhere.
pub const MAX_HERE: usize = 512;
/// A request's head has this long to arrive, from the connection's start or the last answer's end.
pub const HEAD_DEADLINE: Duration = Duration::from_secs(10);
/// How long the listener rests after a failed accept, so a machine out of descriptors is not spun on.
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);

/// The open connections.
#[derive(Default)]
pub struct Conns {
    open: Mutex<Table>,
    allowed: RwLock<Allowed>,
    last_elsewhere: Mutex<Option<Time>>,
}

#[derive(Default)]
struct Table {
    last: u64,
    by_id: HashMap<u64, Entry>,
}

struct Entry {
    peer: IpAddr,
    elsewhere: bool,
    fd: RawFd,
}

impl Table {
    fn count(&self, which: impl Fn(&Entry) -> bool) -> usize {
        self.by_id.values().filter(|e| which(e)).count()
    }
}

/// One connection, as a request's handler sees it (an extension of the request).
#[derive(Clone)]
pub struct Conn {
    id: u64,
    /// The address of this computer it arrived at.
    pub arrived: IpAddr,
    conns: Arc<Conns>,
}

impl Conn {
    /// It asked for an origin from elsewhere: counted there from now on. `false` when there are too many already.
    pub fn elsewhere(&self) -> bool {
        *self.conns.last_elsewhere.lock().expect("last lock") = Some(SystemClock.now());
        let mut open = self.conns.lock();
        if open.by_id.get(&self.id).is_none_or(|e| e.elsewhere) {
            return true;
        }
        if open.count(|e| e.elsewhere) >= MAX_ELSEWHERE {
            return false;
        }
        open.by_id.get_mut(&self.id).expect("just found").elsewhere = true;
        true
    }
}

impl Conns {
    fn lock(&self) -> std::sync::MutexGuard<'_, Table> {
        self.open.lock().expect("connections table lock")
    }

    /// The callers let in from now on. Those already in stay until they are [`Conns::cut`].
    pub fn allow(&self, allowed: Allowed) {
        *self.allowed.write().expect("allowed lock") = allowed;
    }

    /// When a request from elsewhere last passed the front door.
    pub fn last_elsewhere(&self) -> Option<Time> {
        *self.last_elsewhere.lock().expect("last lock")
    }

    /// Counts a new connection, or `None` when there are too many like it.
    fn admit(self: &Arc<Self>, peer: IpAddr, arrived: IpAddr, fd: RawFd) -> Option<Conn> {
        let (peer, arrived) = (peer.to_canonical(), arrived.to_canonical());
        let elsewhere = !arrived.is_loopback();
        let mut open = self.lock();
        let full = if elsewhere {
            open.count(|e| e.elsewhere) >= MAX_ELSEWHERE
                || open.count(|e| e.elsewhere && e.peer == peer) >= MAX_PER_PEER
        } else {
            open.count(|e| !e.elsewhere) >= MAX_HERE
        };
        if full {
            return None;
        }
        open.last += 1;
        let id = open.last;
        open.by_id.insert(id, Entry { peer, elsewhere, fd });
        Some(Conn { id, arrived, conns: self.clone() })
    }

    /// The newest connection until now.
    pub fn last(&self) -> u64 {
        self.lock().last
    }

    /// Ends the connections `which` picks by their peer and by whether they are from elsewhere, at once: none newer than
    /// `until`. Answers how many.
    pub fn cut(&self, until: u64, which: impl Fn(IpAddr, bool) -> bool) -> usize {
        let open = self.lock();
        let mut cut = 0;
        for (_, e) in open.by_id.iter().filter(|(id, e)| **id <= until && which(e.peer, e.elsewhere)) {
            // SAFETY: an entry leaves the table, under this lock, before its socket closes (`Held`'s drop), so the
            // descriptor is still that socket's. Shutting it down wakes whoever reads or writes it.
            unsafe { libc::shutdown(e.fd, libc::SHUT_RDWR) };
            cut += 1;
        }
        cut
    }
}

/// A connection's socket: it leaves the table when it is dropped, before it closes.
struct Held {
    tcp: TcpStream,
    conn: Conn,
}

impl Drop for Held {
    fn drop(&mut self) {
        self.conn.conns.lock().by_id.remove(&self.conn.id);
    }
}

impl AsyncRead for Held {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.tcp).poll_read(cx, buf)
    }
}

impl AsyncWrite for Held {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.tcp).poll_write(cx, buf)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.tcp).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.tcp.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.tcp).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.tcp).poll_shutdown(cx)
    }
}

/// Serves `app` on `listener` until the task is dropped; the connections it took live on. Each request carries its
/// [`Conn`].
pub async fn serve(listener: TcpListener, app: axum::Router, conns: Arc<Conns>) {
    loop {
        let (tcp, peer) = match listener.accept().await {
            Ok(accepted) => accepted,
            Err(e) => {
                eprintln!("accept failed: {e}");
                tokio::time::sleep(ACCEPT_BACKOFF).await;
                continue;
            }
        };
        let Ok(arrived) = tcp.local_addr() else { continue };
        if !conns.allowed.read().expect("allowed lock").holds(peer.ip()) {
            crate::audit::front_door_refused("connection", "address not allowed");
            continue;
        }
        let Some(conn) = conns.admit(peer.ip(), arrived.ip(), tcp.as_raw_fd()) else {
            crate::audit::front_door_refused("connection", "too many");
            continue;
        };
        // Frames are small and latency matters.
        let _ = tcp.set_nodelay(true);
        let app = app.clone();
        tokio::spawn(async move {
            let service = hyper::service::service_fn({
                let conn = conn.clone();
                move |mut req: hyper::Request<hyper::body::Incoming>| {
                    req.extensions_mut().insert(conn.clone());
                    // A router is always ready.
                    app.clone().call(req.map(Body::new))
                }
            });
            // How a connection ends (a reset, a head that never came) is the caller's affair, not an error of ours.
            let _ = hyper::server::conn::http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(HEAD_DEADLINE)
                .serve_connection(TokioIo::new(Held { tcp, conn }), service)
                .with_upgrades()
                .await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::get;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    async fn socket() -> TcpStream {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        TcpStream::connect(l.local_addr().unwrap()).await.unwrap()
    }

    #[tokio::test]
    async fn elsewhere_is_counted_apart_from_here() {
        let conns = Arc::new(Conns::default());
        let tcp = socket().await;
        let fd = tcp.as_raw_fd();
        for _ in 0..MAX_PER_PEER {
            assert!(conns.admit(ip("10.0.0.1"), ip("10.0.0.9"), fd).is_some());
        }
        assert!(conns.admit(ip("10.0.0.1"), ip("10.0.0.9"), fd).is_none(), "one peer's share");
        assert!(conns.admit(ip("::ffff:10.0.0.1"), ip("::ffff:10.0.0.9"), fd).is_none(), "the same peer, mapped");
        for i in MAX_PER_PEER..MAX_ELSEWHERE {
            let peer = IpAddr::from([10, 1, (i / 200) as u8, (i % 200) as u8]);
            assert!(conns.admit(peer, ip("10.0.0.9"), fd).is_some(), "{i}");
        }
        assert!(conns.admit(ip("10.2.0.1"), ip("10.0.0.9"), fd).is_none(), "elsewhere is full");
        let here = conns.admit(ip("127.0.0.1"), ip("127.0.0.1"), fd).expect("this computer's own has room");
        assert!(!here.elsewhere(), "and it cannot become one more of elsewhere's");
        for _ in 1..MAX_HERE {
            assert!(conns.admit(ip("127.0.0.1"), ip("127.0.0.1"), fd).is_some(), "loopback has no share per peer");
        }
        assert!(conns.admit(ip("127.0.0.1"), ip("127.0.0.1"), fd).is_none());
    }

    #[tokio::test]
    async fn a_dropped_socket_leaves_and_a_cut_one_ends() {
        let conns = Arc::new(Conns::default());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = axum::Router::new()
            .route("/away", get(|axum::Extension(c): axum::Extension<Conn>| async move { c.elsewhere().to_string() }));
        tokio::spawn(serve(listener, app, conns.clone()));
        let ask = async |path: &str| {
            let mut tcp = TcpStream::connect(addr).await.unwrap();
            tcp.write_all(format!("GET {path} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()).await.unwrap();
            let mut buf = [0; 64];
            assert!(tcp.read(&mut buf).await.unwrap() > 0);
            tcp
        };
        let mut away = ask("/away").await;
        let mut here = ask("/other").await;
        assert_eq!(conns.lock().by_id.len(), 2);
        assert_eq!(conns.cut(0, |_, elsewhere| elsewhere), 0, "all are newer");
        assert_eq!(conns.cut(conns.last(), |_, elsewhere| elsewhere), 1);
        let mut rest = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), away.read_to_end(&mut rest)).await.expect("cut").ok();
        let mut buf = [0; 4096];
        let still = tokio::time::timeout(Duration::from_millis(100), async {
            loop {
                if here.read(&mut buf).await.unwrap() == 0 {
                    break;
                }
            }
        });
        assert!(still.await.is_err(), "the other one is open");
        drop(here);
        tokio::time::timeout(Duration::from_secs(5), async {
            while !conns.lock().by_id.is_empty() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("both have left the table");
    }

    /// Paused time: the deadline passes without the test waiting for it. The deadline is the only timer: with one of the
    /// test's own the clock could jump to that while the system still brings the connection, or its end. So what ends a
    /// test that hangs is a thread, on the real clock.
    #[tokio::test(start_paused = true)]
    async fn a_head_that_never_comes_ends_the_connection() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(serve(listener, axum::Router::new(), Arc::default()));
        for sent in ["", "GET / HTTP/1.1\r\nHost: "] {
            let mut tcp = TcpStream::connect(addr).await.unwrap();
            tcp.write_all(sent.as_bytes()).await.unwrap();
            let (hangs, hung) = tokio::sync::oneshot::channel();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(10));
                hangs.send(())
            });
            let started = tokio::time::Instant::now();
            let mut rest = Vec::new();
            tokio::select! {
                _ = tcp.read_to_end(&mut rest) => {}
                _ = hung => panic!("it never ended"),
            }
            // Hyper has a longer one of its own.
            let took = started.elapsed();
            assert!((HEAD_DEADLINE..HEAD_DEADLINE * 2).contains(&took), "it ended after {took:?}");
        }
    }
}
