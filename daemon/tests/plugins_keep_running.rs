//! A plugin that keeps running (ADR 0064), from outside: the real daemon and the real Deno, with `test.provider` asking
//! for `keepRunning` or not. It starts with the daemon and when it is switched on in a first project, outlives an idle
//! time and a crash, and stops when it is on nowhere; an update that begins to ask for it is asked about again.

mod common;
mod plugins;

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use common::*;
use serde_json::{Value, json};

const PLUGIN: &str = "test.provider";
const IDLE: Duration = Duration::from_millis(500);

fn knobs() -> Value {
    json!({"idleMs": IDLE.as_millis() as u32, "readyMs": 10_000, "backoffMs": [100, 200, 400]})
}

/// `test.provider`, copied into `dir`, asking to keep running as `keeps` says.
fn provider(dir: &Path, keeps: bool) -> PathBuf {
    let from = Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins").join(PLUGIN);
    let to = dir.join("plugins").join(PLUGIN);
    for part in ["backend", "view"] {
        std::fs::create_dir_all(to.join(part)).unwrap();
        for entry in std::fs::read_dir(from.join(part)).unwrap().map_while(Result::ok) {
            std::fs::copy(entry.path(), to.join(part).join(entry.file_name())).unwrap();
        }
    }
    let mut manifest: Value = serde_json::from_slice(&std::fs::read(from.join("plugin.json")).unwrap()).unwrap();
    if keeps {
        manifest["keepRunning"] = json!(true);
    }
    std::fs::write(to.join("plugin.json"), manifest.to_string()).unwrap();
    to
}

type Owner = Ws<tokio::net::TcpStream>;

async fn project(owner: &mut Owner, folder: &Path) -> String {
    std::fs::create_dir_all(folder).unwrap();
    let added = owner.call("project.add", json!({"folder": folder})).await;
    added["result"]["id"].as_str().unwrap_or_else(|| panic!("{added}")).to_string()
}

async fn turn(owner: &mut Owner, project: &str, on: bool) {
    let done = owner.call("plugin.enable", json!({"plugin": PLUGIN, "project": project, "on": on})).await;
    assert!(done.get("result").is_some(), "{done}");
}

/// The process of its one backend, when it is ready.
async fn pid(owner: &mut Owner) -> Option<u64> {
    let status = owner.call("plugin.status", json!({"plugin": PLUGIN})).await;
    let hosts = status["result"]["hosts"].as_array().unwrap_or_else(|| panic!("{status}"));
    assert!(hosts.len() <= 1, "one backend for all its projects: {status}");
    hosts.iter().find(|h| h["state"] == "ready").and_then(|h| h["pid"].as_u64())
}

/// Its process once it runs, another than `before`.
async fn runs(owner: &mut Owner, before: Option<u64>) -> u64 {
    let until = Instant::now() + WAIT;
    loop {
        if let Some(now) = pid(owner).await.filter(|now| Some(*now) != before) {
            return now;
        }
        assert!(Instant::now() < until, "it does not run");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// It has stopped, and stays stopped.
async fn stopped(owner: &mut Owner) {
    let until = Instant::now() + WAIT;
    while pid(owner).await.is_some() {
        assert!(Instant::now() < until, "it still runs");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    tokio::time::sleep(IDLE * 2).await;
    assert_eq!(pid(owner).await, None);
}

#[tokio::test]
async fn it_runs_from_the_daemons_start_until_it_is_on_nowhere() {
    let folder = Folder::new("keep");
    let mut d = plugins::start(&folder.0, knobs());
    let mut owner = plugins::owner(&d).await;
    let one = project(&mut owner, &folder.0.join("one")).await;
    let two = project(&mut owner, &folder.0.join("two")).await;
    let approved = plugins::link_and_approve(&d, &provider(&folder.0, true), None).await;
    assert!(approved.get("result").is_some(), "{approved}");
    stopped(&mut owner).await;

    // On in a first project: nobody calls it, and it has no idle stop. A second one is the same backend.
    turn(&mut owner, &one, true).await;
    let first = runs(&mut owner, None).await;
    turn(&mut owner, &two, true).await;
    tokio::time::sleep(IDLE * 4).await;
    assert_eq!(pid(&mut owner).await, Some(first), "idle, and still the same");

    // The daemon ends it, and starts it again with itself.
    drop(owner);
    d.stop();
    drop(d);
    let d = plugins::start(&folder.0, knobs());
    let mut owner = plugins::owner(&d).await;
    let second = runs(&mut owner, None).await;

    // A crash.
    // SAFETY: a plain kill of the backend this test's own daemon started and named.
    assert_eq!(unsafe { libc::kill(i32::try_from(second).unwrap(), libc::SIGKILL) }, 0);
    let third = runs(&mut owner, Some(second)).await;

    // Off in one of two: a new backend, which does not know the project any more. Off in the other: none.
    turn(&mut owner, &two, false).await;
    runs(&mut owner, Some(third)).await;
    turn(&mut owner, &one, false).await;
    stopped(&mut owner).await;
}

/// The same plugin without `keepRunning` starts for a call and stops when idle; an update that adds it is asked about
/// again, in its words, and starts it once approved.
#[tokio::test]
async fn an_update_that_begins_to_keep_running_is_asked_about() {
    let folder = Folder::new("keep-up");
    let d = plugins::start(&folder.0, knobs());
    let mut owner = plugins::owner(&d).await;
    let one = project(&mut owner, &folder.0.join("one")).await;
    let approved = plugins::link_and_approve(&d, &provider(&folder.0, false), Some(&one)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    stopped(&mut owner).await;
    plugins::run_command(&d, &one, "provider-probe", &["who"]).await;
    runs(&mut owner, None).await;
    stopped(&mut owner).await;

    let dir = provider(&folder.0, true);
    // The edit alone changes nothing: a call runs what was approved.
    plugins::run_command(&d, &one, "provider-probe", &["who"]).await;
    stopped(&mut owner).await;
    let staged = owner.call("plugin.link", json!({"path": dir})).await;
    let line = |key: &str| {
        let lines = staged["result"]["permissions"].as_array().unwrap_or_else(|| panic!("{staged}"));
        lines.iter().find(|p| p["key"] == key).cloned().unwrap_or_else(|| panic!("no {key} in {staged}"))
    };
    let new = line("keepRunning");
    assert_eq!((&new["new"], &new["text"]), (&json!(true), &json!(["Runs all the time while it is on"])));
    let approved = owner.call("plugin.approve", json!({"stage": staged["result"]["stage"]})).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let runs_now = runs(&mut owner, None).await;
    tokio::time::sleep(IDLE * 4).await;
    assert_eq!(pid(&mut owner).await, Some(runs_now));
}
