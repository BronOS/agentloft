use serde_json::{Value, json};

use super::*;
use crate::plugin::CORE_COMMANDS;

fn minimal() -> Value {
    json!({
        "api": 2,
        "id": "dev.example.notes",
        "name": "Notes",
        "version": "1.0.0",
        "sdk": "^1.0",
        "scope": "project",
        "main": "main.ts"
    })
}

fn full() -> Value {
    json!({
        "api": 2,
        "id": "dev.example.editor",
        "name": "Editor",
        "version": "1.2.3-beta.1",
        "sdk": "^1.0",
        "scope": "app",
        "main": "dist/main.js",
        "description": "Edits files.",
        "homepage": "https://example.dev/editor",
        "icon": "pen",
        "guests": { "aware": true },
        "setup": { "steps": [{ "id": "sign-in", "title": "Sign in", "text": "Connect your account.", "button": "Connect" }], "check": true },
        "capabilities": {
            "net": ["api.example.dev", "accounts.example.dev", "public", "$setting:server"],
            "files": [{ "root": "$project", "access": "write", "also": [".git/"] }, { "root": "$setting:notes", "access": "read" }],
            "run": ["git", "/usr/bin/rg", "$setting:lsp"],
            "protocol": ["notify", "terminals.open", "terminals.read", "links.open"],
            "oauth": ["accounts.example.dev"]
        },
        "contributes": {
            "openers": [{ "id": "code", "title": "Editor", "view": "editor", "files": [".rs", ".d.ts", "Dockerfile", "*"], "place": "tab", "write": true }],
            "views": [{ "id": "editor", "page": "views/editor/index.html", "hosts": ["tab", "zone", "file"], "title": "Editor", "zone": "right", "keys": ["Ctrl+Shift+KeyD"] }],
            "actions": [
                { "id": "edit", "label": "Edit", "place": "tabMenu" },
                { "id": "save", "label": "Save", "place": "viewFrame", "view": "editor" }
            ],
            "commands": [{ "name": "edit", "summary": "Open a file in the editor.", "stdin": true }],
            "skills": [{ "dir": "skills/editing" }],
            "settings": { "fields": [
                { "key": "server", "type": "host", "label": "Server" },
                { "key": "notes", "type": "folder", "label": "Notes folder", "access": "read" },
                { "key": "lsp", "type": "argv", "label": "Language server", "default": ["gopls"] },
                { "key": "token", "type": "secret", "label": "Token" },
                { "key": "theme", "type": "choice", "label": "Theme", "options": [{ "id": "a", "label": "A" }], "default": "a" },
                { "key": "servers", "type": "list", "label": "Servers", "of": [{ "key": "name", "type": "string", "label": "Name" }] }
            ] },
            "services": { "provides": { "editor": "1.0" }, "uses": { "reviewer": "^1.1" }, "collects": ["file-opener"] },
            "overlayTypes": [{ "name": "diff", "schema": [{ "key": "path", "type": "string", "label": "Path" }] }]
        }
    })
}

fn check(v: Value) -> Result<Manifest, ManifestError> {
    let m = Manifest::parse(&v.to_string())?;
    m.validate(&ValidateOptions::default())?;
    Ok(m)
}

fn refused(v: Value) -> ManifestError {
    check(v).expect_err("refused")
}

/// `v` with the value at `path` (object keys and array indexes) set, made if its parent is an object.
fn with(mut v: Value, path: &[&str], value: Value) -> Value {
    let (last, parent) = path.split_last().expect("a path");
    let pointer: String = parent.iter().map(|p| format!("/{p}")).collect();
    match v.pointer_mut(&pointer).expect("the parent exists") {
        Value::Array(items) => items[last.parse::<usize>().expect("an index")] = value,
        Value::Object(map) => {
            map.insert((*last).to_string(), value);
        }
        _ => panic!("{pointer} holds no fields"),
    }
    v
}

#[test]
fn a_minimal_and_a_full_manifest_pass() {
    check(minimal()).unwrap();
    check(full()).unwrap();
}

#[test]
fn an_unknown_field_is_refused() {
    let e = refused(with(minimal(), &["colour"], json!("red")));
    assert!(e.message.contains("unknown field"), "{e}");
    let e = refused(with(full(), &["contributes", "views", "0", "hostsSlots"], json!(true)));
    assert!(e.message.contains("unknown field"), "{e}");
}

#[test]
fn api_1_is_refused_with_its_words() {
    let mut v = minimal();
    v["api"] = json!(1);
    v["cc"] = json!("anything");
    let e = refused(v);
    assert_eq!((e.field.as_str(), e.message.as_str()), ("api", API_1_WORDS));
    assert_eq!(refused(with(minimal(), &["api"], json!(3))).field, "api");
}

#[test]
fn agentloft_ids_only_from_the_bundled_root() {
    let v = with(minimal(), &["id"], json!("agentloft.team"));
    let m = Manifest::parse(&v.to_string()).unwrap();
    assert_eq!(m.validate(&ValidateOptions::default()).unwrap_err().field, "id");
    m.validate(&ValidateOptions { bundled: true }).unwrap();
    for bad in ["notes", "Dev.example.notes", "dev..notes", "dev.exa mple", &format!("dev.{}", "a".repeat(64))] {
        assert_eq!(refused(with(minimal(), &["id"], json!(bad))).field, "id", "{bad}");
    }
}

#[test]
fn a_field_newer_than_the_sdk_floor_is_refused() {
    let mut u = Used { floor: (1, 0), paths: vec!["contributes.actions[].place=viewFrame".into()] };
    u.check().unwrap();
    // A field a later minor adds: a 1.0 plugin may not use it.
    u.floor = (0, 9);
    let e = u.check().unwrap_err();
    assert_eq!(e.message, "`viewFrame` needs `sdk: ^1.0`");
}

#[test]
fn a_secret_with_a_default_is_refused() {
    let v = with(
        minimal(),
        &["contributes"],
        json!({ "settings": { "fields": [{ "key": "token", "type": "secret", "label": "Token", "default": "x" }] } }),
    );
    assert!(refused(v).message.contains("no default"));
}

#[test]
fn a_core_command_name_is_refused() {
    for name in CORE_COMMANDS {
        let v = with(minimal(), &["contributes"], json!({ "commands": [{ "name": name, "summary": "x" }] }));
        assert!(refused(v).message.contains("agentloft itself"), "{name}");
    }
}

#[test]
fn a_setting_grant_must_name_a_setting_of_its_type() {
    let v = with(full(), &["capabilities", "run", "2"], json!("$setting:server"));
    assert!(refused(v).message.contains("names no setting"));
    let v = with(full(), &["capabilities", "net", "3"], json!("$setting:nope"));
    assert!(refused(v).message.contains("names no setting"));
}

#[test]
fn an_oauth_host_must_be_in_net() {
    let v = with(full(), &["capabilities", "oauth"], json!(["login.example.dev"]));
    assert!(refused(v).message.contains("capabilities.net"));
}

#[test]
fn paths_stay_inside_the_package() {
    for bad in ["../main.ts", "/main.ts", "a/../../main.ts", "main.py", "a\\b.ts"] {
        assert_eq!(refused(with(minimal(), &["main"], json!(bad))).field, "main", "{bad}");
    }
}

#[test]
fn hosts_are_dns_names() {
    for bad in ["127.0.0.1", "localhost", "-a.example", "a.example:0", "a.example:99999", "http://a.example"] {
        let v = with(minimal(), &["capabilities"], json!({ "net": [bad] }));
        assert!(check(v).is_err(), "{bad}");
    }
    check(with(minimal(), &["capabilities"], json!({ "net": ["a.example:8443"] }))).unwrap();
}

#[test]
fn chords_are_in_keymap_order() {
    assert!(chord("Ctrl+Shift+KeyD") && chord("Meta+Enter") && chord("KeyK"));
    assert!(!chord("Shift+Ctrl+KeyD") && !chord("Ctrl+Ctrl+KeyD") && !chord("Ctrl+") && !chord("Hyper+KeyD"));
}

#[test]
fn versions_are_semver() {
    for good in ["1.0.0", "0.1.12", "1.0.0-dev", "2.3.4-rc.1"] {
        assert!(semver(good), "{good}");
    }
    for bad in ["1.0", "01.0.0", "1.0.0+build", "1.0.0-", "v1.0.0"] {
        assert!(!semver(bad), "{bad}");
    }
}

#[test]
fn the_sdk_range_is_caret_major_minor() {
    for bad in ["1.0", ">=1.0", "^1", "^1.0.0", "*"] {
        assert_eq!(refused(with(minimal(), &["sdk"], json!(bad))).field, "sdk", "{bad}");
    }
    assert_eq!(check(with(minimal(), &["sdk"], json!("^1.2"))).unwrap().sdk_floor(), Some((1, 2)));
}

/// A name reserved for a later step may be taken by a plugin bundled with agentloft (`agent` is its agents plugin's);
/// one aloft answers itself never, and a plugin from anywhere else takes neither.
#[test]
fn a_bundled_plugin_may_take_a_later_step_s_name() {
    let as_bundled = |name: &str| {
        let v = with(
            with(minimal(), &["id"], json!("agentloft.cmd")),
            &["contributes"],
            json!({ "commands": [{ "name": name, "summary": "x" }] }),
        );
        Manifest::parse(&v.to_string()).unwrap().validate(&ValidateOptions { bundled: true })
    };
    for name in LATER_COMMANDS {
        as_bundled(name).unwrap_or_else(|e| panic!("{name}: {e}"));
    }
    for name in ALOFT_COMMANDS {
        assert!(as_bundled(name).unwrap_err().message.contains("agentloft itself"), "{name}");
    }
}

#[test]
fn core_commands_are_reserved() {
    for name in ["open", "overlay", "service", "plugin", "help", "secrets", "agent", "room", "hook"] {
        assert!(CORE_COMMANDS.contains(&name), "{name}");
    }
    assert_eq!(ALOFT_COMMANDS.len() + LATER_COMMANDS.len(), CORE_COMMANDS.len());
    assert!(ALOFT_COMMANDS.iter().chain(LATER_COMMANDS).all(|n| CORE_COMMANDS.contains(n)));
}

/// An opener names one of the plugin's views made for a file, and the kinds of file it opens: an ending, a whole name or
/// `*`, never a path or a pattern.
#[test]
fn an_opener_names_a_file_view_and_kinds_of_file() {
    let opener = |key: &str, value: Value| with(full(), &["contributes", "openers", "0", key], value);
    for (key, value, why) in [
        ("id", json!("a b"), "unique"),
        ("title", json!(""), "empty"),
        ("title", json!("Ed\u{202e}itor"), "plain text"),
        ("view", json!("nope"), "with the host file"),
        ("files", json!([]), "at least one"),
        ("files", json!([".rs", ".RS"]), "listed twice"),
        ("files", json!([".rs "]), "an ending"),
        ("files", json!([""]), "an ending"),
        ("files", json!([".."]), "an ending"),
        ("files", json!(["src/a.rs"]), "an ending"),
        ("files", json!(["a\\b"]), "an ending"),
        ("files", json!(["*.rs"]), "an ending"),
        ("files", json!([".r?"]), "an ending"),
        ("files", json!([".r\u{200b}s"]), "an ending"),
        ("files", json!(["a".repeat(65)]), "an ending"),
        ("files", json!((0..129).map(|i| format!(".e{i}")).collect::<Vec<_>>()), "at most 128"),
    ] {
        let e = refused(opener(key, value.clone()));
        assert!(e.field.starts_with("contributes.openers") && e.message.contains(why), "{key} {value}: {e}");
    }
    for (key, value) in [("place", json!("zone")), ("run", json!("nvim"))] {
        assert_eq!(refused(opener(key, value)).field, "plugin.json", "{key}");
    }
    for files in [json!(["*"]), json!([".é"]), json!(["Read me.txt", ".gitignore"])] {
        check(opener("files", files)).unwrap();
    }
    // Its view must say it may be in a file's pane.
    let e = refused(with(full(), &["contributes", "views", "0", "hosts"], json!(["tab", "zone"])));
    assert!(e.message.contains("with the host file"), "{e}");
    // Two openers may show one view, each under its own id.
    let mut two = full();
    let first = two["contributes"]["openers"][0].clone();
    two["contributes"]["openers"].as_array_mut().unwrap().push(first);
    assert!(refused(two.clone()).message.contains("unique"));
    two["contributes"]["openers"][1]["id"] = json!("other");
    check(two).unwrap();
}

/// Every list a manifest holds has a count cap, so no list makes the daemon's words (rebuilt for every installed
/// plugin on each sync) slow: past it the manifest is refused, naming the list.
#[test]
fn every_list_has_a_count_cap() {
    let many = |n: usize, f: &dyn Fn(usize) -> Value| Value::Array((0..n).map(f).collect());
    let cases: Vec<(&[&str], Value)> = vec![
        (&["contributes"], json!({ "services": { "collects": many(1000, &|i| json!(format!("s{i}"))) } })),
        (&["capabilities"], json!({ "net": many(1000, &|i| json!(format!("h{i}.example.dev"))) })),
        (&["capabilities"], json!({ "run": many(1000, &|i| json!(format!("p{i}"))) })),
    ];
    for (path, value) in cases {
        let e = refused(with(minimal(), path, value));
        assert!(e.message.contains("at most"), "{path:?}: {e:?}");
    }
}

/// S19: a service name never looks like a plugin id or holds a '/': type names `<owner>/<name>` keep the two apart.
#[test]
fn a_service_name_is_not_a_plugin_id() {
    for name in ["dev.b", "a/b", "x.y.z"] {
        for (field, value) in
            [("provides", json!({ name: "1.0" })), ("uses", json!({ name: "^1.0" })), ("collects", json!([name]))]
        {
            let v = with(full(), &["contributes", "services", field], value);
            assert!(check(v).is_err(), "{field}: {name}");
        }
    }
}

/// S20: text a person reads, and the paths the approval shows, refuse the invisible format characters (bidi controls,
/// zero-width ones): refusing beats cleaning, the approval shows what runs.
#[test]
fn shown_text_refuses_invisible_characters() {
    for bad in ["\u{202E}", "\u{2066}", "\u{200B}", "\u{FEFF}", "\u{2028}"] {
        for path in [
            &["name"][..],
            &["description"],
            &["contributes", "views", "0", "title"],
            &["contributes", "actions", "0", "label"],
            &["contributes", "commands", "0", "summary"],
        ] {
            let v = with(full(), path, json!(format!("Edit{bad}or")));
            assert!(check(v).is_err(), "{path:?} with {bad:?}");
        }
        let run = with(full(), &["capabilities", "run", "1"], json!(format!("/{bad}tig/nib/rsu")));
        assert!(check(run).is_err(), "run with {bad:?}");
        let also = with(full(), &["capabilities", "files", "0", "also", "0"], json!(format!(".git{bad}/")));
        assert!(check(also).is_err(), "also with {bad:?}");
    }
    assert!(check(with(full(), &["name"], json!("Éditeur 編集 ✏️"))).is_ok(), "any script stays");
}

/// S36: net and oauth are capped, an oauth host is listed once, and membership is a set lookup.
#[test]
fn net_and_oauth_are_capped_and_listed_once() {
    let hosts = |n: usize| -> Vec<String> { (0..n).map(|i| format!("h{i}.example.dev")).collect() };
    let v = with(full(), &["capabilities", "oauth"], json!(["accounts.example.dev", "accounts.example.dev"]));
    assert!(check(v).is_err(), "oauth listed twice");
    let v = with(full(), &["capabilities", "net"], json!(hosts(MAX_NET + 1)));
    let v = with(v, &["capabilities", "oauth"], json!([]));
    assert!(check(v).is_err(), "net over its cap");
    let net = hosts(MAX_OAUTH + 1);
    let v = with(full(), &["capabilities", "net"], json!(net.clone()));
    assert!(check(with(v, &["capabilities", "oauth"], json!(net))).is_err(), "oauth over its cap");
    let net = hosts(MAX_NET);
    let v = with(full(), &["capabilities", "net"], json!(net.clone()));
    assert!(check(with(v, &["capabilities", "oauth"], json!(net[..MAX_OAUTH].to_vec()))).is_ok(), "at the caps");
}

/// S21: an error quotes what the manifest says only after its control and invisible characters are gone and it is
/// cut to a few hundred characters: serde's `unknown field`, and validate's own messages alike.
#[test]
fn an_errors_quote_of_the_manifest_is_inert_and_short() {
    let evil = "x\u{1b}]0;PWNED\u{7}\u{1b}[31mRED\u{202E}";
    let inert = |e: &ManifestError| {
        let text = e.to_string();
        assert!(!text.chars().any(|c| c.is_control() || is_invisible(c)), "{text:?}");
        assert!(text.chars().count() <= 400, "capped: {} chars", text.chars().count());
        text
    };
    let mut unknown = minimal();
    unknown[evil] = json!(1);
    let e = Manifest::parse(&unknown.to_string()).unwrap_err();
    assert!(inert(&e).contains("PWNED"), "still says which key: {e}");
    let mut long = minimal();
    long["k".repeat(10_000)] = json!(1);
    inert(&Manifest::parse(&long.to_string()).unwrap_err());
    let uses = with(full(), &["contributes", "services"], json!({ "uses": { evil: "^1.0" } }));
    let manifest: Manifest = serde_json::from_value(uses).unwrap();
    let e = manifest.validate(&ValidateOptions { bundled: false }).unwrap_err();
    assert!(inert(&e).contains("PWNED"), "validate's own message: {e}");
}

fn adapter() -> Value {
    let mut v = with(minimal(), &["scope"], json!("app"));
    v = with(v, &["capabilities"], json!({ "run": ["codex"] }));
    with(
        v,
        &["contributes"],
        json!({ "agent": {
            "id": "codex",
            "label": "Codex",
            "mark": "X",
            "refuses": ["$"],
            "isolated": true,
            "replies": true,
            "home": { "env": "CODEX_HOME", "link": ["~/.codex/auth.json"], "copy": ["~/.codex/config.toml"], "skills": "skills" }
        } }),
    )
}

#[test]
fn keep_running_needs_app_scope() {
    let app = with(minimal(), &["scope"], json!("app"));
    check(with(app.clone(), &["keepRunning"], json!(true))).unwrap();
    check(with(app, &["keepRunning"], json!(false))).unwrap();
    let e = refused(with(minimal(), &["keepRunning"], json!(true)));
    assert_eq!(e.field, "keepRunning", "{e}");
    assert!(e.message.contains("app"), "{e}");
}

#[test]
fn a_view_with_notes_is_a_tab_or_an_overlay() {
    let view = |hosts: Value| {
        let view = json!({ "id": "mail", "page": "mail.html", "hosts": hosts, "title": "Mail", "notes": true });
        with(minimal(), &["contributes"], json!({ "views": [view] }))
    };
    for good in [json!(["tab"]), json!(["overlay"]), json!(["overlay", "tab"])] {
        assert!(check(view(good)).unwrap().contributes.views[0].notes);
    }
    for bad in ["zone", "slot", "settings"] {
        let e = refused(view(json!(["tab", bad])));
        assert_eq!(e.field, "contributes.views[0]", "{bad}: {e}");
        assert!(e.message.contains("notes"), "{bad}: {e}");
    }
}

#[test]
fn an_agent_entry_needs_app_scope() {
    check(adapter()).unwrap();
    let e = refused(with(adapter(), &["scope"], json!("project")));
    assert_eq!(e.field, "contributes.agent", "{e}");
    assert!(e.message.contains("app"), "{e}");
}

#[test]
fn an_agent_entry_refuses_an_unknown_field() {
    let e = refused(with(adapter(), &["contributes", "agent", "provider"], json!("openrouter")));
    assert!(e.message.contains("unknown field"), "{e}");
    let e = refused(with(adapter(), &["contributes", "agent", "home", "write"], json!(["~/.x"])));
    assert!(e.message.contains("unknown field"), "{e}");
}

#[test]
fn an_agent_entry_s_names_and_marks() {
    for bad in ["", "Claude", "1claude", "claude code", "a_b", &"a".repeat(33)] {
        let e = refused(with(adapter(), &["contributes", "agent", "id"], json!(bad)));
        assert_eq!(e.field, "contributes.agent.id", "{bad}");
    }
    for good in ["C", "\u{1F916}", "\u{1F469}\u{200D}\u{1F4BB}", "e\u{301}"] {
        check(with(adapter(), &["contributes", "agent", "mark"], json!(good)))
            .unwrap_or_else(|e| panic!("{good}: {e}"));
    }
    for bad in ["", "CC", " ", "\u{7}", "\u{200B}"] {
        let e = refused(with(adapter(), &["contributes", "agent", "mark"], json!(bad)));
        assert_eq!(e.field, "contributes.agent.mark", "{bad:?}");
    }
    let e = refused(with(adapter(), &["contributes", "agent", "label"], json!("")));
    assert_eq!(e.field, "contributes.agent.label");
}

#[test]
fn an_agent_entry_s_prefixes_are_single_signs() {
    for bad in ["a", "7", " ", "\t", "\u{1b}", "$$"] {
        let e = refused(with(adapter(), &["contributes", "agent", "refuses"], json!([bad])));
        assert_eq!(e.field, "contributes.agent.refuses", "{bad:?}");
    }
    let nine: Vec<&str> = vec!["$"; 9];
    let e = refused(with(adapter(), &["contributes", "agent", "refuses"], json!(nine)));
    assert_eq!(e.field, "contributes.agent.refuses");
}

#[test]
fn an_agent_home_s_paths_stay_under_home_and_its_env_is_plain() {
    let at = |key: &str, value: Value| with(adapter(), &["contributes", "agent", "home", key], value);
    for bad in [
        "/etc/passwd",
        "~",
        "~/",
        ".codex/auth.json",
        "~/../x",
        "~/.codex/../x",
        "~/a//b",
        "~/./a",
        "~user/x",
        "~/a\\b",
    ] {
        assert_eq!(refused(at("link", json!([bad]))).field, "contributes.agent.home.link", "{bad}");
        assert_eq!(refused(at("copy", json!([bad]))).field, "contributes.agent.home.copy", "{bad}");
    }
    let nine: Vec<String> = (0..9).map(|i| format!("~/.x/{i}")).collect();
    assert_eq!(refused(at("link", json!(nine))).field, "contributes.agent.home.link");
    assert_eq!(refused(at("copy", json!(nine))).field, "contributes.agent.home.copy");
    for bad in ["PATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "AGENTLOFT_TOKEN", "codex_home", "1X", "", "A-B"] {
        assert_eq!(refused(at("env", json!(bad))).field, "contributes.agent.home.env", "{bad}");
    }
    // Every name lands at the home's top: two with one basename, or the skills folder on one, would collide.
    let e = refused(at("copy", json!(["~/.other/auth.json"])));
    assert_eq!(e.field, "contributes.agent.home", "{e}");
    let e = refused(at("skills", json!("auth.json")));
    assert_eq!(e.field, "contributes.agent.home.skills", "{e}");
    for bad in ["a/b", "..", ".", "", "/skills"] {
        assert_eq!(refused(at("skills", json!(bad))).field, "contributes.agent.home.skills", "{bad}");
    }
}

#[test]
fn agent_rights_are_allowed() {
    let v = with(minimal(), &["capabilities"], json!({ "protocol": ["agents.read", "agents.open", "agents.send"] }));
    check(v).unwrap();
}

#[test]
fn two_skills_with_one_folder_name_are_refused() {
    let v = with(minimal(), &["contributes"], json!({ "skills": [{ "dir": "a/review" }, { "dir": "b/review" }] }));
    assert_eq!(refused(v).field, "contributes.skills[1]");
    let v = with(minimal(), &["contributes"], json!({ "skills": [{ "dir": "a/review" }, { "dir": "b/write" }] }));
    check(v).unwrap();
}

#[test]
fn only_agent_replies_is_for_terminal_places() {
    let only = |place: &str, targets: Option<Value>| {
        let mut a = json!({ "id": "latest", "label": "Latest reply", "place": place, "only": "agentReplies" });
        if let Some(t) = targets {
            a["targets"] = t;
        }
        with(full(), &["contributes", "actions", "0"], a)
    };
    for place in ["tabMenu", "terminalHover", "tabSwitch"] {
        check(only(place, None)).unwrap_or_else(|e| panic!("{place}: {e}"));
    }
    check(only("tabMenu", Some(json!(["terminal"])))).unwrap();
    for (place, targets) in [("palette", None), ("tabMenu", Some(json!(["view"])))] {
        let e = refused(only(place, targets));
        assert_eq!(e.field, "contributes.actions[0]", "{e}");
    }
    let e = refused(with(full(), &["contributes", "actions", "0", "only"], json!("agents")));
    assert!(e.message.contains("unknown variant"), "a closed list: {e}");
}
