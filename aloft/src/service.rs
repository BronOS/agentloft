//! `aloft service install | uninstall | status`: the daemon as a login service of this user, a launchd agent on macOS
//! and a systemd user unit on Linux. It runs as the local shell: an agent's token is refused before anything is read,
//! and no protocol method writes a unit.
//!
//! The file is written atomically (a private temporary file, then a rename), at 0644, never through a symlink, with an
//! absolute `ExecStart` and no secret. It never names a data folder: a service always uses the real one, so a
//! throwaway folder (`AGENTLOFT_DATA_DIR`) neither installs nor removes one. A file at that path that this command did not
//! write (no marker line, another owner, a link) is never overwritten or removed.
//!
//! Removing the service stops nothing: the running daemon goes on until the next login.
//!
//! The service manager and the folders ([`Dirs`]) are passed in, so the tests touch neither.

use std::io::{Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

/// The launchd label, and the daemon's bundle id (`daemon/Info.plist`).
pub const LABEL: &str = "dev.agentloft.daemon";
/// The systemd unit's name.
pub const UNIT: &str = "agentloft.service";
/// The line that makes a file ours. Anything without it is someone else's.
pub const MARKER: &str = "Written by `aloft service install`; `aloft service uninstall` removes it.";

const LAUNCHCTL: &str = "/bin/launchctl";
const SYSTEMCTL: &str = "/usr/bin/systemctl";
/// What the login shell prints before its `PATH`, so anything a profile prints first is skipped.
const PATH_MARK: &str = "agentloft-path:";

/// Runs a service manager's command: a fixed absolute program and its arguments, never a shell. Faked in tests.
pub trait Manager {
    fn run(&self, program: &str, args: &[&str]) -> Result<Output, String>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Os {
    Mac,
    Linux,
}

impl Os {
    /// This system, when the service is built for it.
    pub fn current() -> Option<Os> {
        if cfg!(target_os = "macos") {
            Some(Os::Mac)
        } else if cfg!(target_os = "linux") {
            Some(Os::Linux)
        } else {
            None
        }
    }
}

/// What the file depends on besides the daemon's path.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Session {
    /// Linux: `graphical-session.target` is active, so the unit starts after the desktop has exported its environment
    /// (the display, the session bus) to the user manager. Without one (a server) it starts with `default.target`.
    pub graphical: bool,
    /// macOS: the login shell's `PATH`, since launchd's own is `/usr/bin:/bin:/usr/sbin:/sbin`.
    pub path: Option<String>,
    /// Linux: the person's own `XDG_DATA_HOME`. The user manager may not have it, and the service would then keep its
    /// data in another folder than the one `aloft` looks in.
    pub data_home: Option<String>,
}

/// Who wrote the file at the service's path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileState {
    Ours,
    Foreign,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Status {
    pub file: FileState,
    pub running: bool,
}

impl Status {
    /// One JSON line: `{"file":"ours","running":true}`. The desktop app reads it.
    pub fn json(&self) -> String {
        let file = match self.file {
            FileState::Ours => "ours",
            FileState::Foreign => "foreign",
            FileState::None => "none",
        };
        format!("{{\"file\":\"{file}\",\"running\":{}}}", self.running)
    }
}

/// Why `aloft service <command>` must not run at all, given which variables are set. Checked before anything else.
pub fn refusal(command: &str, set: impl Fn(&str) -> bool) -> Option<&'static str> {
    if set("AGENTLOFT_TOKEN") {
        return Some("an agent cannot change the service: run this in your own terminal, not in an agentloft tab");
    }
    if (command == "install" || command == "uninstall") && set(agentloft_protocol::paths::DATA_DIR_VAR) {
        return Some(
            "AGENTLOFT_DATA_DIR is set: the service belongs to the real data folder, so another one neither installs nor removes it",
        );
    }
    None
}

/// The folders the service's files go in: the home folder, and the user's configuration folder (systemd's user units
/// are under it).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Dirs {
    pub home: PathBuf,
    pub config: PathBuf,
}

impl Dirs {
    /// `XDG_CONFIG_HOME` when it is set to an absolute path (a relative one is ignored, as the XDG rules say), else
    /// `~/.config`.
    pub fn new(home: &Path, xdg_config_home: Option<&std::ffi::OsStr>) -> Dirs {
        let config = xdg_config_home.map(PathBuf::from).filter(|c| c.is_absolute());
        Dirs { home: home.to_path_buf(), config: config.unwrap_or_else(|| home.join(".config")) }
    }

    /// The folders of a home with no `XDG_CONFIG_HOME`.
    pub fn at(home: &Path) -> Dirs {
        Dirs::new(home, None)
    }
}

/// Where the file goes, and its bytes.
pub fn file(os: Os, dirs: &Dirs, daemon: &Path, s: &Session) -> (PathBuf, String) {
    match os {
        Os::Mac => (plist_path(&dirs.home), plist(&dirs.home, daemon, s.path.as_deref())),
        Os::Linux => (unit_path(dirs), unit(daemon, s)),
    }
}

fn plist_path(home: &Path) -> PathBuf {
    home.join("Library/LaunchAgents").join(format!("{LABEL}.plist"))
}

fn unit_path(dirs: &Dirs) -> PathBuf {
    dirs.config.join("systemd/user").join(UNIT)
}

fn logs(home: &Path) -> PathBuf {
    home.join("Library/Logs/agentloft")
}

fn plist(home: &Path, daemon: &Path, path: Option<&str>) -> String {
    let log = xml(&logs(home).join("daemon.log").to_string_lossy());
    let path = match path {
        Some(p) => format!("\n        <key>PATH</key>\n        <string>{}</string>", xml(p)),
        None => String::new(),
    };
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- {MARKER} -->
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>{LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>{daemon}</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>AGENTLOFT_SERVICE</key>
        <string>1</string>{path}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>
    <key>ProcessType</key>
    <string>Interactive</string>
    <key>Umask</key>
    <integer>63</integer>
    <key>StandardOutPath</key>
    <string>{log}</string>
    <key>StandardErrorPath</key>
    <string>{log}</string>
</dict>
</plist>
"#,
        daemon = xml(&daemon.to_string_lossy()),
    )
}

fn unit(daemon: &Path, s: &Session) -> String {
    let data_home =
        s.data_home.as_ref().map(|d| format!("Environment={}\n", systemd_word(&format!("XDG_DATA_HOME={d}"))));
    let target = if s.graphical { "graphical-session.target" } else { "default.target" };
    format!(
        "# {MARKER}
[Unit]
Description=agentloft daemon
After={target}

[Service]
Type=simple
ExecStart={exec}
Environment=AGENTLOFT_SERVICE=1
{data_home}Restart=on-failure
RestartPreventExitStatus=2
UMask=0077

[Install]
WantedBy={target}
",
        exec = systemd_word(&daemon.to_string_lossy()),
        data_home = data_home.unwrap_or_default(),
    )
}

fn xml(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

/// The executable's word of a systemd command line: quoted, with its own escapes, so a space or `%` stays part of
/// the path. A `$` stays as it is: systemd expands variables in the arguments only, so `$$` here would be two.
fn systemd_word(s: &str) -> String {
    let inner = s.replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%");
    format!("\"{inner}\"")
}

/// The daemon's path must be absolute, plain text, and an existing file.
fn check_daemon(daemon: &Path) -> Result<(), String> {
    let text = daemon.to_str().ok_or_else(|| format!("{}: not a UTF-8 path", daemon.display()))?;
    if !daemon.is_absolute() {
        return Err(format!("{text}: the daemon's path must be absolute"));
    }
    if text.chars().any(char::is_control) {
        return Err("the daemon's path has a control character".into());
    }
    if !daemon.is_file() {
        return Err(format!("{text}: no daemon there (build it, or pass --daemon <path>)"));
    }
    Ok(())
}

fn my_uid() -> u32 {
    // SAFETY: getuid has no preconditions and cannot fail.
    unsafe { libc::getuid() }
}

/// Who wrote `path`: ours only when it is a regular file of this user, read without following a link, that carries
/// the marker line near its top.
pub fn state(path: &Path) -> Result<FileState, String> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(FileState::None),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    if !meta.file_type().is_file() || meta.uid() != my_uid() {
        return Ok(FileState::Foreign);
    }
    let mut text = String::new();
    let opened = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(path);
    match opened.and_then(|mut f| f.read_to_string(&mut text)) {
        Ok(_) if text.lines().take(4).any(|l| l.contains(MARKER)) => Ok(FileState::Ours),
        Ok(_) => Ok(FileState::Foreign),
        // Not text, or replaced by a link since: not ours either way.
        Err(_) => Ok(FileState::Foreign),
    }
}

fn foreign(path: &Path) -> String {
    format!(
        "{} exists and was not written by aloft; it is left alone (move it away yourself to install agentloft's)",
        path.display()
    )
}

/// Writes `bytes` to `path` at 0644 through a new private file beside it, then a rename: either the whole file is
/// there or nothing changed. The temporary file never outlives a failure.
fn write_atomic(path: &Path, bytes: &str) -> Result<(), String> {
    let dir = path.parent().ok_or_else(|| format!("{}: no folder", path.display()))?;
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = dir.join(format!(".{name}.{}.tmp", std::process::id()));
    let result = (|| {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&tmp)
            .map_err(|e| format!("{}: {e}", tmp.display()))?;
        f.write_all(bytes.as_bytes()).map_err(|e| format!("{}: {e}", tmp.display()))?;
        f.set_permissions(std::fs::Permissions::from_mode(0o644)).map_err(|e| format!("{}: {e}", tmp.display()))?;
        f.sync_all().map_err(|e| format!("{}: {e}", tmp.display()))?;
        std::fs::rename(&tmp, path).map_err(|e| format!("{}: {e}", path.display()))
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

fn ok(out: Result<Output, String>, what: &str) -> Result<Output, String> {
    let out = out?;
    if out.status.success() {
        return Ok(out);
    }
    let said = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(if said.is_empty() { format!("{what} failed ({})", out.status) } else { format!("{what} failed: {said}") })
}

/// Installs the service and starts it. Beside a daemon that already runs, the new one says so and exits 0, so neither
/// manager loops. After a failure the file is as it was before: gone, or the earlier one of ours.
pub fn install(os: Os, dirs: &Dirs, daemon: &Path, s: &Session, m: &dyn Manager) -> Result<(), String> {
    check_daemon(daemon)?;
    let (path, bytes) = file(os, dirs, daemon, s);
    if state(&path)? == FileState::Foreign {
        return Err(foreign(&path));
    }
    let dir = path.parent().ok_or_else(|| format!("{}: no folder", path.display()))?;
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    if os == Os::Mac {
        let logs = logs(&dirs.home);
        std::fs::create_dir_all(&logs).map_err(|e| format!("{}: {e}", logs.display()))?;
        std::fs::set_permissions(&logs, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("{}: {e}", logs.display()))?;
    }
    let before = std::fs::read_to_string(&path).ok();
    write_atomic(&path, &bytes)?;
    if let Err(e) = activate(os, &path, m) {
        if state(&path) == Ok(FileState::Ours) {
            let _ = match before {
                Some(before) => write_atomic(&path, &before),
                None => std::fs::remove_file(&path).map_err(|e| e.to_string()),
            };
        }
        return Err(e);
    }
    Ok(())
}

/// The service's file as it is, when it is ours.
pub fn written(os: Os, dirs: &Dirs) -> Option<String> {
    let path = match os {
        Os::Mac => plist_path(&dirs.home),
        Os::Linux => unit_path(dirs),
    };
    (state(&path) == Ok(FileState::Ours)).then(|| std::fs::read_to_string(&path).ok()).flatten()
}

/// Whether the user's service manager answers at all, before anything is stopped for it.
pub fn answers(os: Os, m: &dyn Manager) -> Result<(), String> {
    match os {
        Os::Mac => ok(m.run(LAUNCHCTL, &["print", &format!("gui/{}", my_uid())]), "launchctl print"),
        Os::Linux => ok(m.run(SYSTEMCTL, &["--user", "daemon-reload"]), "systemctl daemon-reload"),
    }
    .map(|_| ())
}

/// Whether systemd has given up starting the service. launchd never does.
pub fn gave_up(os: Os, m: &dyn Manager) -> bool {
    if os == Os::Mac {
        return false;
    }
    m.run(SYSTEMCTL, &["--user", "is-failed", UNIT])
        .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).trim() == "failed")
}

/// The service as it was before an update that did not start: its file, and its daemon.
pub fn put_back(os: Os, dirs: &Dirs, before: &str, m: &dyn Manager) -> Result<(), String> {
    if os == Os::Mac {
        write_atomic(&plist_path(&dirs.home), before)?;
        return restart(os, dirs, m);
    }
    let path = unit_path(dirs);
    write_atomic(&path, before)?;
    // The new one may have used up the starts systemd allows.
    let _ = m.run(SYSTEMCTL, &["--user", "stop", UNIT]);
    let _ = m.run(SYSTEMCTL, &["--user", "reset-failed", UNIT]);
    activate(Os::Linux, &path, m)
}

/// Ends the service's daemon and starts it again, from the file as it is now.
pub fn restart(os: Os, dirs: &Dirs, m: &dyn Manager) -> Result<(), String> {
    if os == Os::Linux {
        return ok(m.run(SYSTEMCTL, &["--user", "restart", UNIT]), "systemctl restart").map(|_| ());
    }
    // launchd reads a file only when it loads it, and a job it unloads is gone a moment after `bootout` returns: until
    // then it refuses to load it again.
    let job = format!("gui/{}/{LABEL}", my_uid());
    let _ = m.run(LAUNCHCTL, &["bootout", &job]);
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let loaded = m.run(LAUNCHCTL, &["print", &job]).is_ok_and(|o| o.status.success());
        let tried =
            if loaded { Err("launchd did not let go of it".into()) } else { activate(os, &plist_path(&dirs.home), m) };
        if tried.is_ok() || Instant::now() >= deadline {
            return tried;
        }
        std::thread::sleep(Duration::from_millis(300));
    }
}

fn activate(os: Os, path: &Path, m: &dyn Manager) -> Result<(), String> {
    match os {
        Os::Mac => {
            let domain = format!("gui/{}", my_uid());
            // Still loaded from before an uninstall (which stops nothing): the new file counts from the next login.
            let loaded = m.run(LAUNCHCTL, &["print", &format!("{domain}/{LABEL}")]).is_ok_and(|o| o.status.success());
            if !loaded {
                ok(m.run(LAUNCHCTL, &["bootstrap", &domain, &path.to_string_lossy()]), "launchctl bootstrap")?;
            }
        }
        Os::Linux => {
            ok(m.run(SYSTEMCTL, &["--user", "daemon-reload"]), "systemctl daemon-reload")?;
            // reenable: a target that changed since the last install loses its old link.
            ok(m.run(SYSTEMCTL, &["--user", "reenable", UNIT]), "systemctl reenable")?;
            ok(m.run(SYSTEMCTL, &["--user", "start", UNIT]), "systemctl start")?;
        }
    }
    Ok(())
}

/// Removes the service from the next login on. It stops nothing: the daemon that runs goes on until then. `Ok(false)`
/// when there was nothing to remove.
pub fn uninstall(os: Os, dirs: &Dirs, m: &dyn Manager) -> Result<bool, String> {
    let path = match os {
        Os::Mac => plist_path(&dirs.home),
        Os::Linux => unit_path(dirs),
    };
    match state(&path)? {
        FileState::None => return Ok(false),
        FileState::Foreign => return Err(foreign(&path)),
        FileState::Ours => {}
    }
    if os == Os::Linux {
        // `disable`, never `--now`: the links go, the running daemon stays.
        ok(m.run(SYSTEMCTL, &["--user", "disable", UNIT]), "systemctl disable")?;
    }
    std::fs::remove_file(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    if os == Os::Linux {
        ok(m.run(SYSTEMCTL, &["--user", "daemon-reload"]), "systemctl daemon-reload")?;
    }
    Ok(true)
}

/// Whether the file is ours, and whether the manager runs the service now.
pub fn status(os: Os, dirs: &Dirs, m: &dyn Manager) -> Status {
    let path = match os {
        Os::Mac => plist_path(&dirs.home),
        Os::Linux => unit_path(dirs),
    };
    let file = state(&path).unwrap_or(FileState::Foreign);
    let running = match os {
        Os::Mac => m
            .run(LAUNCHCTL, &["print", &format!("gui/{}/{LABEL}", my_uid())])
            .is_ok_and(|o| o.status.success() && String::from_utf8_lossy(&o.stdout).contains("state = running")),
        Os::Linux => m
            .run(SYSTEMCTL, &["--user", "is-active", UNIT])
            .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).trim() == "active"),
    };
    Status { file, running }
}

/// What the file needs to know about this login: on Linux whether a graphical session is up, on macOS the login
/// shell's `PATH` (`shell` is `$SHELL`; it is given at most the manager's time limit, and a failure leaves no PATH).
pub fn session(os: Os, shell: Option<&str>, m: &dyn Manager) -> Session {
    match os {
        Os::Linux => Session {
            graphical: m
                .run(SYSTEMCTL, &["--user", "is-active", "graphical-session.target"])
                .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).trim() == "active"),
            path: None,
            data_home: std::env::var("XDG_DATA_HOME")
                .ok()
                .filter(|d| d.starts_with('/') && !d.chars().any(char::is_control)),
        },
        Os::Mac => {
            let shell = shell.filter(|s| s.starts_with('/')).unwrap_or("/bin/zsh");
            let script = format!("printf '\\n{PATH_MARK}%s' \"$PATH\"");
            let path = m.run(shell, &["-l", "-c", &script]).ok().and_then(|o| login_path(&o.stdout));
            Session { graphical: false, path, data_home: None }
        }
    }
}

/// The `PATH` after the last mark in a login shell's output: only its absolute entries, or none.
pub fn login_path(out: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(out);
    let (_, raw) = text.rsplit_once(PATH_MARK)?;
    let kept: Vec<&str> = raw
        .trim_end_matches('\n')
        .split(':')
        .filter(|p| p.starts_with('/') && !p.chars().any(char::is_control))
        .collect();
    if kept.is_empty() { None } else { Some(kept.join(":")) }
}

/// The real manager: the program runs with no stdin and at most `limit`, then it is killed.
pub struct SystemManager {
    pub limit: Duration,
}

impl Manager for SystemManager {
    fn run(&self, program: &str, args: &[&str]) -> Result<Output, String> {
        let mut child = Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("{program}: {e}"))?;
        // Read into a shared buffer: a child the program left behind may hold the pipe open past its end, so the
        // readers are given up on at the deadline, keeping what came.
        let drain = |r: Option<Box<dyn Read + Send>>| {
            let buf = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
            let (done, ended) = std::sync::mpsc::channel::<()>();
            let into = buf.clone();
            std::thread::spawn(move || {
                if let Some(mut r) = r {
                    let mut chunk = [0u8; 4096];
                    while let Ok(n @ 1..) = r.read(&mut chunk) {
                        into.lock().unwrap_or_else(|e| e.into_inner()).extend_from_slice(&chunk[..n]);
                    }
                }
                let _ = done.send(());
            });
            (buf, ended)
        };
        let out = drain(child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>));
        let err = drain(child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>));
        let deadline = Instant::now() + self.limit;
        let status = loop {
            match child.try_wait().map_err(|e| format!("{program}: {e}"))? {
                Some(status) => break status,
                None if Instant::now() >= deadline => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("{program} did not finish within {} s", self.limit.as_secs()));
                }
                None => std::thread::sleep(Duration::from_millis(20)),
            }
        };
        // What the program wrote before it ended is in the pipe already: a moment past the deadline lets it be read.
        let until = deadline.max(Instant::now() + Duration::from_millis(100));
        let take = |(buf, ended): (std::sync::Arc<std::sync::Mutex<Vec<u8>>>, std::sync::mpsc::Receiver<()>)| {
            let _ = ended.recv_timeout(until.saturating_duration_since(Instant::now()));
            std::mem::take(&mut *buf.lock().unwrap_or_else(|e| e.into_inner()))
        };
        Ok(Output { status, stdout: take(out), stderr: take(err) })
    }
}
