//! The daemon under test: started on a data folder of its own, held to a time limit and a memory cap by a watchdog,
//! and stopped (stdin closed, then killed) when dropped. The bench signs in with the token file's token, the trusted
//! owner device, and adds its project folder through `project.add`.

use std::io::{BufRead, BufReader};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

pub struct Daemon {
    pub pid: u32,
    pub addr: SocketAddr,
    /// The token file's token, which every bench connection presents.
    pub token: String,
    /// The bench's project folder, where terminals start.
    pub project_dir: PathBuf,
    child: Arc<Mutex<Child>>,
    stdin: Option<ChildStdin>,
    done: Arc<AtomicBool>,
    /// Why the watchdog stopped the daemon, if it did.
    pub stopped: Arc<Mutex<Option<String>>>,
    dir: PathBuf,
}

impl Daemon {
    /// Starts `program` on a fresh data folder of its own, and waits for `listening <addr>`.
    pub fn start(program: &Path, time_limit: Duration, memory_cap_kb: u64) -> Result<Daemon, String> {
        let dir = std::env::temp_dir().join(format!("agentloft-bench-{}", std::process::id()));
        let project = dir.join("project");
        std::fs::create_dir_all(&project).map_err(|e| format!("{}: {e}", project.display()))?;
        let mut child = Command::new(program)
            // The daemon exits when its stdin closes: if the bench dies, the daemon goes with it.
            .arg("--exit-with-stdin")
            .args(["--port", "0"])
            // Its own data folder (token file, access log, socket): never the person's.
            .env("AGENTLOFT_DATA_DIR", dir.join("data"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|e| format!("cannot start {}: {e}", program.display()))?;
        let pid = child.id();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().expect("stdout was piped");
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let mut lines = BufReader::new(stdout);
            let mut first = String::new();
            let _ = tx.send(lines.read_line(&mut first).map(|_| first));
            // Drain the rest, so the daemon never blocks on a full pipe.
            let _ = std::io::copy(&mut lines, &mut std::io::sink());
        });
        let child = Arc::new(Mutex::new(child));
        let done = Arc::new(AtomicBool::new(false));
        let stopped = Arc::new(Mutex::new(None));
        watchdog(pid, child.clone(), done.clone(), stopped.clone(), time_limit, memory_cap_kb);
        let mut daemon = Daemon {
            pid,
            addr: "127.0.0.1:0".parse().expect("an address"),
            token: String::new(),
            project_dir: project,
            child,
            stdin,
            done,
            stopped,
            dir: dir.clone(),
        };

        let line = rx
            .recv_timeout(Duration::from_secs(20))
            .map_err(|_| "the daemon did not say where it listens within 20 s".to_string())?
            .map_err(|e| format!("reading the daemon's stdout: {e}"))?;
        daemon.addr = line
            .trim()
            .strip_prefix("listening ")
            .and_then(|a| a.parse().ok())
            .ok_or_else(|| format!("the daemon said {line:?}, not \"listening <addr>\""))?;
        let token_file = dir.join("data").join("local-token");
        daemon.token = std::fs::read_to_string(&token_file).map_err(|e| format!("{}: {e}", token_file.display()))?;
        Ok(daemon)
    }

    /// The daemon process's resident memory, in KiB (`ps -o rss=`, on macOS and Linux alike).
    pub fn rss_kb(&self) -> Result<u64, String> {
        rss_kb(self.pid)
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        self.done.store(true, Ordering::Release);
        drop(self.stdin.take()); // the daemon closes its terminals and exits
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut child = self.child.lock().expect("child lock");
        while matches!(child.try_wait(), Ok(None)) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        if matches!(child.try_wait(), Ok(None)) {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

pub fn rss_kb(pid: u32) -> Result<u64, String> {
    let out =
        Command::new("ps").args(["-o", "rss=", "-p", &pid.to_string()]).output().map_err(|e| format!("ps: {e}"))?;
    let text = String::from_utf8_lossy(&out.stdout);
    text.trim().parse().map_err(|_| format!("ps gave no memory for process {pid}: {text:?}"))
}

/// Kills the daemon past the time limit or the memory cap, and says why.
fn watchdog(
    pid: u32,
    child: Arc<Mutex<Child>>,
    done: Arc<AtomicBool>,
    stopped: Arc<Mutex<Option<String>>>,
    time_limit: Duration,
    memory_cap_kb: u64,
) {
    let started = Instant::now();
    thread::spawn(move || {
        while !done.load(Ordering::Acquire) {
            let why = if started.elapsed() > time_limit {
                Some(format!("the run passed its time limit of {} s", time_limit.as_secs()))
            } else {
                match rss_kb(pid) {
                    Ok(kb) if kb > memory_cap_kb => Some(format!(
                        "the daemon's memory ({} MB) passed the cap of {} MB",
                        kb / 1024,
                        memory_cap_kb / 1024
                    )),
                    _ => None,
                }
            };
            if let Some(why) = why {
                let mut child = child.lock().expect("child lock");
                if matches!(child.try_wait(), Ok(None)) {
                    eprintln!("bench: stopping the daemon: {why}");
                    let _ = child.kill();
                    *stopped.lock().expect("stopped lock") = Some(why);
                }
                return;
            }
            // Once a second: `ps` forks, and the measures should not compete with it.
            thread::sleep(Duration::from_secs(1));
        }
    });
}
