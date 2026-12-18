//! The plugin tests' own seams work: a debug daemon takes the test knobs and starts.

mod common;
mod plugins;

use serde_json::json;

#[tokio::test]
async fn a_debug_daemon_takes_the_plugin_knobs() {
    let folder = common::Folder::new("plugin-knobs");
    let d = plugins::start(&folder.0, json!({"idleMs": 50, "backoffMs": [1, 2, 3]}));
    let mut ws = plugins::owner(&d).await;
    let pong = ws.call("system.ping", json!({})).await;
    assert!(pong["result"].is_object(), "{pong}");
}
