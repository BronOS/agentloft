//! Credentials and the front door (foundations §2, "Principals"; ADR 0012). Every credential the daemon mints is 32
//! random bytes from the operating system, written as base64url; the daemon keeps only the SHA-256 of what a client
//! presents, and looks a caller up by that hash. No type here prints a secret: [`Secret`]'s `Debug` is redacted, so
//! a `{:?}` in a log line cannot leak one.

pub mod approvals;
pub mod end;
pub mod front_door;
pub mod pairing;
pub mod peer;
// Parsed on every system (its tests run everywhere); read only on Linux.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub mod peer_linux;
#[cfg(target_os = "macos")]
mod peer_macos;
pub mod socket;
pub mod tickets;
pub mod token_file;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, RwLock};

use agentloft_protocol::{DeviceId, TerminalId};
use rand::TryRngCore;
use sha2::{Digest, Sha256};

use agentloft_protocol::Approve;

use front_door::{Doors, Origin, Place};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

use crate::access::Identity;
use crate::outbox::Outbox;
use crate::ports::{AccessStore, Clock, SystemClock};

/// How many random bytes a credential carries.
pub const SECRET_BYTES: usize = 32;

/// A freshly minted credential: the text handed out once (a link's fragment, a token file, a redeem answer) and the
/// hash the daemon keeps. The text never goes to a log, the store or an event.
pub struct Secret {
    text: String,
    hash: [u8; 32],
}

impl Secret {
    /// 32 bytes from the operating system's generator. A generator that fails mints nothing: the caller refuses.
    pub fn mint() -> Result<Secret, MintError> {
        let mut bytes = [0u8; SECRET_BYTES];
        rand::rngs::OsRng.try_fill_bytes(&mut bytes).map_err(|_| MintError)?;
        let text = base64url(&bytes);
        let hash = hash(&text);
        Ok(Secret { text, hash })
    }

    /// The text to hand out, once.
    pub fn text(&self) -> &str {
        &self.text
    }

    /// The SHA-256 of the text, which is all the daemon keeps.
    pub fn hash(&self) -> [u8; 32] {
        self.hash
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Secret(<redacted>)")
    }
}

/// The operating system's generator failed; nothing was minted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MintError;

impl std::fmt::Display for MintError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the system's random generator failed")
    }
}

/// The hash a presented credential is looked up by. The text is hashed as given, never decoded, so a malformed
/// credential simply matches nothing.
pub fn hash(presented: &str) -> [u8; 32] {
    Sha256::digest(presented.as_bytes()).into()
}

/// Base64url without padding (RFC 4648 §5): safe in a URL fragment, a JSON string and a file.
fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().enumerate().fold(0u32, |n, (i, b)| n | (u32::from(*b) << (16 - 8 * i)));
        for i in 0..=chunk.len() {
            out.push(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

/// What the link-making handlers share with the front door and the connections: the waiting pairing secrets, window
/// tickets and approvals, the port the daemon actually bound (links and the Host allowlist use it, never a configured
/// number), and the signal a requested stop fires.
#[derive(Default)]
pub struct Links {
    pub pairings: pairing::Pairings,
    pub tickets: Arc<tickets::Tickets>,
    pub approvals: approvals::Approvals<Approve>,
    /// Fired once `daemon.stop` has answered: the daemon then ends as on SIGTERM.
    pub stop: Arc<tokio::sync::Notify>,
    doors: RwLock<Option<Doors>>,
    /// What links for others start with.
    start: RwLock<Option<Origin>>,
    /// The tests of the public URL waiting to arrive.
    pub marks: crate::network::test::Marks,
    /// The network settings' keeper, once the daemon listens.
    pub listener: std::sync::OnceLock<Arc<crate::network::listener::Listener>>,
}

impl Links {
    /// Links for a daemon listening on `port`.
    pub fn on(port: u16) -> Links {
        let links = Links::default();
        links.bound(port);
        links
    }

    /// Records the port the daemon listens on now.
    pub fn bound(&self, port: u16) {
        let mut doors = self.doors.write().expect("doors lock");
        let public = doors.take().and_then(|d| d.public);
        *doors = Some(Doors { port, public });
    }

    /// Sets the public URL's origin. Nothing before the daemon listens.
    pub fn set_public(&self, public: Option<Origin>) {
        if let Some(doors) = self.doors.write().expect("doors lock").as_mut() {
            doors.public = public;
        }
    }

    pub fn set_start(&self, start: Origin) {
        *self.start.write().expect("start lock") = Some(start);
    }

    /// What a link for somebody else starts with, or `None` before the daemon listens.
    pub fn start(&self) -> Option<String> {
        self.start.read().expect("start lock").as_ref().map(Origin::to_string).or_else(|| self.origin())
    }

    /// The bound port, or `None` before the daemon listens.
    pub fn port(&self) -> Option<u16> {
        self.doors().map(|d| d.port)
    }

    /// What the front door's checks go by, or `None` before the daemon listens.
    pub fn doors(&self) -> Option<Doors> {
        self.doors.read().expect("doors lock").clone()
    }

    /// `http://localhost:<port>`, or `None` before the daemon listens.
    pub fn origin(&self) -> Option<String> {
        self.port().map(front_door::canonical_origin)
    }
}

/// Which listener a `hello` arrived on: the TCP front door (browsers, Tauri, tests) or the local socket (`aloft`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transport {
    Tcp(front_door::Place),
    Socket,
}

/// The agent tokens of the terminals the daemon started (`AGENTLOFT_TOKEN` in each child's environment), and the
/// connections each signed in. Memory only: minted at every spawn, forgotten at exit, close and "Run again", gone at
/// restart. A run's end closes its connections (4403): missing or ended is nobody.
///
/// Its lock is a leaf: under it only an outbox's `is_closed` (the queue lock) is called; connections are closed after
/// it is released.
#[derive(Default)]
pub struct AgentTokens(Mutex<Runs>);

#[derive(Default)]
struct Runs {
    /// Each token's holder (an agent's tab, or a plugin's program) and run.
    by_hash: HashMap<[u8; 32], (Identity, u32)>,
    /// The connections a live run's token signed in, or a token-less process inside that run (the peer rule).
    signed_in: HashMap<(Identity, u32), Vec<Outbox>>,
    /// Where a live run's program is: its pid (its session's id) and its pty's device. A token-less `aloft` inside
    /// one of these is that terminal's agent.
    placed: HashMap<(Identity, u32), (i32, Option<u64>)>,
}

/// What ties a connection to the run it acts for: the run token it signed in with, or, for a token-less process
/// the daemon found inside a terminal, that run itself. Its connection closes when the run ends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunKey {
    Token(String),
    Run(Identity, u32),
}

impl AgentTokens {
    /// Who a token names: an agent of a tab, or a program a plugin started.
    pub fn who(&self, hash: &[u8; 32]) -> Option<Identity> {
        self.lock().by_hash.get(hash).map(|(who, _)| who.clone())
    }

    pub fn terminal(&self, hash: &[u8; 32]) -> Option<TerminalId> {
        match self.who(hash)? {
            Identity::Agent { terminal } => Some(terminal),
            _ => None,
        }
    }

    /// A fresh token for run `run` of `who` (an agent's tab, or a plugin's program); an earlier run's stops working
    /// and its connections close. Only those two hold a run's token; anyone else is an error.
    pub fn mint_for(&self, who: Identity, run: u32) -> Result<String, String> {
        if !matches!(who, Identity::Agent { .. } | Identity::PluginChild { .. }) {
            return Err("only a terminal's agent or a plugin's program gets a run token".into());
        }
        let Ok(secret) = Secret::mint() else {
            eprintln!("run token for {}: the system's random generator failed", crate::audit::name(&who));
            return Err("no agent token: the system's random generator failed".into());
        };
        let ended = {
            let mut runs = self.lock();
            runs.by_hash.retain(|_, (w, _)| *w != who);
            runs.placed.retain(|(w, _), _| *w != who);
            runs.by_hash.insert(secret.hash(), (who.clone(), run));
            let earlier: Vec<_> = runs.signed_in.keys().filter(|(w, _)| *w == who).cloned().collect();
            earlier.iter().filter_map(|k| runs.signed_in.remove(k)).flatten().collect()
        };
        end_runs(ended);
        Ok(secret.text().to_string())
    }

    /// Forgets that run's token only, and closes the connections it signed in.
    pub fn forget_for(&self, who: &Identity, run: u32) {
        let ended = {
            let mut runs = self.lock();
            runs.by_hash.retain(|_, (w, r)| !(w == who && *r == run));
            runs.placed.remove(&(who.clone(), run));
            runs.signed_in.remove(&(who.clone(), run)).unwrap_or_default()
        };
        end_runs(ended);
    }

    /// Records a connection that signed in with `token`, to be closed when its run ends. `false` when the token is
    /// gone already (the run ended after its `hello` was checked): the caller closes the connection.
    pub fn join(&self, token: &str, outbox: &Outbox) -> bool {
        let mut runs = self.lock();
        let Some(run) = runs.by_hash.get(&hash(token)).cloned() else { return false };
        let joined = runs.signed_in.entry(run).or_default();
        joined.retain(|o| !o.is_closed());
        joined.push(outbox.clone());
        true
    }

    /// Where a token-less peer read as `lineage` runs, against the live runs placed now (see [`peer::placed`]).
    pub fn place(&self, lineage: &peer::Lineage) -> peer::Place {
        let live: Vec<peer::Placed> = self
            .lock()
            .placed
            .iter()
            .map(|((who, run), (session, tty))| peer::Placed {
                who: who.clone(),
                run: *run,
                session: *session,
                tty: *tty,
            })
            .collect();
        peer::placed(lineage, &live)
    }

    /// Records a connection with the run it acts for (see [`RunKey`]), to be closed when that run ends. `false` when
    /// the run ended already: the caller closes the connection.
    pub fn join_key(&self, key: &RunKey, outbox: &Outbox) -> bool {
        match key {
            RunKey::Token(token) => self.join(token, outbox),
            RunKey::Run(who, run) => {
                let mut runs = self.lock();
                if !runs.by_hash.values().any(|(w, r)| w == who && r == run) {
                    return false;
                }
                let joined = runs.signed_in.entry((who.clone(), *run)).or_default();
                joined.retain(|o| !o.is_closed());
                joined.push(outbox.clone());
                true
            }
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Runs> {
        self.0.lock().expect("agent tokens lock")
    }
}

/// Closes the connections of a run that ended.
fn end_runs(outboxes: Vec<Outbox>) {
    for outbox in outboxes {
        outbox.close(CloseCode::from(agentloft_protocol::close::ACCESS_REMOVED), "its run ended");
    }
}

impl crate::ports::AgentTokens for AgentTokens {
    /// A fresh token for run `run` of `terminal`; an earlier run's stops working. A generator failure is an error,
    /// so the terminal is not started.
    fn mint(&self, terminal: TerminalId, run: u32) -> Result<String, String> {
        self.mint_for(Identity::Agent { terminal }, run)
    }

    fn forget(&self, terminal: TerminalId, run: u32) {
        self.forget_for(&Identity::Agent { terminal }, run);
    }

    /// Records where run `run` of a terminal's program is: its pid (the leader of its own session) and its pty
    /// (`tty`, read for its device). Called once the program has started; a run whose token is gone (it ended
    /// meanwhile) is not recorded.
    fn placed(&self, terminal: TerminalId, run: u32, session_pid: u32, tty: Option<std::path::PathBuf>) {
        use std::os::unix::fs::MetadataExt;
        let Ok(session) = i32::try_from(session_pid) else { return };
        let device = tty.and_then(|t| std::fs::metadata(t).ok()).map(|m| m.rdev());
        let who = Identity::Agent { terminal };
        let mut runs = self.lock();
        if runs.by_hash.values().any(|(w, r)| *w == who && *r == run) {
            runs.placed.insert((who, run), (session, device));
        }
    }
}

/// How a connection signed in: with a lasting credential, or with a desktop window's one-time ticket.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignInBy {
    Credential,
    Ticket,
}

/// Who a `hello` signed in as, and how. `run` is set for a token-less process found inside a terminal: the run it
/// acts for (a token names its own run).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedIn {
    pub who: Identity,
    pub by: SignInBy,
    pub run: Option<u32>,
}

/// Who a `hello`'s credential names, by listener. Fail closed: anything not matched below is nobody.
///
/// - **TCP:** the token file's token is the trusted device `local`; a paired browser's credential is its device; a
///   redeemed invite's credential is its guest; last, a desktop window's ticket is the trusted device `local`, once.
///   An empty token or an agent's token names no one here. The token file and tickets are for this computer: from
///   elsewhere they name no one, and a ticket is not used up.
/// - **Socket:** a terminal's token is that terminal's agent. No token is decided by where the connecting process
///   runs (`peer`, read at accept; see [`peer::place`]): inside a terminal the daemon started, that terminal's agent;
///   started by the daemon outside any live run, unreadable, or no peer at all, no one; anything else, the local
///   shell. Anything else, the token file's token included, names no one, and an unknown agent token never falls
///   back to the local shell. A ticket never signs in here: it is for a window's page, over TCP.
pub struct Credentials {
    local: [u8; 32],
    access: Arc<dyn AccessStore>,
    pub agents: Arc<AgentTokens>,
    tickets: Arc<tickets::Tickets>,
    clock: Arc<dyn Clock>,
    /// How a token-less peer's process is read, and the daemon's own pid (an ancestor that is the daemon means a
    /// process it started).
    procs: Arc<dyn peer::Procs>,
    daemon_pid: i32,
    /// Fixed tokens, for tests: hash → identity, TCP only.
    seeded: HashMap<[u8; 32], Identity>,
}

impl Credentials {
    /// `local` is the hash of the token file's token, which the daemon wrote at this start.
    pub fn new(
        local: [u8; 32],
        access: Arc<dyn AccessStore>,
        agents: Arc<AgentTokens>,
        tickets: Arc<tickets::Tickets>,
    ) -> Credentials {
        Credentials {
            local,
            access,
            agents,
            tickets,
            clock: Arc::new(SystemClock),
            procs: Arc::new(peer::SystemProcs),
            daemon_pid: std::process::id() as i32,
            seeded: HashMap::new(),
        }
    }

    /// The process table a token-less peer is read from, and the pid that counts as the daemon (tests set their own).
    #[cfg(test)]
    pub fn with_procs(mut self, procs: Arc<dyn peer::Procs>, daemon_pid: i32) -> Credentials {
        self.procs = procs;
        self.daemon_pid = daemon_pid;
        self
    }

    /// For a daemon hosted in another program (`Config::hosted`): no pid is the daemon's, so the host's own
    /// token-less children walk up to its parents and are outside.
    pub fn hosted(mut self) -> Credentials {
        self.daemon_pid = -1;
        self
    }

    /// The clock a ticket's expiry is read against (tests set their own).
    pub fn with_clock(mut self, clock: Arc<dyn Clock>) -> Credentials {
        self.clock = clock;
        self
    }

    /// Adds fixed tokens, recognised on TCP only: tests name their callers with them.
    #[cfg(test)]
    pub fn with_seeded(mut self, tokens: impl IntoIterator<Item = (String, Identity)>) -> Credentials {
        self.seeded.extend(tokens.into_iter().map(|(token, who)| (hash(&token), who)));
        self
    }

    /// What a socket peer's process and its ancestors are now (see [`peer::lineage`]): read at accept.
    pub fn lineage(&self, peer: &peer::Peer) -> peer::Lineage {
        peer::lineage(peer.pid, self.daemon_pid, self.procs.as_ref())
    }

    pub fn authenticate(&self, token: &str, transport: Transport, lineage: Option<&peer::Lineage>) -> Option<SignedIn> {
        let credential = |who| Some(SignedIn { who, by: SignInBy::Credential, run: None });
        match transport {
            Transport::Tcp(place) => {
                if token.is_empty() {
                    return None;
                }
                let h = hash(token);
                if place == Place::Here && h == self.local {
                    return credential(Identity::Owner { device: DeviceId::local() });
                }
                if let Some(who) = self.seeded.get(&h) {
                    return credential(who.clone());
                }
                if let Some(device) = self.access.device_by_hash(&h) {
                    return credential(Identity::Owner { device: device.id });
                }
                if let Some(g) = self.access.guest_by_hash(&h) {
                    return credential(Identity::Guest { id: g.id });
                }
                // Last, so no other sign-in ever uses a ticket up.
                (place == Place::Here && self.tickets.redeem(token, self.clock.now().0)).then(|| SignedIn {
                    who: Identity::Owner { device: DeviceId::local() },
                    by: SignInBy::Ticket,
                    run: None,
                })
            }
            Transport::Socket => {
                if token.is_empty() {
                    return match self.agents.place(lineage?) {
                        peer::Place::Outside => credential(Identity::LocalShell),
                        peer::Place::Run(who, run) => Some(SignedIn { who, by: SignInBy::Credential, run: Some(run) }),
                        peer::Place::Nobody => None,
                    };
                }
                self.agents.who(&hash(token)).and_then(credential)
            }
        }
    }
}

/// A private temporary folder for tests, removed on drop. Tests never touch the person's real data folder.
#[cfg(test)]
pub(crate) mod testdir {
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU32, Ordering};

    pub struct TestDir(PathBuf);

    impl TestDir {
        /// A new folder at mode 0700 under the system's temp folder.
        pub fn new() -> TestDir {
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let n = NEXT.fetch_add(1, Ordering::SeqCst);
            let mut tag = [0u8; 4];
            rand::fill(&mut tag);
            let name =
                format!("al-{}-{n}-{:02x}{:02x}{:02x}{:02x}", std::process::id(), tag[0], tag[1], tag[2], tag[3]);
            // Canonical, so a test comparing paths is not fooled by macOS's /var -> /private/var link.
            let base = std::env::temp_dir().canonicalize().expect("a temp folder");
            let path = base.join(name);
            std::fs::create_dir(&path).expect("a new test folder");
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).expect("chmod");
            TestDir(path)
        }

        pub fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o700));
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64url_matches_the_rfc_vectors() {
        // RFC 4648 §10, unpadded.
        for (input, expected) in
            [("", ""), ("f", "Zg"), ("fo", "Zm8"), ("foo", "Zm9v"), ("foob", "Zm9vYg"), ("fooba", "Zm9vYmE")]
        {
            assert_eq!(base64url(input.as_bytes()), expected, "{input:?}");
        }
        assert_eq!(base64url(&[0xfb, 0xff]), "-_8", "the URL-safe letters");
    }

    #[test]
    fn a_secret_is_43_url_safe_characters_and_hashes_to_its_hash() {
        let s = Secret::mint().unwrap();
        assert_eq!(s.text().len(), 43);
        assert!(s.text().bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'), "{}", s.text());
        assert_eq!(hash(s.text()), s.hash());
    }

    #[test]
    fn two_secrets_differ() {
        assert_ne!(Secret::mint().unwrap().text(), Secret::mint().unwrap().text());
    }

    #[test]
    fn debug_never_shows_the_secret() {
        let s = Secret::mint().unwrap();
        let shown = format!("{s:?}");
        assert!(!shown.contains(s.text()), "{shown}");
    }
}

#[cfg(test)]
mod agent_runs {
    use super::*;
    use crate::outbox::Limits;
    use crate::ports::AgentTokens as _;

    /// A connection whose run ended between its `hello`'s check and its joining is not recorded, and the caller is
    /// told to close it; one that joined is closed by its run's end, and by the tab's next run.
    #[test]
    fn a_run_s_connections_end_with_it() {
        let (state, _) = crate::state::fake_state(&["p1"], crate::terminal::fake::FakeScript::default());
        let outbox = || Outbox::new(Identity::Agent { terminal: TerminalId(3) }, state.clone(), Limits::default());
        let tokens = AgentTokens::default();
        let first = tokens.mint(TerminalId(3), 1).unwrap();
        let (joined, late) = (outbox(), outbox());
        assert!(tokens.join(&first, &joined));
        tokens.forget(TerminalId(3), 1);
        assert!(joined.is_closed(), "the run's end closed it");
        assert!(!tokens.join(&first, &late), "too late");

        let second = tokens.mint(TerminalId(3), 2).unwrap();
        let on_second = outbox();
        assert!(tokens.join(&second, &on_second));
        let _third = tokens.mint(TerminalId(3), 3).unwrap();
        assert!(on_second.is_closed(), "the next run closed it");
        assert!(!tokens.join(&second, &outbox()));
    }

    /// A token-less process found inside a run joins that run by the run itself: the run's end closes it, and a run
    /// that ended before the join is refused.
    #[test]
    fn a_tokenless_agent_s_connections_end_with_its_run() {
        let (state, _) = crate::state::fake_state(&["p1"], crate::terminal::fake::FakeScript::default());
        let who = Identity::Agent { terminal: TerminalId(3) };
        let outbox = || Outbox::new(who.clone(), state.clone(), Limits::default());
        let tokens = AgentTokens::default();
        tokens.mint(TerminalId(3), 1).unwrap();
        let joined = outbox();
        assert!(tokens.join_key(&RunKey::Run(who.clone(), 1), &joined));
        assert!(!tokens.join_key(&RunKey::Run(who.clone(), 2), &outbox()), "a run that never started");
        tokens.forget(TerminalId(3), 1);
        assert!(joined.is_closed(), "the run's end closed it");
        assert!(!tokens.join_key(&RunKey::Run(who.clone(), 1), &outbox()), "too late");
    }
}
