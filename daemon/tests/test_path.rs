//! A test daemon never reaches the real agent CLIs: `claude` and `codex` resolve to the stand-in's wrapper scripts,
//! on the PATH the daemon gives its plugins' programs, which is the test's own and not the login shell's.

mod common;
mod plugins;

use common::{Folder, SYSTEM_PATH};
use serde_json::{Value, json};

#[tokio::test]
#[ignore = "needs the daemon to read the loginPath knob: until then it takes the login shell's PATH"]
async fn a_test_daemon_resolves_only_shims() {
    let folder = Folder::new("shims");
    let d = plugins::start(&folder.0, json!({}));
    let work = folder.0.join("work");
    std::fs::create_dir_all(&work).unwrap();
    let mut owner = plugins::owner(&d).await;
    let project = owner.call("project.add", json!({"folder": work})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let plugin = plugins::reach_plugin(&folder.0.join("reach-plugin"), json!({"run": ["claude", "codex", "sh"]}));
    let approved = plugins::link_and_approve(&d, &plugin, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");

    let shims = folder.0.join("shims").canonicalize().unwrap();
    for name in ["claude", "codex"] {
        let found = plugins::reach(&d, &project, "processes.which", json!([name])).await;
        assert_eq!(found["result"], json!(shims.join(name)), "{name} resolves to {found}");
    }
    // The base PATH itself, exactly: the login shell's (which `path_helper` reorders on macOS) is never used.
    let ran = plugins::reach(&d, &project, "processes.exec", json!([["sh", "-c", "printf %s \"$PATH\""]])).await;
    let path = ran["result"]["stdout"].clone();
    let path = path.get("utf8").cloned().unwrap_or(path);
    assert_eq!(path, Value::String(format!("{}:{SYSTEM_PATH}", folder.0.join("shims").display())), "{ran}");
}
