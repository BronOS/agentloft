//! An adapter's home for one terminal: `<data>/agents/<adapter>/homes/<terminal>/`, outside every plugin's folder.
//! Before each start core re-makes only the names it owns there (each link, each copy, each of the adapter's files and
//! the skills subpath, each by a temporary name then a rename) and keeps everything else the CLI wrote, so a session
//! resumes. The home goes when its tab closes; homes of tabs no longer kept are swept at the daemon's start.
//!
//! A link points at the person's own file; a missing one is skipped, never left dangling, but for the file a bundled
//! adapter's agent keeps its sign-in in (`install::Known::sign_in_file`): a first sign-in goes through it to the person's
//! own folder. A copy reads the person's
//! file (following their links) byte for byte, a regular file of at most 1 MiB; isolated, nothing is copied. An
//! adapter's file never replaces a linked name; on a copied `.toml` it is merged as TOML (its values win, the
//! person's comments stay), on any other copy it is appended; any other name is created. Before that, a copied
//! `.toml`'s table keys under the copied file's folder (as given or by its real path) are re-rooted to the home, so the
//! hooks the person trusted there (Codex keys their trust by path) stay trusted; nothing else in the copy changes.

use std::collections::BTreeSet;
use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};

use agentloft_protocol::{HomeDecl, HomeFile, PluginId, TerminalId};
use toml_edit::{DocumentMut, Item, TableLike, Value};

/// An adapter's files, at most.
pub const MAX_FILES: usize = 16;
/// Their text in all.
pub const MAX_TEXT: usize = 256 * 1024;
/// A copied file of the person's.
pub const MAX_COPY: u64 = 1024 * 1024;
/// Segments in an adapter's file's name.
const MAX_SEGMENTS: usize = 3;

/// The home built for an adapter's agent in one terminal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuiltHome {
    /// The variable the home's folder is set in.
    pub env: String,
    pub path: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HomeError {
    /// A file the home could not place.
    Unavailable(String),
    /// The adapter's files break a rule.
    Refused(String),
    /// A copied `.toml` of the person's does not parse: the launch is refused, naming it.
    SourceBroken { path: String, why: String },
}

impl HomeError {
    /// What the person is told.
    pub fn words(&self) -> String {
        match self {
            HomeError::Unavailable(why) => format!("the agent's home could not be made: {why}"),
            HomeError::Refused(why) => format!("the adapter's files for the agent's home were refused: {why}"),
            HomeError::SourceBroken { path, why } => {
                format!("{path} is not valid TOML, so the agent cannot start: {why}")
            }
        }
    }
}

fn io_err(e: io::Error) -> HomeError {
    HomeError::Unavailable(e.to_string())
}

pub fn path(data: &Path, adapter: &PluginId, terminal: TerminalId) -> PathBuf {
    data.join("agents").join(&adapter.0).join("homes").join(terminal.0.to_string())
}

/// The home's folder, made (0700) if missing, by its real path: no symlink on the way (`/tmp` is one on macOS), since
/// the adapter keys what it writes there by the path it is told (Codex its trusted hooks) and the CLI by the one it
/// resolves.
pub fn made(data: &Path, adapter: &PluginId, terminal: TerminalId) -> Result<PathBuf, HomeError> {
    let home = path(data, adapter, terminal);
    fs::DirBuilder::new().recursive(true).mode(0o700).create(&home).map_err(io_err)?;
    fs::canonicalize(&home).map_err(io_err)
}

/// A `~/…` path's name in the home: its last part.
fn name_of(p: &str) -> &str {
    p.rsplit('/').next().unwrap_or(p)
}

/// A `~/…` path under the person's home.
fn source(home_dir: &Path, p: &str) -> Option<PathBuf> {
    let rel = p.strip_prefix("~/")?;
    Path::new(rel).components().all(|c| matches!(c, Component::Normal(_))).then(|| home_dir.join(rel))
}

/// Checks the adapter's files: names, counts, size, text.
fn check_files(decl: &HomeDecl, files: &[HomeFile]) -> Result<(), HomeError> {
    let refuse = |why: String| Err(HomeError::Refused(why));
    if files.len() > MAX_FILES {
        return refuse(format!("more than {MAX_FILES} files"));
    }
    if files.iter().map(|f| f.text.len()).sum::<usize>() > MAX_TEXT {
        return refuse("more than 256 KiB of text".into());
    }
    let linked: BTreeSet<&str> = decl.link.iter().map(|p| name_of(p)).collect();
    let mut seen = BTreeSet::new();
    for f in files {
        let parts: Vec<_> = Path::new(&f.name).components().collect();
        let plain = !f.name.is_empty() && parts.iter().all(|c| matches!(c, Component::Normal(_)));
        if !plain || parts.len() > MAX_SEGMENTS || f.name.contains('\\') {
            return refuse(format!("{:?}: a name inside the home, at most {MAX_SEGMENTS} parts", f.name));
        }
        let first = parts[0].as_os_str().to_str().unwrap_or_default();
        if linked.contains(first) {
            return refuse(format!("{} is linked to your own file and is never replaced", f.name));
        }
        if decl.skills.as_deref() == Some(first) {
            return refuse(format!("{} is where the skills go", f.name));
        }
        if f.text.contains('\0') {
            return refuse(format!("{} holds a NUL", f.name));
        }
        if !seen.insert(f.name.as_str()) {
            return refuse(format!("{} is given twice", f.name));
        }
    }
    Ok(())
}

/// Puts `write`'s result at `home/name` by a temporary name and a rename, replacing whatever core put there before.
fn replace(home: &Path, name: &str, write: impl FnOnce(&Path) -> io::Result<()>) -> io::Result<()> {
    let target = home.join(name);
    let parent = target.parent().unwrap_or(home);
    let temp = parent.join(format!(".agentloft-{:016x}", rand::random::<u64>()));
    if let Err(e) = write(&temp) {
        let _ = fs::remove_file(&temp);
        return Err(e);
    }
    // A folder where core's name goes (the CLI made one): core's name wins.
    if fs::symlink_metadata(&target).is_ok_and(|m| m.is_dir()) {
        fs::remove_dir_all(&target)?;
    }
    fs::rename(&temp, &target)
}

fn write_text(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut f = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)?;
    f.write_all(bytes)
}

/// Removes core's name, a link or a file it made (never a folder of the CLI's under another name).
fn remove_name(home: &Path, name: &str) {
    let target = home.join(name);
    if fs::symlink_metadata(&target).is_ok_and(|m| !m.is_dir()) {
        let _ = fs::remove_file(target);
    }
}

/// Reads one of the person's files to copy: a regular file (their links followed), at most 1 MiB. `None`: missing.
fn read_copy(path: &Path) -> Result<Option<Vec<u8>>, HomeError> {
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(io_err(e)),
    };
    if !meta.is_file() {
        return Err(HomeError::Unavailable(format!("{} is not a file", path.display())));
    }
    if meta.len() > MAX_COPY {
        return Err(HomeError::Unavailable(format!("{} is over 1 MiB", path.display())));
    }
    fs::read(path).map(Some).map_err(io_err)
}

/// Merges `fragment`'s TOML into `base`: a table into a table, the fragment's value on any leaf. A table whose key
/// names a path in `home` is the adapter's entirely: it replaces the copy's whole (a re-rooted entry of the person's).
fn merge(base: &mut dyn TableLike, fragment: &dyn TableLike, home: Option<&str>) {
    for (key, item) in fragment.iter() {
        let ours = home.is_some_and(|h| key.strip_prefix(h).is_some_and(|rest| rest.starts_with('/')));
        let into = base.get_mut(key).and_then(Item::as_table_like_mut).filter(|_| !ours);
        match (into, item.as_table_like()) {
            (Some(into), Some(from)) => merge(into, from, home),
            _ => {
                base.insert(key, item.clone());
            }
        }
    }
}

/// A copied `.toml` (read from `src`) with its table keys under `src`'s folder, as given or by its real path, re-rooted
/// to `home`; `None` when no key changed, or when it is not TOML (a merge then refuses it with words).
fn reroot_copy(bytes: &[u8], src: &Path, home: &Path) -> Option<String> {
    let folder = src.parent()?;
    let mut from = vec![folder.to_string_lossy().into_owned()];
    if let Ok(real) = fs::canonicalize(folder).map(|r| r.to_string_lossy().into_owned())
        && real != from[0]
    {
        from.push(real);
    }
    let mut doc: DocumentMut = std::str::from_utf8(bytes).ok()?.parse().ok()?;
    rekey(doc.as_table_mut(), &from, &home.to_string_lossy()).then(|| doc.to_string())
}

/// Renames, in `table` and every table under it, each key that starts with one of `from` and then `/` to start with
/// `home` instead; values stay as they are. Whether any key changed.
fn rekey(table: &mut dyn TableLike, from: &[String], home: &str) -> bool {
    let mut changed = false;
    for (_, item) in table.iter_mut() {
        changed |= match item {
            Item::Table(t) => rekey(t, from, home),
            Item::Value(Value::InlineTable(t)) => rekey(t, from, home),
            Item::ArrayOfTables(a) => a.iter_mut().fold(false, |c, t| rekey(t, from, home) | c),
            _ => false,
        };
    }
    let moved: Vec<(String, String)> = table
        .iter()
        .filter_map(|(k, _)| {
            from.iter().find_map(|f| {
                let rest = k.strip_prefix(f.as_str()).filter(|rest| rest.starts_with('/'))?;
                Some((k.to_string(), format!("{home}{rest}")))
            })
        })
        .collect();
    for (old, new) in moved {
        if let Some(item) = table.remove(&old) {
            table.insert(&new, item);
            changed = true;
        }
    }
    changed
}

/// A copied `.toml` with the adapter's TOML merged in.
pub fn merge_toml(copy: &str, copy_path: &str, fragment: &str, name: &str) -> Result<String, HomeError> {
    merge_toml_in(copy, copy_path, fragment, name, None)
}

/// [`merge_toml`] into the copy in `home`: the adapter's tables keyed by a path in it replace the copy's whole.
fn merge_toml_in(
    copy: &str,
    copy_path: &str,
    fragment: &str,
    name: &str,
    home: Option<&str>,
) -> Result<String, HomeError> {
    let mut doc: DocumentMut = copy
        .parse()
        .map_err(|e: toml_edit::TomlError| HomeError::SourceBroken { path: copy_path.into(), why: e.to_string() })?;
    let frag: DocumentMut =
        fragment.parse().map_err(|e: toml_edit::TomlError| HomeError::Refused(format!("{name} is not TOML: {e}")))?;
    merge(doc.as_table_mut(), frag.as_table(), home);
    Ok(doc.to_string())
}

/// Builds (again) the home of an adapter's agent in one terminal. `home_dir` is the person's home, `files` the
/// adapter's, `skills` the skill folder for the `skills` subpath.
#[allow(clippy::too_many_arguments)]
pub fn build(
    data: &Path,
    adapter: &PluginId,
    terminal: TerminalId,
    decl: &HomeDecl,
    isolated: bool,
    home_dir: &Path,
    files: &[HomeFile],
    skills: Option<&Path>,
) -> Result<BuiltHome, HomeError> {
    check_files(decl, files)?;
    let home = made(data, adapter, terminal)?;
    let mut copied: Vec<(&str, Vec<u8>, String)> = Vec::new();
    for p in &decl.link {
        let name = name_of(p);
        let there = source(home_dir, p).filter(|s| fs::metadata(s).is_ok());
        match there.or_else(|| super::install::sign_in_link(adapter, p, home_dir)) {
            Some(src) => replace(&home, name, |t| std::os::unix::fs::symlink(&src, t)).map_err(io_err)?,
            None => {
                eprintln!("agentloft: {p} is missing: the agent's home has no {name}");
                remove_name(&home, name);
            }
        }
    }
    for p in &decl.copy {
        let name = name_of(p);
        let read = if isolated { None } else { source(home_dir, p).map(|s| read_copy(&s)).transpose()?.flatten() };
        match read {
            Some(mut bytes) => {
                if name.ends_with(".toml")
                    && let Some(text) = source(home_dir, p).and_then(|s| reroot_copy(&bytes, &s, &home))
                {
                    bytes = text.into_bytes();
                }
                copied.push((name, bytes, p.clone()))
            }
            None => {
                if !isolated {
                    eprintln!("agentloft: {p} is missing: the agent's home has no copy of it");
                }
                remove_name(&home, name);
            }
        }
    }
    for f in files {
        if let Some(at) = copied.iter().position(|(name, ..)| *name == f.name) {
            let (name, bytes, from) = &mut copied[at];
            *bytes = if name.ends_with(".toml") {
                let text = String::from_utf8(std::mem::take(bytes))
                    .map_err(|_| HomeError::SourceBroken { path: from.clone(), why: "not UTF-8".into() })?;
                merge_toml_in(&text, from, &f.text, &f.name, Some(&home.to_string_lossy()))?.into_bytes()
            } else {
                let mut b = std::mem::take(bytes);
                if !b.is_empty() && !b.ends_with(b"\n") {
                    b.push(b'\n');
                }
                b.extend_from_slice(f.text.as_bytes());
                b
            };
            continue;
        }
        let target = home.join(&f.name);
        if let Some(parent) = target.parent() {
            make_dirs(&home, parent)?;
        }
        replace(&home, &f.name, |t| write_text(t, f.text.as_bytes())).map_err(io_err)?;
    }
    for (name, bytes, _) in &copied {
        replace(&home, name, |t| write_text(t, bytes)).map_err(io_err)?;
    }
    if let Some(sub) = &decl.skills {
        match skills.filter(|_| !isolated) {
            Some(folder) => {
                let target = folder.join("skills");
                replace(&home, sub, |t| std::os::unix::fs::symlink(&target, t)).map_err(io_err)?;
            }
            None => remove_name(&home, sub),
        }
    }
    Ok(BuiltHome { env: decl.env.clone(), path: home })
}

/// The folders down to `dir` inside `home`, made 0700; an existing one must be a folder, never a link out.
fn make_dirs(home: &Path, dir: &Path) -> Result<(), HomeError> {
    let rel = dir.strip_prefix(home).map_err(|_| HomeError::Refused("a name outside the home".into()))?;
    let mut at = home.to_path_buf();
    for part in rel.components() {
        at.push(part);
        match fs::symlink_metadata(&at) {
            Ok(m) if m.is_dir() => {}
            Ok(_) => return Err(HomeError::Refused(format!("{} is not a folder", at.display()))),
            Err(_) => fs::DirBuilder::new().mode(0o700).create(&at).map_err(io_err)?,
        }
    }
    Ok(())
}

/// The tab closed: its homes go (any adapter's).
pub fn remove(data: &Path, terminal: TerminalId) {
    let Ok(adapters) = fs::read_dir(data.join("agents")) else { return };
    for adapter in adapters.flatten() {
        let _ = fs::remove_dir_all(adapter.path().join("homes").join(terminal.0.to_string()));
    }
}

/// At the daemon's start: the homes of tabs no longer kept go.
pub fn sweep(data: &Path, kept: &dyn Fn(TerminalId) -> bool) {
    let Ok(adapters) = fs::read_dir(data.join("agents")) else { return };
    for adapter in adapters.flatten() {
        let Ok(homes) = fs::read_dir(adapter.path().join("homes")) else { continue };
        for home in homes.flatten() {
            let id = home.file_name().to_str().and_then(|n| n.parse::<u32>().ok()).map(TerminalId);
            if !id.is_some_and(kept) {
                let _ = fs::remove_dir_all(home.path());
            }
        }
    }
}

#[cfg(test)]
#[path = "home_tests.rs"]
mod tests;
