//! Starting a backend in the pinned Deno: the binary found beside the daemon and checked by its sha256 (never one
//! from PATH), the host library written once per daemon version, the host's own folder with its import map, the
//! command line from [`super::flags`], an empty environment but [`super::env`], its own process group, and its stderr
//! into the plugin's log.

use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::os::fd::OwnedFd;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

use agentloft_protocol::{ErrorCode, PluginId, WireError, reason};
use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use sha2::{Digest, Sha256};
use tokio::sync::watch;

use super::{Dirs, HEAP_MB, Knobs};
use crate::plugins::log::{PluginLog, Pump, Source};
use crate::plugins::ports::{HostKey, Registry};
use crate::plugins::supervisor::{Exit, Launch, Launched, Process};
use crate::ports::Clock;

/// The pins, as `scripts/fetch-deno` reads them.
const PINS: &str = include_str!("../../../../runtime/deno.toml");

/// The host library's own files, written under the runtime folder at the first start.
#[derive(rust_embed::Embed)]
#[folder = "../deno-host/src"]
struct HostLibrary;

/// The SDK's backend module, `agentloft:plugin`: the host library's `ctx` imports it (`../../../sdk/src/plugin/…`)
/// and a plugin imports it by that name, so both get the one `AgentloftError`. Written beside the host library.
#[derive(rust_embed::Embed)]
#[folder = "../sdk/src/plugin"]
struct PluginSdk;

/// The protocol's types for plugins, which the host library's `ctx` imports (type only, so `deno run` starts without
/// it, but a checked run needs it).
const PLUGIN_TYPES: &[u8] = include_bytes!("../../../../sdk/src/plugin.gen.ts");

/// Every file of the runtime: where it goes under the runtime folder, and its bytes.
fn runtime_files() -> Vec<(PathBuf, std::borrow::Cow<'static, [u8]>)> {
    let host = HostLibrary::iter().map(|n| {
        let data = HostLibrary::get(&n).expect("an embedded file").data;
        (Path::new("deno-host/src").join(n.as_ref()), data)
    });
    let sdk = PluginSdk::iter().map(|n| {
        let data = PluginSdk::get(&n).expect("an embedded file").data;
        (Path::new("sdk/src/plugin").join(n.as_ref()), data)
    });
    let types = std::iter::once((PathBuf::from("sdk/src/plugin.gen.ts"), std::borrow::Cow::Borrowed(PLUGIN_TYPES)));
    host.chain(sdk).chain(types).collect()
}

/// This platform's name in the pins.
pub fn platform() -> String {
    let os = if cfg!(target_os = "macos") { "apple-darwin" } else { "unknown-linux-gnu" };
    format!("{}-{os}", std::env::consts::ARCH)
}

/// The pinned sha256 of the `deno` binary for `platform`, from the pins' text.
pub fn pinned_sha(pins: &str, platform: &str) -> Option<String> {
    let header = format!("[{platform}]");
    let mut inside = false;
    for line in pins.lines().map(str::trim) {
        if line.starts_with('[') {
            inside = line == header;
        } else if inside && let Some(v) = line.strip_prefix("deno") {
            let v = v.trim_start().strip_prefix('=')?.trim().trim_matches('"');
            return (v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit())).then(|| v.to_ascii_lowercase());
        }
    }
    None
}

/// Where Deno may be: beside the daemon, or `target/runtime/deno` for a daemon in `target/<profile>/`. Never PATH.
pub fn candidates(exe: &Path) -> Vec<PathBuf> {
    let Some(dir) = exe.parent() else { return Vec::new() };
    let mut all = vec![dir.join("deno")];
    if let Some(up) = dir.parent() {
        all.push(up.join("runtime/deno"));
    }
    all
}

/// The sha256 of a file, hex.
fn sha256(path: &Path) -> std::io::Result<String> {
    let mut file = fs::File::open(path)?;
    let mut hash = Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn unavailable(why: impl Into<String>) -> WireError {
    WireError::new(ErrorCode::Unavailable, why).because(reason::BACKEND_DOWN)
}

/// The Deno a host runs in: the first candidate that exists, if its sha256 is the pinned one. A file checked once is
/// not hashed again while its size and time stay the same.
#[derive(Default)]
pub struct Pinned {
    checked: Mutex<Option<(PathBuf, u64, std::time::SystemTime)>>,
}

impl Pinned {
    pub fn find(&self, explicit: Option<&Path>, pins: &str) -> Result<PathBuf, WireError> {
        let exe = std::env::current_exe().map_err(|e| unavailable(format!("no daemon path: {e}")))?;
        let path = match explicit {
            Some(p) => p.to_path_buf(),
            None => candidates(&exe)
                .into_iter()
                .find(|p| p.is_file())
                .ok_or_else(|| unavailable("no Deno beside the daemon: plugins are unavailable"))?,
        };
        let meta = fs::metadata(&path).map_err(|e| unavailable(format!("Deno at {}: {e}", path.display())))?;
        let stamp = (path.clone(), meta.len(), meta.modified().unwrap_or(std::time::UNIX_EPOCH));
        // Held while it is hashed: another backend's start waits for this answer, and does not hash it again.
        let mut checked = self.checked.lock().expect("pin lock");
        if checked.as_ref() == Some(&stamp) {
            return Ok(path);
        }
        let want = pinned_sha(pins, &platform()).ok_or_else(|| unavailable("no Deno is pinned for this platform"))?;
        let got = sha256(&path).map_err(|e| unavailable(format!("Deno at {}: {e}", path.display())))?;
        if got != want {
            eprintln!("agentloft: Deno at {} is not the pinned build; no plugin host starts", path.display());
            return Err(unavailable("the Deno beside the daemon is not the pinned build: plugins are unavailable"));
        }
        *checked = Some(stamp);
        Ok(path)
    }
}

/// Writes the host library and the SDK's backend module under `runtime` (`<runtime>/deno-host/src/…`,
/// `<runtime>/sdk/src/plugin/…`, `<runtime>/sdk/src/plugin.gen.ts`), read only, unless they are already there as
/// built. Returns the folder.
pub fn write_runtime(runtime: &Path) -> std::io::Result<PathBuf> {
    let files = runtime_files();
    let same = files.iter().all(|(path, want)| fs::read(runtime.join(path)).ok().as_deref() == Some(want.as_ref()));
    if same && runtime.exists() {
        return Ok(runtime.to_path_buf());
    }
    if runtime.exists() {
        make_writable(runtime)?;
        fs::remove_dir_all(runtime)?;
    }
    let parent = runtime.parent().ok_or_else(|| std::io::Error::other("the runtime folder has no parent"))?;
    fs::DirBuilder::new().recursive(true).mode(0o700).create(parent)?;
    let tmp = parent.join(format!(
        ".{}.{}",
        runtime.file_name().and_then(|n| n.to_str()).unwrap_or("rt"),
        std::process::id()
    ));
    if tmp.exists() {
        make_writable(&tmp)?;
        fs::remove_dir_all(&tmp)?;
    }
    for (path, data) in &files {
        let path = tmp.join(path);
        fs::DirBuilder::new().recursive(true).mode(0o700).create(path.parent().expect("a file has a parent"))?;
        let mut out = fs::OpenOptions::new().write(true).create_new(true).mode(0o400).open(&path)?;
        out.write_all(data)?;
    }
    read_only(&tmp)?;
    fs::rename(&tmp, runtime)?;
    Ok(runtime.to_path_buf())
}

fn walk(dir: &Path, f: &mut dyn FnMut(&Path, bool) -> std::io::Result<()>) -> std::io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        // A link is never followed: a chmod through it would change what it points at.
        if kind.is_symlink() {
            continue;
        }
        let is_dir = kind.is_dir();
        if is_dir {
            f(&entry.path(), true)?;
            walk(&entry.path(), f)?;
        } else {
            f(&entry.path(), false)?;
        }
    }
    Ok(())
}

fn make_writable(dir: &Path) -> std::io::Result<()> {
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    walk(dir, &mut |p, is_dir| fs::set_permissions(p, fs::Permissions::from_mode(if is_dir { 0o700 } else { 0o600 })))
}

/// Folders 0500 (bottom up, so the walk can still enter them), files 0400.
fn read_only(dir: &Path) -> std::io::Result<()> {
    let mut dirs = Vec::new();
    walk(dir, &mut |p, is_dir| {
        if is_dir {
            dirs.push(p.to_path_buf());
            Ok(())
        } else {
            fs::set_permissions(p, fs::Permissions::from_mode(0o400))
        }
    })?;
    for d in dirs.iter().rev() {
        fs::set_permissions(d, fs::Permissions::from_mode(0o500))?;
    }
    fs::set_permissions(dir, fs::Permissions::from_mode(0o500))
}

/// A host's folder name: the plugin id, then `@<project>` for a project's host.
pub fn host_name(key: &HostKey) -> String {
    match &key.project {
        Some(p) => format!("{}@{}", key.plugin.0, p.0),
        None => key.plugin.0.clone(),
    }
}

/// Writes a host's own folder: `DENO_DIR` (written by Deno) and the import map, the folder itself read only (0500),
/// outside every grant.
pub fn write_host_dir(dirs: &Dirs) -> std::io::Result<()> {
    let host = &dirs.host_dir;
    if host.exists() {
        fs::set_permissions(host, fs::Permissions::from_mode(0o700))?;
    }
    fs::DirBuilder::new().recursive(true).mode(0o700).create(host)?;
    fs::DirBuilder::new().recursive(true).mode(0o700).create(dirs.deno_dir())?;
    let map = super::import_map(dirs).map_err(|e| std::io::Error::other(e.to_string()))?;
    let path = dirs.import_map();
    let _ = fs::remove_file(&path);
    let mut out =
        fs::OpenOptions::new().write(true).create_new(true).mode(0o400).custom_flags(libc::O_NOFOLLOW).open(&path)?;
    out.write_all(map.as_bytes())?;
    fs::set_permissions(host, fs::Permissions::from_mode(0o500))
}

/// A started Deno: its group is signalled until its leader is reaped.
struct DenoProcess {
    pid: i32,
    exit: watch::Sender<Option<Exit>>,
}

impl Process for DenoProcess {
    fn signal(&self, kill: bool) {
        // Only while the leader is unreaped: its pid (the group's id) cannot be reused before that.
        if self.exit.borrow().is_none() {
            // SAFETY: a signal to a process group this daemon started; no memory is passed.
            unsafe { libc::killpg(self.pid, if kill { libc::SIGKILL } else { libc::SIGTERM }) };
        }
    }

    fn exited(&self) -> BoxFuture<'static, Exit> {
        let mut rx = self.exit.subscribe();
        async move { rx.wait_for(Option::is_some).await.map(|e| e.unwrap_or_default()).unwrap_or_default() }.boxed()
    }
}

/// Waits for the leader without reaping it, kills what is left in its group (the pid cannot be reused while the
/// leader is a zombie), then reaps it.
fn wait_and_sweep(mut child: std::process::Child, exit: watch::Sender<Option<Exit>>) {
    let pid = child.id() as i32;
    // SAFETY: waitid on our own child with WNOWAIT leaves it to child.wait below; info is a zeroed out-parameter.
    unsafe {
        let mut info: libc::siginfo_t = std::mem::zeroed();
        while libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, libc::WEXITED | libc::WNOWAIT) == -1
            && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted
        {}
        libc::killpg(pid, libc::SIGKILL);
    }
    let status = child.wait().ok();
    use std::os::unix::process::ExitStatusExt;
    let got = status.map_or(Exit::default(), |s| Exit { code: s.code(), signal: s.signal() });
    exit.send_replace(Some(got));
}

/// Starts backends in the pinned Deno.
pub struct DenoLaunch {
    pub data: PathBuf,
    pub registry: Arc<dyn Registry>,
    pub clock: Arc<dyn Clock>,
    pub deno_path: Option<PathBuf>,
    pub heap_mb: Option<u32>,
    pub port: u16,
    pin: Pinned,
    runtime: Mutex<Option<PathBuf>>,
    logs: Mutex<HashMap<PluginId, Arc<Mutex<PluginLog>>>>,
}

impl DenoLaunch {
    pub fn new(data: PathBuf, registry: Arc<dyn Registry>, clock: Arc<dyn Clock>, port: u16) -> DenoLaunch {
        DenoLaunch {
            data,
            registry,
            clock,
            deno_path: None,
            heap_mb: None,
            port,
            pin: Pinned::default(),
            runtime: Mutex::default(),
            logs: Mutex::default(),
        }
    }

    /// Uses a host library already written at `dir` (tests add what is not built yet).
    pub fn with_runtime(mut self, dir: PathBuf) -> DenoLaunch {
        *self.runtime.get_mut().expect("runtime lock") = Some(dir);
        self
    }

    fn runtime(&self) -> Result<PathBuf, WireError> {
        let mut have = self.runtime.lock().expect("runtime lock");
        if let Some(p) = have.as_ref() {
            return Ok(p.clone());
        }
        let dir = agentloft_protocol::paths::plugin_dirs(&self.data).runtime.join(env!("CARGO_PKG_VERSION"));
        let dir =
            write_runtime(&dir).map_err(|e| unavailable(format!("the host library could not be written: {e}")))?;
        *have = Some(dir.clone());
        Ok(dir)
    }

    fn log(&self, plugin: &PluginId) -> Option<Arc<Mutex<PluginLog>>> {
        let mut logs = self.logs.lock().expect("logs lock");
        // Opened again when it was deleted meanwhile (an uninstall that deleted the plugin's data): a new install
        // never logs into the deleted file.
        if let Some(l) = logs.get(plugin)
            && l.lock().expect("log lock").is_current()
        {
            return Some(l.clone());
        }
        let dir = agentloft_protocol::paths::plugin_dirs(&self.data).logs;
        let log = Arc::new(Mutex::new(PluginLog::open(&dir, plugin).ok()?));
        logs.insert(plugin.clone(), log.clone());
        Some(log)
    }

    /// The folders of `key`'s host.
    pub fn dirs(&self, key: &HostKey, runtime: PathBuf) -> Result<Dirs, WireError> {
        let record = self.registry.record(&key.plugin).ok_or_else(|| unavailable("no such plugin"))?;
        let package = self.registry.package_dir(&key.plugin).ok_or_else(|| unavailable("the plugin has no package"))?;
        let data = self
            .registry
            .data_dir(&key.plugin, key.project.as_ref())
            .ok_or_else(|| unavailable("the plugin has no data folder"))?;
        let host_dir = agentloft_protocol::paths::plugin_dirs(&self.data).hosts.join(host_name(key));
        Ok(Dirs {
            main: package.join(&record.manifest.main),
            package,
            runtime,
            home: data.join(".home"),
            data: vec![data],
            host_dir,
        })
    }
}

impl Launch for DenoLaunch {
    fn note(&self, key: &HostKey, text: &str) {
        if let Some(log) = self.log(&key.plugin) {
            let host = key.project.as_ref().map(|p| p.0.as_str());
            log.lock().expect("log lock").write(self.clock.now(), host, Source::Agentloft, text);
        }
    }

    /// The hash of the Deno binary (80 MB: seconds in a debug build), and the host library on disk.
    fn prepare(&self) -> Result<(), WireError> {
        self.pin.find(self.deno_path.as_deref(), PINS)?;
        self.runtime().map(|_| ())
    }

    fn launch(&self, key: &HostKey) -> Result<Launched, WireError> {
        let deno = self.pin.find(self.deno_path.as_deref(), PINS)?;
        let runtime = self.runtime()?;
        let dirs = self.dirs(key, runtime)?;
        let failed = |what: &str, e: &dyn std::fmt::Display| unavailable(format!("{what}: {e}"));
        for d in &dirs.data {
            fs::DirBuilder::new().recursive(true).mode(0o700).create(d).map_err(|e| failed("the data folder", &e))?;
        }
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dirs.home)
            .map_err(|e| failed("the host's home", &e))?;
        write_host_dir(&dirs).map_err(|e| failed("the host's folder", &e))?;
        let hosts = allow_net(self.registry.as_ref(), key);
        let knobs = Knobs { heap_mb: self.heap_mb.unwrap_or(HEAP_MB), daemon_port: self.port };
        let flags = super::flags(&hosts, &dirs, knobs).map_err(|e| failed("the host's command line", &e))?;
        let tz = std::env::var("TZ").ok();
        let mut child = Command::new(&deno)
            .args(flags)
            .env_clear()
            .envs(super::env(&dirs, tz.as_deref()))
            .current_dir(&dirs.home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .spawn()
            .map_err(|e| failed("Deno did not start", &e))?;
        let pid = child.id();
        let (stdin, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
        let (Some(stdin), Some(stdout), Some(stderr)) = (stdin, stdout, stderr) else {
            unreachable!("all three are piped")
        };
        let exit = watch::channel(None).0;
        let process = Arc::new(DenoProcess { pid: pid as i32, exit: exit.clone() });
        let input = tokio::net::unix::pipe::Receiver::from_owned_fd(OwnedFd::from(stdout));
        let output = tokio::net::unix::pipe::Sender::from_owned_fd(OwnedFd::from(stdin));
        let (input, output) = match (input, output) {
            (Ok(i), Ok(o)) => (i, o),
            (Err(e), _) | (_, Err(e)) => {
                process.signal(true);
                std::thread::spawn(move || wait_and_sweep(child, exit));
                return Err(failed("the host's pipes", &e));
            }
        };
        std::thread::Builder::new()
            .name("plugin-wait".into())
            .spawn(move || wait_and_sweep(child, exit))
            .map_err(|e| failed("a thread", &e))?;
        let log = self.log(&key.plugin);
        let (clock, host) = (self.clock.clone(), key.project.as_ref().map(|p| p.0.clone()));
        let _ = std::thread::Builder::new().name("plugin-stderr".into()).spawn(move || {
            pump_stderr(stderr, log, clock, host);
        });
        Ok(Launched { input: Box::pin(input), output: Box::pin(output), pid: Some(pid), process })
    }
}

/// A host's stderr, line by line, into its plugin's log: never into the daemon's own.
fn pump_stderr(mut from: impl Read, log: Option<Arc<Mutex<PluginLog>>>, clock: Arc<dyn Clock>, host: Option<String>) {
    let mut pump = Pump::default();
    let mut buf = vec![0u8; 1 << 14];
    // One read's lines are one write, under the log's lock once.
    let put = |at, lines: Vec<(Source, String)>| {
        if let Some(log) = &log
            && !lines.is_empty()
        {
            log.lock().expect("log lock").write_lines(at, host.as_deref(), &lines);
        }
    };
    loop {
        match from.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let now = clock.now();
                put(now, pump.feed(now, &buf[..n]));
            }
        }
    }
    let now = clock.now();
    put(now, pump.finish(now));
}

/// Deno's net allow list for a backend: the manifest's hosts, and the hosts saved in its `$setting:` host fields
/// that Deno takes (a saved IP address, which a host field accepts and Deno's list does not, stays out rather than
/// failing the start). `public` goes through the daemon's fetch.
pub(crate) fn allow_net(registry: &dyn Registry, key: &HostKey) -> Vec<String> {
    let literal = registry
        .record(&key.plugin)
        .map(|r| crate::plugins::ports::literal_hosts(&r.manifest.capabilities.net))
        .unwrap_or_default();
    registry
        .net_hosts(&key.plugin, key.project.as_ref())
        .into_iter()
        .filter(|h| literal.contains(h) || super::host_ok(h))
        .collect()
}

#[cfg(test)]
mod tests;
