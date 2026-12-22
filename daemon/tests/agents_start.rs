//! Agents on the real daemon with QA's test adapter on its pinned Deno: what the adapter's check finds is kept and
//! listed, and a plugin sees the agents through its own calls.

mod common;
mod plugins;

use std::time::{Duration, Instant};

use serde_json::{Value, json};

use common::Folder;

const WAIT: Duration = Duration::from_secs(20);

/// The daemon's list of agents, until `done` holds for test.agent's (or the wait runs out); its entry.
async fn agent_when(d: &common::Daemon, done: impl Fn(&Value) -> bool) -> Value {
    let mut owner = plugins::owner(d).await;
    let deadline = Instant::now() + WAIT;
    loop {
        let list = owner.call("agents.list", json!({})).await;
        let agents = list["result"]["agents"].as_array().cloned().unwrap_or_default();
        let qa = agents.into_iter().find(|a| a["plugin"] == "test.agent").unwrap_or(Value::Null);
        if done(&qa) || Instant::now() > deadline {
            return qa;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// `qa-agent argv…` in `project`, again while the backend restarts (a granted setting restarts it); what it printed.
async fn qa(d: &common::Daemon, project: &str, argv: &[&str]) -> Value {
    let deadline = Instant::now() + WAIT;
    loop {
        let answer = plugins::run_command(d, project, "qa-agent", argv).await;
        if answer["error"]["reason"] != "backendDown" || Instant::now() > deadline {
            return printed(&answer);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// What the plugin's command printed, as JSON.
fn printed(answer: &Value) -> Value {
    use base64::Engine;
    let out = answer["result"]["stdout"].as_str().unwrap_or_else(|| panic!("{answer}"));
    let bytes = base64::engine::general_purpose::STANDARD.decode(out).unwrap_or_else(|e| panic!("{e}: {answer}"));
    serde_json::from_slice(&bytes).unwrap_or_else(|e| panic!("{e}: {answer}"))
}

/// Approving the adapter asks it what its agent offers; the answer is listed, and a check asks again: an adapter that
/// finds its CLI unusable shows failed, in its own words.
#[tokio::test]
async fn an_adapter_s_check_is_kept_and_listed() {
    let folder = Folder::new("agents-check");
    let project_dir = folder.0.join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    let mut d = plugins::start(&folder.0, json!({}));
    let mut owner = plugins::owner(&d).await;
    let project = owner.call("project.add", json!({"folder": project_dir})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let adapter = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins/test.agent");
    let approved = plugins::link_and_approve(&d, &adapter, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");

    let ready = agent_when(&d, |a| a["state"] == "ready").await;
    assert_eq!(ready["state"], "ready", "{ready}");
    assert_eq!(ready["id"], "qa", "{ready}");
    let models: Vec<&str> = ready["models"].as_array().unwrap().iter().map(|m| m["id"].as_str().unwrap()).collect();
    assert_eq!(models, ["default", "qa-model-a", "qa-model-b"], "{ready}");

    let unusable = json!({"installed": true, "models": [], "efforts": [], "unusable": "needs QA 2 or later"});
    let told = plugins::run_command(&d, &project, "qa-agent", &["set", "detect", &unusable.to_string()]).await;
    assert_eq!(printed(&told)["ok"], true, "{told}");
    let checked = owner.call("agents.check", json!({"adapter": "test.agent"})).await;
    assert!(checked.get("result").is_some(), "{checked}");
    let failed = agent_when(&d, |a| a["state"] == "failed").await;
    assert_eq!((failed["state"].clone(), failed["note"].clone()), (json!("failed"), json!("needs QA 2 or later")));
    d.stop();
}

/// A plugin's backend lists the agents that can be started and the agents where it is on, through its own calls.
#[tokio::test]
async fn a_plugin_sees_the_agents_through_its_calls() {
    let folder = Folder::new("agents-host");
    let project_dir = folder.0.join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    let mut d = plugins::start(&folder.0, json!({}));
    let mut owner = plugins::owner(&d).await;
    let project = owner.call("project.add", json!({"folder": project_dir})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let adapter = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins/test.agent");
    let approved = plugins::link_and_approve(&d, &adapter, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    agent_when(&d, |a| a["state"] == "ready").await;

    let kinds = printed(&plugins::run_command(&d, &project, "qa-agent", &["kinds"]).await);
    let ids: Vec<&str> = kinds["kinds"].as_array().unwrap().iter().map(|k| k["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["qa"], "{kinds}");
    let list = printed(&plugins::run_command(&d, &project, "qa-agent", &["list"]).await);
    assert_eq!(list, json!({"ok": true, "agents": []}));
    d.stop();
}

/// A tab's state and agent, from the owner's view.
async fn tab_of(d: &common::Daemon, terminal: u64) -> Value {
    let mut ws = plugins::owner(d).await;
    let state = ws.call("state.sync", json!({})).await;
    let tabs = state["result"]["tabs"].as_array().cloned().unwrap_or_default();
    tabs.into_iter().find(|t| t["terminal"] == terminal).unwrap_or(Value::Null)
}

/// Waits until `done` holds for the tab (or the wait runs out); the tab.
async fn tab_when(d: &common::Daemon, terminal: u64, done: impl Fn(&Value) -> bool) -> Value {
    let deadline = Instant::now() + WAIT;
    loop {
        let tab = tab_of(d, terminal).await;
        if done(&tab) || Instant::now() > deadline {
            return tab;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// The adapter's own record of what it was asked, by kind.
async fn seen(d: &common::Daemon, project: &str, kind: &str) -> Vec<Value> {
    let out = qa(d, project, &["seen", kind]).await;
    out["seen"].as_array().cloned().unwrap_or_default()
}

/// A daemon with QA's adapter approved and on in a new project, running the stand-in agent: the folder, the daemon
/// and the project's id. Waits for the adapter's first check.
async fn with_adapter(tag: &str) -> (Folder, common::Daemon, String) {
    with_adapter_knobs(tag, json!({})).await
}

/// [`with_adapter`] with these test knobs.
async fn with_adapter_knobs(tag: &str, knobs: Value) -> (Folder, common::Daemon, String) {
    let folder = Folder::new(tag);
    let project_dir = folder.0.join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::create_dir_all(folder.0.join(".qa")).unwrap();
    std::fs::write(folder.0.join(".qa/auth.json"), "{}").unwrap();
    std::fs::write(folder.0.join(".qa/config.toml"), "[qa]\n").unwrap();
    let d = plugins::start(&folder.0, knobs);
    let mut owner = plugins::owner(&d).await;
    let project = owner.call("project.add", json!({"folder": project_dir})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let adapter = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins/test.agent");
    let approved = plugins::link_and_approve(&d, &adapter, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let program = json!({"plugin": "test.agent", "key": "agent", "value": common::stand_in()});
    let granted = owner.call("plugin.settings.grant", program).await;
    assert!(granted.get("result").is_some(), "{granted}");
    let state = json!({"state": folder.0.join("stand-in-state")}).to_string();
    assert_eq!(qa(&d, &project, &["set", "standIn", &state]).await["ok"], true);
    // A model is chosen from the adapter's answer, once it is in.
    let ready = agent_when(&d, |a| a["state"] == "ready").await;
    assert_eq!(ready["state"], "ready", "{ready}");
    (folder, d, project)
}

/// Opens QA's agent in `project` and waits for it to run; its terminal.
async fn open_running(d: &common::Daemon, project: &str, launch: Value) -> u64 {
    let mut owner = plugins::owner(d).await;
    let open = json!({"project": project, "launch": launch, "cols": 80, "rows": 24});
    let opened = owner.call("terminal.open", open).await;
    let terminal = opened["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("{opened}"));
    let running = tab_when(d, terminal, |t| t["state"]["kind"] == "running").await;
    assert_eq!(running["state"]["kind"], "running", "{running}");
    // Its first hook reached the agents' status (wired at the daemon's start) and the tab shows it.
    let waiting = tab_when(d, terminal, |t| t["agent"]["status"] == "waiting").await;
    assert_eq!(waiting["agent"]["status"], "waiting", "{waiting}");
    terminal
}

/// The real adapter starts its agent in a tab, with the session it names; after the daemon restarts, the tab comes
/// back resuming and the adapter is asked to resume that session, with no model, as the next run.
#[tokio::test]
async fn an_agent_starts_and_resumes_through_the_real_adapter() {
    let (folder, mut d, project) = with_adapter("agents-resume").await;
    let terminal = open_running(&d, &project, json!({"kind": "agent", "agent": "qa", "model": "qa-model-a"})).await;
    let running = tab_of(&d, terminal).await;
    assert_eq!((running["run"].clone(), running["agent"]["agent"].clone()), (json!(1), json!("qa")), "{running}");
    let launches = seen(&d, &project, "launch").await;
    assert_eq!(launches.len(), 1, "{launches:?}");
    assert_eq!(launches[0]["data"]["model"], "qa-model-a", "{launches:?}");
    d.stop();
    drop(d);

    let mut d = plugins::start(&folder.0, json!({}));
    let back = tab_when(&d, terminal, |t| t["state"]["kind"] == "running").await;
    assert_eq!((back["state"]["kind"].clone(), back["run"].clone()), (json!("running"), json!(2)), "{back}");
    let resumes = seen(&d, &project, "resume").await;
    assert_eq!(resumes.len(), 1, "{resumes:?}");
    assert!(resumes[0]["data"]["sessionId"].is_string(), "{resumes:?}");
    assert!(resumes[0]["data"]["launch"].get("model").is_none(), "a resume names no model: {resumes:?}");
    d.stop();
}

/// A closed agent tab takes its home with it.
#[tokio::test]
async fn a_closed_agent_tab_takes_its_home() {
    let (_folder, mut d, project) = with_adapter("agents-close").await;
    let terminal = open_running(&d, &project, json!({"kind": "agent", "agent": "qa"})).await;
    let home = d.data.join("agents/test.agent/homes").join(terminal.to_string());
    assert!(home.is_dir(), "{}", home.display());
    let mut owner = plugins::owner(&d).await;
    let closed = owner.call("terminal.close", json!({"terminal": terminal})).await;
    assert!(closed.get("result").is_some(), "{closed}");
    let deadline = Instant::now() + WAIT;
    while home.exists() {
        assert!(Instant::now() < deadline, "the home is gone: {}", home.display());
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    d.stop();
}

/// Run again on an agent that exited, with the adapter refusing the resume: the tab keeps its ended run and says the
/// session did not resume (so it offers a new one).
#[tokio::test]
async fn a_refused_resume_on_run_again_says_so() {
    let (_folder, mut d, project) = with_adapter("agents-runagain").await;
    let terminal = open_running(&d, &project, json!({"kind": "agent", "agent": "qa"})).await;
    let mut owner = plugins::owner(&d).await;
    let attached = owner.call("terminal.attach", json!({"terminal": terminal, "cols": 80, "rows": 24})).await;
    assert!(attached.get("result").is_some(), "{attached}");
    owner.call("terminal.input", json!({"terminal": terminal, "data": "exit 5\r"})).await;
    let exited = tab_when(&d, terminal, |t| t["state"]["kind"] == "exited").await;
    assert_eq!(exited["state"]["code"], 5, "{exited}");
    assert_eq!(tab_of(&d, terminal).await["agent"]["freshOffer"], true, "its run had a session");
    assert_eq!(qa(&d, &project, &["set", "resume", "\"fail\""]).await["ok"], true);
    let again = owner.call("terminal.restart", json!({"terminal": terminal})).await;
    assert!(again.get("error").is_some(), "the resume fails: {again}");
    let tab = tab_of(&d, terminal).await;
    assert_eq!((tab["state"]["code"].clone(), tab["agent"]["why"].clone()), (json!(5), json!("resumeFailed")), "{tab}");
    d.stop();
}

/// A run that exited keeps no leader: once it is gone its pid may be another program's, never to be ended for it.
#[tokio::test]
async fn an_exited_run_keeps_no_leader() {
    let (_folder, mut d, project) = with_adapter("agents-leader").await;
    let terminal = open_running(&d, &project, json!({"kind": "agent", "agent": "qa"})).await;
    let db = rusqlite::Connection::open(d.data.join("agentloft.db")).unwrap();
    let leader = |db: &rusqlite::Connection| -> Option<i64> {
        db.query_row("SELECT pid FROM agents WHERE terminal_id = ?1", [terminal], |r| r.get(0)).unwrap()
    };
    assert!(leader(&db).is_some(), "a running run's leader is kept");
    let mut owner = plugins::owner(&d).await;
    let attached = owner.call("terminal.attach", json!({"terminal": terminal, "cols": 80, "rows": 24})).await;
    assert!(attached.get("result").is_some(), "{attached}");
    owner.call("terminal.input", json!({"terminal": terminal, "data": "exit 5\r"})).await;
    let exited = tab_when(&d, terminal, |t| t["state"]["kind"] == "exited").await;
    assert_eq!(exited["state"]["code"], 5, "{exited}");
    let deadline = Instant::now() + Duration::from_secs(5);
    while leader(&db).is_some() {
        assert!(Instant::now() < deadline, "the exited run's leader is still kept");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    d.stop();
}

/// A program in any terminal finds the daemon's own `aloft` by its bare name: `<data>/bin` holds only a link to the
/// `aloft` beside the daemon, and leads the terminal's PATH.
#[tokio::test]
async fn a_terminal_finds_the_daemon_s_aloft_first() {
    let (folder, mut d, project) = with_adapter("agents-bin").await;
    let mut owner = plugins::owner(&d).await;
    let script = "command -v aloft > where.txt; readlink \"$(command -v aloft)\" > target.txt";
    let launch = json!({"kind": "command", "argv": ["/bin/sh", "-c", script]});
    let opened =
        owner.call("terminal.open", json!({"project": project, "launch": launch, "cols": 80, "rows": 24})).await;
    assert!(opened["result"]["terminal"].is_u64(), "{opened}");
    let read = |name: &str| std::fs::read_to_string(folder.0.join("project").join(name)).unwrap_or_default();
    // It exits 0 and its tab closes (the default): its files say what it found.
    let deadline = Instant::now() + WAIT;
    while read("target.txt").is_empty() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let bin = d.data.canonicalize().unwrap().join("bin");
    let found = std::path::PathBuf::from(read("where.txt").trim());
    let found_in = found.parent().and_then(|p| p.canonicalize().ok());
    assert_eq!((found_in, found.file_name()), (Some(bin.clone()), Some("aloft".as_ref())), "{found:?}");
    let beside = std::path::Path::new(env!("CARGO_BIN_EXE_agentloft-daemon")).with_file_name("aloft");
    assert_eq!(read("target.txt").trim(), beside.to_string_lossy());
    let held: Vec<_> = std::fs::read_dir(&bin).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(held, ["aloft"]);
    d.stop();
}

/// An open whose connection closes while the adapter is asked leaves no tab once the start gives up.
#[tokio::test]
async fn a_dropped_open_leaves_no_tab() {
    let (_folder, mut d, project) = with_adapter_knobs("agents-drop", json!({"launchMs": 1500})).await;
    assert_eq!(qa(&d, &project, &["set", "launch", "\"hang\""]).await["ok"], true);
    {
        let mut owner = plugins::owner(&d).await;
        let open = json!({"project": project, "launch": {"kind": "agent", "agent": "qa"}, "cols": 80, "rows": 24});
        let cut = tokio::time::timeout(Duration::from_millis(700), owner.call("terminal.open", open)).await;
        assert!(cut.is_err(), "the open answered: {cut:?}");
    }
    let agents = || async {
        let mut ws = plugins::owner(&d).await;
        let tabs = ws.call("state.sync", json!({})).await["result"]["tabs"].as_array().cloned().unwrap_or_default();
        tabs.into_iter().filter(|t| t["kind"] == "agent").collect::<Vec<_>>()
    };
    let deadline = Instant::now() + WAIT;
    while !agents().await.is_empty() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(agents().await, Vec::<Value>::new());
    d.stop();
}

/// The adapter's backend killed: the agent's program runs on in its tab (it belongs to the tab, not the adapter).
#[tokio::test]
async fn killing_the_adapter_leaves_the_agent() {
    let (_folder, mut d, project) = with_adapter("agents-kill").await;
    let terminal = open_running(&d, &project, json!({"kind": "agent", "agent": "qa"})).await;
    let mut owner = plugins::owner(&d).await;
    let status = owner.call("plugin.status", json!({"plugin": "test.agent"})).await;
    let pid = status["result"]["hosts"][0]["pid"].as_u64().unwrap_or_else(|| panic!("{status}"));
    let killed = std::process::Command::new("kill").args(["-9", &pid.to_string()]).status().unwrap();
    assert!(killed.success());
    let deadline = Instant::now() + WAIT;
    loop {
        let status = owner.call("plugin.status", json!({"plugin": "test.agent"})).await;
        let now = status["result"]["hosts"][0]["pid"].as_u64();
        if now.is_some_and(|p| p != pid) || Instant::now() > deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let tab = tab_of(&d, terminal).await;
    assert_eq!((tab["state"]["kind"].clone(), tab["run"].clone()), (json!("running"), json!(1)), "{tab}");
    d.stop();
}
