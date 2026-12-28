//! The store: one SQLite file, `<data>/agentloft.db`, written only by this daemon (foundations section 6).
//!
//! A `Store` owns the one connection behind a mutex. Every access goes through [`Store::read`] or [`Store::write`],
//! which count themselves, so a test can prove that a hot path never touches SQLite. The domains keep their own
//! in-memory copy and read the store only at open.
//!
//! The data folder is the caller's: nothing here resolves a default path, and the folder's mode is checked where it
//! is chosen. `Store::open` takes an exclusive lock on `<data>/agentloft.db.lock`, so two daemons never share a
//! store, and creates the database file 0600 (SQLite gives its `-wal` and `-shm` files the same mode).

pub mod migrate;

use std::fmt;
use std::fs::{File, OpenOptions};
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use rusqlite::{Connection, Transaction};

use migrate::Migration;

/// The database file, in the data folder.
pub const DB_FILE: &str = "agentloft.db";
/// The file whose `flock` marks the data folder as in use.
pub const LOCK_FILE: &str = "agentloft.db.lock";

/// How long a statement waits for a lock SQLite holds, before failing (a bounded wait).
const BUSY_TIMEOUT_MS: u32 = 2000;

/// Why the store could not be opened or written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoreError {
    /// The file was written by a newer agentloft: its schema version `found` is past the `known` one. The file is
    /// left as it was.
    Newer { found: u32, known: u32 },
    /// Another agentloft holds the data folder's lock.
    Locked,
    /// A file operation failed.
    Io(String),
    /// SQLite failed.
    Sql(String),
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StoreError::Newer { found, known } => write!(
                f,
                "this store was written by a newer agentloft (schema version {found}; this build knows up to {known})"
            ),
            StoreError::Locked => write!(f, "another agentloft uses this folder"),
            StoreError::Io(e) => write!(f, "store: {e}"),
            StoreError::Sql(e) => write!(f, "store: {e}"),
        }
    }
}

impl std::error::Error for StoreError {}

impl From<rusqlite::Error> for StoreError {
    fn from(e: rusqlite::Error) -> Self {
        StoreError::Sql(e.to_string())
    }
}

pub(crate) fn io_error(what: &str, path: &Path, e: std::io::Error) -> StoreError {
    StoreError::Io(format!("{what} {}: {e}", path.display()))
}

pub struct Store {
    conn: Mutex<Connection>,
    /// Every `read` and `write` so far: the connection is reachable only through them.
    accesses: AtomicU64,
    /// Held open for the store's life: closing it releases the folder lock. `None` in memory.
    _lock: Option<File>,
}

impl Store {
    /// Opens (or creates) the store in the data folder `dir`, migrating it to this build's schema.
    pub fn open(dir: &Path) -> Result<Store, StoreError> {
        Store::open_with(dir, migrate::MIGRATIONS)
    }

    /// An empty store in memory, at this build's schema: for tests.
    pub fn memory() -> Result<Store, StoreError> {
        Store::memory_with(migrate::MIGRATIONS)
    }

    pub(crate) fn open_with(dir: &Path, migrations: &[Migration]) -> Result<Store, StoreError> {
        let lock = lock_folder(dir)?;
        let path = dir.join(DB_FILE);
        let known = migrate::known(migrations);
        if path.exists() {
            // Read the version without changing a byte or adding a file: a newer agentloft's store is left as it was.
            let found = migrate::version_from_header(&path)?;
            if found > known {
                return Err(StoreError::Newer { found, known });
            }
        } else {
            // Created here, so its mode is ours rather than the umask's.
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)
                .map_err(|e| io_error("cannot create", &path, e))?;
        }
        let mut conn = Connection::open(&path)?;
        configure(&conn, true)?;
        migrate::run(&mut conn, Some(&path), migrations)?;
        Ok(Store { conn: Mutex::new(conn), accesses: AtomicU64::new(0), _lock: Some(lock) })
    }

    pub(crate) fn memory_with(migrations: &[Migration]) -> Result<Store, StoreError> {
        let mut conn = Connection::open_in_memory()?;
        configure(&conn, false)?;
        migrate::run(&mut conn, None, migrations)?;
        Ok(Store { conn: Mutex::new(conn), accesses: AtomicU64::new(0), _lock: None })
    }

    /// Runs `f` in one transaction and commits it. An error from `f` or from the commit rolls everything back.
    pub fn write<T>(&self, f: impl FnOnce(&Transaction<'_>) -> rusqlite::Result<T>) -> Result<T, StoreError> {
        self.transact(|tx| f(tx).map_err(StoreError::from))
    }

    /// [`Store::write`] with the caller's error type, for a transaction that can also fail for its own reasons.
    pub fn transact<T, E: From<StoreError>>(&self, f: impl FnOnce(&Transaction<'_>) -> Result<T, E>) -> Result<T, E> {
        self.accesses.fetch_add(1, Ordering::SeqCst);
        let mut conn = self.conn.lock().expect("store lock");
        let tx = conn.transaction().map_err(|e| E::from(e.into()))?;
        let value = f(&tx)?;
        tx.commit().map_err(|e| E::from(e.into()))?;
        Ok(value)
    }

    /// [`Store::write`] that is on the disk when it answers, a power cut included; the others may lose the last ones.
    pub fn write_through<T>(&self, f: impl FnOnce(&Transaction<'_>) -> rusqlite::Result<T>) -> Result<T, StoreError> {
        self.accesses.fetch_add(1, Ordering::SeqCst);
        let mut conn = self.conn.lock().expect("store lock");
        conn.pragma_update(None, "synchronous", "FULL")?;
        let done = conn.transaction().and_then(|tx| {
            let value = f(&tx)?;
            tx.commit()?;
            Ok(value)
        });
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        Ok(done?)
    }

    /// Runs `f` against the connection, outside a transaction of its own (each statement is atomic).
    pub fn read<T>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, StoreError> {
        self.accesses.fetch_add(1, Ordering::SeqCst);
        let conn = self.conn.lock().expect("store lock");
        Ok(f(&conn)?)
    }

    /// How many times the connection was used: a test reads it before and after a path that must not touch SQLite.
    pub fn accesses(&self) -> u64 {
        self.accesses.load(Ordering::SeqCst)
    }

    /// From now on every commit fails and rolls back (SQLite's commit hook), until called with `false`: the fault a
    /// test injects to prove a failed commit changes nothing.
    #[cfg(test)]
    pub(crate) fn fail_commits(&self, fail: bool) {
        let conn = self.conn.lock().expect("store lock");
        conn.commit_hook(fail.then_some(|| true));
    }

    /// From now on each commit stops in SQLite's commit hook, holding the connection: it says so on `arrived`, then
    /// waits for a `()` on `release` (once `release`'s sender is dropped, commits go through). A test holds a
    /// writer mid-commit this way to see what else can run meanwhile.
    #[cfg(test)]
    pub(crate) fn hold_commits(&self, arrived: std::sync::mpsc::Sender<()>, release: std::sync::mpsc::Receiver<()>) {
        let conn = self.conn.lock().expect("store lock");
        conn.commit_hook(Some(move || {
            let _ = arrived.send(());
            let _ = release.recv();
            false
        }));
    }
}

/// The pragmas every connection runs with: WAL (on a file), synchronous NORMAL, foreign keys, a bounded busy wait.
fn configure(conn: &Connection, file: bool) -> Result<(), StoreError> {
    conn.pragma_update(None, "busy_timeout", BUSY_TIMEOUT_MS)?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    if file {
        let mode: String = conn.pragma_update_and_check(None, "journal_mode", "WAL", |r| r.get(0))?;
        if !mode.eq_ignore_ascii_case("wal") {
            return Err(StoreError::Sql(format!("journal_mode is {mode}, not wal")));
        }
        conn.pragma_update(None, "synchronous", "NORMAL")?;
    }
    Ok(())
}

/// How long `open` waits for the folder lock before answering `Locked`, and how often it tries. A process forked
/// by this one (a terminal's child, before its exec closes the descriptor) briefly shares the lock, so a store opened
/// right after another was dropped may find it still held for a moment.
const LOCK_WAIT: std::time::Duration = std::time::Duration::from_millis(500);
const LOCK_RETRY: std::time::Duration = std::time::Duration::from_millis(10);

/// Takes the data folder's lock, or answers `Locked` if another process (or another `Store` in this one) still
/// holds it after [`LOCK_WAIT`]. The lock goes with the returned file.
fn lock_folder(dir: &Path) -> Result<File, StoreError> {
    let path = dir.join(LOCK_FILE);
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(&path)
        .map_err(|e| io_error("cannot open", &path, e))?;
    let deadline = std::time::Instant::now() + LOCK_WAIT;
    loop {
        // SAFETY: flock on a file descriptor this function owns; it reads no memory.
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return Ok(file);
        }
        let e = std::io::Error::last_os_error();
        if e.kind() != std::io::ErrorKind::WouldBlock {
            return Err(io_error("cannot lock", &path, e));
        }
        if std::time::Instant::now() >= deadline {
            return Err(StoreError::Locked);
        }
        std::thread::sleep(LOCK_RETRY);
    }
}

#[cfg(test)]
mod tests;
