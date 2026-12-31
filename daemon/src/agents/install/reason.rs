//! Why an agent is not there after its installer ended, as the daemon finds it out itself. The installer's own words are
//! the person's to read: nothing of a terminal is read here, and nothing of what a check prints is kept or logged.

use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

use agentloft_protocol::InstallTrouble;

use crate::plugins::procs::env::{entries, which};
use crate::state::State;

/// Less room than this on the home folder's disk stops an installer: the program is over 200 MB, and is there twice for a
/// moment.
const ROOM: u64 = 500 * 1024 * 1024;
/// How long the maker's site has to answer.
const REACH_WAIT: Duration = Duration::from_secs(12);
/// The exit a shell gives for a program the system killed: on a small server, for its memory.
const KILLED: i32 = 137;

/// Whether the maker's site gives this computer the installer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reach {
    Yes,
    /// It answered, and not with the installer.
    Declined,
    No,
}

/// What the daemon looked at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Facts {
    /// The installer's exit; `None` when a signal ended it.
    pub code: Option<i32>,
    pub curl: bool,
    /// The bytes free for the person where their home folder is; `None` when the system would not say.
    pub free: Option<u64>,
    pub reach: Reach,
}

impl Facts {
    pub async fn gather(state: &State, code: Option<i32>, url: &str) -> Facts {
        let base = state.plugins.work.base_env().await;
        let curl = which("curl", &entries(&base.agents_path, &[]), &[]).is_some();
        let free = std::env::var_os("HOME").and_then(|h| free(Path::new(&h)));
        // Asked last, and only when nothing said before explains it: it takes the longest.
        let known = Facts { code, curl, free, reach: Reach::Yes };
        let reach = match known.trouble() {
            InstallTrouble::NotFound | InstallTrouble::Other => reach(state, url).await,
            _ => Reach::Yes,
        };
        Facts { reach, ..known }
    }

    /// The reason to say: the surest one first. The installer's exit alone is none: its pipe ends well without curl and
    /// without internet.
    pub fn trouble(&self) -> InstallTrouble {
        if self.code == Some(KILLED) {
            InstallTrouble::NoMemory
        } else if !self.curl {
            InstallTrouble::NoCurl
        } else if self.free.is_some_and(|b| b < ROOM) {
            InstallTrouble::DiskFull
        } else if self.reach == Reach::No {
            InstallTrouble::Unreachable
        } else if self.reach == Reach::Declined {
            InstallTrouble::Declined
        } else if self.code == Some(0) {
            InstallTrouble::NotFound
        } else {
            InstallTrouble::Other
        }
    }
}

/// Whether the program at `path` answers `--version`.
pub async fn answers(path: &Path, env: Vec<(String, String)>) -> Result<(), InstallTrouble> {
    let mut cmd = Command::new(path);
    cmd.arg("--version").env_clear().envs(env);
    match ended(cmd, super::VERSION_WAIT).await {
        Some(status) if status.success() => Ok(()),
        Some(status) if killed(&status) => Err(InstallTrouble::NoMemory),
        _ => Err(InstallTrouble::Broken),
    }
}

fn killed(status: &ExitStatus) -> bool {
    use std::os::unix::process::ExitStatusExt;
    status.signal() == Some(libc::SIGKILL) || status.code() == Some(KILLED)
}

/// Asks for the installer as its own command does, by the person's login shell, so with their proxy: what comes is thrown
/// away, only curl's exit counts.
async fn reach(state: &State, url: &str) -> Reach {
    let line = format!("curl -fsSL -o /dev/null --max-time 10 {}", crate::shell_line::quoted(url));
    let mut argv = super::argv(&state.login_shell(), &line).into_iter();
    let mut cmd = Command::new(argv.next().expect("a shell"));
    cmd.args(argv).env_clear().envs(state.install_env()).current_dir(state.home().unwrap_or_else(|| "/".into()));
    match ended(cmd, REACH_WAIT).await.and_then(|s| s.code()) {
        Some(0) => Reach::Yes,
        // The site's own refusal, after `-f`.
        Some(22) => Reach::Declined,
        _ => Reach::No,
    }
}

/// How `cmd` ended, with nothing to read and its words thrown away; `None`: it did not start, or took longer than `wait`
/// (its whole group is killed then).
async fn ended(mut cmd: Command, wait: Duration) -> Option<ExitStatus> {
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).process_group(0);
    let run = move || {
        let mut child = cmd.spawn().ok()?;
        let until = Instant::now() + wait;
        loop {
            match child.try_wait() {
                Ok(Some(status)) => return Some(status),
                Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(50)),
                _ => {
                    // SAFETY: killpg on the group made above, whose leader is not waited for yet.
                    unsafe { libc::killpg(child.id() as libc::pid_t, libc::SIGKILL) };
                    let _ = child.wait();
                    return None;
                }
            }
        }
    };
    tokio::task::spawn_blocking(run).await.ok().flatten()
}

/// The bytes free for this user on `path`'s disk.
fn free(path: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: statvfs writes into `out`, which is one; it is read only when the call says it did.
    let mut out: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut out) } != 0 {
        return None;
    }
    #[allow(clippy::unnecessary_cast)] // its fields are narrower on macOS
    Some((out.f_bavail as u64).saturating_mul(out.f_frsize as u64))
}

/// The command that installs `package` with this system's package manager; none on one agentloft does not know. Shown to the
/// person, never run.
pub async fn package_command(state: &State, package: &str) -> Option<String> {
    let base = state.plugins.work.base_env().await;
    package_line(&entries(&base.agents_path, &[]), package)
}

pub fn package_line(path: &[PathBuf], package: &str) -> Option<String> {
    const MANAGERS: [(&str, &str); 6] = [
        ("apt", "apt install"),
        ("dnf", "dnf install"),
        ("yum", "yum install"),
        ("pacman", "pacman -S"),
        ("zypper", "zypper install"),
        ("apk", "apk add"),
    ];
    if !cfg!(target_os = "linux") && !cfg!(test) {
        return None;
    }
    let (_, install) = MANAGERS.iter().find(|(program, _)| which(program, path, &[]).is_some())?;
    // SAFETY: geteuid only answers.
    let sudo = if unsafe { libc::geteuid() } == 0 { "" } else { "sudo " };
    Some(format!("{sudo}{install} {package}"))
}
