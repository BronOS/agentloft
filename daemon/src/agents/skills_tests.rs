use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;

use agentloft_protocol::{PluginId, PluginScope, ProjectId};
use serde_json::json;

use super::*;
use crate::plugins::host_fake::ManyRecords;
use crate::plugins::record::PluginRecord;

fn p1() -> ProjectId {
    ProjectId("p1".into())
}

/// A plugin on in `p1` with these skill folders.
fn with_skills(id: &str, dirs: &[&str]) -> PluginRecord {
    let skills: Vec<_> = dirs.iter().map(|d| json!({"dir": d})).collect();
    let manifest = json!({
        "api": 2, "id": id, "name": id, "version": "1.0.0", "sdk": "^1.0.0", "scope": "app", "main": "main.ts",
        "contributes": {"skills": skills},
    });
    let mut r = crate::plugins::record::test_record(id, PluginScope::App, &["p1"], Default::default());
    r.manifest = Arc::new(serde_json::from_value(manifest).unwrap());
    r
}

struct World {
    dir: tempfile::TempDir,
    reg: Arc<ManyRecords>,
}

impl World {
    fn new() -> World {
        let dir = tempfile::tempdir().unwrap();
        let reg = Arc::new(ManyRecords::new(dir.path().to_path_buf()));
        World { dir, reg }
    }

    fn data(&self) -> &Path {
        self.dir.path()
    }

    /// Writes a file in a plugin's package.
    fn file(&self, plugin: &str, rel: &str, data: &[u8]) {
        let path = self.data().join("packages").join(plugin).join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, data).unwrap();
    }

    fn build(&self, isolated: bool) -> Option<PathBuf> {
        build(self.data(), self.reg.as_ref(), &PluginId("a.one".into()), &p1(), isolated).unwrap()
    }

    fn names(&self, built: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(built.join("skills"))
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }
}

#[test]
fn skills_text_only() {
    let w = World::new();
    w.reg.add(with_skills("p.tools", &["skills/good", "skills/binary", "skills/nul", "skills/big", "skills/many"]));
    w.file("p.tools", "skills/good/SKILL.md", b"# Good\n");
    w.file("p.tools", "skills/good/ref/notes.md", "é ok".as_bytes());
    w.file("p.tools", "skills/binary/SKILL.md", b"# Bin\n");
    w.file("p.tools", "skills/binary/logo.png", &[0x89, b'P', b'N', b'G', 0xff, 0xfe]);
    w.file("p.tools", "skills/nul/SKILL.md", b"a\0b");
    w.file("p.tools", "skills/big/SKILL.md", &vec![b'x'; MAX_BYTES + 1]);
    for n in 0..=MAX_FILES {
        w.file("p.tools", &format!("skills/many/f{n}.md"), b"x");
    }
    let built = w.build(false).expect("one skill is good");
    assert!(built.ends_with("agentloft"), "{built:?}");
    assert_eq!(w.names(&built), ["p.tools.good"]);
    let skill = built.join("skills/p.tools.good");
    assert_eq!(fs::read(skill.join("ref/notes.md")).unwrap(), "é ok".as_bytes());
    let mode = fs::metadata(skill.join("SKILL.md")).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);
    assert!(!built.join("plugin.json").exists() && !built.join(".claude-plugin").exists(), "core writes no manifest");
}

#[test]
fn skills_refuse_links() {
    let w = World::new();
    w.reg.add(with_skills("p.tools", &["skills/inner", "skills/whole", "skills/fine"]));
    w.file("p.tools", "skills/fine/SKILL.md", b"fine");
    w.file("p.tools", "skills/inner/SKILL.md", b"inner");
    let secret = w.data().join("secret.txt");
    fs::write(&secret, "a secret").unwrap();
    let pkg = w.data().join("packages/p.tools/skills");
    std::os::unix::fs::symlink(&secret, pkg.join("inner/leak.md")).unwrap();
    std::os::unix::fs::symlink(pkg.join("fine"), pkg.join("whole")).unwrap();
    let built = w.build(false).unwrap();
    assert_eq!(w.names(&built), ["p.tools.fine"], "a link skips its whole skill, and a linked skill folder too");
}

#[test]
fn isolated_gets_no_skills() {
    let w = World::new();
    w.reg.add(with_skills("p.tools", &["skills/good"]));
    w.file("p.tools", "skills/good/SKILL.md", b"# Good");
    assert_eq!(w.build(true), None);
    assert!(!w.data().join("agents").exists(), "nothing is built for an isolated agent");
    // A project with no skill on: none either.
    let empty = World::new();
    assert_eq!(empty.build(false), None);
}

/// A changed skill is a new folder; the one a run uses stays as it was until it is released.
#[test]
fn skills_never_swapped_under_a_run() {
    let w = World::new();
    w.reg.add(with_skills("p.tools", &["skills/good"]));
    w.file("p.tools", "skills/good/SKILL.md", b"v1");
    let first = w.build(false).unwrap();
    let again = w.build(false).unwrap();
    assert_eq!(first, again, "the same content is the same folder");
    w.file("p.tools", "skills/good/SKILL.md", b"v2");
    let second = w.build(false).unwrap();
    assert_ne!(first, second);
    assert_eq!(fs::read(first.join("skills/p.tools.good/SKILL.md")).unwrap(), b"v1");
    assert_eq!(fs::read(second.join("skills/p.tools.good/SKILL.md")).unwrap(), b"v2");
    release(w.data(), &first);
    assert!(!first.exists() && second.exists());
    // Release never removes anything outside the skill folders.
    release(w.data(), &w.data().join("packages/p.tools/skills/good"));
    assert!(w.data().join("packages/p.tools/skills/good/SKILL.md").exists());
    sweep_all(w.data());
    assert!(!second.exists());
}
