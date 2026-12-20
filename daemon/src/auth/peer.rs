//! Which terminal a token-less `aloft` on the local socket runs in. A process inside a terminal the daemon started is
//! that terminal's agent even when it dropped its `AGENTLOFT_TOKEN` (a tool runner that scrubs names holding `TOKEN`,
//! or `env -u`): only a process the daemon did not start is the person at a shell prompt. The daemon reads the
//! connecting process (its pid from the socket: `SO_PEERCRED` on Linux, `LOCAL_PEERPID` on macOS) and looks at its
//! controlling terminal, its session and its ancestors.
//!
//! This is containment, not a sandbox: a process that starts a session of its own and is then adopted by the system
//! (a double fork) leaves its terminal behind. Anything that cannot be read refuses; nothing here falls back to the
//! local shell.

use crate::access::Identity;

/// The process on the other end of a socket connection, as the system told it at accept.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Peer {
    pub pid: i32,
}

/// What the system says about one process: its controlling terminal's device (`None`: it has none), its session's
/// id and its parent's pid.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Proc {
    pub ctty: Option<u64>,
    pub sid: i32,
    pub ppid: i32,
}

/// Reads a process. `None` when it cannot (gone, or not this system's to tell), which refuses.
pub trait Procs: Send + Sync {
    fn read(&self, pid: i32) -> Option<Proc>;
}

/// The system's processes: `/proc` on Linux, `proc_pidinfo` and `getsid` on macOS.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemProcs;

impl Procs for SystemProcs {
    #[cfg(target_os = "linux")]
    fn read(&self, pid: i32) -> Option<Proc> {
        super::peer_linux::read(pid)
    }

    #[cfg(target_os = "macos")]
    fn read(&self, pid: i32) -> Option<Proc> {
        super::peer_macos::read(pid)
    }

    /// Elsewhere nothing can be read, so a token-less peer is nobody.
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    fn read(&self, _pid: i32) -> Option<Proc> {
        None
    }
}

/// A live run of a terminal: who holds it, which run, its program's pid (the leader of its session: every program
/// in a terminal starts a session of its own) and its pty's device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Placed {
    pub who: Identity,
    pub run: u32,
    pub session: i32,
    pub tty: Option<u64>,
}

/// Where a token-less peer runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Place {
    /// Not in anything the daemon started: the person at a shell prompt.
    Outside,
    /// Inside this run of a terminal: that terminal's agent.
    Run(Identity, u32),
    /// Started by the daemon but in no live run (a plugin's program, a run not yet placed or already ended), or a
    /// process that could not be read: nobody.
    Nobody,
}

/// How many ancestors are looked at before giving up (which refuses).
pub const MAX_ANCESTRY: usize = 64;

/// What a token-less peer's process looked like when it connected: read once, at accept, while the process that
/// connected is surely there, and placed against the runs live at its hello. Read later, a process that left in
/// between (or whose pid was reused) would be judged by another's ancestry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Lineage {
    pid: i32,
    /// Its own entry; `None`: no run is looked for, and the peer is [`Lineage::end`].
    me: Option<Proc>,
    /// Its ancestors' pids, its parent first, as far as the walk went.
    ancestors: Vec<i32>,
    /// Where the walk ended, when no run claims the peer.
    end: Place,
}

/// Reads `pid` and its ancestors: up to the system's first process (outside), the daemon (`daemon`, its own pid), one
/// that cannot be read, or [`MAX_ANCESTRY`] of them (nobody). The daemon's own process (its own code, as in a test that
/// runs the daemon in process and connects to it) is outside, since nothing the daemon starts runs in it.
pub fn lineage(pid: i32, daemon: i32, procs: &dyn Procs) -> Lineage {
    let ended = |end| Lineage { pid, me: None, ancestors: Vec::new(), end };
    if pid <= 0 {
        return ended(Place::Nobody);
    }
    if pid == daemon {
        return ended(Place::Outside);
    }
    let Some(me) = procs.read(pid) else { return ended(Place::Nobody) };
    let mut ancestors = Vec::new();
    let mut at = me.ppid;
    let end = loop {
        if ancestors.len() == MAX_ANCESTRY {
            break Place::Nobody;
        }
        if at <= 1 {
            break Place::Outside;
        }
        ancestors.push(at);
        if at == daemon {
            break Place::Nobody;
        }
        let Some(up) = procs.read(at) else { break Place::Nobody };
        at = up.ppid;
    };
    Lineage { pid, me: Some(me), ancestors, end }
}

/// Where a peer read as `lineage` runs, first match wins: its controlling terminal is a live run's pty; its session is
/// a live run's; an ancestor is a live run's program; else where its walk ended (see [`lineage`]).
pub fn placed(lineage: &Lineage, runs: &[Placed]) -> Place {
    let Some(me) = lineage.me else { return lineage.end.clone() };
    let found = |hit: &dyn Fn(&Placed) -> bool| runs.iter().find(|r| hit(r)).map(|r| Place::Run(r.who.clone(), r.run));
    if let Some(ctty) = me.ctty
        && let Some(place) = found(&|r| r.tty == Some(ctty))
    {
        return place;
    }
    if let Some(place) = found(&|r| r.session == me.sid || r.session == lineage.pid) {
        return place;
    }
    for &pid in &lineage.ancestors {
        if let Some(place) = found(&|r| r.session == pid) {
            return place;
        }
    }
    lineage.end.clone()
}

/// Where `peer` runs, read now: [`placed`] of its [`lineage`].
pub fn place(peer: &Peer, runs: &[Placed], daemon: i32, procs: &dyn Procs) -> Place {
    placed(&lineage(peer.pid, daemon, procs), runs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use agentloft_protocol::TerminalId;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const DAEMON: i32 = 500;

    /// A process table: pid → what the system says. A pid not in it cannot be read. Reads are counted and capped,
    /// so a walk that loops fails the test instead of hanging it.
    struct Table(HashMap<i32, Proc>, AtomicUsize);

    impl Procs for Table {
        fn read(&self, pid: i32) -> Option<Proc> {
            assert!(self.1.fetch_add(1, Ordering::SeqCst) < 1000, "too many reads");
            self.0.get(&pid).copied()
        }
    }

    fn table(rows: &[(i32, Option<u64>, i32, i32)]) -> Table {
        let rows = rows.iter().map(|&(pid, ctty, sid, ppid)| (pid, Proc { ctty, sid, ppid })).collect();
        Table(rows, AtomicUsize::new(0))
    }

    fn agent(terminal: u32) -> Identity {
        Identity::Agent { terminal: TerminalId(terminal) }
    }

    /// Terminal 3's run 2: program 700, pty device 0x1003.
    fn runs() -> Vec<Placed> {
        vec![Placed { who: agent(3), run: 2, session: 700, tty: Some(0x1003) }]
    }

    fn at(pid: i32, t: &Table) -> Place {
        place(&Peer { pid }, &runs(), DAEMON, t)
    }

    #[test]
    fn a_process_on_a_run_s_pty_is_its_agent() {
        // A job of the terminal's shell: its own process group, same session and pty.
        let t = table(&[(710, Some(0x1003), 700, 700), (700, Some(0x1003), 700, DAEMON)]);
        assert_eq!(at(710, &t), Place::Run(agent(3), 2));
    }

    #[test]
    fn a_process_that_left_the_pty_but_not_the_session_is_its_agent() {
        // Its terminal gave up (TIOCNOTTY), its session did not.
        let t = table(&[(720, None, 700, 700)]);
        assert_eq!(at(720, &t), Place::Run(agent(3), 2));
    }

    #[test]
    fn a_process_that_started_a_session_of_its_own_is_found_by_its_ancestry() {
        // setsid, no terminal: its grandparent is the run's program.
        let t = table(&[(730, None, 730, 725), (725, None, 700, 700), (700, Some(0x1003), 700, DAEMON)]);
        assert_eq!(at(730, &t), Place::Run(agent(3), 2));
    }

    #[test]
    fn the_run_s_program_itself_is_its_agent() {
        let t = table(&[(700, Some(0x1003), 700, DAEMON)]);
        assert_eq!(at(700, &t), Place::Run(agent(3), 2));
    }

    #[test]
    fn a_shell_the_daemon_did_not_start_is_outside() {
        // Another terminal app's shell: another pty, another session, its ancestry ends at the first process.
        let t = table(&[(900, Some(0x2001), 880, 880), (880, Some(0x2001), 880, 870), (870, None, 1, 1)]);
        assert_eq!(at(900, &t), Place::Outside);
    }

    #[test]
    fn a_process_the_daemon_started_outside_a_live_run_is_nobody() {
        // A plugin's program, or a run whose pty is not placed yet: the daemon is an ancestor.
        let t = table(&[(610, None, 600, 600), (600, None, 600, DAEMON), (DAEMON, None, 400, 1)]);
        assert_eq!(at(610, &t), Place::Nobody);
        let unplaced = table(&[(810, Some(0x1009), 800, 800), (800, Some(0x1009), 800, DAEMON)]);
        assert_eq!(at(810, &unplaced), Place::Nobody);
    }

    #[test]
    fn an_unreadable_peer_is_nobody() {
        assert_eq!(at(999, &table(&[])), Place::Nobody, "the peer itself");
        let t = table(&[(910, None, 910, 905)]);
        assert_eq!(at(910, &t), Place::Nobody, "an ancestor");
        assert_eq!(at(0, &table(&[])), Place::Nobody, "no pid");
    }

    #[test]
    fn the_daemon_s_own_process_is_outside() {
        // Only the daemon's own code runs in its process; what it starts is a child, found by its ancestry.
        assert_eq!(at(DAEMON, &table(&[(DAEMON, None, 400, 1)])), Place::Outside);
        assert_eq!(at(DAEMON, &table(&[])), Place::Outside, "not read: there is nothing to find");
    }

    #[test]
    fn an_ancestry_longer_than_the_cap_is_nobody() {
        // A chain of 100 processes, each the parent of the next, ending at the first process.
        let rows: Vec<_> = (0..100).map(|i| (1000 + i, None, 1000 + i, if i == 99 { 1 } else { 1001 + i })).collect();
        let t = table(&rows);
        assert_eq!(at(1000, &t), Place::Nobody);
        // A loop (which no system makes) ends at the cap too.
        let looped = table(&[(1200, None, 1200, 1201), (1201, None, 1201, 1200)]);
        assert_eq!(at(1200, &looped), Place::Nobody);
    }

    #[test]
    fn a_pty_number_another_app_reuses_does_not_name_an_ended_run() {
        // Only live runs are placed: with none, a process on the device a run once had is judged by its ancestry.
        let t = table(&[(950, Some(0x1003), 940, 940), (940, Some(0x1003), 940, 1)]);
        assert_eq!(place(&Peer { pid: 950 }, &[], DAEMON, &t), Place::Outside);
    }
}
