//! Files a plugin keeps itself (ADR 0070), against a real daemon and a real backend: only a window of the person's gets one,
//! a save goes over the version it was typed on and no other, and a backend that answers badly spoils nothing.

use serde_json::{Value, json};

mod common;
mod plugins;
use common::*;

const MAIN: &str = r#"import { AgentloftError, definePlugin } from 'agentloft:plugin'
const no = (reason: string) => new AgentloftError('refused', 'WORDS-OF-THE-PLUGIN', { reason })
let text = new TextEncoder().encode('one\r\ntwo\r\n')
let rev = 1
const is = (key: string) => ({
  name: key === 'odd' ? '../../a\n.txt' : 'k.txt', within: key === 'odd' ? 'x/y' : undefined, write: key !== 'fixed',
  size: key === 'big' ? 17 * 1024 * 1024 : key === 'long' ? 600000 : text.length, revision: 'r' + rev,
})
export default definePlugin({
  activate(ctx) {
    ctx.files.provideOwn({
      stat: (key) => {
        if (key === 'gone') throw no('notFound')
        return is(key)
      },
      read: (key, { at, length, revision }) => {
        if (key === 'short') return new Uint8Array(1)
        if (revision !== 'r' + rev) throw no('stale')
        return key === 'long' ? new Uint8Array(length).fill(97) : text.slice(at, at + length)
      },
      write: (key, bytes, { revision }) => {
        if (revision !== 'r' + rev) throw no('stale')
        text = new Uint8Array(bytes)
        rev++
        return is(key)
      },
    })
  },
})
"#;

type Window = Ws<tokio::net::TcpStream>;

async fn started(tag: &str) -> (Folder, Daemon, Window, String) {
    let folder = Folder::new(tag);
    let project = folder.0.join("project");
    std::fs::create_dir(&project).unwrap();
    let d = plugins::start(&folder.0, json!({}));
    let mut owner = plugins::owner(&d).await;
    let added = owner.call("project.add", json!({"folder": project})).await;
    let id = added["result"]["id"].as_str().unwrap_or_else(|| panic!("{added}")).to_string();
    let dir = folder.0.join("keeps");
    std::fs::create_dir_all(&dir).unwrap();
    let manifest = json!({
        "api": 2, "id": "dev.test.keeps", "name": "Keeps", "version": "1.0.0", "sdk": "^1.0", "scope": "app",
        "main": "main.ts",
    });
    std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
    std::fs::write(dir.join("main.ts"), MAIN).unwrap();
    let approved = plugins::link_and_approve(&d, &dir, Some(&id)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let editor = plugins::editor_plugin(&folder.0.join("editor"));
    plugins::link_and_approve(&d, &editor, Some(&id)).await;
    (folder, d, owner, id)
}

fn at(project: &str, key: &str) -> Value {
    json!({"project": project, "path": format!("plugin://dev.test.keeps/{key}")})
}

async fn open(owner: &mut Window, project: &str, key: &str) -> Value {
    let opened = owner.call("files.open", at(project, key)).await;
    assert!(opened.get("result").is_some(), "{opened}");
    opened["result"]["file"].clone()
}

fn pane(file: &Value, with: Value) -> Value {
    let mut all = json!({"file": file["id"], "generation": file["generation"]});
    all.as_object_mut().unwrap().extend(with.as_object().unwrap().clone());
    all
}

async fn get(d: &Daemon, read: &Value) -> Option<String> {
    let url = format!("http://localhost:{}/d/{}", d.port, read["result"]["bytes"]["token"].as_str().unwrap());
    let got = reqwest::Client::builder().no_proxy().build().unwrap().get(url).send().await.unwrap();
    if got.status() == 200 { Some(got.text().await.unwrap()) } else { None }
}

async fn put(d: &Daemon, begun: &Value, text: &str) -> (u16, Value) {
    let token = begun["result"]["token"].as_str().unwrap_or_else(|| panic!("{begun}"));
    let url = format!("http://localhost:{}/u/{token}", d.port);
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let got = http.put(url).header("origin", d.origin()).body(text.to_string()).send().await.unwrap();
    (got.status().as_u16(), serde_json::from_slice(&got.bytes().await.unwrap()).unwrap_or(Value::Null))
}

#[tokio::test]
async fn a_plugin_s_own_file_is_for_a_window_alone() {
    let (_folder, d, mut owner, project) = started("own-window").await;
    let file = open(&mut owner, &project, "k").await;
    assert_eq!(file["path"], "plugin://dev.test.keeps/k/k.txt");
    // A program an agent started outside its terminal is the local shell: an owner for the project's own files.
    let mut shell = unix(&d).await;
    shell.hello("").await;
    let read = pane(&file, json!({"form": "text"}));
    let save = pane(&file, json!({"revision": "r1"}));
    for (method, params) in [
        ("files.open", at(&project, "k")),
        ("files.read", read.clone()),
        ("files.save", save),
        ("files.download", at(&project, "k")),
        ("files.openers", pane(&file, json!({}))),
        ("files.openWith", pane(&file, json!({"opener": file["opener"], "place": "tab", "always": false}))),
    ] {
        let no = shell.call(method, params).await;
        assert_eq!(no["error"]["code"], "refused", "{method}: {no}");
        assert!(!no.to_string().contains("token"), "{method}: {no}");
    }
    let read = owner.call("files.read", read).await;
    assert_eq!(get(&d, &read).await.as_deref(), Some("one\r\ntwo\r\n"));
    assert_eq!(get(&d, &read).await, None, "once");
}

#[tokio::test]
async fn another_plugin_has_nothing_done_with_it() {
    let (folder, d, _owner, project) = started("own-other").await;
    let rights =
        json!({"protocol": ["files.open", "transfers.offer"], "files": [{"root": "$project", "access": "write"}]});
    let reach = plugins::reach_plugin(&folder.0.join("reach"), rights);
    let approved = plugins::link_and_approve(&d, &reach, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let path = "plugin://dev.test.keeps/k";
    for call in ["files.open", "files.openWith", "files.reveal", "transfers.offer", "files.read", "files.stat"] {
        let args = json!([path, {"client": 1}]);
        let no = plugins::reach(&d, &project, call, args).await;
        assert!(no.get("error").is_some() || no["result"].is_null(), "{call}: {no}");
        if ["files.open", "files.openWith", "files.reveal", "transfers.offer"].contains(&call) {
            assert_eq!(no["error"]["reason"], "outside", "{call}: {no}");
        }
    }
}

#[tokio::test]
async fn nothing_that_goes_by_a_path_finds_it() {
    let (folder, d, mut owner, project) = started("own-path").await;
    // A folder that is called like it is another thing.
    let like = folder.0.join("project/plugin:/dev.test.keeps/k");
    std::fs::create_dir_all(&like).unwrap();
    std::fs::write(like.join("k.txt"), "OF-THE-DISK").unwrap();
    let file = open(&mut owner, &project, "k").await;
    let read = owner.call("files.read", pane(&file, json!({"form": "text"}))).await;
    assert_eq!(get(&d, &read).await.as_deref(), Some("one\r\ntwo\r\n"));
    let argv = json!({"kind": "command", "argv": ["cat", "{file}"]});
    for opener in [argv, json!({"kind": "system"})] {
        let with = pane(&file, json!({"opener": opener, "place": "tab", "always": false}));
        let no = owner.call("files.openWith", with).await;
        assert_eq!(no["error"]["code"], "badParams", "{no}");
    }
    let other = json!({"project": project, "path": file["path"], "by": "dev.other"});
    assert_eq!(owner.call("files.open", other).await["error"]["code"], "refused");
}

#[tokio::test]
async fn a_save_goes_over_the_version_it_was_typed_on() {
    let (_folder, d, mut owner, project) = started("own-save").await;
    let file = open(&mut owner, &project, "k").await;
    let begin = |rev: &str| pane(&file, json!({"revision": rev}));
    let (first, late) = (owner.call("files.save", begin("r1")).await, owner.call("files.save", begin("r1")).await);
    let (status, saved) = put(&d, &first, "one!\ntwo\n").await;
    assert_eq!((status, &saved["revision"], &saved["size"]), (200, &json!("r2"), &json!(11)), "{saved}");
    let (status, no) = put(&d, &late, "mine\n").await;
    assert_ne!(status, 200);
    assert_eq!(no["error"]["reason"], "stale", "{no}");
    assert_eq!(owner.call("files.save", begin("r1")).await["error"]["reason"], "stale");
    // Without a version there is nothing to go over: only the plugin makes a file.
    assert_eq!(owner.call("files.save", pane(&file, json!({}))).await["error"]["reason"], "stale");
    let read = owner.call("files.read", pane(&file, json!({"form": "text"}))).await;
    assert_eq!(get(&d, &read).await.as_deref(), Some("one!\r\ntwo\r\n"), "with the line ends it had");
    let fixed = open(&mut owner, &project, "fixed").await;
    let begun = owner.call("files.save", pane(&fixed, json!({"revision": "r2"}))).await;
    assert_ne!(put(&d, &begun, "x").await.0, 200);
    let long = open(&mut owner, &project, "long").await;
    let read = owner.call("files.read", pane(&long, json!({"form": "text"}))).await;
    assert_eq!(read["result"]["readOnly"], "tooBig", "{read}");
    assert_eq!(get(&d, &read).await.map(|t| t.len()), Some(600_000), "read in parts");
}

#[tokio::test]
async fn a_backend_that_answers_badly_opens_nothing_and_is_not_quoted() {
    let (_folder, d, mut owner, project) = started("own-bad").await;
    for (key, reason) in [("gone", json!("notFound")), ("big", json!("tooBig"))] {
        let no = owner.call("files.open", at(&project, key)).await;
        assert_eq!(no["error"]["reason"], reason, "{no}");
        assert!(!no.to_string().contains("WORDS-OF"), "{no}");
    }
    let short = open(&mut owner, &project, "short").await;
    let no = owner.call("files.read", pane(&short, json!({"form": "text"}))).await;
    assert_eq!(no["error"]["code"], "failed", "{no}");
    let odd = open(&mut owner, &project, "odd").await;
    let path = odd["path"].as_str().unwrap();
    assert_eq!((path.matches('/').count(), path.contains('\n')), (5, false), "{path}");
    for path in ["plugin://dev.nobody/k", "plugin://dev.test.keeps/a b", "plugin://dev.test.keeps"] {
        let no = owner.call("files.open", json!({"project": project, "path": path})).await;
        assert!(no.get("error").is_some(), "{path}: {no}");
    }
    assert!(!d.stderr.lock().unwrap().contains("WORDS-OF"));
}
