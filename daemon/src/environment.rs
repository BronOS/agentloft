//! The children's environment under a service manager. A daemon copies its environment once, at start; started by
//! the user's service manager at login, that copy is the manager's, which lacks what the graphical session sets later
//! (the Wayland display, the SSH agent, the session bus). So a daemon started by the systemd unit (`AGENTLOFT_SERVICE=1`,
//! which children never get) asks the user manager again at each start of a program, for a fixed list of names only,
//! and lays their values over its own copy. A plain daemon, started from a shell or by the app, never asks: its own
//! environment is already the session's.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// What a program started by the daemon is given, asked at each start.
pub type Environment = Arc<dyn Fn() -> Vec<(String, String)> + Send + Sync>;

/// Asks the user manager for its environment (`systemctl --user show-environment`'s output), waiting at most the given
/// time. `None`: no answer in time, or a failure.
pub type Ask = Arc<dyn Fn(Duration) -> Option<String> + Send + Sync>;

/// The variable the systemd unit sets; the daemon drops every `AGENTLOFT_` variable but the data folder from its
/// children's environment.
pub const SERVICE_VAR: &str = "AGENTLOFT_SERVICE";

/// The longest a start of a program waits for the manager.
pub const ASK_LIMIT: Duration = Duration::from_millis(500);

/// The names taken from the manager: what a graphical session and its login add. Never the whole environment, which
/// would bring whatever any program imported into the manager, secrets included.
pub const NAMES: &[&str] = &[
    "PATH",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "SSH_AUTH_SOCK",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_RUNTIME_DIR",
    "XDG_SESSION_TYPE",
    "XDG_SESSION_DESKTOP",
    "XDG_CURRENT_DESKTOP",
    "XDG_DATA_DIRS",
    "XDG_CONFIG_DIRS",
    "HYPRLAND_INSTANCE_SIGNATURE",
];

/// The children's environment: `base` as it is, or, under the unit (`service`), `base` with the manager's values of
/// [`NAMES`] laid over it, asked at each call. A manager that does not answer in [`ASK_LIMIT`] leaves the values of
/// its last answer.
pub fn source(base: Vec<(String, String)>, service: bool, ask: Ask) -> Environment {
    if !service {
        return Arc::new(move || base.clone());
    }
    let last: Mutex<BTreeMap<String, String>> = Mutex::default();
    Arc::new(move || {
        // Asked with no lock held, so starts at the same time do not queue behind each other's answer; and, on a
        // worker of the runtime, as blocking work, so the worker's other tasks go on meanwhile.
        let answer = match tokio::runtime::Handle::try_current() {
            Ok(rt) if rt.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
                tokio::task::block_in_place(|| ask(ASK_LIMIT))
            }
            _ => ask(ASK_LIMIT),
        };
        let mut last = last.lock().expect("environment lock");
        if let Some(text) = answer {
            *last = listed(&text);
        }
        let mut env: Vec<(String, String)> = base.iter().filter(|(k, _)| !last.contains_key(k)).cloned().collect();
        env.extend(last.iter().map(|(k, v)| (k.clone(), v.clone())));
        env
    })
}

/// The values of [`NAMES`] in `systemctl --user show-environment`'s output (`NAME=value` per line). A value the
/// manager had to quote (`$'…'`, for control characters) is left out rather than unquoted by hand; so is an empty one.
fn listed(text: &str) -> BTreeMap<String, String> {
    text.lines()
        .filter_map(|line| line.split_once('='))
        .filter(|(name, value)| NAMES.contains(name) && !value.is_empty() && !value.starts_with("$'"))
        .map(|(name, value)| (name.to_string(), value.to_string()))
        .collect()
}

/// Whether this daemon was started by the systemd unit.
pub fn under_service(vars: &[(String, String)]) -> bool {
    vars.iter().any(|(k, v)| k == SERVICE_VAR && v == "1")
}

/// The user manager, asked through `program` (`/usr/bin/systemctl`, or a stand-in in tests) with fixed arguments and
/// no shell. A program that has not answered within the limit is killed.
pub fn manager(program: &Path) -> Ask {
    let program: PathBuf = program.to_path_buf();
    Arc::new(move |limit| ask_once(&program, limit))
}

/// `/usr/bin/systemctl`, where every systemd system has it.
pub fn systemctl() -> Ask {
    manager(Path::new("/usr/bin/systemctl"))
}

fn ask_once(program: &Path, limit: Duration) -> Option<String> {
    let mut child = Command::new(program)
        .args(["--user", "show-environment"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut out = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    // Read on a thread, so the wait below is bounded whatever the program does with its output.
    std::thread::spawn(move || {
        let mut text = String::new();
        let read = out.read_to_string(&mut text).map(|_| text);
        let _ = tx.send(read);
    });
    match rx.recv_timeout(limit) {
        Ok(Ok(text)) => {
            let ok = child.wait().map(|s| s.success()).unwrap_or(false);
            ok.then_some(text)
        }
        _ => {
            let _ = child.kill();
            let _ = child.wait();
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn vars(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    fn get(env: &[(String, String)], name: &str) -> Option<String> {
        let found: Vec<_> = env.iter().filter(|(k, _)| k == name).collect();
        assert!(found.len() <= 1, "{name} once at most: {env:?}");
        found.first().map(|(_, v)| v.clone())
    }

    /// A manager that gives its answers in turn (`None`: no answer in time), and records each limit it was given.
    fn scripted(answers: Vec<Option<&'static str>>) -> (Ask, Arc<Mutex<Vec<Duration>>>) {
        let limits = Arc::new(Mutex::new(Vec::new()));
        let next = AtomicUsize::new(0);
        let seen = limits.clone();
        let ask: Ask = Arc::new(move |limit| {
            seen.lock().unwrap().push(limit);
            let i = next.fetch_add(1, Ordering::SeqCst);
            answers.get(i).copied().flatten().map(str::to_string)
        });
        (ask, limits)
    }

    #[test]
    fn the_session_is_asked_each_time() {
        let base = vars(&[("PATH", "/usr/bin:/bin"), ("HOME", "/home/x"), ("LANG", "C.UTF-8")]);
        let (ask, limits) = scripted(vec![
            Some("PATH=/usr/bin:/bin\nHOME=/elsewhere\nSECRET_TOKEN=abc\n"),
            Some("PATH=/home/x/.local/bin:/usr/bin\nWAYLAND_DISPLAY=wayland-1\nSSH_AUTH_SOCK=/run/user/1000/ssh\n"),
            None,
            Some("WAYLAND_DISPLAY=wayland-2\nWEIRD=$'a\\nb'\nDISPLAY=$'x\\ny'\n"),
        ]);
        let env = source(base, true, ask);

        let first = env();
        assert_eq!(get(&first, "WAYLAND_DISPLAY"), None, "not imported yet");
        assert_eq!(get(&first, "HOME").as_deref(), Some("/home/x"), "only listed names come from the manager");
        assert_eq!(get(&first, "SECRET_TOKEN"), None, "an unlisted name never comes through");

        let second = env();
        assert_eq!(get(&second, "WAYLAND_DISPLAY").as_deref(), Some("wayland-1"), "imported since the first start");
        assert_eq!(get(&second, "PATH").as_deref(), Some("/home/x/.local/bin:/usr/bin"), "the manager's PATH wins");
        assert_eq!(get(&second, "SSH_AUTH_SOCK").as_deref(), Some("/run/user/1000/ssh"));
        assert_eq!(get(&second, "LANG").as_deref(), Some("C.UTF-8"), "the rest is the daemon's own");

        let third = env();
        assert_eq!(get(&third, "WAYLAND_DISPLAY").as_deref(), Some("wayland-1"), "no answer: the last values stay");
        assert_eq!(get(&third, "SSH_AUTH_SOCK").as_deref(), Some("/run/user/1000/ssh"));

        let fourth = env();
        assert_eq!(get(&fourth, "WAYLAND_DISPLAY").as_deref(), Some("wayland-2"));
        assert_eq!(get(&fourth, "SSH_AUTH_SOCK"), None, "an answer replaces the last one whole");
        assert_eq!(get(&fourth, "DISPLAY"), None, "a quoted value is left out");
        assert_eq!(get(&fourth, "PATH").as_deref(), Some("/usr/bin:/bin"), "back to the daemon's own");

        assert_eq!(*limits.lock().unwrap(), vec![ASK_LIMIT; 4], "asked once per start, with the limit each time");
    }

    /// Two programs starting at once ask the manager at once: neither waits for the other's answer.
    #[test]
    fn starts_do_not_wait_on_each_other() {
        let (inside, most) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let rx = Mutex::new(rx);
        let (i, m) = (inside.clone(), most.clone());
        let ask: Ask = Arc::new(move |_| {
            let now = i.fetch_add(1, Ordering::SeqCst) + 1;
            m.fetch_max(now, Ordering::SeqCst);
            if now == 2 {
                let _ = tx.send(());
            } else {
                // Waits for the other start to be asking too (at most 5 s: a lock held across the ask never lets it).
                let _ = rx.lock().unwrap().recv_timeout(Duration::from_secs(5));
            }
            i.fetch_sub(1, Ordering::SeqCst);
            Some("PATH=/x\n".to_string())
        });
        let env = source(Vec::new(), true, ask);
        let (a, b) = (env.clone(), env.clone());
        let one = std::thread::spawn(move || a());
        let two = std::thread::spawn(move || b());
        one.join().unwrap();
        two.join().unwrap();
        assert_eq!(most.load(Ordering::SeqCst), 2, "the second start waited for the first's answer");
    }

    /// A start asks from a worker of the runtime: the wait hands the worker's other tasks on, so they go on meanwhile.
    #[test]
    fn the_ask_does_not_hold_up_the_runtime() {
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap();
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let rx = Mutex::new(rx);
        let ask: Ask = Arc::new(move |_| {
            // Answers once another task of the runtime ran (at most 5 s).
            rx.lock().unwrap().recv_timeout(Duration::from_secs(5)).ok().map(|()| "PATH=/answered\n".to_string())
        });
        let env = source(Vec::new(), true, ask);
        let got = rt.block_on(async move {
            let start = tokio::spawn(async move { env() });
            tokio::task::yield_now().await;
            let other = tokio::spawn(async move {
                let _ = tx.send(());
            });
            let got = start.await.unwrap();
            other.await.unwrap();
            got
        });
        assert_eq!(get(&got, "PATH").as_deref(), Some("/answered"), "the other task never ran while the start asked");
    }

    #[test]
    fn a_plain_daemon_keeps_its_own() {
        let (ask, limits) = scripted(vec![Some("WAYLAND_DISPLAY=wayland-1\n")]);
        let base = vars(&[("PATH", "/usr/bin")]);
        let env = source(base.clone(), false, ask);
        assert_eq!(env(), base);
        assert_eq!(env(), base);
        assert!(limits.lock().unwrap().is_empty(), "the manager is never asked");
    }

    #[test]
    fn only_the_units_variable_makes_a_service() {
        assert!(under_service(&vars(&[(SERVICE_VAR, "1")])));
        assert!(!under_service(&vars(&[(SERVICE_VAR, "0")])));
        assert!(!under_service(&vars(&[("PATH", "/usr/bin")])));
    }

    /// A stand-in for `systemctl`: a script in a private folder.
    fn script(dir: &Path, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("systemctl");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        path
    }

    #[test]
    fn the_real_ask_reads_the_manager_with_fixed_arguments() {
        let dir = crate::auth::testdir::TestDir::new();
        let program =
            script(dir.path(), r#"[ "$1 $2" = "--user show-environment" ] || exit 3; echo WAYLAND_DISPLAY=wayland-9"#);
        assert_eq!(manager(&program)(ASK_LIMIT).as_deref(), Some("WAYLAND_DISPLAY=wayland-9\n"));
        let failing = script(dir.path(), "echo PATH=/x; exit 1");
        assert_eq!(manager(&failing)(ASK_LIMIT), None, "a failed answer is no answer");
        assert_eq!(manager(&dir.path().join("missing"))(ASK_LIMIT), None);
    }

    #[test]
    fn a_manager_that_hangs_is_given_up_on() {
        let dir = crate::auth::testdir::TestDir::new();
        // It never ends by itself: only the kill at the limit lets the ask return.
        let program = script(dir.path(), "echo PATH=/x; exec sleep 1000");
        assert_eq!(manager(&program)(Duration::from_millis(50)), None);
    }
}
