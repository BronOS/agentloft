//! A plugin's log (ADR 0024, "Log"): one file a plugin, `<data>/plugins/logs/<id>.log` at 0600, holding its hosts'
//! stderr, what they wrote with `ctx.log`, and when the daemon started, stopped or restarted each host and why. Each line says when, which host (the project's id, or `app`) and which
//! source (`stderr`, `log.<level>`, or `agentloft` for the daemon's own lines); control characters other than tab are stripped and a line is cut at
//! [`MAX_LINE`] bytes. An empty line is dropped; a host logs at most [`LINES_PER_SEC`] lines a second, and says how many
//! it dropped past that. Before a write would take the file past [`ROTATE_AT`], it becomes `<id>.log.1` (replacing the
//! older one) and a new file starts. Nothing a plugin writes reaches the daemon's own stderr or `access.log`.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use agentloft_protocol::PluginId;

use crate::ports::Time;

/// A log line's text is cut here (a log line, not an API answer).
pub const MAX_LINE: usize = 4096;
/// The file is rotated before a write would pass this size.
pub const ROTATE_AT: u64 = 1 << 20;
/// The byte that starts a host library's `ctx.log` line on stderr (`deno-host/src/lifecycle.ts`, `LOG_MARK`).
pub const LOG_MARK: u8 = 0x1e;
/// Lines one host may log a second (stderr and `ctx.log` together); past it they are dropped and counted.
pub const LINES_PER_SEC: u32 = 200;
/// `plugin.log` returns this many lines by default, and at most [`TAIL_MAX`].
pub const TAIL_DEFAULT: usize = 200;
pub const TAIL_MAX: usize = 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Debug,
    Info,
    Warn,
    Error,
}

/// Where a line came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Stderr,
    Log(Level),
    /// The daemon's own line about the backend: started, stopped, crashed.
    Agentloft,
}

impl Source {
    fn name(self) -> &'static str {
        match self {
            Source::Stderr => "stderr",
            Source::Agentloft => "agentloft",
            Source::Log(Level::Debug) => "log.debug",
            Source::Log(Level::Info) => "log.info",
            Source::Log(Level::Warn) => "log.warn",
            Source::Log(Level::Error) => "log.error",
        }
    }
}

/// One stderr line as the log records it: a marked line's level and text, else the line itself.
pub fn parse(line: &[u8]) -> (Source, String) {
    if let Some(rest) = line.strip_prefix(&[LOG_MARK]) {
        #[derive(serde::Deserialize)]
        struct Entry {
            level: String,
            text: String,
        }
        if let Ok(entry) = serde_json::from_slice::<Entry>(rest) {
            let level = match entry.level.as_str() {
                "debug" => Level::Debug,
                "warn" => Level::Warn,
                "error" => Level::Error,
                _ => Level::Info,
            };
            return (Source::Log(level), entry.text);
        }
        return (Source::Stderr, String::from_utf8_lossy(rest).into_owned());
    }
    (Source::Stderr, String::from_utf8_lossy(line).into_owned())
}

/// The text as one log line: control characters other than tab dropped, cut at [`MAX_LINE`] bytes on a character
/// boundary.
pub fn clean(text: &str) -> String {
    let mut out = String::with_capacity(text.len().min(MAX_LINE));
    for c in text.chars().filter(|c| *c == '\t' || !c.is_control()) {
        if out.len() + c.len_utf8() > MAX_LINE {
            break;
        }
        out.push(c);
    }
    out
}

/// Splits a host's stderr into lines. A line longer than [`MAX_LINE`] gives its start, and the rest up to the next
/// newline is dropped, so a host that never prints a newline holds at most [`MAX_LINE`] bytes here.
#[derive(Debug, Default)]
pub struct Lines {
    buf: Vec<u8>,
    skipping: bool,
}

impl Lines {
    pub fn feed(&mut self, mut bytes: &[u8]) -> Vec<Vec<u8>> {
        let mut out = Vec::new();
        while !bytes.is_empty() {
            let newline = bytes.iter().position(|b| *b == b'\n');
            let (chunk, ended) = match newline {
                Some(i) => (&bytes[..i], true),
                None => (bytes, false),
            };
            bytes = match newline {
                Some(i) => &bytes[i + 1..],
                None => &[],
            };
            if !self.skipping {
                // Room for a whole character past the cut, so the cut never splits one.
                let room = (MAX_LINE + 4).saturating_sub(self.buf.len());
                self.buf.extend_from_slice(&chunk[..chunk.len().min(room)]);
                if chunk.len() > room {
                    out.push(std::mem::take(&mut self.buf));
                    self.skipping = true;
                }
            }
            if ended {
                if self.skipping {
                    self.skipping = false;
                } else if self.buf.is_empty() || self.buf == b"\r" {
                    // An empty line is no line: a loop of newlines writes nothing.
                } else {
                    out.push(std::mem::take(&mut self.buf));
                }
                self.buf.clear();
            }
        }
        out
    }

    /// What is left when stderr ends without a last newline.
    pub fn finish(&mut self) -> Option<Vec<u8>> {
        let skipping = std::mem::take(&mut self.skipping);
        let rest = std::mem::take(&mut self.buf);
        (!skipping && !rest.is_empty()).then_some(rest)
    }
}

/// A host's stderr as log lines: split, parsed and kept within [`LINES_PER_SEC`]. Lines past it in a second are
/// counted, and the count is one line of the daemon's when the next second's first line comes, or stderr ends.
#[derive(Debug, Default)]
pub struct Pump {
    lines: Lines,
    /// The second being counted, and the lines logged in it.
    second: i64,
    logged: u32,
    dropped: u64,
}

impl Pump {
    /// One read's bytes: the lines to write, as one batch.
    pub fn feed(&mut self, now: Time, bytes: &[u8]) -> Vec<(Source, String)> {
        let mut out = Vec::new();
        self.tick(now, &mut out);
        for line in self.lines.feed(bytes) {
            self.keep(line, &mut out);
        }
        out
    }

    /// What is left when stderr ends, and what was dropped.
    pub fn finish(&mut self, now: Time) -> Vec<(Source, String)> {
        let mut out = Vec::new();
        self.tick(now, &mut out);
        if let Some(last) = self.lines.finish() {
            self.keep(last, &mut out);
        }
        self.said(&mut out);
        out
    }

    fn keep(&mut self, line: Vec<u8>, out: &mut Vec<(Source, String)>) {
        if self.logged < LINES_PER_SEC {
            self.logged += 1;
            out.push(parse(&line));
        } else {
            self.dropped += 1;
        }
    }

    fn tick(&mut self, now: Time, out: &mut Vec<(Source, String)>) {
        let second = now.0.div_euclid(1000);
        if second != self.second {
            self.said(out);
            (self.second, self.logged) = (second, 0);
        }
    }

    fn said(&mut self, out: &mut Vec<(Source, String)>) {
        if self.dropped > 0 {
            let n = std::mem::take(&mut self.dropped);
            out.push((Source::Agentloft, format!("{n} stderr lines dropped (over {LINES_PER_SEC} a second)")));
        }
    }
}

/// One plugin's log file.
#[derive(Debug)]
pub struct PluginLog {
    path: PathBuf,
    file: Option<File>,
    size: u64,
    rotate_at: u64,
}

impl PluginLog {
    /// Opens (or makes) `<dir>/<plugin>.log`; `dir` is `<data>/plugins/logs`, made at 0700.
    pub fn open(dir: &Path, plugin: &PluginId) -> Result<PluginLog, String> {
        PluginLog::open_with(dir, plugin, ROTATE_AT)
    }

    pub(crate) fn open_with(dir: &Path, plugin: &PluginId, rotate_at: u64) -> Result<PluginLog, String> {
        let name = &plugin.0;
        if !is_plugin_id(name) {
            return Err(format!("{name:?} is not a plugin id"));
        }
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("{}: {e}", dir.display()))?;
        let path = dir.join(format!("{name}.log"));
        let (file, size) = open_file(&path)?;
        Ok(PluginLog { path, file: Some(file), size, rotate_at })
    }

    /// Whether the open file is still the one at the log's path: not when the plugin's data (and its log) was
    /// deleted, or the file replaced, since it was opened.
    pub fn is_current(&self) -> bool {
        let (Some(file), Ok(at)) = (self.file.as_ref(), std::fs::symlink_metadata(&self.path)) else { return false };
        file.metadata().is_ok_and(|open| open.dev() == at.dev() && open.ino() == at.ino())
    }

    /// Writes one line. A failure is dropped: a plugin's log never stops its host.
    pub fn write(&mut self, at: Time, host: Option<&str>, source: Source, text: &str) {
        let line = format!("{} {} {} {}\n", at.rfc3339(), host.unwrap_or("app"), source.name(), clean(text));
        if self.size > 0 && self.size + line.len() as u64 > self.rotate_at {
            self.rotate();
        }
        if let Some(file) = self.file.as_mut()
            && file.write_all(line.as_bytes()).is_ok()
        {
            self.size += line.len() as u64;
        }
    }

    /// Writes a batch of lines with one write. A failure is dropped, as [`PluginLog::write`]'s.
    pub fn write_lines(&mut self, at: Time, host: Option<&str>, lines: &[(Source, String)]) {
        if lines.is_empty() {
            return;
        }
        let (when, host) = (at.rfc3339(), host.unwrap_or("app"));
        let mut batch = String::new();
        for (source, text) in lines {
            batch.push_str(&format!("{when} {host} {} {}\n", source.name(), clean(text)));
        }
        if self.size > 0 && self.size + batch.len() as u64 > self.rotate_at {
            self.rotate();
        }
        if let Some(file) = self.file.as_mut()
            && file.write_all(batch.as_bytes()).is_ok()
        {
            self.size += batch.len() as u64;
        }
    }

    fn rotate(&mut self) {
        self.file = None;
        let _ = std::fs::rename(&self.path, older(&self.path));
        match open_file(&self.path) {
            Ok((file, size)) => {
                self.file = Some(file);
                self.size = size;
            }
            Err(_) => self.size = 0,
        }
    }

    /// The last `lines` lines (at most [`TAIL_MAX`]), oldest first, from the older file and this one.
    pub fn tail(&self, lines: usize) -> Vec<String> {
        tail(&self.path, lines)
    }
}

/// A plugin id fit to name its log file: letters, digits, `-` and `.`, never a leading `.`.
pub fn is_plugin_id(name: &str) -> bool {
    !name.is_empty() && !name.starts_with('.') && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"-.".contains(&b))
}

/// The last `lines` lines (at most [`TAIL_MAX`]) of the log at `path` and its older file, oldest first.
pub fn tail(path: &Path, lines: usize) -> Vec<String> {
    let lines = lines.min(TAIL_MAX);
    let mut all = Vec::new();
    for p in [older(path), path.to_path_buf()] {
        if let Ok(bytes) = std::fs::read(&p) {
            all.extend(String::from_utf8_lossy(&bytes).lines().map(str::to_owned));
        }
    }
    let skip = all.len().saturating_sub(lines);
    all.split_off(skip)
}

fn older(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".1");
    PathBuf::from(name)
}

/// Opens `path` for appending without following a link: a regular file of ours, at 0600.
fn open_file(path: &Path) -> Result<(File, u64), String> {
    let file = OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    let meta = file.metadata().map_err(|e| format!("{}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("{} is not a regular file", path.display()));
    }
    // SAFETY: geteuid has no preconditions and cannot fail.
    if meta.uid() != unsafe { libc::geteuid() } {
        return Err(format!("{} belongs to another user", path.display()));
    }
    if meta.permissions().mode() & 0o077 != 0 {
        file.set_permissions(std::fs::Permissions::from_mode(0o600)).map_err(|e| format!("{}: {e}", path.display()))?;
    }
    Ok((file, meta.len()))
}

#[cfg(test)]
mod tests;
