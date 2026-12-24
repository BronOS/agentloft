//! `aloft service`: the files it writes, what it refuses, and what it asks the service manager to do. The manager and
//! the home folder are fakes here, except in `stop_stays_stopped`, which runs a transient systemd unit (never the
//! real service) on throwaway data.

use std::cell::RefCell;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Output, Stdio};
use std::time::Duration;

use aloft::service::{self, Dirs, FileState, Manager, Os, Session, SystemManager};

/// A number no other call in this process gets: the clock alone can repeat (macOS counts microseconds), so two tests
/// running at once could name the same folder.
fn unique() -> u32 {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// A private folder under /tmp (short, for a socket path), removed on drop.
struct Folder(PathBuf);

impl Folder {
    fn new() -> Folder {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = PathBuf::from(format!("/tmp/aloft-svc-{}-{nanos}-{}", std::process::id(), unique()));
        std::fs::create_dir(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        Folder(dir)
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        // A test may leave a folder read-only; make it writable again so it can go.
        let _ = Command::new("chmod").args(["-R", "u+rwx"]).arg(&self.0).status();
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// How the fake answers a command's arguments: an exit code and stdout.
type Answer = Box<dyn Fn(&[&str]) -> (i32, &'static str)>;

/// Records every command; answers each with `answer`. Capped, so a loop in the code under test cannot spin.
struct FakeManager {
    calls: RefCell<Vec<Vec<String>>>,
    answer: Answer,
}

impl FakeManager {
    fn new(answer: impl Fn(&[&str]) -> (i32, &'static str) + 'static) -> FakeManager {
        FakeManager { calls: RefCell::new(Vec::new()), answer: Box::new(answer) }
    }

    /// Everything succeeds; launchd has nothing loaded.
    fn fine() -> FakeManager {
        FakeManager::new(|args| if args.first() == Some(&"print") { (113, "") } else { (0, "") })
    }

    fn calls(&self) -> Vec<Vec<String>> {
        self.calls.borrow().clone()
    }
}

impl Manager for FakeManager {
    fn run(&self, program: &str, args: &[&str]) -> Result<Output, String> {
        let mut calls = self.calls.borrow_mut();
        assert!(calls.len() < 50, "too many manager calls: {calls:?}");
        calls.push(std::iter::once(program).chain(args.iter().copied()).map(String::from).collect());
        let (code, stdout) = (self.answer)(args);
        Ok(Output { status: ExitStatus::from_raw(code << 8), stdout: stdout.into(), stderr: Vec::new() })
    }
}

const BOTH: [Os; 2] = [Os::Mac, Os::Linux];

/// Any existing file stands in for the daemon where only its path matters.
fn a_daemon() -> PathBuf {
    std::env::current_exe().unwrap()
}

fn session(os: Os) -> Session {
    match os {
        Os::Mac => Session { graphical: false, path: Some("/usr/bin:/bin".into()), data_home: None },
        Os::Linux => Session { graphical: true, path: None, data_home: None },
    }
}

fn where_(os: Os, home: &Path) -> PathBuf {
    service::file(os, &Dirs::at(home), &a_daemon(), &session(os)).0
}

/// The names in a folder, sorted.
fn names(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = match std::fs::read_dir(dir) {
        Ok(rd) => rd.map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect(),
        Err(_) => Vec::new(),
    };
    v.sort();
    v
}

/// `aloft service ...` as a process, with an environment of the test's choosing and no way to reach a real user
/// manager, should a refusal fail to hold.
fn aloft(args: &[&str], home: &str, set: &[(&str, &str)]) -> Output {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_aloft"));
    cmd.args(args)
        .env_remove("AGENTLOFT_TOKEN")
        .env_remove("AGENTLOFT_DATA_DIR")
        .env("HOME", home)
        .env("XDG_RUNTIME_DIR", "/nonexistent-aloft-test")
        .env("DBUS_SESSION_BUS_ADDRESS", "unix:path=/nonexistent-aloft-test/bus")
        .stdin(Stdio::null());
    for (k, v) in set {
        cmd.env(k, v);
    }
    cmd.output().unwrap()
}

#[test]
fn an_agent_cannot_touch_the_service() {
    let folder = Folder::new();
    let home = folder.0.to_str().unwrap();
    // An installed service of ours, which an agent's uninstall must not reach.
    let os = Os::current().expect("built for macOS or Linux");
    let (path, bytes) = service::file(os, &Dirs::at(&folder.0), &a_daemon(), &session(os));
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, &bytes).unwrap();

    let daemon = a_daemon();
    let commands: [&[&str]; 4] = [
        &["service", "install"],
        &["service", "install", "--daemon", daemon.to_str().unwrap()],
        &["service", "uninstall"],
        &["service", "status"],
    ];
    for args in commands {
        // HOME is the folder, and also a relative path: either way the agent is refused first, before HOME is read.
        for home in [home, "not/absolute"] {
            let out = aloft(args, home, &[("AGENTLOFT_TOKEN", "an-agents-token")]);
            let said = String::from_utf8_lossy(&out.stderr);
            assert_eq!(out.status.code(), Some(1), "{args:?}: {said}");
            assert!(said.contains("an agent cannot change the service"), "{args:?}: {said}");
            assert!(out.stdout.is_empty(), "{args:?} printed {:?}", String::from_utf8_lossy(&out.stdout));
        }
    }
    assert_eq!(std::fs::read_to_string(&path).unwrap(), bytes, "the service is untouched");
    assert!(service::refusal("status", |k| k == "AGENTLOFT_TOKEN").is_some());
    assert!(service::refusal("status", |_| false).is_none());
}

#[test]
fn a_throwaway_folder_gets_no_service() {
    let folder = Folder::new();
    let daemon = a_daemon();
    let out = aloft(
        &["service", "install", "--daemon", daemon.to_str().unwrap()],
        folder.0.to_str().unwrap(),
        &[("AGENTLOFT_DATA_DIR", "/tmp/aloft-throwaway")],
    );
    let said = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(1), "{said}");
    assert!(said.contains("AGENTLOFT_DATA_DIR is set"), "{said}");
    assert!(names(&folder.0).is_empty(), "nothing written: {:?}", names(&folder.0));

    let data_dir = |k: &str| k == "AGENTLOFT_DATA_DIR";
    assert!(service::refusal("install", data_dir).is_some());
    // Looking writes nothing; removing would remove the person's real service, which is not the throwaway folder's.
    assert!(service::refusal("status", data_dir).is_none());
    assert!(service::refusal("uninstall", data_dir).is_some());
    let out =
        aloft(&["service", "uninstall"], folder.0.to_str().unwrap(), &[("AGENTLOFT_DATA_DIR", "/tmp/aloft-throwaway")]);
    let said = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(1), "{said}");
    assert!(said.contains("AGENTLOFT_DATA_DIR is set"), "{said}");
}

#[test]
fn removing_the_service_ends_nothing() {
    // Anything that would stop the running daemon, on either manager.
    let stops =
        ["stop", "kill", "bootout", "restart", "try-restart", "reload-or-restart", "kickstart", "--now", "mask"];
    for os in BOTH {
        let folder = Folder::new();
        let m = FakeManager::fine();
        service::install(os, &Dirs::at(&folder.0), &a_daemon(), &session(os), &m).unwrap();
        assert_eq!(service::state(&where_(os, &folder.0)).unwrap(), FileState::Ours);
        assert!(service::uninstall(os, &Dirs::at(&folder.0), &m).unwrap(), "{os:?}: there was one to remove");
        assert_eq!(service::state(&where_(os, &folder.0)).unwrap(), FileState::None, "{os:?}");
        assert!(!service::uninstall(os, &Dirs::at(&folder.0), &m).unwrap(), "{os:?}: a second time, nothing to remove");

        let calls = m.calls();
        for call in &calls {
            assert!(!call.iter().any(|a| stops.contains(&a.as_str())), "{os:?}: {call:?} would stop the daemon");
        }
        if os == Os::Linux {
            assert!(calls.iter().any(|c| c.ends_with(&["disable".into(), "agentloft.service".into()])), "{calls:?}");
        }
    }

    // macOS: a service still loaded from before (removing it stopped nothing) takes a new install without bootstrap.
    let folder = Folder::new();
    let loaded = FakeManager::new(|_| (0, ""));
    service::install(Os::Mac, &Dirs::at(&folder.0), &a_daemon(), &session(Os::Mac), &loaded).unwrap();
    let calls = loaded.calls();
    assert!(!calls.iter().any(|c| c.contains(&"bootstrap".to_string())), "{calls:?}");
    assert_eq!(service::state(&where_(Os::Mac, &folder.0)).unwrap(), FileState::Ours);
}

#[test]
fn a_foreign_file_is_left_alone() {
    for os in BOTH {
        // Someone else's file at the path.
        let folder = Folder::new();
        let path = where_(os, &folder.0);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "someone else's\n").unwrap();
        let m = FakeManager::fine();
        let err = service::install(os, &Dirs::at(&folder.0), &a_daemon(), &session(os), &m).unwrap_err();
        assert!(err.contains("was not written by aloft"), "{err}");
        assert!(service::uninstall(os, &Dirs::at(&folder.0), &m).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "someone else's\n", "{os:?}");
        assert_eq!(service::status(os, &Dirs::at(&folder.0), &m).file, FileState::Foreign);
        assert!(m.calls().iter().all(|c| c.contains(&"is-active".to_string()) || c.contains(&"print".to_string())));

        // A link at the path, even to a file with our marker, is not ours: neither the link nor its target changes.
        let folder = Folder::new();
        let path = where_(os, &folder.0);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let target = folder.0.join("elsewhere");
        let ours = service::file(os, &Dirs::at(&folder.0), &a_daemon(), &session(os)).1;
        std::fs::write(&target, &ours).unwrap();
        std::os::unix::fs::symlink(&target, &path).unwrap();
        let m = FakeManager::fine();
        assert!(service::install(os, &Dirs::at(&folder.0), &a_daemon(), &session(os), &m).is_err());
        assert!(service::uninstall(os, &Dirs::at(&folder.0), &m).is_err());
        assert!(std::fs::symlink_metadata(&path).unwrap().file_type().is_symlink(), "{os:?}: still the link");
        assert_eq!(std::fs::read_to_string(&target).unwrap(), ours, "{os:?}: its target untouched");
        assert_eq!(service::status(os, &Dirs::at(&folder.0), &m).file, FileState::Foreign);

        // Our own file is replaced by a new install.
        let folder = Folder::new();
        let m = FakeManager::fine();
        service::install(os, &Dirs::at(&folder.0), &a_daemon(), &session(os), &m).unwrap();
        service::install(os, &Dirs::at(&folder.0), &a_daemon(), &Session::default(), &m).unwrap();
        let path = where_(os, &folder.0);
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o644, "{os:?}");
    }
}

#[test]
fn the_files_are_golden() {
    let daemon = Path::new("/opt/agentloft/agentloft-daemon");
    let path = Some("/opt/homebrew/bin:/usr/bin:/bin".to_string());
    let cases = [
        (
            Os::Mac,
            "/Users/u",
            Session { graphical: false, path, ..Session::default() },
            include_str!("service/dev.agentloft.daemon.plist"),
        ),
        (
            Os::Linux,
            "/home/u",
            Session { graphical: true, ..Session::default() },
            include_str!("service/agentloft.service"),
        ),
        (Os::Linux, "/home/u", Session::default(), include_str!("service/agentloft-server.service")),
    ];
    for (os, home, s, golden) in cases {
        let (where_, bytes) = service::file(os, &Dirs::at(Path::new(home)), daemon, &s);
        assert_eq!(bytes, golden, "{os:?} {s:?}");
        assert!(where_.starts_with(home) && where_.is_absolute(), "{}", where_.display());
        for secret in ["AGENTLOFT_DATA_DIR", "TOKEN", "local-token"] {
            assert!(!bytes.contains(secret), "{os:?} names {secret}");
        }
    }
    assert!(
        service::file(Os::Linux, &Dirs::at(Path::new("/h")), daemon, &Session::default())
            .0
            .ends_with(".config/systemd/user/agentloft.service")
    );
    assert!(
        service::file(Os::Mac, &Dirs::at(Path::new("/h")), daemon, &Session::default())
            .0
            .ends_with("Library/LaunchAgents/dev.agentloft.daemon.plist")
    );

    // A path with a space, a % and a $ stays one word in the unit and plain text in the plist.
    let odd = Path::new("/opt/a b/100%/$x & <y>");
    let unit = service::file(Os::Linux, &Dirs::at(Path::new("/h")), odd, &Session::default()).1;
    // systemd takes the executable's word as written, but for `%`: a `$$` there would be two dollars.
    assert!(unit.contains("ExecStart=\"/opt/a b/100%%/$x & <y>\"\n"), "{unit}");
    let plist = service::file(Os::Mac, &Dirs::at(Path::new("/h")), odd, &Session::default()).1;
    assert!(plist.contains("<string>/opt/a b/100%/$x &amp; &lt;y&gt;</string>"), "{plist}");
    assert!(!plist.contains("<key>PATH</key>"), "no PATH key without the login shell's");
}

#[test]
fn the_unit_goes_under_the_config_folder() {
    let daemon = Path::new("/opt/agentloft/agentloft-daemon");
    let unit = |dirs: &Dirs| service::file(Os::Linux, dirs, daemon, &Session::default()).0;
    let home = Path::new("/home/u");
    let cfg = Dirs::new(home, Some(std::ffi::OsStr::new("/cfg")));
    assert_eq!(unit(&cfg), Path::new("/cfg/systemd/user/agentloft.service"));
    assert_eq!(unit(&Dirs::at(home)), Path::new("/home/u/.config/systemd/user/agentloft.service"));
    let relative = Dirs::new(home, Some(std::ffi::OsStr::new("cfg")));
    assert_eq!(
        unit(&relative),
        Path::new("/home/u/.config/systemd/user/agentloft.service"),
        "a relative one is ignored"
    );
    // launchd has no such folder.
    let mac = service::file(Os::Mac, &cfg, daemon, &Session::default()).0;
    assert_eq!(mac, Path::new("/home/u/Library/LaunchAgents/dev.agentloft.daemon.plist"));
}

/// A program that ends but leaves a child of its own holding its output (a login profile that starts something) does
/// not hold the run past its limit: what it wrote comes back, the child still running.
#[test]
fn a_child_left_on_the_output_does_not_hold_the_run() {
    let m = SystemManager { limit: Duration::from_secs(1) };
    let out = m.run("sh", &["-c", "sleep 30 & printf '%s' $!"]).unwrap();
    let pid = String::from_utf8(out.stdout).unwrap();
    let pid: u32 = pid.trim().parse().unwrap_or_else(|_| panic!("the child's pid: {pid:?}"));
    let alive = Command::new("kill").args(["-0", &pid.to_string()]).status().is_ok_and(|s| s.success());
    // The sleep this test started, by the pid it printed.
    let _ = Command::new("kill").arg(pid.to_string()).status();
    assert!(alive, "the run waited for the child holding its output to end");
}

#[test]
fn the_login_shells_path_is_read_past_whatever_the_profile_prints() {
    let out = b"Welcome!\nagentloft-path: in a motd\n\nagentloft-path:/opt/homebrew/bin:relative:/usr/bin\n";
    assert_eq!(service::login_path(out).as_deref(), Some("/opt/homebrew/bin:/usr/bin"));
    assert_eq!(service::login_path(b"no mark"), None);
    assert_eq!(service::login_path(b"agentloft-path:"), None);
}

fn exists(tool: &str) -> bool {
    Command::new("sh")
        .args(["-c", &format!("command -v {tool}")])
        .stdout(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

#[test]
fn the_system_accepts_the_files() {
    let folder = Folder::new();
    let mut checked = 0;
    if exists("systemd-analyze") {
        for graphical in [true, false] {
            let (_, bytes) = service::file(
                Os::Linux,
                &Dirs::at(&folder.0),
                &a_daemon(),
                &Session { graphical, ..Session::default() },
            );
            let unit = folder.0.join("agentloft.service");
            std::fs::write(&unit, bytes).unwrap();
            let out = Command::new("systemd-analyze").args(["--user", "verify"]).arg(&unit).output().unwrap();
            let said = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
            assert!(out.status.success() && !said.contains("agentloft.service:"), "graphical {graphical}: {said}");
            checked += 1;
        }
    }
    if exists("systemd-analyze") {
        // A `$` in the daemon's path: systemd must find the executable as written.
        let dir = folder.0.join("a$b");
        std::fs::create_dir(&dir).unwrap();
        let daemon = dir.join("agentloft-daemon");
        std::os::unix::fs::symlink(a_daemon(), &daemon).unwrap();
        let (_, bytes) = service::file(Os::Linux, &Dirs::at(&folder.0), &daemon, &Session::default());
        let unit = folder.0.join("dollar.service");
        std::fs::write(&unit, bytes).unwrap();
        let out = Command::new("systemd-analyze").args(["--user", "verify"]).arg(&unit).output().unwrap();
        let said = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        assert!(out.status.success() && !said.contains("dollar.service:"), "a $ in the path: {said}");
    }
    if exists("plutil") {
        let s = Session { graphical: false, path: Some("/usr/bin:/bin".into()), ..Session::default() };
        let (_, bytes) = service::file(Os::Mac, &Dirs::at(&folder.0), &a_daemon(), &s);
        let plist = folder.0.join("dev.agentloft.daemon.plist");
        std::fs::write(&plist, bytes).unwrap();
        let out = Command::new("plutil").arg("-lint").arg(&plist).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stdout));
        checked += 1;
    }
    if checked == 0 {
        eprintln!("neither systemd-analyze nor plutil here: nothing to check");
    }
}

#[test]
fn a_failed_install_leaves_nothing() {
    for os in BOTH {
        // The manager refuses: the file just written goes again, and no temporary file stays.
        let folder = Folder::new();
        let refuses = FakeManager::new(|args| {
            if args.first() == Some(&"print") || args.contains(&"reenable") || args.first() == Some(&"bootstrap") {
                (1, "")
            } else {
                (0, "")
            }
        });
        let err = service::install(os, &Dirs::at(&folder.0), &a_daemon(), &session(os), &refuses);
        assert!(err.is_err(), "{os:?}");
        let path = where_(os, &folder.0);
        assert!(names(path.parent().unwrap()).is_empty(), "{os:?}: {:?}", names(path.parent().unwrap()));

        // The folder cannot be written: nothing appears in it, not even a temporary file.
        let folder = Folder::new();
        let path = where_(os, &folder.0);
        let dir = path.parent().unwrap();
        std::fs::create_dir_all(dir).unwrap();
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        let m = FakeManager::fine();
        assert!(service::install(os, &Dirs::at(&folder.0), &a_daemon(), &session(os), &m).is_err(), "{os:?}");
        assert!(names(dir).is_empty(), "{os:?}: {:?}", names(dir));
        assert!(m.calls().is_empty(), "{os:?}: nothing to start: {:?}", m.calls());

        // No daemon at the path: refused before anything is written.
        let folder = Folder::new();
        let m = FakeManager::fine();
        let err = service::install(os, &Dirs::at(&folder.0), &folder.0.join("nothing"), &session(os), &m).unwrap_err();
        assert!(err.contains("no daemon there"), "{err}");
        assert!(names(&folder.0).is_empty());
        assert!(service::install(os, &Dirs::at(&folder.0), Path::new("relative/daemon"), &session(os), &m).is_err());
    }
}

/// An update the manager refuses leaves the service as it was.
#[test]
fn a_failed_update_keeps_the_earlier_file() {
    for os in BOTH {
        let folder = Folder::new();
        let dirs = Dirs::at(&folder.0);
        service::install(os, &dirs, &a_daemon(), &session(os), &FakeManager::fine()).unwrap();
        let path = where_(os, &folder.0);
        let before = std::fs::read(&path).unwrap();
        let newer = folder.0.join("agentloft-daemon");
        std::fs::write(&newer, "").unwrap();
        let refuses = FakeManager::new(|_| (1, ""));
        assert!(service::install(os, &dirs, &newer, &session(os), &refuses).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before, "{os:?}");
    }
}

/// The service keeps its data where the person's own `aloft` looks for it, and an update that failed is taken back.
#[test]
fn the_unit_knows_the_data_folder_and_goes_back() {
    let daemon = Path::new("/opt/agentloft/agentloft-daemon");
    let folder = Folder::new();
    let dirs = Dirs::at(&folder.0);
    let s = Session { data_home: Some("/srv/my data".into()), ..Session::default() };
    let (path, unit) = service::file(Os::Linux, &dirs, daemon, &s);
    assert!(unit.contains("\nEnvironment=\"XDG_DATA_HOME=/srv/my data\"\nRestart="), "{unit}");
    assert_eq!(service::written(Os::Linux, &dirs), None);
    service::install(Os::Linux, &dirs, &a_daemon(), &Session::default(), &FakeManager::fine()).unwrap();
    let before = service::written(Os::Linux, &dirs).unwrap();
    std::fs::write(&path, unit).unwrap();
    let m = FakeManager::fine();
    service::put_back(Os::Linux, &dirs, &before, &m).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), before);
    let did: Vec<String> = m.calls().iter().map(|c| c[2].clone()).collect();
    assert_eq!(did, ["stop", "reset-failed", "daemon-reload", "reenable", "start"]);
}

/// launchd reads the file when it loads it: the job is unloaded, waited for, and loaded again.
#[test]
fn a_restart_on_a_mac_loads_the_file_again() {
    let folder = Folder::new();
    let left = std::cell::Cell::new(2);
    let m = FakeManager::new(move |args| match args[0] {
        // Still there for a moment.
        "print" if left.get() > 0 => {
            left.set(left.get() - 1);
            (0, "")
        }
        "print" => (113, ""),
        _ => (0, ""),
    });
    service::restart(Os::Mac, &Dirs::at(&folder.0), &m).unwrap();
    let did: Vec<String> = m.calls().iter().map(|c| c[1].clone()).collect();
    assert_eq!(did, ["bootout", "print", "print", "print", "print", "bootstrap"]);
}

/// An unpacked release goes to its own folder under the data folder, whole; what is no release stays where it is.
#[test]
fn a_release_goes_to_its_place() {
    use aloft::package::{Package, at, lock, place, sweep, versions};
    let folder = Folder::new();
    let data = folder.0.join("data");
    let unpacked = |at: &Path, version: &str| {
        std::fs::create_dir_all(at.join("plugins/p")).unwrap();
        for f in ["agentloft-daemon", "aloft", "deno", "plugins/p/plugin.json"] {
            std::fs::write(at.join(f), version).unwrap();
        }
        std::fs::set_permissions(at.join("aloft"), std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(at.join("VERSION"), format!("{version}\n")).unwrap();
    };
    let down = folder.0.join("down");
    unpacked(&down, "0.1.0-aa");
    let first = at(&down).unwrap();
    assert_eq!(first, Package { root: down.clone(), version: "0.1.0-aa".into() });
    let turn = lock(&data).unwrap();
    let to = place(&first, &data).unwrap();
    assert_eq!(to, versions(&data).join("0.1.0-aa"));
    assert_eq!(std::fs::read(to.join("plugins/p/plugin.json")).unwrap(), b"0.1.0-aa");
    assert_eq!(std::fs::metadata(to.join("aloft")).unwrap().permissions().mode() & 0o777, 0o755);
    assert_eq!(std::fs::metadata(&data).unwrap().permissions().mode() & 0o777, 0o700);
    assert!(at(&down).is_some(), "copied, not moved");

    // There already, and maybe running: left alone, and installing from there is no copy.
    std::fs::write(to.join("deno"), "as it was").unwrap();
    assert_eq!(place(&first, &data).unwrap(), to);
    assert_eq!(place(&at(&to).unwrap(), &data).unwrap(), to);
    assert_eq!(std::fs::read(to.join("deno")).unwrap(), b"as it was");
    // Half of one is made again.
    std::fs::remove_file(to.join("deno")).unwrap();
    place(&first, &data).unwrap();
    assert!(at(&to).is_some());

    // Received over ssh inside `versions/`: moved.
    let received = versions(&data).join(".new.1/agentloft");
    unpacked(&received, "0.2.0-bb");
    let newer = place(&at(&received).unwrap(), &data).unwrap();
    assert!(!received.exists());
    // Again, over a damaged one: what was received has been checked.
    std::fs::write(newer.join("deno"), "damaged").unwrap();
    unpacked(&received, "0.2.0-bb");
    assert_eq!(place(&at(&received).unwrap(), &data).unwrap(), newer);
    assert_eq!(std::fs::read(newer.join("deno")).unwrap(), b"0.2.0-bb");
    sweep(&data, &newer);
    assert_eq!(names(&versions(&data)), [".lock", ".new.1", "0.2.0-bb"], "what is just being unpacked stays");

    // One install at a time.
    let (told, heard) = std::sync::mpsc::channel();
    let (theirs, d) = (told.clone(), data.clone());
    let second = std::thread::spawn(move || {
        let _turn = lock(&d).unwrap();
        theirs.send("second").unwrap();
    });
    assert!(heard.recv_timeout(Duration::from_millis(200)).is_err());
    drop(turn);
    assert_eq!(heard.recv_timeout(Duration::from_secs(5)), Ok("second"));
    second.join().unwrap();

    // Never a path of the package's choosing, and never half a package.
    for version in ["../x", "", ".x", "0/1", "x"] {
        std::fs::write(down.join("VERSION"), version).unwrap();
        assert_eq!(at(&down), None, "{version:?}");
    }
    std::fs::write(down.join("VERSION"), "1").unwrap();
    std::fs::remove_dir_all(down.join("plugins")).unwrap();
    assert_eq!(at(&down), None);
}

/// Stops the transient unit when the test ends, whatever happened.
struct Transient(String);

impl Drop for Transient {
    fn drop(&mut self) {
        let _ = Command::new("systemctl").args(["--user", "stop", &self.0]).stderr(Stdio::null()).status();
        let _ = Command::new("systemctl").args(["--user", "reset-failed", &self.0]).stderr(Stdio::null()).status();
    }
}

fn show(unit: &str) -> std::collections::HashMap<String, String> {
    let out = Command::new("systemctl")
        .args(["--user", "show", unit, "-p", "LoadState,ActiveState,SubState,NRestarts"])
        .output()
        .unwrap();
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| l.split_once('=').map(|(k, v)| (k.to_string(), v.to_string())))
        .collect()
}

/// Runs the daemon as a transient unit with our unit's `[Service]` settings on throwaway data, ends it with
/// `end` (or lets it end by itself), and returns what `systemd-run --wait` said. Panics when systemd schedules a
/// restart.
fn run_once(daemon: &Path, args: &[&str], end: impl FnOnce(&str, &Path)) -> String {
    let folder = Folder::new();
    let data = folder.0.join("data");
    std::fs::create_dir(&data).unwrap();
    std::fs::set_permissions(&data, std::fs::Permissions::from_mode(0o700)).unwrap();
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let name = format!("aloft-test-{}-{nanos}-{}.service", std::process::id(), unique());
    let _guard = Transient(name.clone());

    let (_, unit) = service::file(Os::Linux, &Dirs::at(&folder.0), daemon, &Session::default());
    let service_section = unit.split("[Service]").nth(1).unwrap().split("\n[").next().unwrap();
    let mut cmd = Command::new("systemd-run");
    cmd.args(["--user", "--wait", "--collect", "--unit", &name]);
    for line in
        service_section.lines().filter(|l| l.contains('=') && !l.starts_with("ExecStart") && !l.starts_with("Type"))
    {
        cmd.args(["-p", line]);
    }
    cmd.arg("-E").arg(format!("AGENTLOFT_DATA_DIR={}", data.display()));
    cmd.arg("-E").arg(format!("HOME={}", folder.0.display()));
    cmd.arg(daemon).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let child = cmd.spawn().unwrap();

    end(&name, &data);

    // Wait for systemd-run to come back; a scheduled restart shows as `auto-restart` or a count, and fails at once.
    let mut child = child;
    for _ in 0..3000 {
        if child.try_wait().unwrap().is_some() {
            break;
        }
        let s = show(&name);
        let restarts = s.get("NRestarts").map(String::as_str).unwrap_or("0");
        assert!(s.get("SubState").map(String::as_str) != Some("auto-restart") && restarts == "0", "restarted: {s:?}");
        std::thread::sleep(Duration::from_millis(20));
    }
    let out = child.wait_with_output().unwrap();
    format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr))
}

/// A live check that cannot run here: a line on stderr, or a failure where `AGENTLOFT_REQUIRE_USER_MANAGER=1` says it
/// must run (CI on Linux, where a skip would pass in silence).
fn skip(why: &str) {
    assert!(std::env::var("AGENTLOFT_REQUIRE_USER_MANAGER").as_deref() != Ok("1"), "required, but {why}");
    eprintln!("{why}: skipped");
}

#[test]
fn stop_stays_stopped() {
    let manager = Command::new("systemctl").args(["--user", "is-system-running"]).output();
    let up = manager.is_ok_and(|o| matches!(String::from_utf8_lossy(&o.stdout).trim(), "running" | "degraded"));
    if !cfg!(target_os = "linux") || !up || !exists("systemd-run") {
        return skip("no systemd user manager here");
    }
    // The daemon built in a folder above this test binary, as `cargo test` for the workspace builds it.
    let exe = std::env::current_exe().unwrap();
    let beside = |dir: &Path| dir.join("agentloft-daemon");
    let Some(daemon) = exe.ancestors().skip(1).map(beside).find(|d| d.is_file()) else {
        return skip(&format!(
            "agentloft-daemon is not built beside {} (cargo build -p agentloft-daemon)",
            exe.display()
        ));
    };

    // A daemon asked to stop ends with 0, as on SIGTERM, and systemd does not start it again.
    let said = run_once(&daemon, &["--port", "0"], |name, data| {
        let socket = agentloft_protocol::paths::socket_path(data).unwrap();
        let mut up = false;
        for _ in 0..3000 {
            if std::os::unix::net::UnixStream::connect(&socket).is_ok() {
                up = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(up, "the daemon's socket did not appear");
        let killed = Command::new("systemctl").args(["--user", "kill", "--signal=SIGTERM", name]).status().unwrap();
        assert!(killed.success());
    });
    assert!(said.contains("Finished with result: success") && said.contains("status=0/SUCCESS"), "{said}");

    // A daemon that cannot start (exit 2: a bad argument here, a taken port or store in life) is not looped either.
    let said = run_once(&daemon, &["--no-such-option"], |_, _| {});
    assert!(said.contains("Finished with result: exit-code") && said.contains("status=2/"), "{said}");
}
