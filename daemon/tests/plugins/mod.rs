//! Helpers for the plugin runtime's integration tests, over `common`: a daemon on throwaway data with the test knobs,
//! a plugin folder linked and approved by the owner, a plugin command run, a plugin's log read. A test file declares
//! both: `mod common; mod plugins;`.

#![allow(dead_code)]

use std::path::Path;

use serde_json::{Value, json};

use super::common::{Daemon, Ws, tcp};

/// A daemon on `dir` with these `--plugin-test` knobs (a debug build's).
pub fn start(dir: &Path, knobs: Value) -> Daemon {
    Daemon::start_args(dir, &[], &["--plugin-test", &knobs.to_string()])
}

/// The owner: this machine's trusted device, signed in with its token.
pub async fn owner(d: &Daemon) -> Ws<tokio::net::TcpStream> {
    let mut ws = tcp(d).await;
    let welcome = ws.hello(&d.token).await;
    assert_eq!(welcome["type"], "welcome", "{welcome}");
    ws
}

/// Links the plugin folder `dir` and approves it, turned on in `project` when given; the approve's answer.
pub async fn link_and_approve(d: &Daemon, dir: &Path, project: Option<&str>) -> Value {
    let mut ws = owner(d).await;
    let staged = ws.call("plugin.link", json!({"path": dir})).await;
    let stage = staged["result"]["stage"].clone();
    assert!(stage.is_string(), "staged: {staged}");
    ws.call("plugin.approve", json!({"stage": stage, "enableIn": project})).await
}

/// `aloft <name> argv…` as the owner would run it in `project`'s folder; the whole answer.
pub async fn run_command(d: &Daemon, project: &str, name: &str, argv: &[&str]) -> Value {
    let mut ws = owner(d).await;
    let params = json!({"run": 1, "name": name, "argv": argv, "cwd": "/", "project": project});
    ws.call("command.run", params).await
}

/// The tail of a plugin's log.
pub async fn plugin_log(d: &Daemon, plugin: &str) -> Vec<String> {
    let mut ws = owner(d).await;
    let answer = ws.call("plugin.log", json!({"plugin": plugin})).await;
    serde_json::from_value(answer["result"]["lines"].clone()).unwrap_or_default()
}
