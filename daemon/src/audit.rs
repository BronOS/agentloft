//! `access.log` (foundations §2, "Audit"): one JSON object per line for every refused call, failed hello, front-door
//! refusal, pairing, invite, redeem and revoke, window ticket and approval, and stop. The file is `<data>/access.log` at mode 0600, rotated to
//! `access.log.1` past 5 MiB, so it never holds more than about twice that. A rotation moves only the refusal lines
//! to `access.log.1`: the lines that widen or end access (pair links, pairings, invites, redeems, removals, tickets,
//! approvals, a stop) stay in
//! `access.log`, so no flood of refusals can push them out.
//!
//! Refusals are rate-limited per identity, across all its connections and reconnections (and, before an identity
//! is known, in one shared bucket): a caller looping on a refused call writes a burst, then one line a second, and
//! the lines it did not write are counted in the next one it does (`suppressed`), or in a line when its last
//! connection closes.
//!
//! What goes in a line is built by the caller from typed values: identities (which hold no secret), method and
//! capability names, targets. No credential, secret or link is ever passed here.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde_json::{Map, Value};
use tokio::time::Instant;

use agentloft_protocol::{Approve, Capability, DeviceId, GuestId, InviteId, PluginId, ProjectId, Target};

use crate::access::Identity;
use crate::auth::Transport;
use crate::auth::front_door::{Bucket, Place};
use crate::router::ConnectionId;

/// The daemon's log, installed once at start (`lib::run`). Before that, and in tests that install none, lines go to
/// stderr.
static LOG: OnceLock<AccessLog> = OnceLock::new();

/// Makes `log` the daemon's access log. A second install is ignored (the first stays).
pub fn install(log: AccessLog) {
    let _ = LOG.set(log);
}

fn at() -> String {
    crate::ports::Clock::now(&crate::ports::SystemClock).rfc3339()
}

fn always(event: &str, fields: Map<String, Value>) {
    match LOG.get() {
        Some(log) => log.record(&at(), event, fields),
        None => eprintln!("access: {event} {}", Value::Object(fields)),
    }
}

fn limited(source: Source, event: &str, fields: Map<String, Value>) {
    match LOG.get() {
        Some(log) => log.refused(source, Instant::now(), &at(), event, fields),
        None => eprintln!("access: {event} {}", Value::Object(fields)),
    }
}

fn object<const N: usize>(pairs: [(&str, Value); N]) -> Map<String, Value> {
    pairs.into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

/// How a line names an identity: its kind and id, never anything secret.
pub fn name(who: &Identity) -> String {
    match who {
        Identity::Owner { device } => format!("device {}", device.0),
        Identity::LocalShell => "local shell".into(),
        Identity::Guest { id } => format!("guest {}", id.0),
        Identity::Agent { terminal } => format!("agent of terminal {}", terminal.0),
        Identity::Plugin { id, project: None } => format!("plugin {}", id.0),
        Identity::Plugin { id, project: Some(p) } => format!("plugin {} in project {}", id.0, p.0),
        Identity::PluginChild { id, child, .. } => format!("program {} of plugin {}", child.0, id.0),
    }
}

fn target_name(target: &Target) -> String {
    match target {
        Target::None => "-".to_string(),
        Target::Project(p) => format!("project {}", p.0),
        Target::Terminal(t) => format!("terminal {}", t.0),
        Target::Layout { project, .. } => format!("layout of project {}", project.0),
        Target::Plugin(p) => format!("plugin {}", p.0),
        Target::View(v) => format!("view {}", v.0),
        Target::Page(p) => format!("page {}", p.0),
        Target::Room(r) => format!("room {}", r.0),
        Target::File(f) => format!("file {}", f.0),
    }
}

/// A call or an attach was refused: no grant, an unknown target, or the grant rule said no. Rate-limited per
/// identity.
pub fn refused(connection: ConnectionId, who: &Identity, method: &str, cap: Capability, target: &Target, exists: bool) {
    let fields = object([
        ("connection", connection.0.into()),
        ("who", name(who).into()),
        ("method", method.into()),
        ("capability", cap.name().into()),
        ("target", target_name(target).into()),
        ("exists", exists.into()),
    ]);
    limited(Source::Who(who.clone()), "refused", fields);
}

/// A handler found no such thing (a stage gone or never made): said as that, not as a refusal. Rate-limited per
/// identity, with the refusals.
pub fn not_found(connection: ConnectionId, who: &Identity, method: &str, target: &Target) {
    let fields = object([
        ("connection", connection.0.into()),
        ("who", name(who).into()),
        ("method", method.into()),
        ("target", target_name(target).into()),
    ]);
    limited(Source::Who(who.clone()), "not-found", fields);
}

/// A `hello` whose credential named no one. Rate-limited with every other caller that has no connection yet.
pub fn hello_failed(transport: Transport) {
    let transport = match transport {
        Transport::Tcp(Place::Here) => "tcp",
        Transport::Tcp(Place::Elsewhere) => "tcp, from elsewhere",
        Transport::Socket => "socket",
    };
    limited(Source::Unconnected, "hello-refused", object([("transport", transport.into())]));
}

/// A request stopped at the front door: a foreign Host, a wrong Origin, another user on the socket, or a redeem
/// that matched nothing. `why` is a fixed word, never anything the request carried.
pub fn front_door_refused(route: &str, why: &str) {
    limited(Source::Unconnected, "front-door-refused", object([("route", route.into()), ("why", why.into())]));
}

/// A pairing link was minted (it can sign in a browser as an owner device).
pub fn pair_link(by: &Identity) {
    always("pair-link", object([("by", name(by).into())]));
}

/// Access was widened: a device paired.
pub fn widened(by: &Identity, device: &DeviceId) {
    always("paired", object([("device", device.0.clone().into()), ("by", name(by).into())]));
}

/// An invite was made.
pub fn invited(by: &Identity, invite: &InviteId, project: &ProjectId, guest_name: &str) {
    always(
        "invited",
        object([
            ("invite", invite.0.clone().into()),
            ("project", project.0.clone().into()),
            ("for", guest_name.into()),
            ("by", name(by).into()),
        ]),
    );
}

/// A desktop window's one-time ticket was minted (it signs one window in as this device). Never the ticket.
pub fn window_ticket(by: &Identity) {
    always("window-ticket", object([("by", name(by).into())]));
}

/// A connection signed in with a window ticket (the ticket is used up). Never the ticket.
pub fn signed_in_by_ticket(connection: ConnectionId) {
    always("ticket-signed-in", object([("connection", connection.0.into())]));
}

/// The person allowed a widening call in the system's dialog; a one-time approval was minted. Never the approval.
pub fn approved(by: &Identity, what: &Approve) {
    let mut fields = object([("by", name(by).into())]);
    match what {
        Approve::Pair => fields.insert("what".into(), "pair".into()),
        Approve::Invite { project, scope, tabs, expires } => {
            fields.insert("what".into(), "invite".into());
            fields.insert("project".into(), project.0.clone().into());
            fields.insert("scope".into(), serde_json::to_value(scope).unwrap_or_default());
            fields.insert("tabs".into(), tabs.iter().map(|t| t.0).collect::<Vec<_>>().into());
            fields.insert("expires".into(), serde_json::to_value(expires).unwrap_or_default())
        }
        Approve::Install { stage, .. } => {
            fields.insert("what".into(), "install".into());
            fields.insert("stage".into(), stage.0.clone().into())
        }
        // The key only: a value is the person's.
        Approve::SettingsGrant { plugin, project, key, .. } => {
            fields.insert("what".into(), "settingsGrant".into());
            fields.insert("plugin".into(), plugin.0.clone().into());
            fields.insert("project".into(), project.as_ref().map(|p| p.0.clone()).into());
            fields.insert("key".into(), key.clone().into())
        }
        Approve::Folder { project, folder, change } => {
            fields.insert("what".into(), "folder".into());
            fields.insert("change".into(), (*change).into());
            fields.insert("project".into(), project.0.clone().into());
            fields.insert("folder".into(), folder.clone().into())
        }
        Approve::Network { settings, .. } => {
            fields.insert("what".into(), "network".into());
            fields.insert("settings".into(), serde_json::to_value(settings).unwrap_or_default())
        }
        Approve::Visibility { plugin, project } => {
            fields.insert("what".into(), "visibility".into());
            fields.insert("plugin".into(), plugin.0.clone().into());
            fields.insert("project".into(), project.0.clone().into())
        }
    };
    always("approved", fields);
}

/// The network settings are now these.
pub fn network(by: &Identity, settings: &agentloft_protocol::NetworkSettings) {
    let settings = serde_json::to_value(settings).unwrap_or_default();
    always("network", object([("by", name(by).into()), ("settings", settings)]));
}

/// The secret store's key is now there.
pub fn secrets_moved(by: &Identity, to: agentloft_protocol::SecretBackend) {
    always("secrets-moved", object([("by", name(by).into()), ("to", serde_json::to_value(to).unwrap_or_default())]));
}

/// A window's widening call spent its approval for `method`. A refused one is a `refused` line, as every refusal.
/// Never the approval.
pub fn approval_spent(by: &Identity, method: &str) {
    always("approval-spent", object([("method", method.into()), ("by", name(by).into())]));
}

/// What happened to a plugin, for its kept line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PluginEvent {
    /// A package was fetched or a folder read, and waits for approval.
    Staged,
    /// Installed, updated, or a linked plugin's wider manifest approved.
    Approved,
    /// A setting that grants a folder, a program or a host was saved.
    Grant,
    /// Uninstalled.
    Removed,
    /// The index revoked it: it stopped and stays off.
    Revoked,
}

impl PluginEvent {
    fn event(self) -> &'static str {
        match self {
            PluginEvent::Staged => "plugin-staged",
            PluginEvent::Approved => "plugin-approved",
            PluginEvent::Grant => "plugin-grant",
            PluginEvent::Removed => "plugin-removed",
            PluginEvent::Revoked => "plugin-revoked",
        }
    }
}

/// A plugin's install, approval, grant, removal or revocation, by a person or (`by` none) by the daemon itself.
/// `fields` are names, versions, commits, hashes and keys: never a setting's value, a secret or a token.
pub fn plugin(by: Option<&Identity>, event: PluginEvent, plugin: &PluginId, fields: Vec<(&str, Value)>) {
    let mut line = object([("plugin", plugin.0.clone().into()), ("by", by.map_or("daemon".into(), name).into())]);
    line.extend(fields.into_iter().map(|(k, v)| (k.to_string(), v)));
    always(event.event(), line);
}

/// `daemon.stop`: a person stopped agentloft and every session.
pub fn stopped(by: &Identity) {
    always("stopped", object([("by", name(by).into())]));
}

/// An invite was redeemed: the one line that names the guest.
pub fn redeemed(guest: &GuestId, guest_name: &str) {
    always("redeemed", object([("guest", guest.0.clone().into()), ("name", guest_name.into())]));
}

/// Access ended: a guest or device removed, an invite revoked, a project's guests ended.
pub fn ended(by: &Identity, what: &str) {
    always("ended", object([("what", what.into()), ("by", name(by).into())]));
}

/// A `hello` refused because its identity already has its most connections. Rate-limited per identity.
pub fn too_many_connections(who: &Identity) {
    limited(Source::Who(who.clone()), "too-many-connections", object([("who", name(who).into())]));
}

/// An identity's last connection closed: its suppressed refusals, if any, are counted in a line (within its rate).
pub fn last_connection_closed(who: &Identity) {
    if let Some(log) = LOG.get() {
        log.last_connection_closed(who, Instant::now(), &at());
    }
}

/// The log's file name in the data folder.
pub const FILE_NAME: &str = "access.log";
/// Past this size the log is rotated.
pub const ROTATE_BYTES: u64 = 5 * 1024 * 1024;
/// Refusal lines an identity may write at once, then this many a second.
const REFUSAL_BURST: u32 = 20;
const REFUSALS_PER_SECOND: u32 = 1;

/// Which bucket a refusal counts against: its identity's, kept for the daemon's life so reconnecting does not refill
/// it, or the shared one for callers not yet known (a failed hello, a front-door refusal, a failed redeem).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Source {
    Who(Identity),
    Unconnected,
}

/// The events written whatever the rate, and kept in `access.log` when it rotates.
const KEPT_EVENTS: [&str; 15] = [
    "pair-link",
    "paired",
    "invited",
    "redeemed",
    "ended",
    "window-ticket",
    "ticket-signed-in",
    "approved",
    "approval-spent",
    "stopped",
    "plugin-staged",
    "plugin-approved",
    "plugin-grant",
    "plugin-removed",
    "plugin-revoked",
];

pub struct AccessLog {
    inner: Mutex<Inner>,
}

struct Inner {
    path: PathBuf,
    file: Option<File>,
    size: u64,
    rotate_at: u64,
    limits: HashMap<Source, Limit>,
    /// A write failed and was reported on stderr; later failures stay quiet until a write succeeds again.
    failing: bool,
}

struct Limit {
    bucket: Bucket,
    suppressed: u32,
}

impl AccessLog {
    /// Opens (or creates) `<data>/access.log` for appending, at mode 0600.
    pub fn open(data: &Path) -> Result<AccessLog, String> {
        AccessLog::open_with(data, ROTATE_BYTES)
    }

    fn open_with(data: &Path, rotate_at: u64) -> Result<AccessLog, String> {
        let path = data.join(FILE_NAME);
        let (file, size) = open_file(&path)?;
        Ok(AccessLog {
            inner: Mutex::new(Inner {
                path,
                file: Some(file),
                size,
                rotate_at,
                limits: HashMap::new(),
                failing: false,
            }),
        })
    }

    /// Writes one line, always (pairings, invites, redeems, revokes: rare and each worth keeping). `at` is the wall
    /// time in RFC 3339; `event` names the line; `fields` are its typed details.
    pub fn record(&self, at: &str, event: &str, fields: Map<String, Value>) {
        let mut inner = self.inner.lock().expect("access log lock");
        inner.write(line(at, event, fields));
    }

    /// Writes a refusal line unless `source` is over its rate; a suppressed line is counted and the count rides on
    /// the next line written for that source.
    pub fn refused(&self, source: Source, now: Instant, at: &str, event: &str, mut fields: Map<String, Value>) {
        let mut inner = self.inner.lock().expect("access log lock");
        let limit = inner
            .limits
            .entry(source)
            .or_insert_with(|| Limit { bucket: Bucket::new(REFUSAL_BURST, REFUSALS_PER_SECOND), suppressed: 0 });
        if limit.bucket.take(now).is_err() {
            limit.suppressed = limit.suppressed.saturating_add(1);
            return;
        }
        if limit.suppressed > 0 {
            fields.insert("suppressed".into(), Value::from(limit.suppressed));
            limit.suppressed = 0;
        }
        inner.write(line(at, event, fields));
    }

    /// The identity's last connection is gone: write the count of refusals it had suppressed, if any and if its
    /// rate allows (else the count waits for its next line). Its bucket is kept: reconnecting does not refill it.
    pub fn last_connection_closed(&self, who: &Identity, now: Instant, at: &str) {
        let mut inner = self.inner.lock().expect("access log lock");
        let Some(limit) = inner.limits.get_mut(&Source::Who(who.clone())) else { return };
        if limit.suppressed == 0 || limit.bucket.take(now).is_err() {
            return;
        }
        let mut fields = Map::new();
        fields.insert("who".into(), Value::from(name(who)));
        fields.insert("suppressed".into(), Value::from(limit.suppressed));
        limit.suppressed = 0;
        inner.write(line(at, "refusals-suppressed", fields));
    }
}

fn line(at: &str, event: &str, fields: Map<String, Value>) -> Vec<u8> {
    let mut object = Map::new();
    object.insert("at".into(), Value::from(at));
    object.insert("event".into(), Value::from(event));
    object.extend(fields);
    let mut bytes = serde_json::to_vec(&Value::Object(object)).expect("a JSON map always serialises");
    bytes.push(b'\n');
    bytes
}

/// Opens `path` for appending without following a link, and makes sure it is a regular file of ours at 0600.
fn open_file(path: &Path) -> Result<(File, u64), String> {
    let file = OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    let meta = file.metadata().map_err(|e| format!("{}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("{} is not a regular file", path.display()));
    }
    // SAFETY: geteuid has no preconditions and cannot fail.
    if meta.uid() != unsafe { libc::geteuid() } {
        return Err(format!("{} belongs to another user", path.display()));
    }
    if meta.permissions().mode() & 0o077 != 0 {
        file.set_permissions(std::fs::Permissions::from_mode(0o600)).map_err(|e| format!("{}: {e}", path.display()))?;
    }
    Ok((file, meta.len()))
}

/// Replaces `path` with `bytes`: written to `<path>.tmp` (0600, not following a link), then renamed over.
fn write_new(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension(format!("{}.tmp", path.extension().and_then(|e| e.to_str()).unwrap_or_default()));
    match std::fs::remove_file(&tmp) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    let mut file =
        OpenOptions::new().write(true).create_new(true).mode(0o600).custom_flags(libc::O_NOFOLLOW).open(&tmp)?;
    file.write_all(bytes)?;
    std::fs::rename(&tmp, path)
}

impl Inner {
    fn write(&mut self, bytes: Vec<u8>) {
        if self.size > 0 && self.size + bytes.len() as u64 > self.rotate_at {
            self.rotate();
        }
        let Some(file) = self.file.as_mut() else {
            self.report("the log is not open");
            return;
        };
        match file.write_all(&bytes) {
            Ok(()) => {
                self.size += bytes.len() as u64;
                self.failing = false;
            }
            Err(e) => self.report(&e.to_string()),
        }
    }

    /// Splits the log: its refusal lines become `access.log.1` (replacing the last one), and the lines that widen or
    /// end access start the new `access.log`. Each file is written whole to a temporary name, then renamed over.
    fn rotate(&mut self) {
        self.file = None;
        if let Err(e) = self.split() {
            self.report(&format!("rotate: {e}"));
        }
        match open_file(&self.path) {
            Ok((file, size)) => {
                self.file = Some(file);
                self.size = size;
            }
            Err(e) => self.report(&e),
        }
    }

    fn split(&self) -> std::io::Result<()> {
        let all = std::fs::read(&self.path)?;
        let (mut kept, mut moved) = (Vec::new(), Vec::new());
        for line in all.split_inclusive(|b| *b == b'\n') {
            let event = serde_json::from_slice::<Value>(line).ok().and_then(|v| v["event"].as_str().map(String::from));
            if event.is_some_and(|e| KEPT_EVENTS.contains(&e.as_str())) {
                kept.extend_from_slice(line);
            } else {
                moved.extend_from_slice(line);
            }
        }
        // Kept lines past half the limit (years of pairings and invites) rotate out oldest first, so the new file
        // still has room.
        let half = usize::try_from(self.rotate_at / 2).unwrap_or(usize::MAX);
        if kept.len() > half {
            let mut cut = kept.len() - half;
            while cut < kept.len() && kept[cut - 1] != b'\n' {
                cut += 1;
            }
            let rest = kept.split_off(cut);
            moved.splice(0..0, kept);
            kept = rest;
        }
        let old = self.path.with_file_name(format!("{FILE_NAME}.1"));
        write_new(&old, &moved)?;
        write_new(&self.path, &kept)
    }

    /// A failed write never stops the daemon or the refusal it records; it is said once on stderr.
    fn report(&mut self, what: &str) {
        if !self.failing {
            eprintln!("access.log: {what}");
            self.failing = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::testdir::TestDir;
    use std::time::Duration;

    const AT: &str = "2026-12-16T10:00:00.000Z";

    fn fields(pairs: &[(&str, Value)]) -> Map<String, Value> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.clone())).collect()
    }

    fn lines(dir: &TestDir) -> Vec<Value> {
        std::fs::read_to_string(dir.path().join(FILE_NAME))
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).expect("every line is JSON"))
            .collect()
    }

    #[test]
    fn mode_is_0600() {
        let dir = TestDir::new();
        let log = AccessLog::open(dir.path()).unwrap();
        log.record(AT, "paired", fields(&[("device", "d_1".into())]));
        let mode = std::fs::metadata(dir.path().join(FILE_NAME)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        // A log someone loosened is narrowed again at open.
        std::fs::set_permissions(dir.path().join(FILE_NAME), std::fs::Permissions::from_mode(0o644)).unwrap();
        drop(AccessLog::open(dir.path()).unwrap());
        let mode = std::fs::metadata(dir.path().join(FILE_NAME)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn a_symlinked_log_is_refused() {
        let dir = TestDir::new();
        let elsewhere = TestDir::new();
        std::os::unix::fs::symlink(elsewhere.path().join("x"), dir.path().join(FILE_NAME)).unwrap();
        assert!(AccessLog::open(dir.path()).is_err());
        assert!(!elsewhere.path().join("x").exists());
    }

    #[test]
    fn lines_are_json_with_time_event_and_fields_and_append_across_opens() {
        let dir = TestDir::new();
        AccessLog::open(dir.path()).unwrap().record(AT, "invited", fields(&[("invite", "i_1".into())]));
        AccessLog::open(dir.path()).unwrap().record(AT, "redeemed", fields(&[("guest", "g_1".into())]));
        let got = lines(&dir);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0], serde_json::json!({"at": AT, "event": "invited", "invite": "i_1"}));
        assert_eq!(got[1]["event"], "redeemed");
    }

    fn guest(id: &str) -> Identity {
        Identity::Guest { id: GuestId(id.into()) }
    }

    /// One identity's bucket holds across all its connections and reconnections: ten thousand refusals write the
    /// burst, then one line a second carrying the count, and a last line when its last connection closes.
    #[tokio::test(start_paused = true)]
    async fn ten_thousand_refusals_of_one_identity_stay_under_the_cap_with_a_count() {
        let dir = TestDir::new();
        let log = AccessLog::open(dir.path()).unwrap();
        let (ann, bob) = (Source::Who(guest("g_ann")), Source::Who(guest("g_bob")));
        let now = Instant::now();
        for i in 0..10_000 {
            log.refused(ann.clone(), now, AT, "refused", fields(&[("method", "terminal.input".into())]));
            if i % 25 == 0 {
                // A reconnect loop: the last connection closes and another opens; the bucket stays empty.
                log.last_connection_closed(&guest("g_ann"), now, AT);
            }
        }
        assert_eq!(lines(&dir).len(), REFUSAL_BURST as usize, "the burst only");
        // Another identity has its own bucket.
        log.refused(bob, now, AT, "refused", Map::new());
        // A second later one more line is allowed, carrying the count of what was dropped.
        log.refused(ann.clone(), now + Duration::from_secs(1), AT, "refused", Map::new());
        let got = lines(&dir);
        assert_eq!(got.len(), REFUSAL_BURST as usize + 2);
        assert_eq!(got.last().unwrap()["suppressed"], 10_000 - REFUSAL_BURST);
        // More dropped, then the last connection closes a second later: one line says how many.
        for _ in 0..5 {
            log.refused(ann.clone(), now + Duration::from_secs(1), AT, "refused", Map::new());
        }
        log.last_connection_closed(&guest("g_ann"), now + Duration::from_secs(2), AT);
        log.last_connection_closed(&guest("g_bob"), now + Duration::from_secs(2), AT);
        let got = lines(&dir);
        assert_eq!(
            got.last().unwrap(),
            &serde_json::json!({"at": AT, "event": "refusals-suppressed", "who": "guest g_ann", "suppressed": 5})
        );
        assert_eq!(got.len(), REFUSAL_BURST as usize + 3, "an identity with nothing suppressed writes no line");
    }

    /// However many refusals are written, the lines that widen or end access stay in `access.log`.
    #[test]
    fn refusals_never_rotate_out_the_lines_that_widen_or_end_access() {
        let dir = TestDir::new();
        let log = AccessLog::open_with(dir.path(), 2000).unwrap();
        log.record(AT, "pair-link", fields(&[("by", "local shell".into())]));
        log.record(AT, "invited", fields(&[("invite", "i_1".into())]));
        let now = Instant::now();
        for i in 0..1000 {
            log.refused(Source::Who(guest(&format!("g_{i}"))), now, AT, "refused", fields(&[("n", i.into())]));
        }
        log.record(AT, "ended", fields(&[("what", "guest g_1".into())]));
        let events: Vec<String> = lines(&dir).iter().map(|l| l["event"].as_str().unwrap().to_string()).collect();
        for kept in ["pair-link", "invited", "ended"] {
            assert!(events.iter().any(|e| e == kept), "{kept} is still in access.log");
        }
        let current = std::fs::metadata(dir.path().join(FILE_NAME)).unwrap().len();
        let rotated = std::fs::metadata(dir.path().join(format!("{FILE_NAME}.1"))).unwrap();
        assert!(current <= 2000 && rotated.len() <= 2000, "{current} {}", rotated.len());
        assert_eq!(rotated.permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2, "no temporary file is left");
    }

    #[test]
    fn rotates_at_size() {
        let dir = TestDir::new();
        let log = AccessLog::open_with(dir.path(), 1000).unwrap();
        let big = "x".repeat(300);
        for i in 0..10 {
            log.refused(
                Source::Unconnected,
                Instant::now(),
                AT,
                "refused",
                fields(&[("n", i.into()), ("pad", big.clone().into())]),
            );
        }
        let current = std::fs::metadata(dir.path().join(FILE_NAME)).unwrap().len();
        let rotated = dir.path().join(format!("{FILE_NAME}.1"));
        assert!(current <= 1000, "{current}");
        assert!(std::fs::metadata(&rotated).unwrap().len() <= 1000);
        assert_eq!(std::fs::metadata(&rotated).unwrap().permissions().mode() & 0o777, 0o600);
        // The newest line is in the current file, and only two files exist.
        assert_eq!(lines(&dir).last().unwrap()["n"], 9);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}
