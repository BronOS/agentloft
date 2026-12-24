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

/// The process that connected (`SO_PEERCRED` on Linux, `LOCAL_PEERPID` on macOS), or `None` when the system cannot
/// tell: a token-less `hello` from it then names no one.
pub fn peer(stream: &tokio::net::UnixStream) -> Option<super::peer::Peer> {
    let pid = stream.peer_cred().ok()?.pid()?;
    (pid > 0).then_some(super::peer::Peer { pid })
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
        assert_eq!(peer(&server), Some(crate::auth::peer::Peer { pid: std::process::id() as i32 }), "its pid");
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
        procs: std::sync::Arc<Processes>,
    }

    fn fixture() -> Fixture {
        use crate::ports::{AccessStore, AgentTokens as _};
        use std::sync::Arc;
        let model = Arc::new(crate::ports::fake::MemModel::new(crate::ports::Time(0)));
        let device = crate::auth::Secret::mint().unwrap();
        model.add_device("Safari", device.hash(), false, false).unwrap();
        let agents = Arc::new(crate::auth::AgentTokens::default());
        let agent = agents.mint(agentloft_protocol::TerminalId(3), 1).unwrap();
        let local = crate::auth::Secret::mint().unwrap();
        let tickets = Arc::new(crate::auth::tickets::Tickets::default());
        let clock = Arc::new(crate::ports::fake::FixedClock(std::sync::Mutex::new(crate::ports::Time(1_000))));
        // Terminal 3's first run: its program is pid 4050, the leader of its own session.
        agents.placed(agentloft_protocol::TerminalId(3), 1, 4050, None);
        let procs = Arc::new(Processes::default());
        let credentials = crate::auth::Credentials::new(local.hash(), model, agents, tickets.clone())
            .with_clock(clock.clone())
            .with_procs(procs.clone(), DAEMON);
        Fixture { credentials, local, device, agent, tickets, clock, procs }
    }

    /// The daemon's pid in [`Processes`].
    const DAEMON: i32 = 4000;
    /// A shell in another terminal app.
    const OUTSIDE: Peer = Peer { pid: 4200 };
    /// A job of terminal 3's program, in its session.
    const INSIDE: Peer = Peer { pid: 4100 };
    /// A program a plugin's backend started: the daemon is its grandparent.
    const PLUGIN_CHILD: Peer = Peer { pid: 4300 };

    /// A small process table, reads counted and capped; `.1` changes an entry, as a process that moves does.
    #[derive(Default)]
    struct Processes(std::sync::atomic::AtomicUsize, std::sync::Mutex<std::collections::HashMap<i32, Proc>>);

    impl Procs for Processes {
        fn read(&self, pid: i32) -> Option<Proc> {
            assert!(self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst) < 1000, "too many reads");
            if let Some(moved) = self.1.lock().unwrap().get(&pid) {
                return Some(*moved);
            }
            let (ctty, sid, ppid) = match pid {
                4100 => (Some(0x1003), 4050, 4050),
                4050 => (Some(0x1003), 4050, DAEMON),
                DAEMON => (None, 3900, 1),
                4200 => (Some(0x2001), 4200, 4190),
                4190 => (None, 1, 1),
                4300 => (None, 4290, 4290),
                4290 => (None, 4290, DAEMON),
                _ => return None,
            };
            Some(Proc { ctty, sid, ppid })
        }
    }

    impl Fixture {
        /// Who a hello with `token` names, from a shell outside agentloft when it is on the socket.
        fn who(&self, token: &str, transport: crate::auth::Transport) -> Option<Identity> {
            let read = (transport == Socket).then(|| self.credentials.lineage(&OUTSIDE));
            self.credentials.authenticate(token, transport, read.as_ref()).map(|s| s.who)
        }

        /// A hello from `peer`, read as it connects.
        fn signed_at(&self, token: &str, peer: Option<&Peer>) -> Option<crate::auth::SignedIn> {
            let read = peer.map(|p| self.credentials.lineage(p));
            self.credentials.authenticate(token, Socket, read.as_ref())
        }
    }

    use crate::auth::peer::{Peer, Proc, Procs};

    use crate::access::Identity;
    use crate::auth::Transport::{self, Socket};
    use crate::auth::front_door::Place;

    #[allow(non_upper_case_globals)]
    const Tcp: Transport = Transport::Tcp(Place::Here);
    const ELSEWHERE: Transport = Transport::Tcp(Place::Elsewhere);

    #[test]
    fn an_empty_token_on_tcp_is_refused() {
        let f = fixture();
        assert_eq!(f.who("", Tcp), None);
        assert_eq!(f.who("", Socket), Some(Identity::LocalShell));
    }

    /// A token-less `aloft` inside a terminal the daemon started is that terminal's agent, for that run; one the
    /// daemon started outside any live run, one with no readable process, and a hello with no peer at all name no
    /// one. Only a process the daemon did not start is the local shell.
    #[test]
    fn a_tokenless_peer_inside_a_terminal_is_its_agent() {
        let f = fixture();
        let agent = Identity::Agent { terminal: agentloft_protocol::TerminalId(3) };
        let inside = f.signed_at("", Some(&INSIDE)).unwrap();
        assert_eq!((inside.who, inside.run), (agent, Some(1)));
        assert_eq!(f.signed_at("", Some(&OUTSIDE)).map(|s| s.who), Some(Identity::LocalShell));
        assert_eq!(f.signed_at("", Some(&PLUGIN_CHILD)), None, "a program the daemon started");
        assert_eq!(f.signed_at("", Some(&Peer { pid: 4999 })), None, "a process that cannot be read");
        assert_eq!(f.signed_at("", None), None, "no peer");
    }

    /// A peer is judged by what it was when it connected: a job of terminal 3 that leaves its session and is adopted
    /// by the system before its hello (a double fork) is still that terminal's agent. Read at the hello instead, it
    /// would be outside, the local shell.
    #[test]
    fn a_peer_is_read_when_it_connects() {
        let f = fixture();
        let at_accept = f.credentials.lineage(&INSIDE);
        f.procs.1.lock().unwrap().insert(INSIDE.pid, Proc { ctty: None, sid: INSIDE.pid, ppid: 1 });
        let signed = f.credentials.authenticate("", Socket, Some(&at_accept)).unwrap();
        assert_eq!(signed.who, Identity::Agent { terminal: agentloft_protocol::TerminalId(3) });
        let at_hello = f.credentials.lineage(&INSIDE);
        assert_eq!(f.credentials.authenticate("", Socket, Some(&at_hello)).map(|s| s.who), Some(Identity::LocalShell));
    }

    /// A run's end forgets where it was: a process left from it is then something the daemon started, nobody.
    #[test]
    fn a_placed_run_ends_with_it() {
        use crate::ports::AgentTokens as _;
        let f = fixture();
        f.credentials.agents.forget(agentloft_protocol::TerminalId(3), 1);
        assert_eq!(f.signed_at("", Some(&INSIDE)), None);
        // A run placed after its token is gone (it ended while starting) is not recorded.
        f.credentials.agents.placed(agentloft_protocol::TerminalId(3), 1, 4050, None);
        assert_eq!(f.signed_at("", Some(&INSIDE)), None);
        // The next run, placed, is found.
        f.credentials.agents.mint(agentloft_protocol::TerminalId(3), 2).unwrap();
        f.credentials.agents.placed(agentloft_protocol::TerminalId(3), 2, 4050, None);
        assert_eq!(f.signed_at("", Some(&INSIDE)).and_then(|s| s.run), Some(2));
    }

    /// On a real pty: a program started on it (a session leader with the pty as its terminal) is placed by its
    /// terminal, and a process with neither is outside. The system's own process table, Linux's or macOS's.
    #[test]
    fn a_program_on_a_real_pty_is_placed() {
        use crate::auth::peer::{Place, Placed, SystemProcs, place};
        use portable_pty::{CommandBuilder, PtySize, native_pty_system};
        let pair =
            native_pty_system().openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }).unwrap();
        let tty = pair.master.tty_name().expect("the pty's name");
        let mut cmd = CommandBuilder::new("sleep");
        cmd.arg("30");
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        let pid = child.process_id().unwrap() as i32;
        use std::os::unix::fs::MetadataExt;
        let device = std::fs::metadata(&tty).unwrap().rdev();
        let agent = Identity::Agent { terminal: agentloft_protocol::TerminalId(9) };
        // Placed by its terminal alone: the run's session is a pid nothing has.
        let by_tty = [Placed { who: agent.clone(), run: 1, session: -7, tty: Some(device) }];
        let daemon = std::process::id() as i32;
        let found = place(&Peer { pid }, &by_tty, daemon, &SystemProcs);
        // And by its session alone.
        let by_session = [Placed { who: agent.clone(), run: 1, session: pid, tty: None }];
        let by_sid = place(&Peer { pid }, &by_session, daemon, &SystemProcs);
        // This test's process is none of these; the test runner started it, not the daemon (whose pid here is a
        // pid nothing has).
        let me = place(&Peer { pid: daemon }, &by_tty, -7, &SystemProcs);
        child.kill().unwrap();
        child.wait().unwrap();
        assert_eq!(found, Place::Run(agent.clone(), 1));
        assert_eq!(by_sid, Place::Run(agent, 1));
        assert_eq!(me, Place::Outside);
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
        assert_eq!(f.who(ticket.text(), ELSEWHERE), None, "a ticket is for this computer, and is not used up");
        assert_eq!(f.who(f.local.text(), ELSEWHERE), None, "and so is the token file");
        let signed = f.credentials.authenticate(ticket.text(), Tcp, None);
        assert_eq!(signed, Some(SignedIn { who: local.clone(), by: SignInBy::Ticket, run: None }));
        assert_eq!(f.who(ticket.text(), Tcp), None, "used up");
        let by_file = f.credentials.authenticate(f.local.text(), Tcp, None);
        let credential = SignedIn { who: local, by: SignInBy::Credential, run: None };
        assert_eq!(by_file, Some(credential), "the token file is no ticket");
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
