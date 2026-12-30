//! A plugin's reach (ADR 0026: files through the fence, `fetchPublic`, oauth, blobs) against a real daemon, its real
//! registry and the backends' streams. A client of any kind never reaches a backend's own calls: they answer only to a
//! running backend's link. The cases a plugin's backend drives wait for its host calls (`#[ignore]`).

mod common;
mod plugins;

use common::*;
use serde_json::{Value, json};

/// Every reach call a backend makes, each with parameters that would be valid from a backend.
fn reach_calls(project: &str) -> Vec<(&'static str, Value)> {
    let root = json!({"kind": "project", "project": project});
    let path = json!({"root": root, "path": "planted.txt"});
    vec![
        ("host.files.read", path.clone()),
        ("host.files.write", json!({"root": root, "path": "planted.txt", "bytes": "aGk="})),
        ("host.files.list", json!({"root": root, "path": ""})),
        ("host.files.stat", path.clone()),
        ("host.files.remove", path.clone()),
        ("host.files.rename", json!({"root": root, "from": "planted.txt", "to": "moved.txt"})),
        ("host.files.search", json!({"root": root, "words": "planted"})),
        ("host.files.makeFolder", json!({"root": root, "path": "made"})),
        ("host.files.trash", json!({"root": root, "path": "planted.txt", "client": 1})),
        ("host.files.open", json!({"project": project, "path": "planted.txt", "client": 1})),
        ("host.files.openWith", json!({"project": project, "path": "planted.txt", "client": 1})),
        ("host.files.reveal", json!({"project": project, "path": "planted.txt", "client": 1})),
        ("host.transfers.offer", json!({"project": project, "path": "planted.txt", "client": 1})),
        ("host.files.showTypes", json!({"client": 1})),
        ("host.files.readOutside", json!({"path": "/etc/hostname"})),
        ("host.files.watch", json!({"root": root, "path": ""})),
        ("host.net.fetchPublic", json!({"url": "https://example.com/"})),
        ("host.net.server", json!({"setting": "model", "method": "GET", "path": "models"})),
        (
            "host.oauth.authorize",
            json!({"provider": {"authUrl": "https://a.example/auth",
            "tokenUrl": "https://a.example/token", "clientId": "c", "scopes": []}}),
        ),
        ("host.oauth.refresh", json!({"grant": "A".repeat(43)})),
        ("host.oauth.forget", json!({"grant": "A".repeat(43)})),
        ("host.blobs.put", json!({"size": 2, "type": "text/plain", "stream": 1})),
        ("host.blobs.get", json!({"ref": {"id": "0".repeat(32), "size": 1, "type": "text/plain"}})),
    ]
}

/// The owner's device, this machine's shell and a guest each call every reach method: each is refused, and nothing
/// reaches the project's folder.
#[tokio::test]
async fn no_client_reaches_a_backends_calls() {
    let folder = Folder::new("reach-clients");
    let d = plugins::start(&folder.0, json!({}));
    let mut owner = plugins::owner(&d).await;
    let project = owner.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let invite = owner
        .call(
            "access.invite",
            json!({"project": project, "name": "Dana", "scope": "all", "tabs": [], "expires": "day"}),
        )
        .await;
    let link = invite["result"]["link"].as_str().unwrap_or_else(|| panic!("{invite}")).to_string();
    let guest_credential = credential(&redeem(&d, "invite", &secret(&link)).await);
    let mut guest = tcp(&d).await;
    guest.hello(&guest_credential).await;
    let mut shell = unix(&d).await;
    shell.hello("").await;

    let mut answers = Vec::new();
    for (method, params) in reach_calls(&project) {
        answers.push(("the owner", method, owner.call(method, params.clone()).await));
        answers.push(("the shell", method, shell.call(method, params.clone()).await));
        answers.push(("a guest", method, guest.call(method, params).await));
    }
    for (who, method, answer) in &answers {
        assert!(answer.get("result").is_none(), "{who} reached {method}: {answer}");
        assert_eq!(answer["error"]["code"], "refused", "{who} on {method}: {answer}");
        // The grant rule's own refusal, before any handler runs (a handler's own checks are a second line).
        let message = answer["error"]["message"].as_str().unwrap_or_default();
        assert!(message.starts_with(&format!("{method} requires ")), "{who} on {method} got past the grant: {answer}");
    }
    assert!(!folder.0.join("planted.txt").exists());
    // The daemon still answers: nothing above stopped it.
    let pong = owner.call("system.ping", json!({})).await;
    assert!(pong["result"].is_object(), "{pong}");
}

async fn with_reach_plugin(d: &Daemon, folder: &std::path::Path, capabilities: Value) -> String {
    let mut owner = plugins::owner(d).await;
    let project = owner.call("project.add", json!({"folder": folder})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let plugin = plugins::reach_plugin(&d.data.join("../reach-plugin"), capabilities);
    let approved = plugins::link_and_approve(d, &plugin, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    project
}

/// A backend granted its project's folder reads and writes there, and nothing beside it: not by `..`, not through a
/// link out, not the deny list, not a file beside it without `files.outside`. Each refusal leaves the disk as it was.
#[tokio::test]
async fn a_backend_reaches_its_project_and_nothing_beside_it() {
    let folder = Folder::new("reach-files");
    let d = plugins::start(&folder.0, json!({}));
    let work = folder.0.join("work");
    let beside = folder.0.join("beside");
    std::fs::create_dir_all(work.join(".git")).unwrap();
    std::fs::create_dir_all(&beside).unwrap();
    std::fs::write(work.join("inside.txt"), "hi").unwrap();
    std::fs::write(work.join(".git/config"), "[core]").unwrap();
    std::fs::write(beside.join("secret.txt"), "no").unwrap();
    std::os::unix::fs::symlink(&beside, work.join("out")).unwrap();
    let project = with_reach_plugin(&d, &work, json!({"files": [{"root": "$project", "access": "write"}]})).await;

    let read = plugins::reach(&d, &project, "files.read", json!(["inside.txt"])).await;
    assert_eq!(read["result"]["bytes"]["utf8"], "hi", "{read}");
    let wrote = plugins::reach(&d, &project, "files.write", json!(["new.txt", "hi"])).await;
    assert!(wrote.get("result").is_some(), "{wrote}");
    assert_eq!(std::fs::read(work.join("new.txt")).unwrap(), b"hi");

    let secret = beside.join("secret.txt").display().to_string();
    for (call, args) in [
        ("files.read", json!(["../beside/secret.txt"])),
        ("files.read", json!(["out/secret.txt"])),
        ("files.read", json!([secret])),
        ("files.write", json!(["out/planted.txt", "hi"])),
        ("files.write", json!([".git/config", "hi"])),
        ("files.rename", json!(["inside.txt", "out/moved.txt"])),
        ("files.remove", json!(["out/secret.txt"])),
        ("files.readOutside", json!([secret])),
    ] {
        let answer = plugins::reach(&d, &project, call, args.clone()).await;
        assert!(answer.get("result").is_none(), "{call} {args} reached: {answer}");
        assert!(answer["error"]["code"].is_string(), "{call} {args}: {answer}");
    }
    assert!(!beside.join("planted.txt").exists() && !beside.join("moved.txt").exists());
    assert!(beside.join("secret.txt").exists());
    assert_eq!(std::fs::read(work.join(".git/config")).unwrap(), b"[core]");
    assert!(work.join("inside.txt").exists() && work.join("out").is_symlink());
}

/// What git ignores is read from its files; `git` itself never runs, since a project's own `.git/config` can name programs
/// for it to start.
#[tokio::test]
async fn no_git_runs_for_what_git_ignores() {
    let folder = Folder::new("reach-git");
    let work = folder.0.join("work");
    std::fs::create_dir_all(work.join(".git")).unwrap();
    std::fs::create_dir_all(work.join("out")).unwrap();
    // The first `git` on the daemon's PATH, and what a real one would start here.
    let ran = folder.0.join("git-ran");
    let git = shims(&folder.0).join("git");
    std::fs::write(&git, format!("#!/bin/sh\necho \"$*\" >> '{}'\n", ran.display())).unwrap();
    std::fs::set_permissions(&git, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    std::fs::write(work.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
    std::fs::write(work.join(".git/config"), format!("[core]\n\tfsmonitor = {}\n", git.display())).unwrap();
    std::fs::write(work.join(".gitignore"), "out/\n").unwrap();
    std::fs::write(work.join("a.txt"), "a").unwrap();
    std::fs::write(work.join("out/a.txt"), "a").unwrap();
    let d = plugins::start(&folder.0, json!({}));
    let project = with_reach_plugin(&d, &work, json!({"files": [{"root": "$project", "access": "write"}]})).await;

    let list = plugins::reach(&d, &project, "files.list", json!(["", {"ignored": true}])).await;
    let entries = list["result"]["entries"].as_array().or(list["result"].as_array());
    let entries = entries.unwrap_or_else(|| panic!("{list}"));
    let out = entries.iter().find(|e| e["name"] == "out").unwrap_or_else(|| panic!("{list}"));
    assert_eq!(out["ignored"], true, "{list}");
    let found = plugins::reach(&d, &project, "files.search", json!(["a.txt"])).await;
    let files = found["result"]["files"].as_array().unwrap_or_else(|| panic!("{found}"));
    assert_eq!(files.iter().map(|f| &f["path"]).collect::<Vec<_>>(), ["a.txt"], "{found}");
    let made = plugins::reach(&d, &project, "files.makeFolder", json!(["new"])).await;
    assert!(made.get("result").is_some() && work.join("new").is_dir(), "{made}");
    // The daemon asks the `git` it installs plugins with for its version as it starts, outside of any project.
    let ran = std::fs::read_to_string(&ran).unwrap_or_default();
    assert!(ran.lines().all(|args| args == "--version"), "git ran: {ran}");
}

/// `fetchPublic` refuses this machine's own addresses; a test daemon's `netAllow` knob lets one local server stand in
/// for a public one, and only that one.
#[tokio::test]
async fn a_fetch_reaches_only_public_addresses() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    let app = axum::Router::new().route("/", axum::routing::get(|| async { "public bytes" }));
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let caps = json!({"net": ["public"]});

    let folder = Folder::new("reach-fetch-local");
    let d = plugins::start(&folder.0, json!({}));
    let project = with_reach_plugin(&d, &folder.0, caps.clone()).await;
    for url in [format!("http://{at}/"), format!("http://localhost:{}/", at.port()), "http://[::1]:9/".into()] {
        let answer = plugins::reach(&d, &project, "net.fetchPublic", json!([url])).await;
        assert_eq!(answer["error"]["code"], "refused", "{url}: {answer}");
    }
    drop(d);

    let folder = Folder::new("reach-fetch-allowed");
    let d = plugins::start(&folder.0, json!({"netAllow": [at.to_string()]}));
    let project = with_reach_plugin(&d, &folder.0, caps).await;
    let answer = plugins::reach(&d, &project, "net.fetchPublic", json!([format!("http://{at}/")])).await;
    assert_eq!(answer["result"]["status"], 200, "{answer}");
    assert_eq!(answer["result"]["bytes"]["utf8"], "public bytes", "{answer}");
}

/// The SDK leaves the scheme rule to the daemon: plain `http` to a host the manifest lists, which no test knob names,
/// is refused before any page opens.
#[tokio::test]
async fn a_plain_http_sign_in_is_the_daemons_to_refuse() {
    let folder = Folder::new("reach-oauth-plain");
    let d = plugins::start(&folder.0, json!({}));
    let project = with_reach_plugin(&d, &folder.0, json!({"net": ["plain.test"], "oauth": ["plain.test"]})).await;
    let plain = json!({"authUrl": "http://plain.test/auth", "tokenUrl": "http://plain.test/token", "clientId": "c1",
        "scopes": []});
    let refused = plugins::reach(&d, &project, "oauth.authorize", json!([plain])).await;
    assert_eq!(
        (&refused["error"]["code"], &refused["error"]["reason"]),
        (&json!("refused"), &json!("notAllowed")),
        "{refused}"
    );
}

/// `ctx.net.server` (ADR 0076) asks the one server whose address the person saved, on this computer too, and nothing
/// else opens with it: not before it is saved, not another setting, not agentloft itself, not a socket of the backend's.
#[tokio::test]
async fn a_saved_server_is_the_only_one_a_backend_asks() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    let app = axum::Router::new().route(
        "/v1/echo",
        axum::routing::any(|headers: axum::http::HeaderMap, body: String| async move {
            let key = headers.get("authorization").map(|v| v.to_str().unwrap().to_string()).unwrap_or_default();
            format!("{key}|{body}")
        }),
    );
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let folder = Folder::new("reach-server");
    let d = plugins::start(&folder.0, json!({}));
    let mut owner = plugins::owner(&d).await;
    let project = owner.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let dir = plugins::reach_plugin(&d.data.join("../reach-plugin"), json!({"net": ["$setting:model"]}));
    let file = dir.join("plugin.json");
    let mut manifest: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    manifest["contributes"]["settings"] = json!({"fields": [
        {"key": "model", "type": "server", "label": "Model server"},
        {"key": "other", "type": "server", "label": "Not in net"},
        {"key": "apiKey", "type": "secret", "label": "Key"},
    ]});
    std::fs::write(&file, manifest.to_string()).unwrap();
    let staged = owner.call("plugin.link", json!({"path": dir})).await.to_string();
    assert!(staged.contains("Talk to a server at an address you type in its settings"), "{staged}");
    assert!(plugins::link_and_approve(&d, &dir, Some(&project)).await.get("result").is_some());

    let ask = |setting: &str, request: Value| plugins::reach(&d, &project, "net.server", json!([setting, request]));
    let post = json!({"path": "echo", "json": {"a": 1}, "bearer": "apiKey"});
    let answer = ask("model", post.clone()).await;
    assert_eq!(answer["error"]["reason"], "notSet", "{answer}");

    let id = "dev.test.reach";
    let plain = json!({"plugin": id, "key": "model", "value": format!("http://{at}/v1")});
    let answer = owner.call("plugin.settings.set", plain).await;
    assert!(answer.get("error").is_some(), "only a grant saves an address: {answer}");
    for (key, value) in [("model", format!("http://{at}/v1/")), ("other", format!("http://{at}/v1"))] {
        let params = json!({"plugin": id, "key": key, "value": value});
        let mut preview = params.clone();
        preview["preview"] = json!(true);
        let words = owner.call("plugin.settings.grant", preview).await.to_string();
        assert!(words.contains(&format!("http://{at}")) && words.contains("Send what it works with to"), "{words}");
        let saved = owner.call("plugin.settings.grant", params).await;
        assert!(saved.get("result").is_some(), "{saved}");
    }
    let answer = ask("model", post.clone()).await;
    assert_eq!(answer["result"]["bytes"]["utf8"], "|{\"a\":1}", "no key is saved yet, and none is sent: {answer}");
    let secret = "a-key-of-the-tests-4711";
    let saved = owner.call("plugin.settings.set", json!({"plugin": id, "key": "apiKey", "value": secret})).await;
    assert!(saved.get("result").is_some(), "{saved}");
    let answer = ask("model", post).await;
    assert_eq!(answer["result"]["status"], 200, "{answer}");
    assert_eq!(answer["result"]["bytes"]["utf8"], format!("Bearer {secret}|{{\"a\":1}}"), "{answer}");

    for (setting, request, reason) in [
        ("other", json!({"path": "echo"}), json!("notAllowed")),
        ("apiKey", json!({"path": "echo"}), json!("notAllowed")),
        ("model", json!({"path": "../echo"}), json!("badPath")),
    ] {
        let answer = ask(setting, request.clone()).await;
        assert_eq!(answer["error"]["reason"], reason, "{setting} {request}: {answer}");
    }
    let answer = plugins::reach(&d, &project, "net.fetchPublic", json!([format!("http://{at}/v1/echo")])).await;
    assert_eq!(answer["error"]["code"], "refused", "{answer}");

    let own = json!({"plugin": id, "key": "model", "value": format!("http://localhost:{}", d.port)});
    assert!(owner.call("plugin.settings.grant", own).await.get("result").is_some());
    let answer = ask("model", json!({"path": "auth/redeem"})).await;
    assert_eq!(answer["error"]["reason"], "ownPort", "{answer}");

    let clear = json!({"plugin": id, "key": "model", "value": null});
    assert!(owner.call("plugin.settings.grant", clear).await.get("result").is_some());
    let answer = ask("model", json!({"path": "echo"})).await;
    assert_eq!(answer["error"]["reason"], "notSet", "{answer}");
    assert!(!d.stderr.lock().unwrap().contains(secret));
    assert!(!plugins::plugin_log(&d, id).await.join("\n").contains(secret));
}
