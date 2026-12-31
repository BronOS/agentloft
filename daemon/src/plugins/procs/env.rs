//! A plugin's child's environment and where its program is found (ADR 0024, "Processes"). The environment is an
//! allowlist: a few of the daemon's own names, the PATH of the person's login shell, the child's token and the data
//! folder, then the plugin's own map, whose names may not be `LD_*`, `DYLD_*`, `PATH` or `AGENTLOFT_*`. A program is
//! looked up only on that PATH's absolute entries, skipping any inside a folder a plugin can write or a project, and
//! its real path is checked against the same folders.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// The daemon's own variables a child gets (with every `LC_*`).
const PASSED: [&str; 9] = ["HOME", "USER", "LOGNAME", "SHELL", "LANG", "TZ", "TMPDIR", "TERM", "LC_ALL"];
/// How long the login shell may take to say its PATH.
pub const LOGIN_SHELL_WAIT: Duration = Duration::from_secs(2);
/// At most this many variables from a plugin, each name and value at most this long.
pub const MAX_VARS: usize = 64;
pub const MAX_NAME: usize = 128;
pub const MAX_VALUE: usize = 32 * 1024;

/// Why a plugin's map was refused (`badParams`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnvRefusal {
    /// Not `[A-Z_][A-Z0-9_]*`, or too long.
    BadName(String),
    /// `LD_*`, `DYLD_*`, `PATH` or `AGENTLOFT_*`.
    Reserved(String),
    /// A NUL, or too long.
    BadValue(String),
    TooMany,
}

impl std::fmt::Display for EnvRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EnvRefusal::BadName(n) => write!(f, "{n:?} is not a variable name ([A-Z_][A-Z0-9_]*)"),
            EnvRefusal::Reserved(n) => write!(f, "{n} is not a plugin's to set"),
            EnvRefusal::BadValue(n) => write!(f, "the value of {n} holds a NUL or is too long"),
            EnvRefusal::TooMany => write!(f, "more than {MAX_VARS} variables"),
        }
    }
}

pub(crate) fn reserved(name: &str) -> bool {
    name == "PATH" || name.starts_with("LD_") || name.starts_with("DYLD_") || name.starts_with("AGENTLOFT_")
}

pub(crate) fn good_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    name.len() <= MAX_NAME
        && bytes.next().is_some_and(|b| b.is_ascii_uppercase() || b == b'_')
        && bytes.all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}

/// The rules a plugin's map of variables meets, for its programs and for the agents an adapter starts: at most
/// [`MAX_VARS`] names, each `[A-Z_][A-Z0-9_]*` and not reserved, no value over [`MAX_VALUE`] or holding a NUL. A
/// refusal names the variable, never its value.
pub(crate) fn check_names(plugin: &BTreeMap<String, String>) -> Result<(), EnvRefusal> {
    if plugin.len() > MAX_VARS {
        return Err(EnvRefusal::TooMany);
    }
    for (name, value) in plugin {
        if !good_name(name) {
            return Err(EnvRefusal::BadName(name.clone()));
        }
        if reserved(name) {
            return Err(EnvRefusal::Reserved(name.clone()));
        }
        if value.len() > MAX_VALUE || value.contains('\0') {
            return Err(EnvRefusal::BadValue(name.clone()));
        }
    }
    Ok(())
}

/// What every child of a daemon gets, read once at start.
#[derive(Debug, Clone)]
pub struct BaseEnv {
    /// The daemon's own variables that a child may see.
    pub passed: Vec<(OsString, OsString)>,
    /// The login shell's PATH (else the daemon's): what a terminal outside agentloft finds programs on, and a plugin.
    pub path: OsString,
    /// The same with [`own_bin`] at its end: where the agents' programs are looked for, and what their tabs have.
    pub agents_path: OsString,
}

/// Where the makers' installers put an agent's program, from the home folder. A fresh system's shell does not look there.
pub const OWN_BIN: &str = ".local/bin";

/// The person's own folder for programs.
pub fn own_bin() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from).filter(|h| h.is_absolute()).map(|h| h.join(OWN_BIN))
}

/// `path` with `dir` at its end, unless it is there already: what the person's shell finds first stays first.
pub fn last_on(path: &std::ffi::OsStr, dir: &Path) -> OsString {
    if std::env::split_paths(path).any(|p| p == dir) {
        return path.to_owned();
    }
    let all = std::env::split_paths(path).filter(|p| !p.as_os_str().is_empty()).chain([dir.to_path_buf()]);
    std::env::join_paths(all).unwrap_or_else(|_| path.to_owned())
}

impl BaseEnv {
    /// Picks the passed names out of `vars` (the daemon's environment).
    pub fn new(vars: impl IntoIterator<Item = (OsString, OsString)>, path: OsString) -> BaseEnv {
        let passed = vars
            .into_iter()
            .filter(|(k, _)| k.to_str().is_some_and(|k| PASSED.contains(&k) || k.starts_with("LC_")))
            .collect();
        BaseEnv { passed, agents_path: path.clone(), path }
    }

    /// With `dir` at the end of the agents' PATH.
    pub fn and_last(mut self, dir: Option<PathBuf>) -> BaseEnv {
        if let Some(dir) = dir {
            self.agents_path = last_on(&self.path, &dir);
        }
        self
    }

    /// The same, whose programs are found on the agents' PATH: for the bundled adapters alone.
    pub fn for_agents(&self) -> BaseEnv {
        BaseEnv { path: self.agents_path.clone(), ..self.clone() }
    }
}

/// A child's whole environment (it starts from an empty one).
pub fn child_env(
    base: &BaseEnv,
    plugin: &BTreeMap<String, String>,
    token: &str,
    data_dir: &Path,
) -> Result<Vec<(OsString, OsString)>, EnvRefusal> {
    check_names(plugin)?;
    let mut env: BTreeMap<OsString, OsString> = base.passed.iter().cloned().collect();
    env.insert("PATH".into(), base.path.clone());
    env.extend(plugin.iter().map(|(k, v)| (k.into(), v.into())));
    env.insert("AGENTLOFT_TOKEN".into(), token.into());
    env.insert("AGENTLOFT_DATA_DIR".into(), data_dir.as_os_str().to_owned());
    Ok(env.into_iter().collect())
}

/// The PATH the person's login shell sets: `shell -l -i -c` printing it between two markers, stdin `/dev/null`,
/// `TERM=dumb`, killed (its whole group) after `wait`. None when it fails, prints no markers, or takes too long.
pub fn login_path(shell: &Path, env: &[(OsString, OsString)], wait: Duration) -> Option<OsString> {
    let marker = format!("__agentloft_path_{:016x}__", rand::random::<u64>());
    let script = format!("printf '%s%s%s' {marker} \"$PATH\" {marker}");
    let mut child = Command::new(shell)
        .args(["-l", "-i", "-c", &script])
        .env_clear()
        .envs(env.iter().cloned())
        .env("TERM", "dumb")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .ok()?;
    let pid = child.id() as libc::pid_t;
    let mut stdout = child.stdout.take()?;
    // Read on a thread and look for the markers as bytes come: something an rc file started may hold stdout open
    // long after the shell said its PATH and left, even outside the shell's group.
    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        while let Ok(n) = stdout.read(&mut buf) {
            if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    let deadline = Instant::now() + wait;
    let mut out = Vec::new();
    let found = loop {
        if let Some(path) = marked(&out, marker.as_bytes()) {
            break Some(path.to_vec());
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() || out.len() > 1 << 20 {
            break None;
        }
        match rx.recv_timeout(left.min(Duration::from_millis(50))) {
            Ok(bytes) => out.extend(bytes),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                break marked(&out, marker.as_bytes()).map(<[u8]>::to_vec);
            }
        }
    };
    // The shell's group goes either way.
    // SAFETY: killpg on the group we created; ESRCH when it is already gone.
    unsafe { libc::killpg(pid, libc::SIGKILL) };
    let _ = child.wait();
    found.filter(|p| !p.is_empty()).map(|p| OsString::from(String::from_utf8_lossy(&p).into_owned()))
}

/// The bytes between the first two markers.
fn marked<'a>(out: &'a [u8], marker: &[u8]) -> Option<&'a [u8]> {
    let find = |hay: &[u8]| hay.windows(marker.len()).position(|w| w == marker);
    let start = find(out)? + marker.len();
    let len = find(&out[start..])?;
    Some(&out[start..start + len])
}

/// The PATH's entries a program may be found in: absolute, each once, none inside `fenced`.
pub fn entries(path: &std::ffi::OsStr, fenced: &[PathBuf]) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    for entry in std::env::split_paths(path) {
        if entry.is_absolute() && !inside(&entry, fenced) && !out.contains(&entry) {
            out.push(entry);
        }
    }
    out
}

/// Where `name` (a bare name) is found on `entries`: the first executable file, by its real path, if that real path
/// is not inside `fenced` either.
pub fn which(name: &str, entries: &[PathBuf], fenced: &[PathBuf]) -> Option<PathBuf> {
    if name.is_empty() || name.contains('/') || name == "." || name == ".." {
        return None;
    }
    for entry in entries {
        let Ok(real) = std::fs::canonicalize(entry.join(name)) else { continue };
        let Ok(meta) = std::fs::metadata(&real) else { continue };
        if meta.is_file() && meta.permissions().mode() & 0o111 != 0 {
            return (!inside(&real, fenced)).then_some(real);
        }
    }
    None
}

/// An absolute run entry as it may run: its real path, an executable file, not inside `fenced`.
pub fn absolute(path: &Path, fenced: &[PathBuf]) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    let real = std::fs::canonicalize(path).ok()?;
    let meta = std::fs::metadata(&real).ok()?;
    (meta.is_file() && meta.permissions().mode() & 0o111 != 0 && !inside(&real, fenced) && !inside(path, fenced))
        .then_some(real)
}

/// Whether `path` is one of `folders` or inside one, compared both as given and by real path.
pub(crate) fn inside(path: &Path, folders: &[PathBuf]) -> bool {
    let real = std::fs::canonicalize(path).ok();
    folders.iter().any(|f| {
        let f_real = std::fs::canonicalize(f).ok();
        path.starts_with(f)
            || f_real.as_ref().is_some_and(|fr| path.starts_with(fr))
            || real.as_ref().is_some_and(|r| r.starts_with(f) || f_real.as_ref().is_some_and(|fr| r.starts_with(fr)))
    })
}

/// Writes an executable file for a test. A child process writes it, never this one: a program another test starts
/// while this process holds the file open for writing inherits that handle until it execs, and running the file
/// meanwhile fails "text file busy" (seen 6 times in 400 with `std::fs::write` beside a thread starting programs; 0
/// this way).
#[cfg(test)]
pub(crate) fn write_executable(path: &Path, text: &str) {
    use std::io::Write;
    let mut writer = std::process::Command::new("sh")
        .args(["-c", "cat > \"$0\" && chmod 755 \"$0\""])
        .arg(path)
        .stdin(std::process::Stdio::piped())
        .spawn()
        .expect("sh");
    writer.stdin.take().expect("stdin").write_all(text.as_bytes()).expect("written");
    assert!(writer.wait().expect("waited").success(), "writing {}", path.display());
}

#[cfg(test)]
mod tests;
