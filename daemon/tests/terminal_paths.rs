//! Which words of a terminal's text are files (`terminal.paths`, design 020), against a real daemon with a real shell:
//! where they are looked for, for whom, and how often.

use std::time::{Duration, Instant};

use serde_json::{Value, json};

mod common;
use common::*;

#[tokio::test]
async fn a_terminal_s_words_are_looked_for_where_its_shell_is() {
    let folder = Folder::new("term-paths");
    let base = folder.0.canonicalize().unwrap();
    for path in ["project/a.rs", "project/sub/b.rs", "project/sub/a b.txt", "out/x.md", ".hidden/key"] {
        std::fs::create_dir_all(base.join(path).parent().unwrap()).unwrap();
        std::fs::write(base.join(path), "x").unwrap();
    }
    let d = Daemon::start(&folder.0);
    let mut owner = tcp(&d).await;
    owner.hello(&d.token).await;
    let added = owner.call("project.add", json!({"folder": base.join("project")})).await;
    let project = added["result"]["id"].as_str().unwrap_or_else(|| panic!("{added}")).to_string();
    let launch = json!({"kind": "command", "argv": ["/bin/sh", "-i"]});
    let open = json!({"project": project, "launch": launch, "cols": 80, "rows": 24});
    let terminal = owner.call("terminal.open", open).await["result"]["terminal"].clone();
    let attached = owner.call("terminal.attach", json!({"terminal": terminal, "cols": 80, "rows": 24})).await;
    assert!(attached.get("result").is_some(), "{attached}");

    let ask = |paths: Value| json!({"terminal": terminal, "paths": paths});
    let out = base.join("out/x.md").display().to_string();
    let words = json!(["a.rs", "b.rs", "a b.txt", "sub", "no.rs", out, base.join(".hidden/key")]);
    let got = owner.call("terminal.paths", ask(words.clone())).await;
    assert_eq!(got["result"]["files"], json!(["a.rs", null, null, null, null, out, null]), "{got}");

    // After `cd` its own folder comes first, then still the project.
    owner.call("terminal.input", json!({"terminal": terminal, "data": "cd sub\r"})).await;
    let deadline = Instant::now() + WAIT;
    loop {
        let got = owner.call("terminal.paths", ask(words.clone())).await;
        if got["result"]["files"] == json!(["a.rs", "sub/b.rs", "sub/a b.txt", null, null, out, null]) {
            break;
        }
        assert!(Instant::now() < deadline, "{got}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let state = owner.call("state.sync", json!({})).await["result"].clone();
    assert_eq!(state["files"], json!([]), "nothing opens, and nothing is asked");

    // A guest of every tab is told nothing, the same for what is there and what is not.
    let invite = json!({"project": project, "name": "All", "scope": "all", "tabs": [], "expires": "hour"});
    let invite = owner.call("access.invite", invite).await;
    let link = invite["result"]["link"].as_str().unwrap_or_else(|| panic!("{invite}")).to_string();
    let mut guest = tcp(&d).await;
    guest.hello(&credential(&redeem(&d, "invite", &secret(&link)).await)).await;
    let [there, not] = [
        guest.call("terminal.paths", ask(json!(["a.rs"]))).await["error"].clone(),
        guest.call("terminal.paths", ask(json!(["no.rs"]))).await["error"].clone(),
    ];
    assert_eq!((there["code"].as_str(), &there), (Some("refused"), &not));

    // 200 words a second, and no more than 64 at once.
    let mut other = tcp(&d).await;
    other.hello(&d.token).await;
    let some = |n: usize| ask(json!((0..n).map(|i| format!("f{i}.rs")).collect::<Vec<_>>()));
    assert_eq!(other.call("terminal.paths", some(65)).await["error"]["code"], "badParams");
    let began = Instant::now();
    let mut answered = 0;
    while began.elapsed() < Duration::from_secs(2) {
        let got = other.call("terminal.paths", some(50)).await;
        if got.get("result").is_some() {
            answered += 50;
        } else {
            assert_eq!(got["error"]["code"], "limited", "{got}");
            assert!(got["error"]["retryMs"].as_u64().is_some_and(|ms| ms > 0));
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    let most = 200.0 * (1.0 + began.elapsed().as_secs_f64()) + 50.0;
    assert!((300..=most as usize).contains(&answered), "{answered} in {:?}", began.elapsed());
}
