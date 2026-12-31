//! Fetching a plugin or the index from a git repository (ADR 0030). `git` runs argv-only, never through a shell, in an
//! empty environment with no system or user configuration, no hooks, no submodules, no prompts and only the `https`
//! transport (`file` too in debug builds, for tests), into a bare repository in the staging folder. The fetched tree
//! is listed and checked (files, bytes, modes, every link resolved inside the tree) **before** anything is checked out,
//! and the fetch is killed when the staging folder grows past the byte cap or the time runs out.
//!
//! [`Git`] is the seam: [`SystemGit`] runs the real binary; tests may use a folder instead.

use std::ffi::OsString;
use std::fmt;
use std::io::Read;
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// An install's caps (design §16): 60 s, 50 MiB, 5,000 files.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub time: Duration,
    pub bytes: u64,
    pub files: usize,
}

pub const INSTALL_LIMITS: Limits = Limits { time: Duration::from_secs(60), bytes: 50 * 1024 * 1024, files: 5_000 };

/// The longest tag name accepted.
const MAX_TAG: usize = 128;
/// The longest URL accepted.
const MAX_URL: usize = 2048;
/// How much of git's stderr is kept for an error message.
const MAX_STDERR: usize = 4096;
/// What a step that answers nothing may still print before it counts as wrong.
const CHATTER: u64 = 64 * 1024;
/// The address space a git run may take (Linux, with its helpers; on macOS the resident size of git's group, its helpers
/// with it, is watched): an
/// object git inflates whole (a commit, a tree) cannot take the machine's memory.
pub const GIT_MEMORY: u64 = 1 << 30;
/// How often a running git is checked against its deadline and the folder's size.
const POLL: Duration = Duration::from_millis(50);

/// Why a fetch or a checkout failed. Never holds a secret: URLs with userinfo are refused before git runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GitError {
    /// Not `https://host/path` (or `file://` in a debug build), or it has userinfo, a query or a fragment.
    BadUrl(String),
    /// Not a tag name git would accept.
    BadTag,
    /// No usable git on this machine.
    NotInstalled,
    /// The time ran out.
    Timeout,
    /// The fetched files, or the staging folder, passed the byte cap.
    TooBig,
    /// More files than the cap.
    TooManyFiles,
    /// A link in the tree points out of it, or to an absolute path.
    LinkOut(String),
    /// A submodule (a gitlink) in the tree.
    Submodule(String),
    /// A path git should never have written (`..`, `.git`, a control character).
    BadPath(String),
    /// git failed: the last lines of what it said.
    Failed(String),
}

impl fmt::Display for GitError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            GitError::BadUrl(why) => write!(f, "not a source agentloft fetches: {why}"),
            GitError::BadTag => write!(f, "not a tag name"),
            GitError::NotInstalled => write!(f, "git is not installed"),
            GitError::Timeout => write!(f, "git took longer than {} s", INSTALL_LIMITS.time.as_secs()),
            GitError::TooBig => write!(f, "the package is larger than {} MiB", INSTALL_LIMITS.bytes >> 20),
            GitError::TooManyFiles => write!(f, "the package has more than {} files", INSTALL_LIMITS.files),
            GitError::LinkOut(p) => write!(f, "{p} is a link pointing out of the package"),
            GitError::Submodule(p) => write!(f, "{p} is a submodule; packages may not have any"),
            GitError::BadPath(p) => write!(f, "the package has a path agentloft refuses: {p}"),
            GitError::Failed(said) => write!(f, "git failed: {said}"),
        }
    }
}

impl std::error::Error for GitError {}

/// A source URL that passed [`SourceUrl::parse`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceUrl(String);

impl SourceUrl {
    /// `https://host[:port]/path`: no userinfo (it would reach `access.log`), no query, no fragment, no white space
    /// or control character. `file:///abs/path` only when `allow_file` (debug builds).
    pub fn parse(url: &str, allow_file: bool) -> Result<SourceUrl, GitError> {
        let bad = |why: &str| Err(GitError::BadUrl(why.to_string()));
        if url.len() > MAX_URL {
            return bad("too long");
        }
        if url.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return bad("white space or a control character");
        }
        if url.contains(['?', '#']) {
            return bad("a query or a fragment");
        }
        if let Some(path) = url.strip_prefix("file://") {
            if !allow_file {
                return bad("only https:// sources");
            }
            if !path.starts_with('/') || Path::new(path).components().any(|c| c == Component::ParentDir) {
                return bad("a file:// source names an absolute folder");
            }
            return Ok(SourceUrl(url.to_string()));
        }
        let Some(rest) = url.strip_prefix("https://") else { return bad("only https:// sources") };
        let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
        if authority.contains('@') {
            return bad("a user name or password in the address");
        }
        let host = match authority.rsplit_once(':') {
            Some((host, port)) if !port.is_empty() && port.len() <= 5 && port.bytes().all(|b| b.is_ascii_digit()) => {
                host
            }
            Some(_) => return bad("a port that is not a number"),
            None => authority,
        };
        let host_ok = !host.is_empty()
            && host.len() <= 253
            && !host.starts_with(['-', '.'])
            && host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.');
        if !host_ok {
            return bad("not a host name");
        }
        if path.is_empty() {
            return bad("no repository path");
        }
        Ok(SourceUrl(url.to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for SourceUrl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// A tag name git accepts and agentloft can pass safely: letters, digits, `._/-`, not starting with `-` or `/`, no
/// `..`, no `//`, not ending in `/` or `.lock`.
pub fn tag_ok(tag: &str) -> Result<(), GitError> {
    let ok = !tag.is_empty()
        && tag.len() <= MAX_TAG
        && tag.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-'))
        && !tag.starts_with(['-', '/', '.'])
        && !tag.ends_with(['/', '.'])
        && !tag.ends_with(".lock")
        && !tag.contains("..")
        && !tag.contains("//")
        && !tag.split('/').any(|part| part.starts_with('.'));
    if ok { Ok(()) } else { Err(GitError::BadTag) }
}

/// A commit id as git prints it (SHA-1 or SHA-256).
pub fn commit_ok(commit: &str) -> bool {
    matches!(commit.len(), 40 | 64) && commit.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// What to fetch: a tag, or the head of the default branch (the index).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ref {
    Tag(String),
    Head,
}

impl Ref {
    fn refspec(&self) -> String {
        match self {
            Ref::Tag(tag) => format!("refs/tags/{tag}"),
            Ref::Head => "HEAD".into(),
        }
    }
}

/// One entry of a fetched tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    /// Relative to the tree's root, `/`-separated.
    pub path: String,
    pub kind: EntryKind,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EntryKind {
    File {
        executable: bool,
    },
    /// A symbolic link and its target as stored.
    Link {
        target: String,
    },
    /// A gitlink: a submodule.
    Submodule,
}

/// A fetched commit and its tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fetched {
    pub commit: String,
    pub entries: Vec<Entry>,
}

/// The seam between installs and git.
pub trait Git: Send + Sync {
    /// Fetches `what` of `url` into a new repository in `stage` (an empty folder), and lists its tree. Ends by
    /// `deadline`; `stage` may not grow past `max_bytes`.
    fn fetch(
        &self,
        url: &SourceUrl,
        what: &Ref,
        stage: &Path,
        deadline: Instant,
        max_bytes: u64,
    ) -> Result<Fetched, GitError>;
    /// Writes the fetched commit's files into `into` (an empty folder).
    fn checkout(&self, stage: &Path, commit: &str, into: &Path, deadline: Instant) -> Result<(), GitError>;
    /// One file of the fetched commit, at most `max` bytes.
    fn read(&self, stage: &Path, commit: &str, path: &str, max: u64, deadline: Instant) -> Result<Vec<u8>, GitError>;
}

/// The checks a fetched tree passes before it is checked out: the file count and the bytes under `limits`; no
/// submodule; no path with `..`, an absolute start, a `.git` component in any case, or a control character; every
/// link relative and resolving inside the tree. A link through another link is checked again on disk after the
/// checkout ([`super::package::no_link_out`]).
pub fn check_tree(entries: &[Entry], limits: Limits) -> Result<(), GitError> {
    if entries.len() > limits.files {
        return Err(GitError::TooManyFiles);
    }
    let total: u64 = entries.iter().map(|e| e.size).fold(0, u64::saturating_add);
    if total > limits.bytes {
        return Err(GitError::TooBig);
    }
    for entry in entries {
        let parts: Vec<&str> = entry.path.split('/').collect();
        let path_ok = !entry.path.is_empty()
            && !entry.path.chars().any(char::is_control)
            && parts.iter().all(|p| !p.is_empty() && *p != "." && *p != ".." && !p.eq_ignore_ascii_case(".git"));
        if !path_ok {
            return Err(GitError::BadPath(printable(&entry.path)));
        }
        match &entry.kind {
            EntryKind::File { .. } => {}
            EntryKind::Submodule => return Err(GitError::Submodule(printable(&entry.path))),
            EntryKind::Link { target } => {
                if !link_stays_inside(&parts[..parts.len() - 1], target) {
                    return Err(GitError::LinkOut(printable(&entry.path)));
                }
            }
        }
    }
    Ok(())
}

/// Whether a link in folder `dir` (components from the root) to `target` resolves, by its text, inside the root.
fn link_stays_inside(dir: &[&str], target: &str) -> bool {
    if target.is_empty() || target.starts_with('/') || target.chars().any(char::is_control) {
        return false;
    }
    let mut at: Vec<&str> = dir.to_vec();
    for part in target.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if at.pop().is_none() {
                    return false;
                }
            }
            p if p.eq_ignore_ascii_case(".git") => return false,
            p => at.push(p),
        }
    }
    true
}

/// A path for a message: control characters dropped, at most 200 characters.
fn printable(path: &str) -> String {
    path.chars().filter(|c| !c.is_control()).take(200).collect()
}

/// The real git, at `git`, with `home` an empty folder it may treat as `HOME`.
#[derive(Debug, Clone)]
pub struct SystemGit {
    pub git: PathBuf,
    pub home: PathBuf,
    /// `file://` sources (debug builds only, for tests).
    pub allow_file: bool,
}

/// The environment every git run gets, and nothing else: no system or user configuration, no prompt, no pager.
pub fn environment(home: &Path) -> Vec<(OsString, OsString)> {
    [
        ("HOME", home.as_os_str()),
        ("PATH", "/usr/bin:/bin".as_ref()),
        ("LC_ALL", "C".as_ref()),
        ("GIT_CONFIG_NOSYSTEM", "1".as_ref()),
        ("GIT_CONFIG_GLOBAL", "/dev/null".as_ref()),
        ("GIT_TERMINAL_PROMPT", "0".as_ref()),
        ("GIT_ASKPASS", "/bin/false".as_ref()),
        ("SSH_ASKPASS", "/bin/false".as_ref()),
        ("GIT_NO_LAZY_FETCH", "1".as_ref()),
        ("GIT_PROTOCOL_FROM_USER", "0".as_ref()),
        ("GIT_OPTIONAL_LOCKS", "0".as_ref()),
        ("GIT_PAGER", "cat".as_ref()),
    ]
    .into_iter()
    .map(|(k, v)| (OsString::from(k), v.to_os_string()))
    .collect()
}

/// One step's argv, after the binary. Each step's own arguments come last, after `--end-of-options` where git takes
/// it, so no value is read as an option.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step<'a> {
    Init,
    /// `pin`: `host:port:address`, the public address the host was looked up to, which git's curl must use.
    Fetch {
        url: &'a SourceUrl,
        what: &'a Ref,
        pin: Option<&'a str>,
    },
    Resolve,
    List {
        commit: &'a str,
    },
    Checkout {
        commit: &'a str,
        into: &'a Path,
    },
    Read {
        commit: &'a str,
        path: &'a str,
    },
    /// Many objects in one run: `<commit>:<path>` lines on stdin.
    ReadBatch,
}

impl SystemGit {
    /// The configuration on every run: only https (and file in a debug build), no hooks, no fsmonitor, no
    /// submodules, no credential helper, no line-ending or attribute conversion, git's own path checks on.
    fn config(&self) -> Vec<String> {
        let mut c = vec![
            "protocol.allow=never".to_string(),
            "protocol.https.allow=always".into(),
            format!("protocol.file.allow={}", if self.allow_file { "always" } else { "never" }),
            "core.hooksPath=/dev/null".into(),
            "core.fsmonitor=false".into(),
            "core.symlinks=true".into(),
            "core.autocrlf=false".into(),
            "core.protectNTFS=true".into(),
            "core.protectHFS=true".into(),
            "core.askPass=/bin/false".into(),
            "credential.helper=".into(),
            "submodule.recurse=false".into(),
            "fetch.recurseSubmodules=false".into(),
            "transfer.fsckObjects=true".into(),
            // A pack's blobs are streamed, not inflated whole in memory, and one thread each: a pack of large zero
            // blobs costs megabytes, not hundreds of them.
            "core.bigFileThreshold=1m".into(),
            "pack.threads=1".into(),
            "index.threads=1".into(),
            // A redirect would reach a host that was not looked up and checked: none is followed.
            "http.followRedirects=false".into(),
            "advice.detachedHead=false".into(),
        ];
        c.sort();
        c
    }

    /// The argv for `step` in the staging folder `stage` (the repository is `stage/repo.git`).
    pub fn argv(&self, stage: &Path, step: &Step) -> Vec<OsString> {
        let repo = stage.join("repo.git");
        let mut a: Vec<OsString> = Vec::new();
        for c in self.config() {
            a.push("-c".into());
            a.push(c.into());
        }
        let mut git_dir = OsString::from("--git-dir=");
        git_dir.push(&repo);
        match step {
            Step::Init => {
                a.extend(["init".into(), "--quiet".into(), "--bare".into(), "--".into(), repo.into_os_string()]);
            }
            Step::Fetch { url, what, pin } => a.extend([
                "-c".into(),
                format!("http.curloptResolve={}", pin.unwrap_or("")).into(),
                git_dir,
                "fetch".into(),
                "--quiet".into(),
                "--depth=1".into(),
                "--no-tags".into(),
                "--no-recurse-submodules".into(),
                "--end-of-options".into(),
                url.as_str().into(),
                what.refspec().into(),
            ]),
            Step::Resolve => a.extend([
                git_dir,
                "rev-parse".into(),
                "--verify".into(),
                "--end-of-options".into(),
                "FETCH_HEAD^{commit}".into(),
            ]),
            Step::List { commit } => a.extend([
                git_dir,
                "ls-tree".into(),
                "-r".into(),
                "-l".into(),
                "-z".into(),
                "--full-tree".into(),
                "--end-of-options".into(),
                (*commit).into(),
            ]),
            Step::Checkout { commit, into } => {
                let mut work = OsString::from("--work-tree=");
                work.push(into);
                a.extend([
                    git_dir,
                    work,
                    "checkout".into(),
                    "--quiet".into(),
                    "--no-recurse-submodules".into(),
                    // No `--end-of-options`: git 2.43 (Ubuntu 24.04's) counts it as a second commit here and refuses.
                    // The commit is only hex digits (`commit_ok`), so it is never read as an option.
                    (*commit).into(),
                    "--".into(),
                    ".".into(),
                ]);
            }
            Step::ReadBatch => a.extend([git_dir, "cat-file".into(), "--batch".into()]),
            Step::Read { commit, path } => a.extend([
                git_dir,
                "cat-file".into(),
                "blob".into(),
                "--end-of-options".into(),
                format!("{commit}:{path}").into(),
            ]),
        }
        a
    }

    /// Runs one step: stdout is returned (at most `max_out` bytes, else `TooBig`); the run is killed at `deadline`,
    /// and when `watch` grows past `max_bytes`.
    fn run(
        &self,
        stage: &Path,
        step: &Step,
        deadline: Instant,
        watch: Option<(&Path, u64)>,
        max_out: u64,
    ) -> Result<Vec<u8>, GitError> {
        self.run_with(stage, step, deadline, watch, max_out, None)
    }

    /// [`Self::run`], with `input` on git's stdin.
    fn run_with(
        &self,
        stage: &Path,
        step: &Step,
        deadline: Instant,
        watch: Option<(&Path, u64)>,
        max_out: u64,
        input: Option<Vec<u8>>,
    ) -> Result<Vec<u8>, GitError> {
        let mut cmd = Command::new(&self.git);
        cmd.args(self.argv(stage, step))
            .env_clear()
            .envs(environment(&self.home))
            .current_dir(stage)
            .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // Its own group, so a timeout takes git's helpers (git-remote-https) too.
            .process_group(0);
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::process::CommandExt;
            // SAFETY: setrlimit is async-signal-safe, and nothing else runs between fork and exec.
            unsafe {
                cmd.pre_exec(|| {
                    let cap = libc::rlimit { rlim_cur: GIT_MEMORY, rlim_max: GIT_MEMORY };
                    if libc::setrlimit(libc::RLIMIT_AS, &cap) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        let mut child = cmd.spawn().map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound | std::io::ErrorKind::PermissionDenied => GitError::NotInstalled,
            _ => GitError::Failed(e.to_string()),
        })?;
        let pid = child.id() as libc::pid_t;
        if let (Some(bytes), Some(mut stdin)) = (input, child.stdin.take()) {
            // Written beside the reads, so a large batch never waits on a full pipe; closed when written.
            std::thread::spawn(move || {
                let _ = std::io::Write::write_all(&mut stdin, &bytes);
            });
        }
        let mut stdout = child.stdout.take().expect("piped");
        let mut stderr = child.stderr.take().expect("piped");
        let out = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = (&mut stdout).take(max_out + 1).read_to_end(&mut buf);
            // Drain the rest so git never blocks on a full pipe.
            let _ = std::io::copy(&mut stdout, &mut std::io::sink());
            buf
        });
        let err = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = (&mut stderr).take(MAX_STDERR as u64).read_to_end(&mut buf);
            let _ = std::io::copy(&mut stderr, &mut std::io::sink());
            buf
        });
        let kill = |child: &mut std::process::Child| {
            // SAFETY: a negative pid names the process group git leads; killing it touches nothing else.
            unsafe { libc::kill(-pid, libc::SIGKILL) };
            let _ = child.wait();
        };
        // A short first look, then longer ones up to POLL: a fast run is not held for a whole poll.
        let mut pause = Duration::from_millis(1);
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) => {}
                Err(e) => {
                    kill(&mut child);
                    return Err(GitError::Failed(e.to_string()));
                }
            }
            if Instant::now() >= deadline {
                kill(&mut child);
                return Err(GitError::Timeout);
            }
            if let Some((dir, max)) = watch
                && folder_bytes(dir) > max
            {
                kill(&mut child);
                return Err(GitError::TooBig);
            }
            #[cfg(target_os = "macos")]
            if group_resident_bytes(pid) > GIT_MEMORY {
                kill(&mut child);
                return Err(GitError::TooBig);
            }
            std::thread::sleep(pause);
            pause = (pause * 2).min(POLL);
        };
        let out = out.join().unwrap_or_default();
        let said = err.join().unwrap_or_default();
        if !status.success() {
            return Err(GitError::Failed(last_lines(&said)));
        }
        // A fast run can end between two looks.
        if let Some((dir, max)) = watch
            && folder_bytes(dir) > max
        {
            return Err(GitError::TooBig);
        }
        if out.len() as u64 > max_out {
            return Err(GitError::TooBig);
        }
        Ok(out)
    }
}

impl Git for SystemGit {
    fn fetch(
        &self,
        url: &SourceUrl,
        what: &Ref,
        stage: &Path,
        deadline: Instant,
        max_bytes: u64,
    ) -> Result<Fetched, GitError> {
        if let Ref::Tag(tag) = what {
            tag_ok(tag)?;
        }
        let _ = SourceUrl::parse(url.as_str(), self.allow_file)?;
        // The host is looked up and checked before any git runs, and git's curl is pinned to that address.
        let pin = public_pin(url)?;
        self.run(stage, &Step::Init, deadline, None, CHATTER)?;
        let fetch = Step::Fetch { url, what, pin: pin.as_deref() };
        self.run(stage, &fetch, deadline, Some((stage, max_bytes)), CHATTER)?;
        let commit = String::from_utf8_lossy(&self.run(stage, &Step::Resolve, deadline, None, 128)?).trim().to_string();
        if !commit_ok(&commit) {
            return Err(GitError::Failed("no commit at that tag".into()));
        }
        let listing = self.run(stage, &Step::List { commit: &commit }, deadline, None, 8 * 1024 * 1024)?;
        let mut entries = parse_ls_tree(&listing)?;
        // The file cap first, then every link's target in one run.
        if entries.len() > INSTALL_LIMITS.files {
            return Err(GitError::TooManyFiles);
        }
        let links: Vec<usize> = entries
            .iter()
            .enumerate()
            .filter(|(_, e)| matches!(e.kind, EntryKind::Link { .. }))
            .map(|(i, _)| i)
            .collect();
        if !links.is_empty() {
            let mut input = Vec::new();
            for &i in &links {
                let path = &entries[i].path;
                if path.contains('\n') {
                    return Err(GitError::BadPath(printable(path)));
                }
                input.extend_from_slice(format!("{commit}:{path}\n").as_bytes());
            }
            let max = links.len() as u64 * (LINK_MAX + 128);
            let out = self.run_with(stage, &Step::ReadBatch, deadline, None, max, Some(input))?;
            let targets = parse_batch(&out, links.len())?;
            for (&i, target) in links.iter().zip(targets) {
                let path = entries[i].path.clone();
                let target = target.ok_or_else(|| GitError::LinkOut(printable(&path)))?;
                entries[i].kind = EntryKind::Link {
                    target: String::from_utf8(target).map_err(|_| GitError::LinkOut(printable(&path)))?,
                };
            }
        }
        Ok(Fetched { commit, entries })
    }

    fn checkout(&self, stage: &Path, commit: &str, into: &Path, deadline: Instant) -> Result<(), GitError> {
        if !commit_ok(commit) {
            return Err(GitError::Failed("not a commit".into()));
        }
        self.run(stage, &Step::Checkout { commit, into }, deadline, Some((into, INSTALL_LIMITS.bytes)), CHATTER)
            .map(drop)
    }

    fn read(&self, stage: &Path, commit: &str, path: &str, max: u64, deadline: Instant) -> Result<Vec<u8>, GitError> {
        if !commit_ok(commit) || path.starts_with(['-', '/']) || path.split('/').any(|p| p == "..") {
            return Err(GitError::BadPath(printable(path)));
        }
        self.run(stage, &Step::Read { commit, path }, deadline, None, max)
    }
}

/// `git ls-tree -r -l -z`: `<mode> SP <type> SP <object> SP+ <size> TAB <path> NUL`. A link's target is filled in
/// later (it is a blob read separately).
/// The longest link target read.
const LINK_MAX: u64 = 4096;

/// `cat-file --batch` output for `n` requests: each object's bytes (`None` for a missing one, or one longer than a link
/// may be), in order.
fn parse_batch(out: &[u8], n: usize) -> Result<Vec<Option<Vec<u8>>>, GitError> {
    let bad = || GitError::Failed("git answered the batch in a form agentloft does not read".into());
    let mut rest = out;
    let mut got = Vec::with_capacity(n);
    for _ in 0..n {
        let nl = rest.iter().position(|&b| b == b'\n').ok_or_else(bad)?;
        let header = std::str::from_utf8(&rest[..nl]).map_err(|_| bad())?;
        rest = &rest[nl + 1..];
        let mut fields = header.split(' ');
        let (_oid, kind, size) = (fields.next(), fields.next(), fields.next());
        let Some(size) = size.and_then(|s| s.parse::<usize>().ok()) else {
            got.push(None); // "<name> missing" and the like
            continue;
        };
        if rest.len() < size + 1 {
            return Err(bad());
        }
        let body = &rest[..size];
        rest = &rest[size + 1..];
        got.push((kind == Some("blob") && size as u64 <= LINK_MAX).then(|| body.to_vec()));
    }
    Ok(got)
}

pub fn parse_ls_tree(out: &[u8]) -> Result<Vec<Entry>, GitError> {
    let bad = || GitError::Failed("git listed the tree in a form agentloft does not read".into());
    let mut entries = Vec::new();
    for record in out.split(|&b| b == 0).filter(|r| !r.is_empty()) {
        let tab = record.iter().position(|&b| b == b'\t').ok_or_else(bad)?;
        let (head, path) = (&record[..tab], &record[tab + 1..]);
        let head = std::str::from_utf8(head).map_err(|_| bad())?;
        let path =
            String::from_utf8(path.to_vec()).map_err(|_| GitError::BadPath("a name that is not UTF-8".into()))?;
        let mut fields = head.split_whitespace();
        let (mode, kind, _object, size) =
            (fields.next().ok_or_else(bad)?, fields.next().ok_or_else(bad)?, fields.next(), fields.next());
        let size = match size {
            Some("-") | None => 0,
            Some(s) => s.parse().map_err(|_| bad())?,
        };
        let kind = match (mode, kind) {
            ("100644", "blob") => EntryKind::File { executable: false },
            ("100755", "blob") => EntryKind::File { executable: true },
            ("120000", "blob") => EntryKind::Link { target: String::new() },
            ("160000", "commit") => EntryKind::Submodule,
            _ => return Err(GitError::BadPath(printable(&path))),
        };
        entries.push(Entry { path, kind, size });
    }
    Ok(entries)
}

/// For an https source: `host:port:address` of the host looked up now, when every address it has is on the public
/// internet ([`super::address::public`], the rule `fetchPublic` keeps); else refused. None for a file:// source.
fn public_pin(url: &SourceUrl) -> Result<Option<String>, GitError> {
    use std::net::ToSocketAddrs;
    let Some(rest) = url.as_str().strip_prefix("https://") else { return Ok(None) };
    let authority = rest.split_once('/').map_or(rest, |(a, _)| a);
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) => (h, p.parse::<u16>().map_err(|_| GitError::BadUrl("a port that is not a number".into()))?),
        None => (authority, 443),
    };
    let addrs: Vec<std::net::SocketAddr> = (host, port)
        .to_socket_addrs()
        .map_err(|_| GitError::Failed(format!("{} could not be looked up", printable(host))))?
        .collect();
    let first = addrs.first().ok_or_else(|| GitError::Failed(format!("{} has no address", printable(host))))?;
    if addrs.iter().any(|a| !super::address::public(a.ip())) {
        return Err(GitError::BadUrl(format!("{} is not on the public internet", printable(host))));
    }
    let ip = match first.ip() {
        std::net::IpAddr::V6(v6) => format!("[{v6}]"),
        v4 => v4.to_string(),
    };
    Ok(Some(format!("{host}:{port}:{ip}")))
}

/// The bytes of every file under `dir` (links not followed); a folder that cannot be read counts as nothing.
fn folder_bytes(dir: &Path) -> u64 {
    let mut total = 0u64;
    let mut pending = vec![dir.to_path_buf()];
    while let Some(d) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(&d) else { continue };
        for e in entries.flatten() {
            match e.metadata() {
                Ok(m) if m.is_dir() => pending.push(e.path()),
                Ok(m) => total = total.saturating_add(m.len()),
                Err(_) => {}
            }
        }
    }
    total
}

/// The last two lines git wrote, cleaned for a message.
fn last_lines(said: &[u8]) -> String {
    let text = String::from_utf8_lossy(said);
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let tail = lines[lines.len().saturating_sub(2)..].join(" ");
    let clean: String = tail.chars().filter(|c| !c.is_control()).take(300).collect();
    if clean.is_empty() { "no reason given".into() } else { clean }
}

/// The resident size of every process in the group `pgid` (macOS, where an address-space cap is not enforced): git
/// and the helpers that do the inflating (`unpack-objects`, `index-pack`), which share its group.
#[cfg(target_os = "macos")]
fn group_resident_bytes(pgid: libc::pid_t) -> u64 {
    /// `PROC_PGRP_ONLY` of `<sys/proc_info.h>`, which the libc crate does not name.
    const PROC_PGRP_ONLY: u32 = 2;
    let mut len = 64;
    let mut pids = loop {
        let mut pids = vec![0 as libc::pid_t; len];
        let bytes = (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
        // SAFETY: fills at most `bytes` of the buffer and answers how many bytes it wrote.
        let n = unsafe { libc::proc_listpids(PROC_PGRP_ONLY, pgid as u32, pids.as_mut_ptr().cast(), bytes) };
        let got = n.max(0) as usize / std::mem::size_of::<libc::pid_t>();
        // A full buffer may have left some out: ask again with more room.
        if got >= len && len < 1 << 16 {
            len *= 4;
            continue;
        }
        pids.truncate(got);
        break pids;
    };
    pids.retain(|p| *p > 0);
    pids.iter().map(|p| resident_bytes(*p)).sum()
}

/// A process's resident size; 0 when it cannot be read.
#[cfg(target_os = "macos")]
fn resident_bytes(pid: libc::pid_t) -> u64 {
    let mut info: libc::proc_taskinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_taskinfo>() as libc::c_int;
    // SAFETY: info is a proc_taskinfo of the size passed; the call writes at most that much.
    let got = unsafe {
        libc::proc_pidinfo(pid, libc::PROC_PIDTASKINFO, 0, (&mut info as *mut libc::proc_taskinfo).cast(), size)
    };
    if got == size { info.pti_resident_size } else { 0 }
}

/// The oldest git used: 2.37 added `http.curloptResolve`, which pins a source's host to the address checked public.
pub const MIN_GIT: (u32, u32) = (2, 37);

/// `git --version`'s major and minor (`git version 2.34.1`, `… (Apple Git-154)`).
pub fn git_version(said: &str) -> Option<(u32, u32)> {
    let v = said.trim().strip_prefix("git version ")?;
    let mut parts = v.split(|c: char| !c.is_ascii_digit());
    Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
}

/// How long `git --version` may take at the daemon's start.
const VERSION_WAIT: Duration = Duration::from_secs(5);

/// The git at `git`, when its version is at least [`MIN_GIT`]; else the person's words.
pub fn git_at(git: PathBuf, home: PathBuf, allow_file: bool) -> Result<SystemGit, String> {
    git_at_within(git, home, allow_file, VERSION_WAIT)
}

/// [`git_at`], with `git --version` given `wait`: past it, git and its children (its own process group) are
/// killed and it is refused.
fn git_at_within(git: PathBuf, home: PathBuf, allow_file: bool, wait: Duration) -> Result<SystemGit, String> {
    let mut child = Command::new(&git)
        .arg("--version")
        .env_clear()
        .envs(environment(&home))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|_| "git could not be run".to_string())?;
    let deadline = Instant::now() + wait;
    let mut pause = Duration::from_millis(1);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(pause);
                pause = (pause * 2).min(Duration::from_millis(50));
            }
            _ => {
                // SAFETY: kill(2) on the child's own process group (it was started as its leader).
                unsafe { libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL) };
                let _ = child.wait();
                return Err("git did not say its version in time: agentloft needs git 2.37 or later".into());
            }
        }
    }
    let mut out = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        let _ = stdout.take(4096).read_to_end(&mut out);
    }
    let (major, minor) = git_version(&String::from_utf8_lossy(&out))
        .ok_or_else(|| "the version of git could not be read: agentloft needs git 2.37 or later".to_string())?;
    if (major, minor) < MIN_GIT {
        return Err(format!(
            "git {major}.{minor} is too old: agentloft needs git {}.{} or later. Update git.",
            MIN_GIT.0, MIN_GIT.1
        ));
    }
    Ok(SystemGit { git, home, allow_file })
}

/// The git to run: the first `git` in `path` (the login shell's PATH, absolute entries only), else
/// `/usr/bin/git`. On macOS `/usr/bin/git` is a shim that opens an installer when the command line tools are
/// missing, so it counts only when `xcode-select -p` says they are there.
pub fn find_git(path: &[PathBuf]) -> Option<PathBuf> {
    let executable = |p: &Path| {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    };
    let shim = Path::new("/usr/bin/git");
    let found = path
        .iter()
        .filter(|d| d.is_absolute())
        .map(|d| d.join("git"))
        .find(|p| executable(p))
        .or_else(|| executable(shim).then(|| shim.to_path_buf()))?;
    if cfg!(target_os = "macos") && found == shim {
        let tools = Command::new("/usr/bin/xcode-select")
            .arg("-p")
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if !tools {
            return None;
        }
    }
    Some(found)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn only_https_sources() {
        for ok in ["https://github.com/BronOS/agentloft-plugins", "https://git.example.dev:8443/a/b.git"] {
            assert!(SourceUrl::parse(ok, false).is_ok(), "{ok}");
        }
        for bad in [
            "http://github.com/a/b",
            "ssh://git@github.com/a/b",
            "git@github.com:a/b",
            "file:///tmp/repo",
            "ext::sh -c touch% /tmp/pwned",
            "https://user:pass@github.com/a/b",
            "https://token@github.com/a/b",
            "https://github.com/a/b?x=1",
            "https://github.com/a/b#frag",
            "https://github.com",
            "https://-oProxyCommand=x/a",
            "https://github.com/a b",
            "https://github.com:x/a",
            "HTTPS://github.com/a/b",
        ] {
            assert!(matches!(SourceUrl::parse(bad, false), Err(GitError::BadUrl(_))), "{bad}");
        }
        assert!(SourceUrl::parse("file:///tmp/repo", true).is_ok(), "file:// in a debug build");
        assert!(SourceUrl::parse("file://relative/repo", true).is_err());
        assert!(SourceUrl::parse("file:///tmp/../etc", true).is_err());
    }

    #[test]
    fn tags_are_names_not_options() {
        for ok in ["v1.0.0", "release/1.2", "1.0.0-beta_2"] {
            assert_eq!(tag_ok(ok), Ok(()), "{ok}");
        }
        for bad in
            ["", "-v1", "--upload-pack=x", "v1..2", "/v1", "v1/", "a//b", "v1.lock", ".hidden", "a/.b", "v 1", "v1^"]
        {
            assert_eq!(tag_ok(bad), Err(GitError::BadTag), "{bad:?}");
        }
    }

    fn file(path: &str, size: u64) -> Entry {
        Entry { path: path.into(), kind: EntryKind::File { executable: false }, size }
    }

    fn link(path: &str, target: &str) -> Entry {
        Entry { path: path.into(), kind: EntryKind::Link { target: target.into() }, size: target.len() as u64 }
    }

    #[test]
    fn install_caps_refuse() {
        let limits = Limits { time: Duration::from_secs(1), bytes: 100, files: 3 };
        assert_eq!(check_tree(&[file("a", 50), file("b", 50)], limits), Ok(()));
        assert_eq!(check_tree(&[file("a", 50), file("b", 51)], limits), Err(GitError::TooBig));
        assert_eq!(
            check_tree(&[file("a", 0), file("b", 0), file("c", 0), file("d", 0)], limits),
            Err(GitError::TooManyFiles)
        );
        assert_eq!(
            check_tree(&[file("a", u64::MAX), file("b", u64::MAX)], limits),
            Err(GitError::TooBig),
            "no overflow"
        );
    }

    #[test]
    fn a_tree_with_a_link_out_or_a_submodule_is_refused() {
        let limits = INSTALL_LIMITS;
        let ok =
            [file("lib/a.js", 1), link("main.js", "lib/a.js"), link("lib/deep/b", "../a.js"), link("lib/up", "..")];
        assert_eq!(check_tree(&ok, limits), Ok(()));
        for (bad, path) in [
            (link("x", "../outside"), "x"),
            (link("lib/x", "../../outside"), "lib/x"),
            (link("x", "/etc/passwd"), "x"),
            (link("x", ".git/config"), "x"),
            (link("x", ""), "x"),
        ] {
            assert_eq!(check_tree(&[bad], limits), Err(GitError::LinkOut(path.into())));
        }
        let sub = Entry { path: "vendor/x".into(), kind: EntryKind::Submodule, size: 0 };
        assert_eq!(check_tree(&[sub], limits), Err(GitError::Submodule("vendor/x".into())));
        for p in ["../x", "a/../../x", ".git/hooks/pre-commit", "a/.GIT/config", "a//b", "a/\u{7}"] {
            assert!(matches!(check_tree(&[file(p, 1)], limits), Err(GitError::BadPath(_))), "{p:?}");
        }
    }

    #[test]
    fn ls_tree_output_is_read() {
        let out = b"100644 blob 482f383e0323495fefb093a1ba80ffefeb571b3a      11\tplugin.json\0\
120000 blob 9d64ed049eaac97d2f2413e2dc299ee38d7a6cf0       8\tinlink\0\
100755 blob 45b983be36b73c0788dc9cbcb76cbb80fc7bb057       3\tbin/run\0\
160000 commit 45b983be36b73c0788dc9cbcb76cbb80fc7bb057       -\tvendor/sub\0";
        let entries = parse_ls_tree(out).unwrap();
        assert_eq!(entries[0], file("plugin.json", 11));
        assert_eq!(
            entries[1],
            Entry { path: "inlink".into(), kind: EntryKind::Link { target: String::new() }, size: 8 }
        );
        assert_eq!(entries[2].kind, EntryKind::File { executable: true });
        assert_eq!(entries[3].kind, EntryKind::Submodule);
        assert!(parse_ls_tree(b"040000 tree abc       -\tdir\0").is_err(), "-r never lists a tree");
    }

    /// The argv is a snapshot: only https (file in a debug build), no hooks, submodules, filters or prompts, every
    /// value after `--end-of-options`, but the checkout's commit (git 2.43 refuses it there).
    #[test]
    fn git_runs_argv_only_with_the_safe_config() {
        let git = SystemGit { git: "/usr/bin/git".into(), home: "/h".into(), allow_file: false };
        let url = SourceUrl::parse("https://example.dev/a/b", false).unwrap();
        let what = Ref::Tag("v1.0.0".into());
        let text = |a: Vec<OsString>| a.iter().map(|s| s.to_string_lossy().into_owned()).collect::<Vec<_>>().join(" ");
        let config = "-c advice.detachedHead=false -c core.askPass=/bin/false -c core.autocrlf=false \
-c core.bigFileThreshold=1m -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.protectHFS=true -c core.protectNTFS=true \
-c core.symlinks=true -c credential.helper= -c fetch.recurseSubmodules=false -c http.followRedirects=false \
-c index.threads=1 -c pack.threads=1 -c protocol.allow=never -c protocol.file.allow=never -c protocol.https.allow=always -c submodule.recurse=false \
-c transfer.fsckObjects=true";
        let stage = Path::new("/s");
        assert_eq!(text(git.argv(stage, &Step::Init)), format!("{config} init --quiet --bare -- /s/repo.git"));
        assert_eq!(
            text(git.argv(stage, &Step::Fetch { url: &url, what: &what, pin: Some("example.dev:443:93.184.215.14") })),
            format!(
                "{config} -c http.curloptResolve=example.dev:443:93.184.215.14 --git-dir=/s/repo.git fetch --quiet --depth=1 --no-tags --no-recurse-submodules \
--end-of-options https://example.dev/a/b refs/tags/v1.0.0"
            )
        );
        let c = "0123456789abcdef0123456789abcdef01234567";
        assert_eq!(
            text(git.argv(stage, &Step::Checkout { commit: c, into: Path::new("/s/tree") })),
            format!(
                "{config} --git-dir=/s/repo.git --work-tree=/s/tree checkout --quiet --no-recurse-submodules \
{c} -- ."
            )
        );
        let debug = SystemGit { allow_file: true, ..git };
        assert!(text(debug.argv(stage, &Step::Init)).contains("protocol.file.allow=always"));
        let env: Vec<String> = environment(Path::new("/h"))
            .into_iter()
            .map(|(k, v)| format!("{}={}", k.to_string_lossy(), v.to_string_lossy()))
            .collect();
        assert_eq!(
            env.join(" "),
            "HOME=/h PATH=/usr/bin:/bin LC_ALL=C GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false SSH_ASKPASS=/bin/false GIT_NO_LAZY_FETCH=1 GIT_PROTOCOL_FROM_USER=0 \
GIT_OPTIONAL_LOCKS=0 GIT_PAGER=cat"
        );
    }

    /// A repository on disk, through the real git (debug builds take `file://`).
    pub(crate) struct Repo {
        pub dir: tempfile::TempDir,
    }

    impl Repo {
        pub fn new() -> Repo {
            let dir = tempfile::tempdir().unwrap();
            let r = Repo { dir };
            r.git(&["init", "-q", "-b", "main", "."]);
            r
        }

        pub fn git(&self, args: &[&str]) -> String {
            let out = Command::new(system_git())
                .args([
                    "-c",
                    "user.email=t@t",
                    "-c",
                    "user.name=t",
                    "-c",
                    "commit.gpgsign=false",
                    "-c",
                    "tag.gpgsign=false",
                ])
                .args(args)
                .current_dir(self.dir.path())
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8(out.stdout).unwrap().trim().to_string()
        }

        pub fn write(&self, path: &str, text: &str) {
            let p = self.dir.path().join(path);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
        }

        pub fn commit(&self) -> String {
            self.git(&["add", "-A"]);
            self.git(&["commit", "-q", "-m", "c"]);
            self.git(&["rev-parse", "HEAD"])
        }

        pub fn url(&self) -> SourceUrl {
            SourceUrl::parse(&format!("file://{}", self.dir.path().display()), true).unwrap()
        }
    }

    pub(crate) fn system_git() -> PathBuf {
        find_git(&[]).expect("git for the tests")
    }

    pub(crate) fn real() -> (SystemGit, tempfile::TempDir) {
        let home = tempfile::tempdir().unwrap();
        (SystemGit { git: system_git(), home: home.path().to_path_buf(), allow_file: true }, home)
    }

    fn soon() -> Instant {
        Instant::now() + Duration::from_secs(30)
    }

    /// git before 2.37 ignores `http.curloptResolve` without a word, so the pinned address would not hold: refused,
    /// as is a git whose version cannot be read.
    #[test]
    fn a_git_older_than_2_37_is_refused() {
        assert_eq!(git_version("git version 2.34.1\n"), Some((2, 34)));
        assert_eq!(git_version("git version 2.39.5 (Apple Git-154)\n"), Some((2, 39)));
        assert_eq!(git_version("hello"), None);
        let home = tempfile::tempdir().unwrap();
        let fake = |name: &str, says: &str| {
            let path = home.path().join(name);
            crate::plugins::procs::env::write_executable(&path, &format!("#!/bin/sh\necho '{says}'\n"));
            path
        };
        let old = git_at(fake("old", "git version 2.34.1"), home.path().into(), true).map(|_| ()).unwrap_err();
        assert_eq!(old, "git 2.34 is too old: agentloft needs git 2.37 or later. Update git.");
        assert!(git_at(fake("odd", "what"), home.path().into(), true).is_err(), "an unknown version is refused");
        assert!(git_at(fake("new", "git version 2.37.0"), home.path().into(), true).is_ok());
        assert!(git_at(system_git(), home.path().into(), true).is_ok(), "this machine's git");
    }

    /// A git that does not answer `--version` in time (a hung wrapper, a child holding its output) is refused, and it
    /// and its children are ended: the daemon's start never waits on it.
    #[test]
    fn a_git_that_does_not_answer_its_version_is_refused() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("slow");
        crate::plugins::procs::env::write_executable(&path, "#!/bin/sh\nsleep 30\necho 'git version 2.40.0'\n");
        let said = git_at_within(path, home.path().into(), true, Duration::from_millis(200)).map(|_| ()).unwrap_err();
        assert_eq!(said, "git did not say its version in time: agentloft needs git 2.37 or later");
    }

    /// git runs under an address-space cap, which its helpers inherit: a commit or tree object inflated whole (a
    /// 400 MiB message in a small pack) cannot take the machine's memory.
    #[cfg(target_os = "linux")]
    #[test]
    fn git_runs_under_a_memory_cap() {
        let (git, home) = real();
        let wrapper = home.path().join("git");
        crate::plugins::procs::env::write_executable(&wrapper, "#!/bin/sh\nulimit -v\n");
        let git = SystemGit { git: wrapper, ..git };
        let stage = tempfile::tempdir().unwrap();
        let out = git.run(stage.path(), &Step::Init, soon(), None, 64).unwrap();
        assert_eq!(String::from_utf8_lossy(&out).trim(), (GIT_MEMORY >> 10).to_string(), "in KiB");
    }

    /// On macOS the watch reads git's whole group: a helper's memory (where the inflating happens) counts.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_memory_watch_counts_the_whole_group() {
        use std::os::unix::process::CommandExt;
        let script = r#"perl -e '$x = "a" x (64 * 1024 * 1024); open(F, ">", "ready"); close F; sleep 30' & wait"#;
        let dir = tempfile::tempdir().unwrap();
        let mut leader =
            Command::new("/bin/sh").args(["-c", script]).current_dir(dir.path()).process_group(0).spawn().unwrap();
        let pgid = leader.id() as libc::pid_t;
        let until = Instant::now() + Duration::from_secs(20);
        while !dir.path().join("ready").exists() {
            assert!(Instant::now() < until, "the helper did not fill its memory");
            std::thread::sleep(Duration::from_millis(20));
        }
        let (alone, group) = (resident_bytes(pgid), group_resident_bytes(pgid));
        // SAFETY: the group started above, this test's own.
        unsafe { libc::killpg(pgid, libc::SIGKILL) };
        let _ = leader.wait();
        assert!(group >= alone + (64 << 20), "the group's {group} bytes, the leader's {alone}");
    }

    /// The install caps are what the design names: a minute, 50 MiB, 5,000 files.
    #[test]
    fn the_install_caps_are_a_minute_50_mib_and_5000_files() {
        assert_eq!(INSTALL_LIMITS.time, Duration::from_secs(60));
        assert_eq!(INSTALL_LIMITS.bytes, 50 * 1024 * 1024);
        assert_eq!(INSTALL_LIMITS.files, 5_000);
        assert_eq!(GitError::Timeout.to_string(), "git took longer than 60 s");
    }

    /// A git run past its deadline is killed with what it started (its helpers, git-remote-https): the whole group.
    #[test]
    fn a_run_past_its_deadline_is_killed_with_its_children() {
        let (git, home) = real();
        let pidfile = home.path().join("child");
        let wrapper = home.path().join("git");
        let text = format!("#!/bin/sh\nsleep 300 &\necho $! > '{}'\nwait\n", pidfile.display());
        crate::plugins::procs::env::write_executable(&wrapper, &text);
        let git = SystemGit { git: wrapper, ..git };
        let repo = Repo::new();
        let stage = tempfile::tempdir().unwrap();
        let deadline = Instant::now() + Duration::from_millis(300);
        let got = git.fetch(&repo.url(), &Ref::Tag("v1".into()), stage.path(), deadline, INSTALL_LIMITS.bytes);
        assert_eq!(got.map(|f| f.commit), Err(GitError::Timeout));
        let pid: i32 = std::fs::read_to_string(&pidfile).unwrap().trim().parse().unwrap();
        // Gone, or a zombie its new parent has not reaped yet: either way not running. Looked at up to 100 times.
        let running = |pid: i32| {
            std::fs::read_to_string(format!("/proc/{pid}/stat"))
                .ok()
                .and_then(|s| s.rsplit_once(") ").map(|(_, rest)| !rest.starts_with('Z')))
                .unwrap_or(false)
        };
        let mut looks = 0;
        while running(pid) && looks < 100 {
            std::thread::sleep(Duration::from_millis(20));
            looks += 1;
        }
        let still = running(pid);
        if still {
            // SAFETY: the pid this test's own script started, read back from its file.
            unsafe { libc::kill(pid, libc::SIGKILL) };
        }
        assert!(!still, "the child git started outlived the timeout");
    }

    /// Every link's target is read by one git run, not one each: a tag with many links costs a handful of runs.
    #[test]
    fn link_targets_are_read_in_one_run() {
        let repo = Repo::new();
        repo.write("plugin.json", "{}");
        for i in 0..40 {
            std::os::unix::fs::symlink("plugin.json", repo.dir.path().join(format!("l{i}"))).unwrap();
        }
        repo.commit();
        repo.git(&["tag", "v1"]);
        let (git, home) = real();
        let log = home.path().join("runs");
        let wrapper = home.path().join("git");
        let text = format!("#!/bin/sh\necho run >> '{}'\nexec '{}' \"$@\"\n", log.display(), git.git.display());
        crate::plugins::procs::env::write_executable(&wrapper, &text);
        let git = SystemGit { git: wrapper, ..git };
        let stage = tempfile::tempdir().unwrap();
        let fetched =
            git.fetch(&repo.url(), &Ref::Tag("v1".into()), stage.path(), soon(), INSTALL_LIMITS.bytes).unwrap();
        let link = fetched.entries.iter().find(|e| e.path == "l7").unwrap();
        assert_eq!(link.kind, EntryKind::Link { target: "plugin.json".into() });
        let runs = std::fs::read_to_string(&log).unwrap().lines().count();
        assert!(runs <= 5, "{runs} git runs for 40 links");
    }

    /// A git host that is not on the public internet (this machine, the person's network, a metadata address) is
    /// refused before any git runs.
    #[test]
    fn a_git_host_that_is_not_public_is_refused_before_git_runs() {
        let (git, _home) = real();
        for url in
            ["https://127.0.0.1/x", "https://localhost:8443/x", "https://10.0.0.1/x", "https://169.254.169.254/x"]
        {
            let stage = tempfile::tempdir().unwrap();
            let parsed = SourceUrl::parse(url, false).unwrap();
            let r = git.fetch(&parsed, &Ref::Tag("v1".into()), stage.path(), soon(), INSTALL_LIMITS.bytes);
            assert!(matches!(r, Err(GitError::BadUrl(_))), "{url}: {r:?}");
            assert!(!stage.path().join("repo.git").exists(), "{url}: no git ran");
        }
    }

    /// A tree over the file cap is refused as soon as it is listed: no git process is run for each of its links.
    #[test]
    fn a_tree_over_the_file_cap_is_refused_before_its_links_are_read() {
        let repo = Repo::new();
        repo.write("plugin.json", "{}");
        for i in 0..INSTALL_LIMITS.files {
            std::os::unix::fs::symlink("plugin.json", repo.dir.path().join(format!("l{i}"))).unwrap();
        }
        repo.commit();
        repo.git(&["tag", "v1"]);
        let (git, _home) = real();
        let stage = tempfile::tempdir().unwrap();
        let started = Instant::now();
        let fetched = git.fetch(&repo.url(), &Ref::Tag("v1".into()), stage.path(), soon(), INSTALL_LIMITS.bytes);
        assert_eq!(fetched.map(|f| f.entries.len()), Err(GitError::TooManyFiles), "took {:?}", started.elapsed());
    }

    #[test]
    fn a_tag_is_fetched_listed_and_checked_out() {
        let repo = Repo::new();
        repo.write("plugin.json", "{}");
        repo.write("lib/a.js", "export {}");
        std::os::unix::fs::symlink("lib/a.js", repo.dir.path().join("main.js")).unwrap();
        let commit = repo.commit();
        repo.git(&["tag", "-a", "v1", "-m", "one"]);
        let (git, _home) = real();
        let stage = tempfile::tempdir().unwrap();
        let fetched =
            git.fetch(&repo.url(), &Ref::Tag("v1".into()), stage.path(), soon(), INSTALL_LIMITS.bytes).unwrap();
        assert_eq!(fetched.commit, commit, "an annotated tag is peeled to its commit");
        let main = fetched.entries.iter().find(|e| e.path == "main.js").unwrap();
        assert_eq!(main.kind, EntryKind::Link { target: "lib/a.js".into() });
        assert_eq!(check_tree(&fetched.entries, INSTALL_LIMITS), Ok(()));
        let tree = stage.path().join("tree");
        std::fs::create_dir(&tree).unwrap();
        git.checkout(stage.path(), &fetched.commit, &tree, soon()).unwrap();
        assert_eq!(std::fs::read_to_string(tree.join("main.js")).unwrap(), "export {}");
        assert!(!tree.join(".git").exists(), "the repository stays beside the tree");
        assert_eq!(git.read(stage.path(), &commit, "plugin.json", 10, soon()).unwrap(), b"{}");
        assert_eq!(git.read(stage.path(), &commit, "lib/a.js", 3, soon()), Err(GitError::TooBig));
    }

    #[test]
    fn a_link_out_is_seen_before_checkout() {
        let repo = Repo::new();
        repo.write("plugin.json", "{}");
        std::os::unix::fs::symlink("../../etc/passwd", repo.dir.path().join("out")).unwrap();
        repo.commit();
        repo.git(&["tag", "v1"]);
        let (git, _home) = real();
        let stage = tempfile::tempdir().unwrap();
        let fetched =
            git.fetch(&repo.url(), &Ref::Tag("v1".into()), stage.path(), soon(), INSTALL_LIMITS.bytes).unwrap();
        assert_eq!(check_tree(&fetched.entries, INSTALL_LIMITS), Err(GitError::LinkOut("out".into())));
    }

    #[test]
    fn a_fetch_past_the_byte_cap_is_refused() {
        let repo = Repo::new();
        // Random bytes do not compress: the pack is about as big as the file.
        let noise: String = (0..200_000).map(|_| char::from(b'a' + rand::random::<u8>() % 26)).collect();
        repo.write("big.txt", &noise);
        repo.commit();
        repo.git(&["tag", "v1"]);
        let (git, _home) = real();
        let stage = tempfile::tempdir().unwrap();
        let got = git.fetch(&repo.url(), &Ref::Tag("v1".into()), stage.path(), soon(), 50_000);
        assert_eq!(got, Err(GitError::TooBig));
    }

    #[test]
    fn a_missing_tag_or_a_file_source_in_release_is_refused() {
        let repo = Repo::new();
        repo.write("plugin.json", "{}");
        repo.commit();
        let (git, _home) = real();
        let stage = tempfile::tempdir().unwrap();
        let got = git.fetch(&repo.url(), &Ref::Tag("v9".into()), stage.path(), soon(), INSTALL_LIMITS.bytes);
        assert!(matches!(got, Err(GitError::Failed(_))), "{got:?}");
        let release = SystemGit { allow_file: false, ..git };
        let stage = tempfile::tempdir().unwrap();
        let got = release.fetch(&repo.url(), &Ref::Head, stage.path(), soon(), INSTALL_LIMITS.bytes);
        assert!(matches!(got, Err(GitError::BadUrl(_))), "{got:?}");
    }

    #[test]
    fn the_head_of_the_default_branch_is_fetched() {
        let repo = Repo::new();
        repo.write("index.json", "{\"version\":1}");
        let commit = repo.commit();
        let (git, _home) = real();
        let stage = tempfile::tempdir().unwrap();
        let fetched = git.fetch(&repo.url(), &Ref::Head, stage.path(), soon(), INSTALL_LIMITS.bytes).unwrap();
        assert_eq!(fetched.commit, commit);
        assert_eq!(git.read(stage.path(), &commit, "index.json", 100, soon()).unwrap(), b"{\"version\":1}");
    }

    #[test]
    fn a_missing_git_is_not_installed() {
        let git = SystemGit { git: "/nonexistent/git".into(), home: "/tmp".into(), allow_file: true };
        let stage = tempfile::tempdir().unwrap();
        let url = SourceUrl::parse("file:///tmp/x", true).unwrap();
        assert_eq!(git.fetch(&url, &Ref::Head, stage.path(), soon(), 1), Err(GitError::NotInstalled));
    }
}
