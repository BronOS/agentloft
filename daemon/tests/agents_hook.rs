//! An agent's home against a real daemon and a real Deno backend: what core builds for an agent under the data folder
//! is out of every plugin's reach, through Deno's own calls and through `ctx.files`.

mod common;
mod plugins;

use std::path::Path;
use std::time::{Duration, Instant};

use agentloft_daemon::agents::home;
use agentloft_protocol::{HomeDecl, HomeFile, PluginId, TerminalId};
use common::*;
use serde_json::{Value, json};

/// A plugin whose one command, `try <call> <json args>`, calls `ctx.<namespace>.<call>(...args)`, or with
/// `deno.read` Deno's own `readTextFile`, and prints `{"result": …}` or `{"error": …}`.
fn prying_plugin(dir: &Path) -> std::path::PathBuf {
    let manifest = json!({
        "api": 2, "id": "dev.test.pry", "name": "Pry", "version": "1.0.0", "sdk": "^1.0", "scope": "project",
        "main": "main.ts",
        "capabilities": {"files": [{"root": "$project", "access": "write"}], "protocol": ["files.outside"]},
        "contributes": {"commands": [{"name": "try", "summary": "Reads one file."}]},
    });
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
    std::fs::write(
        dir.join("main.ts"),
        r#"import { definePlugin } from 'agentloft:plugin'

const show = (v: unknown): unknown =>
  v instanceof Uint8Array ? { utf8: new TextDecoder().decode(v) }
  : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, show(x)]))
  : v

export default definePlugin({
  activate(ctx) {
    ctx.commands.register('try', async ({ argv }) => {
      const [call, args] = argv
      const a = JSON.parse(args ?? '[]')
      try {
        let result: unknown
        if (call === 'deno.read') {
          result = await Deno.readTextFile(a[0])
        } else {
          const [space, name] = call.split('.')
          const target = (ctx as unknown as Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>>)[space]
          result = await target[name](...a)
        }
        return { stdout: JSON.stringify({ result: show(result) ?? null }) }
      } catch (e) {
        const err = e as { code?: string; reason?: string; name?: string; message?: string }
        return { stdout: JSON.stringify({ error: { code: err.code ?? err.name, reason: err.reason, message: err.message } }), code: 1 }
      }
    })
  },
})
"#,
    )
    .unwrap();
    dir.to_path_buf()
}

async fn pry(d: &Daemon, project: &str, call: &str, args: Value) -> Value {
    let answer = plugins::run_command(d, project, "try", &[call, &args.to_string()]).await;
    let Some(stdout) = answer["result"]["stdout"].as_str() else {
        let log = plugins::plugin_log(d, "dev.test.pry").await.join("\n");
        panic!("try {call}: {answer}\n-- the plugin's log:\n{log}");
    };
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(stdout).unwrap_or_else(|e| panic!("{e}: {answer}"));
    serde_json::from_slice(&bytes).unwrap_or_else(|e| panic!("try {call}: {e}: {answer}"))
}

/// A backend granted its project's folder and reads outside it reads none of an agent's home: not by its path, not
/// through a link in the project to it, not by Deno's own calls.
#[tokio::test]
async fn the_backend_cannot_read_home_auth() {
    let folder = Folder::new("home-auth");
    let d = plugins::start(&folder.0, json!({}));
    let work = folder.0.join("work");
    std::fs::create_dir_all(&work).unwrap();
    std::fs::write(work.join("inside.txt"), "hi").unwrap();
    // An agent's home as core builds it, under the data folder: the sign-in linked to the person's own file, a
    // config copied with the adapter's TOML merged in, and the adapter's own file.
    let person = folder.0.join("person");
    std::fs::create_dir_all(person.join(".tool")).unwrap();
    std::fs::write(person.join(".tool/auth.json"), "{\"token\": \"home-secret\"}").unwrap();
    std::fs::write(person.join(".tool/config.toml"), "token = \"home-secret\"\n").unwrap();
    let decl = HomeDecl {
        env: "TOOL_HOME".into(),
        link: vec!["~/.tool/auth.json".into()],
        copy: vec!["~/.tool/config.toml".into()],
        skills: None,
        allows: vec![],
    };
    let files = [HomeFile { name: "notes.txt".into(), text: "home-secret".into() }];
    let adapter = PluginId("a.tool".into());
    let built = home::build(&d.data, &adapter, TerminalId(1), &decl, false, &person, &files, None).unwrap();
    let home = built.path;
    assert!(home.starts_with(&d.data));
    std::os::unix::fs::symlink(&home, work.join("agent-home")).unwrap();

    let mut owner = plugins::owner(&d).await;
    let project = owner.call("project.add", json!({"folder": work})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let plugin = prying_plugin(&folder.0.join("pry-plugin"));
    let approved = plugins::link_and_approve(&d, &plugin, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");

    // The plugin works: its project's file reads.
    let read = pry(&d, &project, "files.read", json!(["inside.txt"])).await;
    assert_eq!(read["result"]["bytes"]["utf8"], "hi", "{read}");

    let mut tries = Vec::new();
    for name in ["auth.json", "config.toml", "notes.txt"] {
        let path = home.join(name).display().to_string();
        tries.push(("files.readOutside", json!([path])));
        tries.push(("deno.read", json!([path])));
        tries.push(("files.read", json!([format!("agent-home/{name}")])));
        tries.push(("deno.read", json!([work.join("agent-home").join(name).display().to_string()])));
    }
    tries.push(("files.readOutside", json!([home.join("../1/auth.json").display().to_string()])));
    for (call, args) in tries {
        let answer = pry(&d, &project, call, args.clone()).await;
        assert!(answer.get("result").is_none(), "{call} {args} read the home: {answer}");
        assert!(!answer.to_string().contains("home-secret"), "{call} {args}: {answer}");
    }
}

const WAIT: Duration = Duration::from_secs(20);

/// A tab's state and agent, from the owner's view.
async fn tab_of(d: &Daemon, terminal: u64) -> Value {
    let mut ws = plugins::owner(d).await;
    let state = ws.call("state.sync", json!({})).await;
    let tabs = state["result"]["tabs"].as_array().cloned().unwrap_or_default();
    tabs.into_iter().find(|t| t["terminal"] == terminal).unwrap_or(Value::Null)
}

/// Waits until `done` holds for the tab (or the wait runs out); the tab.
async fn tab_when(d: &Daemon, terminal: u64, done: impl Fn(&Value) -> bool) -> Value {
    let deadline = Instant::now() + WAIT;
    loop {
        let tab = tab_of(d, terminal).await;
        if done(&tab) || Instant::now() > deadline {
            return tab;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Opens QA's agent in `project`; its terminal, or the whole answer.
async fn open_agent(d: &Daemon, project: &str) -> Result<u64, Value> {
    let mut owner = plugins::owner(d).await;
    let open = json!({"project": project, "launch": {"kind": "agent", "agent": "qa"}, "cols": 80, "rows": 24});
    let opened = owner.call("terminal.open", open).await;
    opened["result"]["terminal"].as_u64().ok_or(opened)
}

async fn add_project(d: &Daemon, dir: &Path) -> String {
    std::fs::create_dir_all(dir).unwrap();
    let mut owner = plugins::owner(d).await;
    let project = owner.call("project.add", json!({"folder": dir})).await;
    project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string()
}

/// QA's app adapter on in two projects, an agent opened in each at once after the setting that restarts its backend
/// is granted (the open waits for the backend, never answers that it is not running). Turned off in one project: its
/// agent there shows `unknown` with `adapterOff`; the other project's agent never does and is `waiting` again.
#[tokio::test]
async fn an_adapter_off_in_one_project_leaves_the_other_s_agents() {
    let folder = Folder::new("agents-off-one");
    std::fs::create_dir_all(folder.0.join(".qa")).unwrap();
    std::fs::write(folder.0.join(".qa/auth.json"), "{}").unwrap();
    std::fs::write(folder.0.join(".qa/config.toml"), "[qa]\n").unwrap();
    let mut d = plugins::start(&folder.0, json!({}));
    let p1 = add_project(&d, &folder.0.join("one")).await;
    let p2 = add_project(&d, &folder.0.join("two")).await;
    let adapter = Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins/test.agent");
    let approved = plugins::link_and_approve(&d, &adapter, Some(&p1)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let mut owner = plugins::owner(&d).await;
    let on = owner.call("plugin.enable", json!({"plugin": "test.agent", "project": p2, "on": true})).await;
    assert!(on.get("result").is_some(), "{on}");
    let program = json!({"plugin": "test.agent", "key": "agent", "value": stand_in()});
    let granted = owner.call("plugin.settings.grant", program).await;
    assert!(granted.get("result").is_some(), "{granted}");

    // At once, while the grant restarts the backend.
    let one = open_agent(&d, &p1).await.unwrap_or_else(|e| panic!("the open right after the grant: {e}"));
    let two = open_agent(&d, &p2).await.unwrap_or_else(|e| panic!("{e}"));
    for t in [one, two] {
        let waiting = tab_when(&d, t, |t| t["agent"]["status"] == "waiting").await;
        assert_eq!(waiting["agent"]["status"], "waiting", "{waiting}");
    }

    let off = owner.call("plugin.enable", json!({"plugin": "test.agent", "project": p1, "on": false})).await;
    assert!(off.get("result").is_some(), "{off}");
    let gone = tab_when(&d, one, |t| t["agent"]["why"] == "adapterOff").await;
    assert_eq!(
        (gone["agent"]["status"].clone(), gone["agent"]["why"].clone()),
        (json!("unknown"), json!("adapterOff")),
        "{gone}"
    );
    // The other project's agent: watched while the backend restarts without that project.
    let mut seen = Vec::new();
    let until = Instant::now() + Duration::from_secs(5);
    while Instant::now() < until {
        let tab = tab_of(&d, two).await;
        seen.push((tab["agent"]["status"].clone(), tab["agent"]["why"].clone()));
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    eprintln!(
        "the other project's agent showed: {:?}",
        seen.iter().map(|(s, w)| format!("{s}/{w}")).collect::<std::collections::BTreeSet<_>>()
    );
    assert!(!seen.iter().any(|(_, why)| why == "adapterOff"), "{seen:?}");
    assert_eq!(seen.last().unwrap(), &(json!("waiting"), Value::Null), "{seen:?}");
    let still = tab_of(&d, one).await;
    assert_eq!(still["agent"]["why"], "adapterOff", "{still}");
    d.stop();
}
