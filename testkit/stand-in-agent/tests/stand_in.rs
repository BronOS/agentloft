//! The stand-in run as agentloft runs it: in a real pty, its output read back, its files checked.

use std::fs;
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

const BIN: &str = env!("CARGO_BIN_EXE_stand-in-agent");
const WAIT: Duration = Duration::from_secs(10);

/// A folder under /tmp, removed on drop.
struct Tmp(PathBuf);
impl Tmp {
    fn new(tag: &str) -> Tmp {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        // A counter, not the clock: macOS gives the clock in microseconds, and tests that start together would share it.
        loop {
            let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let dir = PathBuf::from(format!("/tmp/si-{tag}-{}-{n}", std::process::id()));
            match fs::create_dir(&dir) {
                Ok(()) => return Tmp(dir.canonicalize().unwrap()),
                // Left by an earlier run whose process had this id: take the next.
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("{}: {e}", dir.display()),
            }
        }
    }
}
impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// The stand-in in a pty of its own, killed by pid on drop.
struct Pty {
    child: Child,
    master: std::fs::File,
    seen: Arc<Mutex<Vec<u8>>>,
}

impl Pty {
    fn start(args: &[&str], envs: &[(&str, &Path)], cwd: &Path) -> Pty {
        let (mut m, mut s) = (0, 0);
        // SAFETY: openpty fills two descriptors; the window size and attributes are left to the defaults.
        let r =
            unsafe { libc::openpty(&mut m, &mut s, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut()) };
        assert_eq!(r, 0, "openpty");
        // SAFETY: both descriptors were just opened and are owned here.
        let (master, slave) = unsafe { (OwnedFd::from_raw_fd(m), OwnedFd::from_raw_fd(s)) };
        let mut cmd = Command::new(BIN);
        cmd.args(args).current_dir(cwd).env_remove("STAND_IN_STATE").env_remove("CODEX_HOME");
        for (k, v) in envs {
            cmd.env(k, v);
        }
        cmd.stdin(Stdio::from(slave.try_clone().unwrap()))
            .stdout(Stdio::from(slave.try_clone().unwrap()))
            .stderr(Stdio::from(slave));
        // SAFETY: only async-signal-safe calls between fork and exec: a new session with the pty as its terminal.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = cmd.spawn().unwrap();
        let master = std::fs::File::from(master);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let mut reader = master.try_clone().unwrap();
        let into = seen.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                into.lock().unwrap().extend_from_slice(&buf[..n]);
            }
        });
        Pty { child, master, seen }
    }

    /// What it printed, with the terminal's carriage returns left out.
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.seen.lock().unwrap()).replace('\r', "")
    }

    /// Waits until the output holds `what` `times` times.
    fn until_n(&self, what: &str, times: usize) {
        let start = Instant::now();
        while self.text().matches(what).count() < times {
            assert!(start.elapsed() < WAIT, "waited for {what:?} x{times}; saw:\n{}", self.text());
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn until(&self, what: &str) {
        self.until_n(what, 1)
    }

    fn send(&mut self, bytes: &[u8]) {
        self.master.write_all(bytes).unwrap();
        self.master.flush().unwrap();
    }

    /// The exit code, waiting at most [`WAIT`].
    fn exit_code(&mut self) -> Option<i32> {
        let start = Instant::now();
        loop {
            if let Some(s) = self.child.try_wait().unwrap() {
                return s.code();
            }
            assert!(start.elapsed() < WAIT, "did not exit; saw:\n{}", self.text());
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for Pty {
    fn drop(&mut self) {
        // SAFETY: a signal to the pid this test started.
        unsafe { libc::kill(self.child.id() as i32, libc::SIGKILL) };
        let _ = self.child.wait();
        let _ = self.master.as_raw_fd();
    }
}

/// A hook that appends `<event> <payload>` to `file`, one line per call.
fn recorder(file: &Path) -> String {
    json!(["/bin/sh", "-c", format!("printf '%s %s\\n' \"$1\" \"$(cat)\" >> '{}'", file.display()), "hook"]).to_string()
}

fn lines(file: &Path) -> Vec<String> {
    fs::read_to_string(file).unwrap_or_default().lines().map(String::from).collect()
}

fn events(file: &Path) -> Vec<String> {
    lines(file).iter().map(|l| l.split(' ').next().unwrap().to_string()).collect()
}

fn until_lines(file: &Path, n: usize) -> Vec<String> {
    let start = Instant::now();
    loop {
        let l = lines(file);
        if l.len() >= n {
            return l;
        }
        assert!(start.elapsed() < WAIT, "waited for {n} lines in {}; have {l:?}", file.display());
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn prints_the_prompt() {
    let t = Tmp::new("prompt");
    let p = Pty::start(&["--never-hooks", "--max-secs", "20", "--model", "m1", "--effort", "low"], &[], &t.0);
    p.until("\x1b[?2004h> ");
    let text = p.text();
    assert!(text.contains("stand-in direct session "), "{text}");
    assert!(text.contains(" model m1 effort low"), "{text}");
}

#[test]
fn logs_bracketed_paste() {
    let t = Tmp::new("paste");
    let state = t.0.join("state");
    let mut p = Pty::start(
        &["--never-hooks", "--max-secs", "20", "--session-id", "s1", "--state", state.to_str().unwrap()],
        &[],
        &t.0,
    );
    p.until("> ");
    // As core writes it: one paste, then one CR; the marker split across writes.
    p.send(b"\x1b[200~first line\rsecond\x1b[20");
    std::thread::sleep(Duration::from_millis(100));
    p.send(b"1~\r");
    p.until("echo: first line");
    let log = until_lines(&state.join("s1/paste.log"), 2);
    let v: Vec<Value> = log.iter().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(v[0], json!({"paste": "first line\rsecond"}));
    assert_eq!(v[1], json!({"submit": "first line\nsecond", "busy": false}));
}

#[test]
fn turns_follow_the_script() {
    let t = Tmp::new("script");
    let hooks = t.0.join("hooks.txt");
    let script = t.0.join("script.json");
    fs::write(&script, json!({"turns": [{"reply": "first"}, {"ask": true, "reply": "second"}]}).to_string()).unwrap();
    let hook = recorder(&hooks);
    let mut p = Pty::start(
        &["--hook", &hook, "--script", script.to_str().unwrap(), "--session-id", "s2", "--max-secs", "20"],
        &[],
        &t.0,
    );
    p.until("> ");
    until_lines(&hooks, 1);
    p.send(b"anything\r");
    p.until("first\n");
    p.send(b"more\r");
    p.until("Allow? [y/n]");
    until_lines(&hooks, 6);
    assert_eq!(events(&hooks), ["waiting", "busy", "waiting", "busy", "busy", "needsYou"]);
    p.send(b"y");
    p.until("second\n");
    let got = until_lines(&hooks, 8);
    assert_eq!(
        events(&hooks),
        ["waiting", "busy", "waiting", "busy", "busy", "needsYou", "busy", "waiting"],
        "{got:#?}"
    );
    let stop: Value = serde_json::from_str(got[7].split_once(' ').unwrap().1).unwrap();
    assert_eq!(stop["last_assistant_message"], "second");
    assert_eq!(stop["session_id"], "s2");
}

#[test]
fn never_hooks_mode_sends_nothing() {
    let t = Tmp::new("never");
    let hooks = t.0.join("hooks.txt");
    let hook = recorder(&hooks);
    let mut p = Pty::start(&["--hook", &hook, "--never-hooks", "--max-secs", "20"], &[], &t.0);
    p.until("> ");
    p.send(b"one\r");
    p.until("echo: one");
    p.send(b"ask\r");
    p.until("Allow?");
    p.send(b"y");
    p.until("done");
    p.send(b"exit 0\r");
    assert_eq!(p.exit_code(), Some(0));
    assert!(!hooks.exists(), "{:?}", lines(&hooks));
}

#[test]
fn resume_reads_the_session() {
    let t = Tmp::new("resume");
    let state = t.0.join("state");
    let st = state.to_str().unwrap();
    let mut p = Pty::start(&["--never-hooks", "--max-secs", "20", "--session-id", "s3", "--state", st], &[], &t.0);
    p.until("> ");
    p.send(b"one\r");
    p.until("echo: one");
    p.send(b"two\r");
    p.until("echo: two");
    p.send(b"exit\r");
    assert_eq!(p.exit_code(), Some(0));
    let p = Pty::start(&["--never-hooks", "--max-secs", "20", "--resume", "s3", "--state", st], &[], &t.0);
    p.until("> ");
    assert!(p.text().contains("resumed s3 after 2 turns\nlast two"), "{}", p.text());

    // Claude's words for a session that is not there, and its exit code.
    let mut p = Pty::start(&["--as", "claude", "--resume", "nope", "--state", st], &[], &t.0);
    assert_eq!(p.exit_code(), Some(1));
    assert!(p.text().contains("No conversation found with session ID: nope"));
    // A session id already in use is refused.
    let mut p = Pty::start(&["--never-hooks", "--session-id", "s3", "--state", st], &[], &t.0);
    assert_eq!(p.exit_code(), Some(1));

    // Codex keeps its session in its home and finds it again by id.
    let home = t.0.join("codex-home");
    fs::create_dir_all(&home).unwrap();
    let mut p = Pty::start(&["--as", "codex", "--max-secs", "20"], &[("CODEX_HOME", &home)], &t.0);
    p.until("> ");
    let id = p.text().split("session ").nth(1).unwrap().split(' ').next().unwrap().to_string();
    p.send(b"hello codex\r");
    p.until("echo: hello codex");
    p.send(b"exit\r");
    assert_eq!(p.exit_code(), Some(0));
    let p = Pty::start(&["--as", "codex", "--max-secs", "20", "resume", &id], &[("CODEX_HOME", &home)], &t.0);
    p.until("> ");
    assert!(p.text().contains(&format!("resumed {id} after 1 turns\nlast hello codex")), "{}", p.text());
    let empty = t.0.join("empty-home");
    fs::create_dir_all(&empty).unwrap();
    let mut p = Pty::start(&["--as", "codex", "resume", &id], &[("CODEX_HOME", &empty)], &t.0);
    assert_eq!(p.exit_code(), Some(1));
}

#[test]
fn stand_in_stops_at_the_turn_cap() {
    let t = Tmp::new("turncap");
    let mut p = Pty::start(&["--never-hooks", "--max-turns", "2", "--max-secs", "20"], &[], &t.0);
    p.until("> ");
    p.send(b"a\r");
    p.until("echo: a");
    p.send(b"b\r");
    p.until("echo: b");
    p.send(b"c\r");
    assert_eq!(p.exit_code(), Some(3));
    p.until("cap: turns");
}

#[test]
fn stand_in_stops_at_the_hook_cap() {
    let t = Tmp::new("hookcap");
    let hooks = t.0.join("hooks.txt");
    let hook = recorder(&hooks);
    let mut p = Pty::start(&["--hook", &hook, "--max-hooks", "3", "--max-secs", "20"], &[], &t.0);
    p.until("> ");
    p.send(b"a\r");
    p.until("echo: a");
    // Start, busy and waiting were three: the next hook is one too many.
    p.send(b"b\r");
    assert_eq!(p.exit_code(), Some(3));
    p.until("cap: hooks");
    assert_eq!(lines(&hooks).len(), 3);
}

#[test]
fn stand_in_stops_at_the_time_cap() {
    let t = Tmp::new("timecap");
    let mut p = Pty::start(&["--never-hooks", "--max-secs", "1"], &[], &t.0);
    assert_eq!(p.exit_code(), Some(3));
    p.until("cap: secs");
}

#[test]
fn claude_runs_the_hooks_from_its_settings() {
    let t = Tmp::new("claude");
    let hooks = t.0.join("hooks.txt");
    let cmd = format!("printf '%s\\n' \"$(cat)\" >> '{}'", hooks.display());
    let entry = |c: &str| json!([{"hooks": [{"type": "command", "command": c, "timeout": 5}]}]);
    let settings =
        json!({"hooks": {"SessionStart": entry(&cmd), "UserPromptSubmit": entry(&cmd), "Stop": entry(&cmd)}});
    let state = t.0.join("state");
    let plugins = t.0.join("plugins");
    fs::create_dir_all(plugins.join("skills/qa.probe")).unwrap();
    fs::write(plugins.join("skills/qa.probe/SKILL.md"), "---\nname: probe\n---\n").unwrap();
    let mut p = Pty::start(
        &[
            "--as",
            "claude",
            "--state",
            state.to_str().unwrap(),
            "--session-id",
            "c1",
            "--settings",
            &settings.to_string(),
            "--plugin-dir",
            plugins.to_str().unwrap(),
            "--model",
            "opus",
            "--max-secs",
            "20",
        ],
        &[],
        &t.0,
    );
    p.until("> ");
    assert!(p.text().contains("skill qa.probe"), "{}", p.text());
    p.send(b"hi\r");
    p.until("echo: hi");
    let got: Vec<Value> = until_lines(&hooks, 3).iter().map(|l| serde_json::from_str(l).unwrap()).collect();
    let names: Vec<&str> = got.iter().map(|v| v["hook_event_name"].as_str().unwrap()).collect();
    assert_eq!(names, ["SessionStart", "UserPromptSubmit", "Stop"]);
    assert_eq!(got[1]["prompt"], "hi");
    assert_eq!(got[2]["last_assistant_message"], "echo: hi");
    assert!(got.iter().all(|v| v["session_id"] == "c1" && v["cwd"] == t.0.display().to_string()));
    let mut bad = Pty::start(&["--as", "claude", "--dangerously-skip-permissions"], &[], &t.0);
    assert_eq!(bad.exit_code(), Some(1));
}

#[test]
fn codex_runs_only_trusted_hooks_and_strips_tokens() {
    let t = Tmp::new("codex");
    let home = t.0.join("home");
    fs::create_dir_all(home.join("skills/qa.probe")).unwrap();
    fs::write(home.join("skills/qa.probe/SKILL.md"), "x").unwrap();
    let out = t.0.join("hooks.txt");
    let cmd = format!("printf '%s token=%s\\n' \"$(cat)\" \"${{AGENTLOFT_TOKEN:-none}}\" >> '{}'", out.display());
    let entry = json!([{"hooks": [{"type": "command", "command": cmd}]}]);
    fs::write(home.join("hooks.json"), json!({"hooks": {"SessionStart": entry, "Stop": entry}}).to_string()).unwrap();
    // Only Stop is trusted.
    let key = format!("{}/hooks.json:stop:0:0", home.display());
    fs::write(home.join("config.toml"), format!("model = \"x\"\n[hooks.state.\"{key}\"]\ntrusted_hash = \"h1\"\n"))
        .unwrap();
    let mut p = Pty::start(
        &["--as", "codex", "--state", t.0.join("state").to_str().unwrap(), "--max-secs", "20"],
        &[("CODEX_HOME", &home), ("AGENTLOFT_TOKEN", Path::new("secret-token"))],
        &t.0,
    );
    p.until("> ");
    assert!(p.text().contains("skill qa.probe"));
    p.send(b"run echo tool=${AGENTLOFT_TOKEN:-none}\r");
    p.until("tool=none");
    let got = until_lines(&out, 1);
    assert_eq!(got.len(), 1, "SessionStart is untrusted: {got:?}");
    assert!(got[0].contains("\"hook_event_name\":\"Stop\"") && got[0].ends_with("token=none"), "{got:?}");

    // A config.toml that does not parse stops Codex at start.
    fs::write(home.join("config.toml"), "model = \n").unwrap();
    let mut p = Pty::start(&["--as", "codex"], &[("CODEX_HOME", &home)], &t.0);
    assert_eq!(p.exit_code(), Some(1));
    p.until("config.toml");
}

#[test]
fn codex_runs_session_start_only_with_the_first_prompt() {
    let t = Tmp::new("codexstart");
    let home = t.0.join("home");
    fs::create_dir_all(&home).unwrap();
    let out = t.0.join("hooks.txt");
    let cmd = format!("cat >> '{}'; echo >> '{}'", out.display(), out.display());
    let entry = json!([{"hooks": [{"type": "command", "command": cmd}]}]);
    let names = ["SessionStart", "UserPromptSubmit", "Stop"];
    let hooks: serde_json::Map<String, serde_json::Value> =
        names.iter().map(|n| (n.to_string(), entry.clone())).collect();
    fs::write(home.join("hooks.json"), json!({ "hooks": hooks }).to_string()).unwrap();
    let state: String = ["session_start", "user_prompt_submit", "stop"]
        .iter()
        .map(|e| format!("[hooks.state.\"{}/hooks.json:{e}:0:0\"]\ntrusted_hash = \"h\"\n", home.display()))
        .collect();
    fs::write(home.join("config.toml"), state).unwrap();
    let mut p = Pty::start(&["--as", "codex", "--max-secs", "20"], &[("CODEX_HOME", &home)], &t.0);
    p.until("> ");
    std::thread::sleep(std::time::Duration::from_millis(500));
    assert!(events(&out).is_empty(), "no hook before the first prompt: {:?}", events(&out));
    p.send(b"one\r");
    p.until("echo: one");
    p.send(b"two\r");
    p.until("echo: two");
    let got = until_lines(&out, 5);
    let got: Vec<String> = got
        .iter()
        .map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap()["hook_event_name"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(got, ["SessionStart", "UserPromptSubmit", "Stop", "UserPromptSubmit", "Stop"]);
}

#[test]
fn direct_lists_its_skills_and_home() {
    let t = Tmp::new("direct");
    let skills = t.0.join("skills");
    fs::create_dir_all(skills.join("test.sender.qa-probe")).unwrap();
    fs::write(skills.join("test.sender.qa-probe/SKILL.md"), "x").unwrap();
    let home = t.0.join("home");
    fs::create_dir_all(&home).unwrap();
    fs::write(home.join("config.toml"), "a = 1\n").unwrap();
    std::os::unix::fs::symlink("/nowhere/auth", home.join("auth")).unwrap();
    let state = t.0.join("state");
    let p = Pty::start(
        &[
            "--never-hooks",
            "--session-id",
            "d1",
            "--state",
            state.to_str().unwrap(),
            "--skills",
            skills.to_str().unwrap(),
            "--home-env",
            "QA_HOME",
            "--isolated",
            "--max-secs",
            "20",
        ],
        &[("QA_HOME", &home)],
        &t.0,
    );
    p.until("> ");
    let text = p.text();
    assert!(text.contains("flags --isolated\nskill test.sender.qa-probe\n"), "{text}");
    let listing: Value = serde_json::from_str(&fs::read_to_string(state.join("d1/home.json")).unwrap()).unwrap();
    assert_eq!(listing, json!({"config.toml": {"text": "a = 1\n"}, "auth": {"link": "/nowhere/auth"}}));
}
