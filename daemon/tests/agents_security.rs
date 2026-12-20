//! Agents and who they act for: a token-less `aloft` inside a terminal is that terminal's agent. The real daemon and
//! the real `aloft`, in a real pty.

mod common;

use std::path::{Path, PathBuf};
use std::time::Instant;

use common::*;
use serde_json::json;

/// `aloft`, built beside the daemon.
fn aloft_bin() -> PathBuf {
    let aloft = Path::new(env!("CARGO_BIN_EXE_agentloft-daemon")).with_file_name("aloft");
    assert!(aloft.exists(), "{} is missing: run `cargo build -p aloft` first", aloft.display());
    aloft
}

/// Waits for a file a tab's program writes (it writes a part file and renames it, so a read sees all of it).
async fn written(path: &Path) -> String {
    let deadline = Instant::now() + WAIT;
    loop {
        if let Ok(text) = std::fs::read_to_string(path) {
            return text;
        }
        assert!(Instant::now() < deadline, "{} was written", path.display());
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

/// `env -u AGENTLOFT_TOKEN aloft open --print` in a tab is that tab's agent: asking for a sign-in link is refused,
/// and the access log names the agent. The same command outside agentloft is the person at a prompt and gets a link.
#[tokio::test]
#[ignore = "the daemon places a terminal's run once it knows the run's pid and pty and the record calls it at spawn; \
            until both land, this aloft is refused as nobody rather than named as its agent"]
async fn a_tokenless_aloft_in_a_terminal_is_its_agent() {
    let aloft = aloft_bin();
    let folder = Folder::new("tokenless");
    let d = Daemon::start(&folder.0);
    let mut owner = tcp(&d).await;
    owner.hello(&d.token).await;
    let project = owner.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();

    let out = folder.0.join("aloft.out");
    let script = format!(
        "env -u AGENTLOFT_TOKEN '{aloft}' open --print > '{out}.part' 2>&1; echo \"exit=$?\" >> '{out}.part'; \
         mv '{out}.part' '{out}'; exec sleep 300",
        aloft = aloft.display(),
        out = out.display()
    );
    let launch = json!({"kind": "command", "argv": ["sh", "-c", script]});
    let opened =
        owner.call("terminal.open", json!({"project": project, "launch": launch, "cols": 80, "rows": 24})).await;
    let terminal = opened["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("{opened}"));

    let said = written(&out).await;
    assert!(!said.contains("exit=0"), "refused: {said}");
    assert!(!said.contains("http://"), "no link: {said}");
    let log = std::fs::read_to_string(d.data.join("access.log")).unwrap();
    let agent = format!("agent of terminal {terminal}");
    let refused = log
        .lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .any(|l| l["who"] == json!(agent) && l["method"] == "access.pairLink" && l.to_string().contains("refused"));
    assert!(refused, "the refusal names the agent: {log}");

    // Outside agentloft: the local shell, which gets its link.
    let outside = std::process::Command::new(&aloft)
        .args(["open", "--print"])
        .env_remove("AGENTLOFT_TOKEN")
        .env("AGENTLOFT_DATA_DIR", &d.data)
        .env("HOME", &folder.0)
        .output()
        .unwrap();
    let printed = String::from_utf8_lossy(&outside.stdout);
    assert!(outside.status.success() && printed.contains("http://"), "{printed}");
}
