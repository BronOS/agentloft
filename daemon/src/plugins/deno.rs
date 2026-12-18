//! How a plugin host's Deno is started (ADR 0026): one pure function from the approved grants to the command line,
//! the environment and the import map. Nothing here reads the manifest on disk, the network or the clock, so the same
//! grants always give the same flags (a snapshot per manifest) and no input can produce a forbidden flag (a property
//! test).
//!
//! What the flags hold, measured on Deno 2.9.9:
//! - Nothing is fetched or configured: `--no-remote --no-npm --no-config --cached-only --no-prompt`. A bare
//!   `--deny-import` does nothing, so it is never used.
//! - Imports are fenced by a fixed import map: every `file:///` URL maps to a blocked prefix, and only the package
//!   folder and the host library map to themselves. Static and literal dynamic imports skip the read check, the map
//!   does not.
//! - Reads: the package, the host library and the host's own data folders. Writes: the data folders only. No grant
//!   names a project or any other folder: project files go through the daemon.
//! - Net: the approved host names, always with the deny list (loopback, the private and link-local IPv4 ranges,
//!   `localhost`, `[::1]`, the unspecified `[::]`, the daemon's port). Deno checks the IPv4 ranges again after DNS and on every redirect, and
//!   maps `::ffff:a.b.c.d` to the IPv4 address before checking; IPv6 ranges cannot be listed, only single hosts.
//! - The heap is capped; a host past it exits 133, which the supervisor counts as a crash.

pub mod launch;

use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// The heap cap, in MiB, when no test knob sets another.
pub const HEAP_MB: u32 = 256;

/// The address an import outside the package or the host library is sent to: no such folder exists, so the import
/// fails with "Module not found".
pub const BLOCKED: &str = "file:///__agentloft_blocked__/";

/// The specifier a plugin imports the backend API by, mapped to the host library's `ctx` entry.
pub const API_SPECIFIER: &str = "agentloft:plugin";

/// What a host never gets, whatever its grants: checked by the property test against every command line.
pub const NEVER: &[&str] = &[
    "--allow-all",
    "-A",
    "--allow-run",
    "--allow-ffi",
    "--allow-sys",
    "--allow-env",
    "--allow-import",
    "--allow-scripts",
    "--inspect",
    "--inspect-brk",
    "--inspect-wait",
    "--unstable",
    "--location",
    "--reload",
    "--deny-import",
];

/// Always denied, whatever hosts are allowed (the daemon's own port is added by [`deny_net`]).
pub const DENY_NET: &[&str] = &[
    "127.0.0.0/8",
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "169.254.0.0/16",
    "100.64.0.0/10",
    "0.0.0.0/8",
    "localhost",
    "[::1]",
    "[::ffff:127.0.0.1]",
    // The unspecified address: a connect to it lands on this machine (on Linux, `::1`).
    "[::]",
    "[::ffff:0.0.0.0]",
];

/// The folders a host's command line names. All absolute.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Dirs {
    /// The installed package (read only, never changed).
    pub package: PathBuf,
    /// The plugin's `main`, inside the package.
    pub main: PathBuf,
    /// The host library's root, written by the daemon at start (read only).
    pub runtime: PathBuf,
    /// The host's own data folders: read and write.
    pub data: Vec<PathBuf>,
    /// `HOME` for Deno: inside the data folder.
    pub home: PathBuf,
    /// `DENO_DIR` and the import map: outside every grant, so the host cannot rewrite its own fence.
    pub host_dir: PathBuf,
}

impl Dirs {
    /// The host library's entry point: what Deno runs.
    pub fn entry(&self) -> PathBuf {
        self.runtime.join("deno-host/src/main.ts")
    }

    /// The backend API module a plugin imports as [`API_SPECIFIER`]: the SDK's (`definePlugin`, `AgentloftError`),
    /// the same file the host library's `ctx` imports.
    pub fn api(&self) -> PathBuf {
        self.runtime.join("sdk/src/plugin/index.ts")
    }

    pub fn import_map(&self) -> PathBuf {
        self.host_dir.join("import-map.json")
    }

    pub fn deno_dir(&self) -> PathBuf {
        self.host_dir.join("deno")
    }
}

/// The few values a test may change (debug builds only) and the daemon's port.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Knobs {
    pub heap_mb: u32,
    /// The daemon's TCP port, denied by name and address.
    pub daemon_port: u16,
}

/// Why no command line was made: the host is not started.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// An approved host that is not a DNS name with an optional port.
    BadHost(String),
    /// A folder that is relative, not UTF-8, or holds a character the flag syntax cannot carry.
    BadPath(PathBuf),
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Refusal::BadHost(h) => write!(f, "not a host name: {h:?}"),
            Refusal::BadPath(p) => write!(f, "a folder Deno cannot be given: {}", p.display()),
        }
    }
}

/// Deno's arguments (after the program) for a host with the approved net `hosts` (names, each with an optional port;
/// `public` and setting keys resolved by the caller: only names reach here), its folders and the knobs.
pub fn flags(hosts: &[String], dirs: &Dirs, knobs: Knobs) -> Result<Vec<OsString>, Refusal> {
    let mut hosts: Vec<String> = hosts.iter().map(|h| host(h)).collect::<Result<_, _>>()?;
    hosts.sort();
    hosts.dedup();
    let mut read = vec![path(&dirs.package)?, path(&dirs.runtime)?];
    let mut write = Vec::new();
    for d in &dirs.data {
        read.push(path(d)?);
        write.push(path(d)?);
    }
    path(&dirs.main)?;
    path(&dirs.host_dir)?;

    let mut args: Vec<String> =
        ["run", "--no-prompt", "--no-remote", "--no-npm", "--no-config", "--cached-only", "--no-lock"]
            .iter()
            .map(|s| s.to_string())
            .collect();
    args.push(format!("--import-map={}", path(&dirs.import_map())?));
    args.push(format!("--v8-flags=--max-old-space-size={}", knobs.heap_mb));
    args.push(format!("--allow-read={}", read.join(",")));
    if !write.is_empty() {
        args.push(format!("--allow-write={}", write.join(",")));
    }
    if !hosts.is_empty() {
        args.push(format!("--allow-net={}", hosts.join(",")));
    }
    args.push(format!("--deny-net={}", deny_net(knobs.daemon_port).join(",")));
    args.push(path(&dirs.entry())?);
    args.push(file_url(&dirs.main)?);
    Ok(args.into_iter().map(OsString::from).collect())
}

/// The whole deny list for a daemon on `port`.
pub fn deny_net(port: u16) -> Vec<String> {
    let mut list: Vec<String> = DENY_NET.iter().map(|s| s.to_string()).collect();
    list.push(format!("127.0.0.1:{port}"));
    list.push(format!("[::1]:{port}"));
    list
}

/// The environment Deno starts with: nothing of the daemon's (`env -i`), only these.
pub fn env(dirs: &Dirs, tz: Option<&str>) -> Vec<(OsString, OsString)> {
    let mut env: Vec<(OsString, OsString)> = vec![
        ("HOME".into(), dirs.home.clone().into_os_string()),
        ("DENO_DIR".into(), dirs.deno_dir().into_os_string()),
        ("DENO_NO_UPDATE_CHECK".into(), "1".into()),
        // A package.json in the plugin's folder (or above it) changes nothing: --no-config does not cover it.
        ("DENO_NO_PACKAGE_JSON".into(), "1".into()),
        ("NO_COLOR".into(), "1".into()),
    ];
    if let Some(tz) = tz.filter(|tz| !tz.is_empty() && tz.len() <= 64 && !tz.contains('\0')) {
        env.push(("TZ".into(), tz.into()));
    }
    env
}

/// The import map: every `file:///` URL goes to [`BLOCKED`] but the package's and the host library's own, and the
/// backend API's specifier names the host library's module.
pub fn import_map(dirs: &Dirs) -> Result<String, Refusal> {
    let package = folder_url(&dirs.package)?;
    let runtime = folder_url(&dirs.runtime)?;
    let api = file_url(&dirs.api())?;
    let mut imports = serde_json::Map::new();
    imports.insert(API_SPECIFIER.into(), api.into());
    imports.insert("file:///".into(), BLOCKED.into());
    imports.insert(package.clone(), package.into());
    imports.insert(runtime.clone(), runtime.into());
    Ok(serde_json::to_string_pretty(&serde_json::json!({ "imports": imports })).expect("a map of strings serialises"))
}

/// A host as Deno's `--allow-net` takes it, lower-cased: a DNS name of letters, digits and hyphens with at least one
/// dot and a last label that is not all digits (so never an address), and an optional port.
/// Whether Deno's allow list takes `entry` as a host.
pub(crate) fn host_ok(entry: &str) -> bool {
    host(entry).is_ok()
}

fn host(entry: &str) -> Result<String, Refusal> {
    let bad = || Refusal::BadHost(entry.to_string());
    let (name, port) = match entry.rsplit_once(':') {
        Some((name, port)) => (name, Some(port)),
        None => (entry, None),
    };
    if let Some(port) = port {
        let ok = !port.is_empty()
            && port.len() <= 5
            && port.bytes().all(|b| b.is_ascii_digit())
            && !port.starts_with('0')
            && port.parse::<u32>().is_ok_and(|p| (1..=65535).contains(&p));
        if !ok {
            return Err(bad());
        }
    }
    let name = name.to_ascii_lowercase();
    let labels: Vec<&str> = name.split('.').collect();
    let label_ok = |l: &&str| {
        !l.is_empty()
            && l.len() <= 63
            && l.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && !l.starts_with('-')
            && !l.ends_with('-')
    };
    let last_numeric = labels.last().is_some_and(|l| l.bytes().all(|b| b.is_ascii_digit()));
    if name.len() > 253 || labels.len() < 2 || !labels.iter().all(label_ok) || last_numeric {
        return Err(bad());
    }
    Ok(match port {
        Some(port) => format!("{name}:{port}"),
        None => name,
    })
}

/// A folder or file as a flag value: absolute, UTF-8, and free of the comma (Deno's list separator) and control
/// characters.
fn path(p: &Path) -> Result<String, Refusal> {
    let s = p.to_str().filter(|s| p.is_absolute() && !s.contains(',') && !s.chars().any(char::is_control));
    s.map(str::to_string).ok_or_else(|| Refusal::BadPath(p.to_path_buf()))
}

/// A folder's `file://` URL, ending in `/` so it is a prefix in the import map.
fn folder_url(p: &Path) -> Result<String, Refusal> {
    let mut url = file_url(p)?;
    if !url.ends_with('/') {
        url.push('/');
    }
    Ok(url)
}

/// A path's `file://` URL, encoded as Deno encodes a module's path (the URL standard's path segment set: controls,
/// space, `"`, `#`, `<`, `>`, `?`, `\``, `{`, `}`, `%` and every byte above ASCII), so the import map's prefixes match
/// the URLs Deno makes.
fn file_url(p: &Path) -> Result<String, Refusal> {
    let s = path(p)?;
    let mut url = String::from("file://");
    for b in s.bytes() {
        let keep = b.is_ascii_graphic() && !matches!(b, b'"' | b'#' | b'<' | b'>' | b'?' | b'`' | b'{' | b'}' | b'%');
        if keep {
            url.push(b as char);
        } else {
            url.push_str(&format!("%{b:02X}"));
        }
    }
    Ok(url)
}

#[cfg(test)]
pub(crate) mod tests;
