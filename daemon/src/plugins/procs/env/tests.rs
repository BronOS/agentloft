use super::*;

fn os(pairs: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
    pairs.iter().map(|(k, v)| (OsString::from(k), OsString::from(v))).collect()
}

fn names(env: &[(OsString, OsString)]) -> Vec<String> {
    env.iter().map(|(k, _)| k.to_string_lossy().into_owned()).collect()
}

#[test]
fn the_child_env_is_an_allowlist() {
    let daemon = os(&[
        ("HOME", "/home/u"),
        ("LANG", "C.UTF-8"),
        ("LC_TIME", "en_GB"),
        ("LD_PRELOAD", "/evil.so"),
        ("DYLD_INSERT_LIBRARIES", "/evil.dylib"),
        ("AGENTLOFT_DATA_DIR", "/wrong"),
        ("SSH_AUTH_SOCK", "/tmp/agent"),
        ("AWS_SECRET_ACCESS_KEY", "s"),
        ("PATH", "/daemon/path"),
    ]);
    let base = BaseEnv::new(daemon, "/usr/bin:/bin".into());
    let plugin = BTreeMap::from([("NOTES_MODE".to_string(), "fast".to_string()), ("LANG".into(), "fr_FR".into())]);
    let env = child_env(&base, &plugin, "tok", Path::new("/data")).unwrap();
    assert_eq!(names(&env), ["AGENTLOFT_DATA_DIR", "AGENTLOFT_TOKEN", "HOME", "LANG", "LC_TIME", "NOTES_MODE", "PATH"]);
    let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.to_string_lossy().into_owned());
    assert_eq!(get("PATH").unwrap(), "/usr/bin:/bin", "the login shell's PATH, never the daemon's");
    assert_eq!(get("LANG").unwrap(), "fr_FR", "the plugin's map comes after the daemon's names");
    assert_eq!(get("AGENTLOFT_TOKEN").unwrap(), "tok");
    assert_eq!(get("AGENTLOFT_DATA_DIR").unwrap(), "/data");
}

#[test]
fn a_plugin_may_not_name_the_loaders_the_path_or_ours() {
    let base = BaseEnv::new(Vec::new(), "/bin".into());
    let refuse = |name: &str, value: &str| {
        child_env(&base, &BTreeMap::from([(name.to_string(), value.to_string())]), "t", Path::new("/d")).unwrap_err()
    };
    for name in ["LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "PATH", "AGENTLOFT_TOKEN", "AGENTLOFT_X"] {
        assert_eq!(refuse(name, "x"), EnvRefusal::Reserved(name.into()));
    }
    for name in ["path", "1X", "A-B", "", "É", &"A".repeat(MAX_NAME + 1)] {
        assert_eq!(refuse(name, "x"), EnvRefusal::BadName(name.into()));
    }
    assert_eq!(refuse("X", "a\0b"), EnvRefusal::BadValue("X".into()));
    assert_eq!(refuse("X", &"v".repeat(MAX_VALUE + 1)), EnvRefusal::BadValue("X".into()));
    let many: BTreeMap<_, _> = (0..=MAX_VARS).map(|i| (format!("V{i}"), String::new())).collect();
    assert_eq!(child_env(&base, &many, "t", Path::new("/d")).unwrap_err(), EnvRefusal::TooMany);
}

/// An executable script. Written by a child process, never by this one: a program another test starts while this
/// process holds the file open for writing inherits that handle until it execs, and running the script meanwhile
/// fails "text file busy" (seen 6 times in 400 with `std::fs::write` beside a thread starting programs; 0 this way).
fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
    use std::io::Write;
    let path = dir.join(name);
    let mut writer = std::process::Command::new("sh")
        .args(["-c", "cat > \"$0\" && chmod 755 \"$0\""])
        .arg(&path)
        .stdin(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    writer.stdin.take().unwrap().write_all(format!("#!/bin/sh\n{body}\n").as_bytes()).unwrap();
    assert!(writer.wait().unwrap().success(), "writing {name}");
    path
}

#[test]
fn the_login_shells_path_is_read_between_markers() {
    let dir = tempfile::tempdir().unwrap();
    // A shell whose rc files are noisy: what it prints around the markers is ignored.
    let shell =
        script(dir.path(), "noisy", "echo 'welcome back'; PATH=/opt/tool/bin:/usr/bin; shift 3; eval \"$1\"; echo bye");
    let shell_args = script(
        dir.path(),
        "check",
        "[ \"$1 $2 $3\" = '-l -i -c' ] && [ \"$TERM\" = dumb ] || exit 9; exec sh -c \"$4\"",
    );
    let path = login_path(&shell, &[], Duration::from_secs(10));
    assert_eq!(path.as_deref(), Some(std::ffi::OsStr::new("/opt/tool/bin:/usr/bin")));
    let checked = login_path(&shell_args, &os(&[("PATH", "/usr/bin:/bin")]), Duration::from_secs(10));
    assert!(checked.is_some(), "-l -i -c and TERM=dumb");
}

#[test]
fn a_login_shell_that_hangs_is_killed_with_what_it_started() {
    let dir = tempfile::tempdir().unwrap();
    let pidfile = dir.path().join("pid");
    let shell = script(dir.path(), "hang", &format!("sleep 300 & echo $! > {}; wait", pidfile.display()));
    // Under load the shell can be killed before it has started its child and said its pid: that run proves nothing,
    // so it runs again with twice the bound (300 ms, then up to about 10 s), each run still killed at its bound.
    let mut wait = Duration::from_millis(300);
    let pid: libc::pid_t = loop {
        assert_eq!(bounded(shell.clone(), wait), None, "a shell that hangs gives no PATH");
        if let Some(pid) = std::fs::read_to_string(&pidfile).ok().and_then(|s| s.trim().parse().ok()) {
            break pid;
        }
        assert!(wait < Duration::from_secs(10), "the shell never started its child");
        wait *= 2;
    };
    // The background sleep was in the shell's group: it is gone (or a zombie of init's for a moment).
    let mut gone = false;
    for _ in 0..500 {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
        if stat.is_empty() || stat.split_whitespace().nth(2) == Some("Z") {
            gone = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(gone, "the shell's child {pid} outlived it");
}

/// Runs `login_path` on a thread, failing the test if it does not return within 30 s.
fn bounded(shell: PathBuf, wait: Duration) -> Option<OsString> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || tx.send(login_path(&shell, &os(&[("PATH", "/usr/bin:/bin")]), wait)));
    rx.recv_timeout(Duration::from_secs(30)).expect("login_path returned")
}

#[test]
fn something_an_rc_file_left_holding_stdout_does_not_hold_the_daemon() {
    let dir = tempfile::tempdir().unwrap();
    let pidfile = dir.path().join("pid");
    // An agent started in its own session keeps stdout open after the shell has said its PATH and left.
    let shell = script(
        dir.path(),
        "agent",
        &format!("setsid sleep 300 & echo $! > {}; shift 3; PATH=/x/bin; eval \"$1\"", pidfile.display()),
    );
    let path = bounded(shell, Duration::from_secs(10));
    let pid: libc::pid_t = std::fs::read_to_string(&pidfile).unwrap().trim().parse().unwrap();
    // SAFETY: the sleep this test started.
    unsafe { libc::kill(pid, libc::SIGKILL) };
    assert_eq!(path.as_deref(), Some(std::ffi::OsStr::new("/x/bin")));
}

#[test]
fn a_shell_that_fails_or_says_nothing_gives_no_path() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(login_path(&script(dir.path(), "quiet", "exit 0"), &[], Duration::from_secs(10)), None);
    assert_eq!(login_path(&dir.path().join("missing"), &[], Duration::from_secs(10)), None);
}

#[test]
fn a_program_planted_in_a_fenced_folder_never_runs() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("bin");
    let project = dir.path().join("project");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::create_dir_all(project.join("tools")).unwrap();
    script(&bin, "git", "true");
    script(&project.join("tools"), "git", "true");
    script(&project.join("tools"), "planted", "true");
    // A link on a good entry that points into the project.
    std::os::unix::fs::symlink(project.join("tools/planted"), bin.join("planted")).unwrap();
    std::fs::write(bin.join("notexec"), "x").unwrap();
    let path =
        std::env::join_paths([project.join("tools"), PathBuf::from("relative"), bin.clone(), bin.clone()]).unwrap();
    let fenced = vec![project.clone()];
    let entries = entries(&path, &fenced);
    assert_eq!(entries, std::slice::from_ref(&bin), "absolute, once, none in a fenced folder");
    assert_eq!(which("git", &entries, &fenced), Some(std::fs::canonicalize(bin.join("git")).unwrap()));
    assert_eq!(which("planted", &entries, &fenced), None, "its real path is in the project");
    assert_eq!(which("notexec", &entries, &fenced), None);
    assert_eq!(which("../bin/git", &entries, &fenced), None);
    assert_eq!(which("nothing", &entries, &fenced), None);
}
