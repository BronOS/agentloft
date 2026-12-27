//! The skill folders of core and of the plugins on in a project, for one adapter's agents there. One folder per content, named by
//! its hash and never rewritten: a new content is a new folder, so no folder is swapped under a running agent. A
//! folder goes when no live run uses it (and every one at the daemon's start, before any run).
//!
//! `<data>/agents/<adapter>/skills/<project>/<hash>/agentloft/skills/<plugin>.<skill>/`. Skills are text only: each
//! is copied file by file, following no link; a link, a file that is not text (UTF-8, no NUL) or a skill over its caps
//! skips the whole skill.

use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};

use agentloft_protocol::{PluginId, ProjectId};
use sha2::{Digest, Sha256};

use crate::plugins::ports::Registry;

/// Files in one skill.
pub const MAX_FILES: usize = 64;
/// Bytes in one skill.
pub const MAX_BYTES: usize = 1024 * 1024;
/// Folder depth inside one skill.
const MAX_DEPTH: usize = 8;

/// One skill read whole: its name and its files by relative path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Skill {
    pub name: String,
    pub files: Vec<(PathBuf, Vec<u8>)>,
}

/// The folder an adapter's skill folders for a project sit in.
pub fn root(data: &Path, adapter: &PluginId, project: &ProjectId) -> PathBuf {
    data.join("agents").join(&adapter.0).join("skills").join(&project.0)
}

/// Reads one skill folder, or says why it is skipped.
pub fn read(dir: &Path, name: String) -> Result<Skill, String> {
    let meta = fs::symlink_metadata(dir).map_err(|e| format!("cannot read it: {e}"))?;
    if !meta.is_dir() {
        return Err("not a folder (a link is never followed)".into());
    }
    let mut files = Vec::new();
    let mut bytes = 0;
    walk(dir, Path::new(""), 0, &mut files, &mut bytes)?;
    files.sort();
    Ok(Skill { name, files })
}

fn walk(
    dir: &Path,
    rel: &Path,
    depth: usize,
    files: &mut Vec<(PathBuf, Vec<u8>)>,
    bytes: &mut usize,
) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err("folders nested too deep".into());
    }
    let entries = fs::read_dir(dir).map_err(|e| format!("cannot read {}: {e}", rel.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let here = rel.join(entry.file_name());
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if meta.file_type().is_symlink() {
            return Err(format!("{} is a link", here.display()));
        }
        if meta.is_dir() {
            walk(&path, &here, depth + 1, files, bytes)?;
            continue;
        }
        if !meta.is_file() {
            return Err(format!("{} is not a file", here.display()));
        }
        if files.len() >= MAX_FILES {
            return Err(format!("more than {MAX_FILES} files"));
        }
        *bytes += usize::try_from(meta.len()).unwrap_or(usize::MAX);
        if *bytes > MAX_BYTES {
            return Err("more than 1 MiB".into());
        }
        let data = fs::read(&path).map_err(|e| format!("cannot read {}: {e}", here.display()))?;
        if data.contains(&0) || std::str::from_utf8(&data).is_err() {
            return Err(format!("{} is not text", here.display()));
        }
        files.push((here, data));
    }
    Ok(())
}

/// The hash a set of skills is filed under.
pub fn hash(skills: &[Skill]) -> String {
    let mut h = Sha256::new();
    for s in skills {
        h.update(s.name.as_bytes());
        h.update([0]);
        for (path, data) in &s.files {
            h.update(path.to_string_lossy().as_bytes());
            h.update([0]);
            h.update((data.len() as u64).to_le_bytes());
            h.update(data);
        }
        h.update([1]);
    }
    h.finalize().iter().take(16).map(|b| format!("{b:02x}")).collect()
}

/// A folder inside the package: relative, no `..`.
fn inside(dir: &str) -> bool {
    let p = Path::new(dir);
    !dir.is_empty() && p.components().all(|c| matches!(c, Component::Normal(_)))
}

/// Core's own skills: the Browser (`aloft browser`), files (`aloft file`) and rooms (`aloft room`). No plugin's can have their names: theirs
/// are `<id>.<skill>`, and an id has a dot of its own.
fn core() -> Vec<Skill> {
    let skill = |name: &str, text: &str| Skill {
        name: format!("agentloft.{name}"),
        files: vec![("SKILL.md".into(), text.into())],
    };
    vec![
        skill("browser", include_str!("../../skills/browser/SKILL.md")),
        skill("files", include_str!("../../skills/files/SKILL.md")),
        skill("rooms", include_str!("../../skills/rooms/SKILL.md")),
    ]
}

/// Core's skills and those of the plugins on in `project`, sorted by name; each one skipped is logged.
pub fn collect(reg: &dyn Registry, project: &ProjectId) -> Vec<Skill> {
    let mut skills = core();
    for plugin in reg.on_in(project) {
        let (Some(record), Some(package)) = (reg.record(&plugin), reg.package_dir(&plugin)) else { continue };
        for decl in &record.manifest.contributes.skills {
            let Some(last) = Path::new(&decl.dir).file_name().and_then(|n| n.to_str()).filter(|_| inside(&decl.dir))
            else {
                continue;
            };
            let name = format!("{}.{last}", plugin.0);
            match read(&package.join(&decl.dir), name.clone()) {
                Ok(skill) => skills.push(skill),
                Err(why) => eprintln!("agentloft: skill {name} skipped: {why}"),
            }
        }
    }
    skills.sort_by(|a, b| a.name.cmp(&b.name));
    skills
}

/// The folder for these skills, built once: `<hash>/agentloft`. An existing one is used as it is.
pub fn place(root: &Path, skills: &[Skill]) -> io::Result<PathBuf> {
    let at = root.join(hash(skills));
    let plugin_dir = at.join("agentloft");
    if at.is_dir() {
        return Ok(plugin_dir);
    }
    fs::DirBuilder::new().recursive(true).mode(0o700).create(root)?;
    let temp = root.join(format!(".building-{:016x}", rand::random::<u64>()));
    let built = write_all(&temp, skills).and_then(|()| match fs::rename(&temp, &at) {
        // Built meanwhile by another start: the same content.
        Err(_) if at.is_dir() => Ok(()),
        other => other,
    });
    if built.is_err() {
        let _ = fs::remove_dir_all(&temp);
    }
    built.map(|()| plugin_dir)
}

fn write_all(temp: &Path, skills: &[Skill]) -> io::Result<()> {
    let mut dirs = fs::DirBuilder::new();
    dirs.recursive(true).mode(0o700);
    for s in skills {
        let base = temp.join("agentloft").join("skills").join(&s.name);
        dirs.create(&base)?;
        for (rel, data) in &s.files {
            let path = base.join(rel);
            if let Some(parent) = path.parent() {
                dirs.create(parent)?;
            }
            let mut f = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path)?;
            f.write_all(data)?;
        }
    }
    Ok(())
}

/// Builds (or reuses) the skill folder for an adapter's agent in a project. `None` when isolated.
pub fn build(
    data: &Path,
    reg: &dyn Registry,
    adapter: &PluginId,
    project: &ProjectId,
    isolated: bool,
) -> io::Result<Option<PathBuf>> {
    if isolated {
        return Ok(None);
    }
    place(&root(data, adapter, project), &collect(reg, project)).map(Some)
}

/// A skill folder [`build`] returned, no longer used by any run: it goes. Anything else is left alone.
pub fn release(data: &Path, folder: &Path) {
    let agents = data.join("agents");
    let Some(at) = folder.parent().filter(|_| folder.ends_with("agentloft")) else { return };
    if at.starts_with(&agents) && at.parent().and_then(Path::parent).is_some_and(|p| p.ends_with("skills")) {
        let _ = fs::remove_dir_all(at);
    }
}

/// Every adapter's skill folders: at the daemon's start, when no run is live.
pub fn sweep_all(data: &Path) {
    let Ok(adapters) = fs::read_dir(data.join("agents")) else { return };
    for adapter in adapters.flatten() {
        let _ = fs::remove_dir_all(adapter.path().join("skills"));
    }
}

#[cfg(test)]
#[path = "skills_tests.rs"]
mod tests;
