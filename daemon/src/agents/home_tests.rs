use std::os::unix::fs::PermissionsExt;

use agentloft_protocol::{HomeDecl, HomeFile, PluginId, TerminalId};

use super::*;

struct World {
    tmp: tempfile::TempDir,
}

impl World {
    fn new() -> World {
        let w = World { tmp: tempfile::tempdir().unwrap() };
        fs::create_dir_all(w.person().join(".tool")).unwrap();
        w
    }
    fn data(&self) -> PathBuf {
        self.tmp.path().join("data")
    }
    fn person(&self) -> PathBuf {
        self.tmp.path().join("person")
    }
    fn mine(&self, rel: &str, text: &str) {
        let p = self.person().join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, text).unwrap();
    }
    fn build(&self, t: u32, decl: &HomeDecl, isolated: bool, files: &[HomeFile]) -> Result<BuiltHome, HomeError> {
        build(&self.data(), &adapter(), TerminalId(t), decl, isolated, &self.person(), files, None)
    }
}

fn adapter() -> PluginId {
    PluginId("a.tool".into())
}

fn decl(link: &[&str], copy: &[&str]) -> HomeDecl {
    HomeDecl {
        env: "TOOL_HOME".into(),
        link: link.iter().map(|s| s.to_string()).collect(),
        copy: copy.iter().map(|s| s.to_string()).collect(),
        skills: Some("skills".into()),
        allows: vec![],
    }
}

fn file(name: &str, text: &str) -> HomeFile {
    HomeFile { name: name.into(), text: text.into() }
}

#[test]
fn home_files_never_replace_a_link() {
    let w = World::new();
    w.mine(".tool/auth.json", "{\"token\": \"secret\"}");
    let d = decl(&["~/.tool/auth.json"], &[]);
    for name in ["auth.json", "auth.json/inner", "skills", "skills/x.md", "../out", "/abs", "a/b/c/d", ""] {
        let err = w.build(1, &d, false, &[file(name, "x")]).unwrap_err();
        assert!(matches!(err, HomeError::Refused(_)), "{name}: {err:?}");
    }
    assert_eq!(fs::read_to_string(w.person().join(".tool/auth.json")).unwrap(), "{\"token\": \"secret\"}");
    let built = w.build(1, &d, false, &[file("hooks/hook.json", "{}")]).unwrap();
    let link = built.path.join("auth.json");
    assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
    assert_eq!(fs::read_link(&link).unwrap(), w.person().join(".tool/auth.json"));
    assert_eq!(built.env, "TOOL_HOME");
    let mode = fs::metadata(built.path.join("hooks/hook.json")).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);
    // Too many, or too much.
    let many: Vec<_> = (0..=MAX_FILES).map(|n| file(&format!("f{n}"), "x")).collect();
    assert!(matches!(w.build(1, &d, false, &many), Err(HomeError::Refused(_))));
    let big = file("big", &"x".repeat(MAX_TEXT + 1));
    assert!(matches!(w.build(1, &d, false, &[big]), Err(HomeError::Refused(_))));
    assert!(matches!(w.build(1, &d, false, &[file("n", "a\0b")]), Err(HomeError::Refused(_))));
}

#[test]
fn isolated_home_has_no_copies() {
    let w = World::new();
    w.mine(".tool/auth.json", "{}");
    w.mine(".tool/config.toml", "model = \"mine\"\n");
    let d = decl(&["~/.tool/auth.json"], &["~/.tool/config.toml"]);
    let skills = w.tmp.path().join("skillfolder/agentloft");
    fs::create_dir_all(skills.join("skills")).unwrap();
    let built =
        build(&w.data(), &adapter(), TerminalId(1), &d, true, &w.person(), &[], Some(skills.as_path())).unwrap();
    assert!(built.path.join("auth.json").exists(), "links stay");
    assert!(!built.path.join("config.toml").exists(), "no copy");
    assert!(fs::symlink_metadata(built.path.join("skills")).is_err(), "no skills either");
    // Not isolated: the copy is there byte for byte, and the skills subpath points at the skill folders.
    let built =
        build(&w.data(), &adapter(), TerminalId(1), &d, false, &w.person(), &[], Some(skills.as_path())).unwrap();
    assert_eq!(fs::read_to_string(built.path.join("config.toml")).unwrap(), "model = \"mine\"\n");
    assert_eq!(fs::read_link(built.path.join("skills")).unwrap(), skills.join("skills"));
}

#[test]
fn a_home_per_terminal_keeps_what_the_cli_wrote() {
    let w = World::new();
    w.mine(".tool/config.toml", "a = 1\n");
    let d = decl(&[], &["~/.tool/config.toml"]);
    let one = w.build(1, &d, false, &[file("extra.json", "v1")]).unwrap();
    let two = w.build(2, &d, false, &[]).unwrap();
    assert_ne!(one.path, two.path);
    assert_eq!(one.path, path(&w.data().canonicalize().unwrap(), &adapter(), TerminalId(1)));
    assert!(one.path.ends_with("agents/a.tool/homes/1"));
    let mode = fs::metadata(&one.path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o700);
    // The CLI writes its sessions; the person changes their config.
    fs::create_dir_all(one.path.join("sessions")).unwrap();
    fs::write(one.path.join("sessions/s1.jsonl"), "turn").unwrap();
    fs::write(one.path.join("history.jsonl"), "h").unwrap();
    w.mine(".tool/config.toml", "a = 2\n");
    let again = w.build(1, &d, false, &[file("extra.json", "v2")]).unwrap();
    assert_eq!(fs::read_to_string(again.path.join("sessions/s1.jsonl")).unwrap(), "turn");
    assert_eq!(fs::read_to_string(again.path.join("history.jsonl")).unwrap(), "h");
    assert_eq!(fs::read_to_string(again.path.join("config.toml")).unwrap(), "a = 2\n", "core's names re-made");
    assert_eq!(fs::read_to_string(again.path.join("extra.json")).unwrap(), "v2");
    assert!(
        !fs::read_dir(&again.path).unwrap().any(|e| e.unwrap().file_name().to_string_lossy().starts_with(".agentloft"))
    );
    assert!(!two.path.join("sessions").exists());
}

/// Through a data folder reached by a symlink, the home built is named by its real path.
#[test]
fn a_home_is_named_by_its_real_path() {
    let w = World::new();
    fs::create_dir(w.data()).unwrap();
    let link = w.tmp.path().join("link");
    std::os::unix::fs::symlink(w.data(), &link).unwrap();
    let built = build(&link, &adapter(), TerminalId(1), &decl(&[], &[]), false, &w.person(), &[], None).unwrap();
    assert_eq!(built.path, path(&w.data().canonicalize().unwrap(), &adapter(), TerminalId(1)));
    assert_eq!(built.path.canonicalize().unwrap(), built.path);
}

#[test]
fn orphan_homes_are_swept_at_start() {
    let w = World::new();
    let d = decl(&[], &[]);
    for t in 1..=3 {
        w.build(t, &d, false, &[]).unwrap();
    }
    fs::create_dir_all(w.data().join("agents/a.tool/homes/not-a-number")).unwrap();
    sweep(&w.data(), &|t| t == TerminalId(2));
    let left: Vec<_> = fs::read_dir(w.data().join("agents/a.tool/homes"))
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    assert_eq!(left, ["2"]);
    remove(&w.data(), TerminalId(2));
    assert!(!path(&w.data(), &adapter(), TerminalId(2)).exists());
}

#[test]
fn a_toml_append_never_breaks_the_copy() {
    let fragment = "[hooks]\nstop = [\"aloft\", \"hook\", \"Stop\"]\nnotify = true\n";
    let cases = [
        ("a table open at the end", "# mine\nmodel = \"o\"\n\n[profiles.fast]\nmodel = \"m\"\n"),
        ("the same header", "[hooks]\n# keep this\nmine = 1\nnotify = false\n"),
        ("an inline table", "hooks = { mine = 1, notify = false }\n"),
        ("dotted keys", "hooks.mine = 1\nhooks.notify = false\n"),
        ("no final newline", "# mine\nmodel = \"o\""),
        ("CRLF", "# mine\r\nmodel = \"o\"\r\n[profiles.fast]\r\nmodel = \"m\"\r\n"),
    ];
    for (what, copy) in cases {
        let merged = merge_toml(copy, "~/.tool/config.toml", fragment, "config.toml")
            .unwrap_or_else(|e| panic!("{what}: {e:?}"));
        let doc: toml_edit::DocumentMut = merged.parse().unwrap_or_else(|e| panic!("{what}: {e}\n{merged}"));
        assert_eq!(doc["hooks"]["notify"].as_bool(), Some(true), "{what}: the adapter's value wins\n{merged}");
        assert_eq!(doc["hooks"]["stop"].as_array().map(|a| a.len()), Some(3), "{what}\n{merged}");
        if copy.contains("mine = 1") {
            assert_eq!(doc["hooks"]["mine"].as_integer(), Some(1), "{what}: the person's keys stay\n{merged}");
        }
        if copy.contains("profiles.fast") {
            assert_eq!(
                doc["profiles"]["fast"]["model"].as_str(),
                Some("m"),
                "{what}: their table stays whole\n{merged}"
            );
            assert!(doc.get("model").is_some(), "{what}");
        }
        for comment in ["# mine", "# keep this"] {
            if copy.contains(comment) {
                assert!(merged.contains(comment), "{what}: comments are kept\n{merged}");
            }
        }
    }
    // Through a whole build, too.
    let w = World::new();
    w.mine(".tool/config.toml", "# mine\nmodel = \"o\"\n[profiles.fast]\nmodel = \"m\"");
    w.mine(".tool/notes.txt", "line");
    let d = decl(&[], &["~/.tool/config.toml", "~/.tool/notes.txt"]);
    let built = w.build(1, &d, false, &[file("config.toml", fragment), file("notes.txt", "more\n")]).unwrap();
    let text = fs::read_to_string(built.path.join("config.toml")).unwrap();
    assert!(text.contains("# mine") && text.parse::<toml_edit::DocumentMut>().is_ok(), "{text}");
    assert_eq!(fs::read_to_string(built.path.join("notes.txt")).unwrap(), "line\nmore\n");
    assert_eq!(
        fs::read_to_string(w.person().join(".tool/config.toml")).unwrap(),
        "# mine\nmodel = \"o\"\n[profiles.fast]\nmodel = \"m\"",
        "the person's file is never touched"
    );
}

/// A copied TOML's table keys under the copied file's folder (as given or by its real path) are re-rooted to the
/// home: the hooks the person trusted stay trusted, the others stay as they were, and nothing else changes.
#[test]
fn a_copied_toml_keeps_the_person_s_hook_trust() {
    let w = World::new();
    let given = w.person().join(".tool");
    let real = given.canonicalize().unwrap();
    let mine = format!(
        "# mine\n[[hooks.stop]]\ncommand = \"trusted\"\n[[hooks.stop]]\ncommand = \"untrusted\"\n\n\
         [hooks.state.\"{g}/config.toml:stop:0:0\"]\ntrusted_hash = \"sha256:aa\"\n\n\
         [hooks.state.\"{r}/hooks.json:pre_tool_use:0:0\"]\ntrusted_hash = \"sha256:bb\"\nenabled = false\n\n\
         [hooks.state.\"/elsewhere/.tool/config.toml:stop:0:0\"]\ntrusted_hash = \"sha256:cc\"\n\n\
         [hooks.state.\"{g}box/config.toml:stop:0:0\"]\ntrusted_hash = \"sha256:dd\"\n",
        g = given.display(),
        r = real.display()
    );
    w.mine(".tool/config.toml", &mine);
    let d = decl(&[], &["~/.tool/config.toml"]);
    let state = |text: &str| -> Vec<(String, String)> {
        let doc: toml_edit::DocumentMut = text.parse().unwrap();
        let mut out: Vec<(String, String)> = doc["hooks"]["state"]
            .as_table_like()
            .unwrap()
            .iter()
            .map(|(k, v)| {
                (
                    k.to_string(),
                    v.as_table_like().unwrap().iter().map(|(f, x)| format!("{f}={}", x.to_string().trim())).collect(),
                )
            })
            .collect();
        out.sort();
        out
    };

    let built = w.build(1, &d, false, &[]).unwrap();
    let home = built.path.display().to_string();
    let text = fs::read_to_string(built.path.join("config.toml")).unwrap();
    let mut want = vec![
        (format!("{home}/config.toml:stop:0:0"), "trusted_hash=\"sha256:aa\"".to_string()),
        (format!("{home}/hooks.json:pre_tool_use:0:0"), "trusted_hash=\"sha256:bb\"enabled=false".to_string()),
        ("/elsewhere/.tool/config.toml:stop:0:0".to_string(), "trusted_hash=\"sha256:cc\"".to_string()),
        (format!("{}box/config.toml:stop:0:0", given.display()), "trusted_hash=\"sha256:dd\"".to_string()),
    ];
    want.sort();
    assert_eq!(state(&text), want, "{text}");
    assert!(!text.contains(":stop:1:0"), "the untrusted hook stays untrusted: {text}");
    let doc: toml_edit::DocumentMut = text.parse().unwrap();
    assert_eq!(doc["hooks"]["stop"].as_array_of_tables().unwrap().len(), 2, "{text}");
    assert!(text.contains("# mine"), "{text}");

    // The adapter's TOML is merged after: on a key the person's re-rooted one also has, the adapter's table replaces
    // theirs whole (their `enabled = false` would turn our hook off).
    let ours = format!("[hooks.state.\"{home}/hooks.json:pre_tool_use:0:0\"]\ntrusted_hash = \"sha256:ours\"\n");
    let built = w.build(1, &d, false, &[file("config.toml", &ours)]).unwrap();
    let text = fs::read_to_string(built.path.join("config.toml")).unwrap();
    let doc: toml_edit::DocumentMut = text.parse().unwrap();
    let key = format!("{home}/hooks.json:pre_tool_use:0:0");
    assert_eq!(doc["hooks"]["state"][key.as_str()]["trusted_hash"].as_str(), Some("sha256:ours"), "{text}");
    let fields: Vec<String> =
        doc["hooks"]["state"][key.as_str()].as_table_like().unwrap().iter().map(|(f, _)| f.to_string()).collect();
    assert_eq!(fields, ["trusted_hash"], "ours stays enabled: {text}");
    assert_eq!(
        doc["hooks"]["state"][format!("{home}/config.toml:stop:0:0").as_str()]["trusted_hash"].as_str(),
        Some("sha256:aa")
    );

    assert_eq!(
        fs::read_to_string(w.person().join(".tool/config.toml")).unwrap(),
        mine,
        "the person's file is never written"
    );
}

#[test]
fn a_broken_copy_refuses_with_words() {
    let w = World::new();
    w.mine(".tool/config.toml", "model = [unclosed\n");
    let d = decl(&[], &["~/.tool/config.toml"]);
    let err = w.build(1, &d, false, &[file("config.toml", "a = 1\n")]).unwrap_err();
    let HomeError::SourceBroken { path, .. } = &err else { panic!("{err:?}") };
    assert_eq!(path, "~/.tool/config.toml");
    assert!(err.words().contains("~/.tool/config.toml") && err.words().contains("not valid TOML"), "{}", err.words());
    // The adapter's own bad TOML is the adapter's fault, not the person's.
    w.mine(".tool/config.toml", "a = 1\n");
    let err = w.build(1, &d, false, &[file("config.toml", "[[[")]).unwrap_err();
    assert!(matches!(err, HomeError::Refused(_)), "{err:?}");
}

#[test]
fn a_missing_source_is_skipped_never_linked() {
    let w = World::new();
    w.mine(".tool/auth.json", "{}");
    w.mine(".tool/config.toml", "a = 1\n");
    let d = decl(&["~/.tool/auth.json", "~/.tool/gone.json"], &["~/.tool/config.toml", "~/.tool/absent.toml"]);
    let built = w.build(1, &d, false, &[]).unwrap();
    assert!(fs::symlink_metadata(built.path.join("gone.json")).is_err(), "no dangling link");
    assert!(!built.path.join("absent.toml").exists());
    // The person removes a file core linked before: the link goes at the next start.
    fs::remove_file(w.person().join(".tool/auth.json")).unwrap();
    fs::remove_file(w.person().join(".tool/config.toml")).unwrap();
    let built = w.build(1, &d, false, &[]).unwrap();
    assert!(fs::symlink_metadata(built.path.join("auth.json")).is_err());
    assert!(!built.path.join("config.toml").exists());
    // A copy follows the person's own link to a regular file, and never reads more than 1 MiB.
    w.mine("real/config.toml", "b = 2\n");
    std::os::unix::fs::symlink(w.person().join("real/config.toml"), w.person().join(".tool/config.toml")).unwrap();
    let built = w.build(1, &d, false, &[]).unwrap();
    assert!(fs::symlink_metadata(built.path.join("config.toml")).unwrap().is_file());
    assert_eq!(fs::read_to_string(built.path.join("config.toml")).unwrap(), "b = 2\n");
    w.mine("real/config.toml", &"#".repeat(MAX_COPY as usize + 1));
    assert!(matches!(w.build(1, &d, false, &[]), Err(HomeError::Unavailable(_))));
}
