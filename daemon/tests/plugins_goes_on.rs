//! A command that goes on as one of the caller's own (ADR 0075), from outside: who gets the values, that they are only for variables
//! the caller named, and that they are nowhere else.

mod common;
mod plugins;

use std::time::{Duration, Instant};

use common::*;
use serde_json::{Value, json};

const VALUE: &str = "MADE-UP-GOES-ON-VALUE-7c";

#[tokio::test]
async fn an_agent_gets_the_values_it_asked_for_and_nobody_else_does() {
    let dir = Folder::new("goes-on");
    let d = plugins::start(&dir.0, json!({"readyMs": 10_000}));
    let mut owner = plugins::owner(&d).await;
    let project = owner.call("project.add", json!({"folder": dir.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let folder = dir.0.join("plugins/give");
    std::fs::create_dir_all(&folder).unwrap();
    let manifest = json!({"api": 2, "id": "dev.test.give", "name": "Give", "version": "1.0.0", "sdk": "^1.0", "scope": "project",
        "main": "main.ts", "contributes": {"commands": [{"name": "give", "summary": "s"}]}});
    std::fs::write(folder.join("plugin.json"), manifest.to_string()).unwrap();
    let main = r#"import { definePlugin } from 'agentloft:plugin'
export default definePlugin({
  activate(ctx) {
    const value = ['MADE', 'UP', 'GOES', 'ON', 'VALUE', '7c'].join('-')
    ctx.commands.register('give', ({ argv }) => ({ run: { env: { [argv[0]]: value }, hide: [value] } }))
  },
})
"#;
    std::fs::write(folder.join("main.ts"), main).unwrap();
    let approved = plugins::link_and_approve(&d, &folder, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");

    let file = dir.0.join("token");
    let script = format!("printf %s \"$AGENTLOFT_TOKEN\" > {}; exec sleep 300", file.display());
    let launch = json!({"kind": "command", "argv": ["sh", "-c", script]});
    let opened =
        owner.call("terminal.open", json!({"project": project, "launch": launch, "cols": 80, "rows": 24})).await;
    assert!(opened["result"]["terminal"].is_u64(), "{opened}");
    let deadline = Instant::now() + WAIT;
    let token = loop {
        let token = std::fs::read_to_string(&file).unwrap_or_default();
        if !token.is_empty() {
            break token;
        }
        assert!(Instant::now() < deadline, "the tab's program wrote its token");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let mut agent = unix(&d).await;
    agent.hello(&token).await;
    let params = |argv: Value| json!({"run": 1, "name": "give", "argv": argv, "cwd": dir.0});

    let good = json!(["T", "--env", "T=a card", "--", "gh"]);
    let got = agent.call("command.run", params(good.clone())).await;
    assert_eq!(got["result"]["run"], json!({"env": {"T": VALUE}, "hide": [VALUE]}), "{got}");

    for argv in [json!(["PATH", "T=a card", "--", "gh"]), json!(["T", "--", "T=x"]), json!(["T", "T=a card"])] {
        let no = agent.call("command.run", params(argv.clone())).await;
        assert_eq!(no["error"]["code"], "failed", "{argv}: {no}");
        assert!(!no.to_string().contains(VALUE), "{argv}: {no}");
    }
    // A window has no place where a command could go on: it would only be handed the values.
    let mut as_owner = params(good);
    as_owner["project"] = json!(project);
    let no = owner.call("command.run", as_owner).await;
    assert_eq!(no["error"]["code"], "refused", "{no}");
    assert!(!no.to_string().contains(VALUE), "{no}");

    assert!(!d.stderr.lock().unwrap().contains(VALUE));
    // In no file of the daemon's. (The plugin's code, which Deno keeps compiled, has it only in pieces.)
    let mut left = vec![dir.0.clone()];
    let mut read = 0;
    while let Some(folder) = left.pop() {
        for entry in std::fs::read_dir(folder).unwrap().flatten() {
            let kind = entry.file_type().unwrap();
            if kind.is_dir() {
                left.push(entry.path());
            } else if kind.is_file() {
                let bytes = std::fs::read(entry.path()).unwrap_or_default();
                read += 1;
                assert!(!bytes.windows(VALUE.len()).any(|w| w == VALUE.as_bytes()), "{}", entry.path().display());
            }
        }
    }
    assert!(read > 3, "{read} files read");
}
