//! The local socket `aloft` talks over (foundations §1): `<data>/run/aloft.sock`, in a folder only this user can
//! enter, and every connection's peer uid checked against ours. On it, a `hello` with no token is the local shell, and
//! one with a terminal's `AGENTLOFT_TOKEN` is that terminal's agent; the token rules live with `authenticate`.

use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::net::UnixListener;
use std::path::Path;

use super::token_file::ensure_private_dir;

/// Binds the socket at `path`. Its folder is created at 0700 (or must already be private). A socket file left by a
/// daemon that died is ours to replace; anything else at that path (a regular file, a link, another user's socket)
/// is refused. Two daemons on one data folder are stopped earlier, by the store's lock.
pub fn bind(path: &Path) -> Result<UnixListener, String> {
    let dir = path.parent().ok_or_else(|| format!("{}: no folder", path.display()))?;
    ensure_private_dir(dir)?;
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_socket() && meta.uid() == my_uid() => {
            std::fs::remove_file(path).map_err(|e| format!("{}: {e}", path.display()))?;
        }
        Ok(_) => return Err(format!("{} exists and is not this user's socket; remove it", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("{}: {e}", path.display())),
    }
    let listener = UnixListener::bind(path).map_err(|e| format!("cannot listen on {}: {e}", path.display()))?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(listener)
}

/// Whether a daemon of ours answers on the socket at `path`: it accepts a connection and agrees to the WebSocket
/// upgrade within a second. A socket file left by a daemon that died, or nothing there, does not answer. The folder is
/// this user's alone (0700), so whatever answers is this user's agentloft.
pub fn answers(path: &Path) -> bool {
    use std::io::{Read, Write};
    let limit = Some(std::time::Duration::from_secs(1));
    let Ok(mut stream) = std::os::unix::net::UnixStream::connect(path) else { return false };
    if stream.set_read_timeout(limit).is_err() || stream.set_write_timeout(limit).is_err() {
        return false;
    }
    let upgrade = "GET /ws HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\
                   Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n";
    if stream.write_all(upgrade.as_bytes()).is_err() {
        return false;
    }
    let mut head = [0u8; 12];
    stream.read_exact(&mut head).is_ok() && head.starts_with(b"HTTP/1.1 101")
}

fn my_uid() -> u32 {
    // SAFETY: geteuid has no preconditions and cannot fail.
    unsafe { libc::geteuid() }
}

/// Whether a connection's peer may talk to us: only a process of this same user. An unknown peer is refused.
pub fn peer_allowed(peer_uid: Option<u32>) -> bool {
    peer_uid == Some(my_uid())
}

/// The peer uid of a connected stream, or `None` when the system cannot tell (which refuses).
pub fn peer_uid(stream: &tokio::net::UnixStream) -> Option<u32> {
    stream.peer_cred().ok().map(|c| c.uid())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::testdir::TestDir;

    #[test]
    fn another_uid_is_refused() {
        assert!(peer_allowed(Some(my_uid())));
        assert!(!peer_allowed(Some(my_uid().wrapping_add(1))));
        assert!(!peer_allowed(None), "an unknown peer");
    }

    #[tokio::test]
    async fn a_connecting_process_of_this_user_is_seen_as_this_user() {
        let dir = TestDir::new();
        let path = dir.path().join("run").join("aloft.sock");
        let listener = bind(&path).unwrap();
        listener.set_nonblocking(true).unwrap();
        let listener = tokio::net::UnixListener::from_std(listener).unwrap();
        let _client = tokio::net::UnixStream::connect(&path).await.unwrap();
        let (server, _) = listener.accept().await.unwrap();
        assert!(peer_allowed(peer_uid(&server)));
    }

    #[test]
    fn the_socket_and_its_folder_are_private() {
        let dir = TestDir::new();
        let path = dir.path().join("run").join("aloft.sock");
        let _l = bind(&path).unwrap();
        let mode = |p: &Path| std::fs::symlink_metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(path.parent().unwrap()), 0o700);
        assert_eq!(mode(&path), 0o600);
    }

    #[test]
    fn a_stale_socket_is_replaced_and_anything_else_refused() {
        let dir = TestDir::new();
        let path = dir.path().join("run").join("aloft.sock");
        drop(bind(&path).unwrap());
        assert!(path.exists(), "a dead daemon's socket stays behind");
        let _again = bind(&path).unwrap();

        let dir = TestDir::new();
        let path = dir.path().join("run").join("aloft.sock");
        ensure_private_dir(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "not a socket").unwrap();
        assert!(bind(&path).unwrap_err().contains("not this user's socket"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "not a socket");
    }

    #[test]
    fn a_loose_run_folder_is_refused() {
        let dir = TestDir::new();
        let run = dir.path().join("run");
        std::fs::create_dir(&run).unwrap();
        std::fs::set_permissions(&run, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(bind(&run.join("aloft.sock")).unwrap_err().contains("mode 0755"));
    }

    /// The credentials of a daemon with a token file, one paired device, one guest and one terminal's agent.
    struct Fixture {
        credentials: crate::auth::Credentials,
        local: crate::auth::Secret,
        device: crate::auth::Secret,
        agent: String,
        tickets: std::sync::Arc<crate::auth::tickets::Tickets>,
        clock: std::sync::Arc<crate::ports::fake::FixedClock>,
    }

    fn fixture() -> Fixture {
        use crate::ports::{AccessStore, AgentTokens as _};
        use std::sync::Arc;
        let model = Arc::new(crate::ports::fake::MemModel::new(crate::ports::Time(0)));
        let device = crate::auth::Secret::mint().unwrap();
        model.add_device("Safari", device.hash(), false).unwrap();
        let agents = Arc::new(crate::auth::AgentTokens::default());
        let agent = agents.mint(agentloft_protocol::TerminalId(3), 1).unwrap();
        let local = crate::auth::Secret::mint().unwrap();
        let tickets = Arc::new(crate::auth::tickets::Tickets::default());
        let clock = Arc::new(crate::ports::fake::FixedClock(std::sync::Mutex::new(crate::ports::Time(1_000))));
        let credentials =
            crate::auth::Credentials::new(local.hash(), model, agents, tickets.clone()).with_clock(clock.clone());
        Fixture { credentials, local, device, agent, tickets, clock }
    }

    impl Fixture {
        fn who(&self, token: &str, transport: crate::auth::Transport) -> Option<Identity> {
            self.credentials.authenticate(token, transport).map(|s| s.who)
        }
    }

    use crate::access::Identity;
    use crate::auth::Transport::{Socket, Tcp};

    #[test]
    fn an_empty_token_on_tcp_is_refused() {
        let f = fixture();
        assert_eq!(f.who("", Tcp), None);
        assert_eq!(f.who("", Socket), Some(Identity::LocalShell));
    }

    #[test]
    fn a_token_file_token_on_the_socket_is_refused() {
        let f = fixture();
        assert_eq!(f.who(f.local.text(), Socket), None);
        assert_eq!(f.who(f.device.text(), Socket), None, "nor a paired device's");
        let local = Some(Identity::Owner { device: agentloft_protocol::DeviceId::local() });
        assert_eq!(f.who(f.local.text(), Tcp), local, "it is this Mac on TCP");
    }

    #[test]
    fn an_agent_token_on_tcp_is_refused() {
        let f = fixture();
        assert_eq!(f.who(&f.agent, Tcp), None);
        let agent = Some(Identity::Agent { terminal: agentloft_protocol::TerminalId(3) });
        assert_eq!(f.who(&f.agent, Socket), agent);
        assert_eq!(f.who("unknown", Socket), None, "never falls back to the local shell");
    }

    #[test]
    fn a_forgotten_agent_token_names_no_one() {
        use crate::ports::AgentTokens as _;
        let f = fixture();
        f.credentials.agents.forget(agentloft_protocol::TerminalId(3), 1);
        assert_eq!(f.who(&f.agent, Socket), None);
    }

    #[test]
    fn forgetting_an_earlier_run_keeps_the_next_runs_token() {
        use crate::ports::AgentTokens as _;
        let f = fixture();
        let next = f.credentials.agents.mint(agentloft_protocol::TerminalId(3), 2).unwrap();
        assert_eq!(f.who(&f.agent, Socket), None, "the earlier run's stops working");
        // The earlier run's exit, handled after the Run again minted.
        f.credentials.agents.forget(agentloft_protocol::TerminalId(3), 1);
        let agent = Some(Identity::Agent { terminal: agentloft_protocol::TerminalId(3) });
        assert_eq!(f.who(&next, Socket), agent);
    }

    /// A window's ticket signs in once, over TCP, as this Mac, and says so; on the socket it names no one, and it is
    /// not used up there. A late one names no one.
    #[test]
    fn a_ticket_signs_in_once_over_tcp_only() {
        use crate::auth::{SignInBy, SignedIn};
        let f = fixture();
        let local = Identity::Owner { device: agentloft_protocol::DeviceId::local() };
        let (ticket, _) = f.tickets.mint(1_000).unwrap();
        assert_eq!(f.who(ticket.text(), Socket), None, "a ticket on the socket");
        let signed = f.credentials.authenticate(ticket.text(), Tcp);
        assert_eq!(signed, Some(SignedIn { who: local.clone(), by: SignInBy::Ticket }));
        assert_eq!(f.who(ticket.text(), Tcp), None, "used up");
        let by_file = f.credentials.authenticate(f.local.text(), Tcp);
        assert_eq!(by_file, Some(SignedIn { who: local, by: SignInBy::Credential }), "the token file is no ticket");
        let (late, _) = f.tickets.mint(1_000).unwrap();
        *f.clock.0.lock().unwrap() = crate::ports::Time(1_000 + crate::auth::tickets::LIFETIME_MS + 1);
        assert_eq!(f.who(late.text(), Tcp), None, "late");
    }

    /// A socket file with nothing behind it (a daemon that died) and a listener that does not speak WebSocket do not
    /// answer: only a daemon of ours makes a second start say "already running".
    #[test]
    fn a_dead_or_foreign_socket_does_not_answer() {
        let dir = TestDir::new();
        let path = dir.path().join("run/aloft.sock");
        assert!(!answers(&path), "nothing there");
        drop(bind(&path).unwrap());
        assert!(!answers(&path), "a socket file left behind");
        let foreign = bind(&path).unwrap();
        let talker = std::thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut s, _) = foreign.accept().unwrap();
            let mut buf = [0u8; 64];
            let _ = s.read(&mut buf);
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\n\r\n");
        });
        assert!(!answers(&path), "something else listening");
        talker.join().unwrap();
    }
}
