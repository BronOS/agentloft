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
