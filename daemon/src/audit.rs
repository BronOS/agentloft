//! `access.log` (foundations §2, "Audit"): one JSON object per line for every refused call, failed hello, front-door
//! refusal, pairing, invite, redeem and revoke. The file is `<data>/access.log` at mode 0600, rotated to
//! `access.log.1` past 5 MiB, so it never holds more than about twice that.
//!
//! Refusals are rate-limited per connection (and, before a connection exists, in one shared bucket): a caller
//! looping on a refused call writes a burst, then one line a second, and the lines it did not write are counted in
//! the next one it does (`suppressed`) or in a closing line.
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

use agentloft_protocol::{Capability, DeviceId, GuestId, InviteId, ProjectId, Target};

use crate::access::Identity;
use crate::auth::Transport;
use crate::auth::front_door::Bucket;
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
    }
}

fn target_name(target: &Target) -> String {
    match target {
        Target::None => "-".to_string(),
        Target::Project(p) => format!("project {}", p.0),
        Target::Terminal(t) => format!("terminal {}", t.0),
    }
}

/// A call or an attach was refused: no grant, an unknown target, or the grant rule said no. Rate-limited per
/// connection.
pub fn refused(connection: ConnectionId, who: &Identity, method: &str, cap: Capability, target: &Target, exists: bool) {
    let fields = object([
        ("connection", connection.0.into()),
        ("who", name(who).into()),
        ("method", method.into()),
        ("capability", cap.name().into()),
        ("target", target_name(target).into()),
        ("exists", exists.into()),
    ]);
    limited(Source::Connection(connection.0), "refused", fields);
}

/// A `hello` whose credential named no one. Rate-limited with every other caller that has no connection yet.
pub fn hello_failed(transport: Transport) {
    let transport = match transport {
        Transport::Tcp => "tcp",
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

/// An invite was redeemed: the one line that names the guest.
pub fn redeemed(guest: &GuestId, guest_name: &str) {
    always("redeemed", object([("guest", guest.0.clone().into()), ("name", guest_name.into())]));
}

/// Access ended: a guest or device removed, an invite revoked, a project's guests ended.
pub fn ended(by: &Identity, what: &str) {
    always("ended", object([("what", what.into()), ("by", name(by).into())]));
}

/// A connection closed: its suppressed refusals, if any, are counted in one last line.
pub fn connection_closed(connection: ConnectionId) {
    if let Some(log) = LOG.get() {
        log.connection_closed(connection.0, &at());
    }
}

/// The log's file name in the data folder.
pub const FILE_NAME: &str = "access.log";
/// Past this size the log is rotated.
pub const ROTATE_BYTES: u64 = 5 * 1024 * 1024;
/// Refusal lines a connection may write at once, then this many a second.
const REFUSAL_BURST: u32 = 20;
const REFUSALS_PER_SECOND: u32 = 1;

/// Which bucket a refusal counts against: a connection's own, or the shared one for callers with no connection yet
/// (a failed hello, a front-door refusal, a failed redeem).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Source {
    Connection(u32),
    Unconnected,
}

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

    /// The connection is gone: write the count of refusals it had suppressed, if any, and forget its bucket.
    pub fn connection_closed(&self, connection: u32, at: &str) {
        let mut inner = self.inner.lock().expect("access log lock");
        if let Some(limit) = inner.limits.remove(&Source::Connection(connection))
            && limit.suppressed > 0
        {
            let mut fields = Map::new();
            fields.insert("connection".into(), Value::from(connection));
            fields.insert("suppressed".into(), Value::from(limit.suppressed));
            inner.write(line(at, "refusals-suppressed", fields));
        }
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

    fn rotate(&mut self) {
        self.file = None;
        let old = self.path.with_file_name(format!("{FILE_NAME}.1"));
        if let Err(e) = std::fs::rename(&self.path, &old) {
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

    #[tokio::test(start_paused = true)]
    async fn ten_thousand_refusals_stay_under_the_cap_with_a_count() {
        let dir = TestDir::new();
        let log = AccessLog::open(dir.path()).unwrap();
        let now = Instant::now();
        for _ in 0..10_000 {
            log.refused(Source::Connection(7), now, AT, "refused", fields(&[("method", "terminal.input".into())]));
        }
        assert_eq!(lines(&dir).len(), REFUSAL_BURST as usize, "the burst only");
        // Another connection has its own bucket.
        log.refused(Source::Connection(8), now, AT, "refused", Map::new());
        // A second later one more line is allowed, carrying the count of what was dropped.
        log.refused(Source::Connection(7), now + Duration::from_secs(1), AT, "refused", Map::new());
        let got = lines(&dir);
        assert_eq!(got.len(), REFUSAL_BURST as usize + 2);
        assert_eq!(got.last().unwrap()["suppressed"], 10_000 - REFUSAL_BURST);
        // More dropped, then the connection closes: one line says how many.
        for _ in 0..5 {
            log.refused(Source::Connection(7), now + Duration::from_secs(1), AT, "refused", Map::new());
        }
        log.connection_closed(7, AT);
        log.connection_closed(8, AT);
        let got = lines(&dir);
        assert_eq!(
            got.last().unwrap(),
            &serde_json::json!({"at": AT, "event": "refusals-suppressed", "connection": 7, "suppressed": 5})
        );
        assert_eq!(got.len(), REFUSAL_BURST as usize + 3, "a connection with nothing suppressed writes no line");
    }

    #[test]
    fn rotates_at_size() {
        let dir = TestDir::new();
        let log = AccessLog::open_with(dir.path(), 1000).unwrap();
        let big = "x".repeat(300);
        for i in 0..10 {
            log.record(AT, "invited", fields(&[("n", i.into()), ("pad", big.clone().into())]));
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
