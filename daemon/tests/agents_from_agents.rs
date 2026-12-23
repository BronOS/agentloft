//! The bundled `agentloft.agents` plugin on a real daemon, over the stand-in: an agent runs `aloft agent open` from its
//! own tab, and the agent it opened gets the prompt, sends back, and is waited for, all through core's send gate.

mod agents;
mod common;
mod plugins;

use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use agents::{WAIT, tab_when, with_adapter_knobs};

/// Types a line into an agent's tab: the stand-in reads `run <command>` as a tool call, run by `sh -c` in its terminal.
/// From a connection of its own, dropped after: an attached viewer nobody reads would be closed as slow during a wait.
async fn type_line(d: &common::Daemon, terminal: u64, line: &str) {
    let mut owner = plugins::owner(d).await;
    // Input needs an attached viewer.
    owner.call("terminal.attach", json!({"terminal": terminal, "cols": 100, "rows": 30})).await;
    let typed = owner.call("terminal.input", json!({"terminal": terminal, "data": format!("{line}\r")})).await;
    assert!(typed.get("result").is_some(), "{typed}");
}

/// What `file` holds once it holds a line (the command wrote its answer and exited): a `wait` call may take 25 s.
async fn written(d: &common::Daemon, file: &Path) -> String {
    let deadline = Instant::now() + WAIT * 2;
    loop {
        let text = std::fs::read_to_string(file).unwrap_or_default();
        if text.contains("EXIT ") {
            return text;
        }
        assert!(Instant::now() < deadline, "{} never written: {text:?}\n{}", file.display(), d.stderr.lock().unwrap());
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// `aloft agent …` run by the agent in `terminal`, its output and exit code written to `file`.
async fn agent_runs(d: &common::Daemon, terminal: u64, args: &str, file: &Path) -> String {
    let wait = tab_when(d, terminal, |t| t["agent"]["status"] == "waiting").await;
    assert_eq!(wait["agent"]["status"], "waiting", "{wait}");
    let f = file.display();
    type_line(d, terminal, &format!("run aloft agent {args} > '{f}' 2>&1; echo \"EXIT $?\" >> '{f}'")).await;
    written(d, file).await
}

#[tokio::test]
async fn an_agent_opens_another_sends_to_it_and_waits_for_its_reply() {
    let bundled = Path::new(env!("CARGO_MANIFEST_DIR")).join("../bundled").canonicalize().unwrap();
    let (folder, d, mut owner, project) = with_adapter_knobs("agents-cmd", json!({"bundledRoots": [bundled]})).await;
    let staged = owner.call("plugin.stage", json!({"source": {"kind": "bundled", "id": "agentloft.agents"}})).await;
    let stage = staged["result"]["stage"].clone();
    assert!(stage.is_string(), "{staged}\n{}", d.stderr.lock().unwrap());
    let words: Vec<String> = staged["result"]["permissions"]
        .as_array()
        .map(|p| {
            p.iter()
                .map(|l| l["text"].as_array().map(|t| t.iter().filter_map(Value::as_str).collect()).unwrap_or_default())
                .collect()
        })
        .unwrap_or_default();
    assert!(words.iter().any(|w| w.contains("Start agents")), "the approval says it starts agents: {staged}");
    assert!(words.iter().any(|w| w.contains("Type instructions into your agents")), "{staged}");
    let approved = owner.call("plugin.approve", json!({"stage": stage, "enableIn": project})).await;
    assert!(approved.get("result").is_some(), "{approved}");

    let open = json!({"project": project, "launch": {"kind": "agent", "agent": "qa"}, "cols": 100, "rows": 30});
    let first = owner.call("terminal.open", open).await["result"]["terminal"].as_u64().unwrap();

    // The first agent opens a second with a prompt: the new tab's number is printed, and the prompt is typed there.
    let out =
        agent_runs(&d, first, "open qa --name reviewer --prompt 'reply from the second'", &folder.0.join("open.txt"))
            .await;
    assert!(out.contains("EXIT 0"), "{out}");
    let second: u64 = out
        .split("tab #")
        .nth(1)
        .and_then(|s| s.split(|c: char| !c.is_ascii_digit()).next())
        .and_then(|n| n.parse().ok())
        .unwrap_or_else(|| panic!("no tab in {out:?}"));
    let tab = tab_when(&d, second, |t| t["agent"]["agent"] == "qa").await;
    assert_eq!(tab["agent"]["agent"], "qa", "{tab}");
    // Named by its opener, and marked as opened by the first agent's act: it took the first's origin.
    assert_eq!(tab["agent"]["name"], "reviewer", "{tab}");
    assert_eq!(tab["title"], "reviewer", "the tab is named by it: {tab}");
    assert_eq!(tab["agent"]["openedBy"], first, "{tab}");
    assert_eq!(tab["agent"]["isolated"], false, "{tab}");

    // It waits for the second's turn, and prints its reply.
    let out = agent_runs(&d, first, &format!("wait {second} --timeout 20"), &folder.0.join("wait1.txt")).await;
    assert!(out.contains("from the second") && out.contains("EXIT 0"), "{out}");
    let label = tab_when(&d, first, |t| t["agent"]["label"].is_string()).await["agent"]["label"].clone();
    let label = label.as_str().unwrap_or_default();
    assert!(out.contains(&format!("From the agent in tab \"{label}\":")), "the prompt says who sent it: {out}");

    // A send through the gate, then the reply to it.
    let out = agent_runs(&d, first, &format!("send {second} reply once more"), &folder.0.join("send.txt")).await;
    assert!(out.contains(&format!("delivered to tab #{second}")) && out.contains("EXIT 0"), "{out}");
    let out = agent_runs(&d, first, &format!("wait {second} --timeout 20"), &folder.0.join("wait2.txt")).await;
    assert!(out.contains("once more") && out.contains("EXIT 0"), "{out}");

    // The opened agent has an origin of its own (an isolated one is refused commands): it lists the tabs, itself marked.
    let out = agent_runs(&d, second, "list", &folder.0.join("list.txt")).await;
    assert!(out.contains(&format!("#{first}  qa")) && out.contains(&format!("#{second}  qa")), "{out}");
    assert!(out.contains("(you)") && out.contains("EXIT 0"), "{out}");
    let own = out.lines().find(|l| l.starts_with(&format!("#{second} "))).unwrap_or_default();
    assert!(own.contains("\"reviewer\""), "named as its tab shows it, not by its adapter's label: {out}");

    // Never its own tab; never an agent of another project, answered as a tab that is not there.
    let out = agent_runs(&d, second, &format!("send {second} hi"), &folder.0.join("self.txt")).await;
    assert!(out.contains("your own tab") && out.contains("EXIT 1"), "{out}");
    let other = folder.0.join("other");
    std::fs::create_dir(&other).unwrap();
    let added = owner.call("project.add", json!({"folder": other})).await;
    let elsewhere = added["result"]["id"].clone();
    assert!(elsewhere.is_string(), "{added}");
    let on = owner.call("plugin.enable", json!({"plugin": "test.agent", "project": elsewhere, "on": true})).await;
    assert!(on.get("result").is_some(), "{on}");
    let open = json!({"project": elsewhere, "launch": {"kind": "agent", "agent": "qa"}, "cols": 100, "rows": 30});
    let opened = owner.call("terminal.open", open).await;
    let far = opened["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("{opened}"));
    let tab = tab_when(&d, far, |t| t["agent"]["status"] == "waiting").await;
    assert_eq!(tab["agent"]["status"], "waiting", "an agent runs there: {tab}");
    let out = agent_runs(&d, first, &format!("send {far} hi"), &folder.0.join("far.txt")).await;
    assert!(out.contains(&format!("no agent in tab #{far} of this project")) && out.contains("EXIT 1"), "{out}");
    let out = agent_runs(&d, first, "send 9999 hi", &folder.0.join("missing.txt")).await;
    assert!(out.contains("no agent in tab #9999 of this project") && out.contains("EXIT 1"), "the same answer: {out}");

    // A turn longer than a command's 30 s: one wait call answers "still running" in time (exit 2), for the agent to run
    // it again, and the next call is not refused as a second wait.
    let _ = tab_when(&d, second, |t| t["agent"]["status"] == "waiting").await;
    type_line(&d, second, "sleep 60000").await;
    let busy = tab_when(&d, second, |t| t["agent"]["status"] == "busy").await;
    assert_eq!(busy["agent"]["status"], "busy", "{busy}");
    let begun = Instant::now();
    let out = agent_runs(&d, first, &format!("wait {second}"), &folder.0.join("long1.txt")).await;
    assert!(out.contains("still running") && out.contains("EXIT 2"), "{out}");
    assert!(begun.elapsed() < Duration::from_secs(30), "within a command's time: {:?}", begun.elapsed());
    let out = agent_runs(&d, first, &format!("wait {second} --timeout 1"), &folder.0.join("long2.txt")).await;
    assert!(!out.contains("one wait at a time"), "the slot was freed: {out}");
}

/// `aloft agent open --room` leaves the place to the person: by default the new agent joins its opener's tab as a
/// group named after the room.
#[tokio::test]
async fn an_agent_opened_into_a_room_goes_where_the_person_chose() {
    let bundled = Path::new(env!("CARGO_MANIFEST_DIR")).join("../bundled").canonicalize().unwrap();
    let (folder, d, mut owner, project) = with_adapter_knobs("agents-room", json!({"bundledRoots": [bundled]})).await;
    let staged = owner.call("plugin.stage", json!({"source": {"kind": "bundled", "id": "agentloft.agents"}})).await;
    let approved = owner.call("plugin.approve", json!({"stage": staged["result"]["stage"], "enableIn": project})).await;
    assert!(approved.get("result").is_some(), "{staged}\n{approved}");
    let open = json!({"project": project, "launch": {"kind": "agent", "agent": "qa"}, "cols": 100, "rows": 30});
    let lead = owner.call("terminal.open", open).await["result"]["terminal"].as_u64().unwrap();

    let out = agent_runs(&d, lead, "room Retries", &folder.0.join("room.txt")).await;
    let join = out.lines().find_map(|l| l.strip_prefix("aloft room join ")).unwrap_or_else(|| panic!("{out}"));
    let file = folder.0.join("join.txt");
    let f = file.display();
    tab_when(&d, lead, |t| t["agent"]["status"] == "waiting").await;
    type_line(&d, lead, &format!("run aloft room join {join} > '{f}' 2>&1; echo \"EXIT $?\" >> '{f}'")).await;
    let joined = written(&d, &file).await;
    assert!(joined.contains("EXIT 0"), "{joined}");

    let main = |state: &Value| state["result"]["layouts"][0]["layout"]["main"].clone();
    let out = agent_runs(&d, lead, "open qa --room --name one", &folder.0.join("one.txt")).await;
    assert!(out.contains("EXIT 0"), "{out}");
    let group = main(&owner.call("state.sync", json!({})).await);
    assert_eq!((&group[0]["kind"], &group[0]["name"]), (&json!("group"), &json!("Retries")), "{group}");
    assert_eq!(group[0]["members"].as_array().map(Vec::len), Some(2), "{group}");

    owner.call("settings.set", json!({"key": "roomMemberPlace", "value": "tab"})).await;
    let out = agent_runs(&d, lead, "open qa --room --name two", &folder.0.join("two.txt")).await;
    assert!(out.contains("EXIT 0"), "{out}");
    let tabs = main(&owner.call("state.sync", json!({})).await);
    assert_eq!(tabs[1]["kind"], "pane", "{tabs}");
}
