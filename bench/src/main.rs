//! agentloft-bench: starts the release daemon and measures what a person feels, against budgets.
//!
//! - **Idle memory:** the daemon's resident memory with one idle shell and one attached viewer, after 5 s settled.
//! - **Echo:** one key in flight at a time into `cat`, timed from sending `terminal.input` to the output frame that
//!   holds its echo; letters a to z in turn, a newline every 64 keys, the first keys a warm-up left out.
//! - **Ping under a flood:** `system.ping` from a second connection while a viewer takes a terminal's flood of output.
//! - **A plugin's backend:** the resident memory of the bench plugin's (`bench/plugin/`) idle Deno backend, reported.
//! - **Echo while a plugin is busy:** the echo measure while that backend reads and writes its store in a loop, held
//!   to the echo budget.
//!
//! `--terminals N` measures with N terminals open: N - 1 more idle shells, each attached by a watcher that keeps
//! taking their frames, beside the one a measure opens.
//!
//! One line per measure, with its budget and `pass`, `FAIL` or `report`. Exit 0 when every gate passes, 1 when one
//! fails, 2 when the bench could not run. Budgets are flags, so each gate can be shown failing.

mod client;
mod daemon;
mod stats;

use std::path::PathBuf;
use std::process::ExitCode;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::client::{Client, Received};
use crate::daemon::Daemon;
use crate::stats::{EchoModel, key, ms, percentile};

const USAGE: &str = "usage: agentloft-bench [--daemon <path>] [--only rss,echo,flood,host,echo-busy] [--rss-budget-mb <n>] \
[--echo-p99-ms <n>] [--echo-target-ms <n>] [--flood-ping-p99-ms <n>] [--terminals <n>] [--time-limit-secs <n>] \
[--memory-cap-mb <n>]";

/// How long a measured sample may take before it counts as a failure.
const SAMPLE_DEADLINE: Duration = Duration::from_secs(2);
const ECHO_KEYS: usize = 1000;
const WARM_UP_KEYS: usize = 50;
const PINGS: usize = 200;
const SETTLE: Duration = Duration::from_secs(5);
const FLOOD: &str = "read go; seq 1 2000000";
/// The bench's own plugin, linked from the source tree the bench was built from.
const PLUGIN_DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/plugin");
const PLUGIN: &str = "dev.agentloft.bench";
/// One `busy` command's length: well inside a command's 30 s.
const BUSY_MS: u32 = 3000;

struct Options {
    daemon: PathBuf,
    rss: bool,
    echo: bool,
    flood: bool,
    host: bool,
    echo_busy: bool,
    rss_budget_mb: f64,
    echo_p99_ms: f64,
    /// Shown beside the echo gate: the number aimed for on a person's machine.
    echo_target_ms: f64,
    /// Gates the ping under a flood only when given; otherwise it is reported.
    flood_ping_p99_ms: Option<f64>,
    time_limit: Duration,
    memory_cap_mb: u64,
    /// Terminals open while measuring, the measure's own included: the rest are idle, watched shells.
    terminals: u32,
}

fn parse(args: impl IntoIterator<Item = String>) -> Result<Options, String> {
    let beside = std::env::current_exe().ok().and_then(|exe| Some(exe.parent()?.join("agentloft-daemon")));
    let mut o = Options {
        daemon: beside.unwrap_or_else(|| PathBuf::from("agentloft-daemon")),
        rss: true,
        echo: true,
        flood: true,
        host: true,
        echo_busy: true,
        rss_budget_mb: 50.0,
        echo_p99_ms: 50.0,
        echo_target_ms: 10.0,
        flood_ping_p99_ms: None,
        time_limit: Duration::from_secs(300),
        memory_cap_mb: 1000,
        terminals: 1,
    };
    let mut it = args.into_iter();
    let number = |flag: &str, v: Option<String>| -> Result<f64, String> {
        let v = v.ok_or(format!("{flag} needs a number"))?;
        v.parse::<f64>().ok().filter(|n| n.is_finite() && *n >= 0.0).ok_or(format!("{flag}: not a number: {v}"))
    };
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--daemon" => o.daemon = PathBuf::from(it.next().ok_or("--daemon needs a path")?),
            "--only" => {
                let list = it.next().ok_or("--only needs a list")?;
                (o.rss, o.echo, o.flood, o.host, o.echo_busy) = (false, false, false, false, false);
                for name in list.split(',') {
                    match name {
                        "rss" => o.rss = true,
                        "echo" => o.echo = true,
                        "flood" => o.flood = true,
                        "host" => o.host = true,
                        "echo-busy" => o.echo_busy = true,
                        other => return Err(format!("--only: no measure called {other}")),
                    }
                }
            }
            "--rss-budget-mb" => o.rss_budget_mb = number(&arg, it.next())?,
            "--echo-p99-ms" => o.echo_p99_ms = number(&arg, it.next())?,
            "--echo-target-ms" => o.echo_target_ms = number(&arg, it.next())?,
            "--flood-ping-p99-ms" => o.flood_ping_p99_ms = Some(number(&arg, it.next())?),
            "--time-limit-secs" => o.time_limit = Duration::from_secs_f64(number(&arg, it.next())?),
            "--memory-cap-mb" => o.memory_cap_mb = number(&arg, it.next())? as u64,
            "--terminals" => {
                let n = number(&arg, it.next())?;
                if n.fract() != 0.0 || !(1.0..=64.0).contains(&n) {
                    return Err(format!("--terminals: a whole number from 1 to 64, not {n}"));
                }
                o.terminals = n as u32;
            }
            "--help" | "-h" => return Err(USAGE.into()),
            other => return Err(format!("unknown argument {other}\n{USAGE}")),
        }
    }
    if !o.daemon.is_file() {
        return Err(format!(
            "no daemon at {}: build it with `cargo build --release -p agentloft-daemon`, or pass --daemon",
            o.daemon.display()
        ));
    }
    Ok(o)
}

/// What a measure found: `Ok(true)` passed or reported, `Ok(false)` a gate failed, `Err` could not run.
type Outcome = Result<bool, String>;

#[tokio::main]
async fn main() -> ExitCode {
    let options = match parse(std::env::args().skip(1)) {
        Ok(o) => o,
        Err(e) => {
            eprintln!("agentloft-bench: {e}");
            return ExitCode::from(2);
        }
    };
    if let Err(e) = release_only(cfg!(debug_assertions), build_profile(&options.daemon)) {
        eprintln!("agentloft-bench: {e}");
        return ExitCode::from(2);
    }
    let daemon = match Daemon::start(&options.daemon, options.time_limit, options.memory_cap_mb * 1024) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("agentloft-bench: {e}");
            return ExitCode::from(2);
        }
    };
    let others = match idle_shells(&daemon, options.terminals - 1).await {
        Ok(w) => w,
        Err(e) => {
            println!("terminals: could not open the idle shells: {e}");
            return ExitCode::from(2);
        }
    };
    if options.terminals > 1 {
        println!(
            "terminals: {} open while measuring ({} idle shells, each watched)",
            options.terminals,
            options.terminals - 1
        );
    }
    let mut passed = true;
    let mut ran = true;
    let measures: [(bool, &str); 5] = [
        (options.rss, "rss"),
        (options.echo, "echo"),
        (options.flood, "flood"),
        (options.host, "host"),
        (options.echo_busy, "echo-busy"),
    ];
    for (wanted, name) in measures {
        if !wanted {
            continue;
        }
        let outcome = match name {
            "rss" => idle_rss(&daemon, &options).await,
            "echo" => echo(&daemon, &options, "echo p99").await,
            "flood" => flood(&daemon, &options).await,
            "host" => host_rss(&daemon).await,
            _ => echo_busy(&daemon, &options).await,
        };
        if let Some(why) = daemon.stopped.lock().expect("stopped lock").clone() {
            println!("{name}: FAIL ({why})");
            passed = false;
            break;
        }
        match outcome {
            Ok(ok) => passed &= ok,
            Err(e) => {
                println!("{name}: could not run: {e}");
                ran = false;
                break;
            }
        }
    }
    if let Some(w) = others {
        w.close().await;
    }
    drop(daemon);
    if !ran {
        ExitCode::from(2)
    } else if !passed {
        ExitCode::from(1)
    } else {
        ExitCode::SUCCESS
    }
}

/// The flood ping's budget text, verdict word and outcome: gated when a budget was given, otherwise reported (and
/// never a failure).
fn flood_verdict(gate: Option<f64>, p99_ms: f64) -> (String, &'static str, bool) {
    match gate {
        Some(b) => {
            let pass = p99_ms < b;
            (format!("budget < {b} ms"), verdict(pass), pass)
        }
        None => ("reported, target < 50 ms".to_string(), "report", true),
    }
}

/// The numbers are a release build's. The bench refuses to run as a debug build, or against a daemon that says it is
/// one (`--build-profile`).
fn release_only(bench_is_debug: bool, daemon_says: Result<String, String>) -> Result<(), String> {
    if bench_is_debug {
        return Err("the bench is a debug build: run it with `cargo run --release -p agentloft-bench`".into());
    }
    match daemon_says?.trim() {
        "release" => Ok(()),
        "debug" => Err("the daemon is a debug build: build it with `cargo build --release -p agentloft-daemon`".into()),
        other => Err(format!("the daemon's --build-profile said {other:?}, not release")),
    }
}

/// What `<daemon> --build-profile` prints.
fn build_profile(daemon: &std::path::Path) -> Result<String, String> {
    let out = std::process::Command::new(daemon)
        .arg("--build-profile")
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("cannot run {}: {e}", daemon.display()))?;
    if !out.status.success() {
        return Err(format!("{} --build-profile failed: is it an older daemon?", daemon.display()));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn verdict(pass: bool) -> &'static str {
    if pass { "pass" } else { "FAIL" }
}

/// Opens `argv` in the bench's project (added first; adding it again answers the same project).
async fn open(client: &mut Client, daemon: &Daemon, argv: &[&str]) -> Result<u32, String> {
    let added = client.call("project.add", json!({"folder": daemon.project_dir})).await?;
    let project = added.get("id").and_then(Value::as_str).ok_or(format!("project.add answered {added}"))?;
    let opened = client
        .call(
            "terminal.open",
            json!({"project": project, "launch": {"kind": "command", "argv": argv}, "cols": 80, "rows": 24}),
        )
        .await?;
    opened.get("terminal").and_then(Value::as_u64).map(|t| t as u32).ok_or(format!("terminal.open answered {opened}"))
}

/// `n` idle shells, each attached by one watcher connection whose reader keeps taking their frames; `None` for 0.
async fn idle_shells(daemon: &Daemon, n: u32) -> Result<Option<Client>, String> {
    if n == 0 {
        return Ok(None);
    }
    let mut watcher = Client::connect(daemon.addr, &daemon.token).await?;
    for _ in 0..n {
        let terminal = open(&mut watcher, daemon, &["/bin/sh"]).await?;
        attach(&mut watcher, terminal).await?;
    }
    Ok(Some(watcher))
}

/// Attaches and waits for the snapshot, so every output frame after it is new output.
async fn attach(client: &mut Client, terminal: u32) -> Result<(), String> {
    client.call("terminal.attach", json!({"terminal": terminal, "cols": 80, "rows": 24})).await?;
    let deadline = Instant::now() + SAMPLE_DEADLINE;
    loop {
        match client.next_until(deadline).await {
            Some(Received::Snapshot { terminal: t }) if t == terminal => return Ok(()),
            Some(_) => {}
            None => return Err("no snapshot after terminal.attach".into()),
        }
    }
}

async fn idle_rss(daemon: &Daemon, o: &Options) -> Outcome {
    let mut client = Client::connect(daemon.addr, &daemon.token).await?;
    // A plain shell, not the login shell: the person's own startup files would change the number.
    let terminal = open(&mut client, daemon, &["/bin/sh"]).await?;
    attach(&mut client, terminal).await?;
    tokio::time::sleep(SETTLE).await;
    let mb = daemon.rss_kb()? as f64 / 1024.0;
    let pass = mb < o.rss_budget_mb;
    println!(
        "idle rss: {mb:.1} MB, one idle shell and one viewer after {} s (budget < {} MB) {}",
        SETTLE.as_secs(),
        o.rss_budget_mb,
        verdict(pass)
    );
    client.call("terminal.close", json!({"terminal": terminal})).await?;
    client.close().await;
    Ok(pass)
}

/// Bytes of `terminal`'s output received so far, appended to `seen`, until it holds `len` bytes or the deadline.
async fn receive_until(
    client: &mut Client,
    terminal: u32,
    seen: &mut Vec<u8>,
    len: usize,
    deadline: Instant,
) -> Option<Instant> {
    let mut last = None;
    while seen.len() < len {
        match client.next_until(deadline).await? {
            Received::Output { terminal: t, at, bytes } if t == terminal => {
                seen.extend_from_slice(&bytes);
                last = Some(at);
            }
            Received::Exit { terminal: t, .. } if t == terminal => return None,
            _ => {}
        }
    }
    last.or(Some(Instant::now()))
}

async fn echo(daemon: &Daemon, o: &Options, label: &str) -> Outcome {
    let mut client = Client::connect(daemon.addr, &daemon.token).await?;
    let terminal = open(&mut client, daemon, &["/bin/cat"]).await?;
    attach(&mut client, terminal).await?;
    let mut model = EchoModel::default();
    let mut seen = Vec::new();
    let mut samples = Vec::with_capacity(ECHO_KEYS);
    let mut timed_out = None;
    for i in 0..WARM_UP_KEYS + ECHO_KEYS {
        let k = key(i);
        let (echoed, answered) = model.type_key(k);
        let sent = Instant::now();
        let call =
            client.send("terminal.input", json!({"terminal": terminal, "data": (k as char).to_string()})).await?;
        let deadline = sent + SAMPLE_DEADLINE;
        let Some(at) = receive_until(&mut client, terminal, &mut seen, echoed, deadline).await else {
            timed_out = Some(i);
            break;
        };
        if i >= WARM_UP_KEYS {
            samples.push(at.saturating_duration_since(sent));
        }
        call.answer().await.map_err(|e| format!("terminal.input: {e}"))?;
        // After a newline, `cat` writes the line back: wait for it, so the next key is alone in flight.
        if receive_until(&mut client, terminal, &mut seen, answered, Instant::now() + SAMPLE_DEADLINE).await.is_none() {
            timed_out = Some(i);
            break;
        }
    }
    let _ = client.call("terminal.close", json!({"terminal": terminal})).await;
    client.close().await;
    if let Some(i) = timed_out {
        println!(
            "{label}: FAIL (key {i} not echoed within {} ms; a timed-out key counts as a failure)",
            SAMPLE_DEADLINE.as_millis()
        );
        return Ok(false);
    }
    if !seen.starts_with(&model.expected) {
        let at = seen.iter().zip(&model.expected).position(|(a, b)| a != b).unwrap_or(seen.len());
        return Err(format!("the terminal's output differs from the keys typed at byte {at}"));
    }
    let p99 = percentile(&samples, 99.0).ok_or("no samples")?;
    let p50 = percentile(&samples, 50.0).ok_or("no samples")?;
    let pass = ms(p99) < o.echo_p99_ms;
    println!(
        "{label}: {:.2} ms (p50 {:.2} ms, {} keys after {} warm-up, one in flight) (budget < {} ms, target < {} ms) {}",
        ms(p99),
        ms(p50),
        samples.len(),
        WARM_UP_KEYS,
        o.echo_p99_ms,
        o.echo_target_ms,
        verdict(pass)
    );
    Ok(pass)
}

async fn flood(daemon: &Daemon, o: &Options) -> Outcome {
    let mut viewer = Client::connect(daemon.addr, &daemon.token).await?;
    let mut pinger = Client::connect(daemon.addr, &daemon.token).await?;
    // The flood waits for a line, so it starts only once the viewer is attached.
    let terminal = open(&mut viewer, daemon, &["/bin/sh", "-c", FLOOD]).await?;
    attach(&mut viewer, terminal).await?;
    viewer.call("terminal.input", json!({"terminal": terminal, "data": "\r"})).await?;
    // The echoed newline is 2 bytes: past that, the flood is flowing.
    let mut seen = Vec::new();
    if receive_until(&mut viewer, terminal, &mut seen, 64, Instant::now() + SAMPLE_DEADLINE).await.is_none() {
        return Err("the flood did not start".into());
    }
    let mut samples = Vec::with_capacity(PINGS);
    for _ in 0..PINGS {
        let sent = Instant::now();
        match tokio::time::timeout(SAMPLE_DEADLINE, pinger.call("system.ping", json!({}))).await {
            Ok(Ok(_)) => samples.push(sent.elapsed()),
            Ok(Err(e)) => return Err(e),
            Err(_) => {
                // A lower bound: the p99 is at least this. Fails a gate; reported, it is a number like any other.
                let (budget, word, pass) = flood_verdict(o.flood_ping_p99_ms, ms(SAMPLE_DEADLINE));
                println!(
                    "flood ping p99: over {} ms (a ping took that long) ({budget}) {word}",
                    SAMPLE_DEADLINE.as_millis()
                );
                return Ok(pass);
            }
        }
    }
    let last_ping = Instant::now();
    // The viewer's reader took every frame off the socket as it came; find when the program exited.
    let deadline = Instant::now() + Duration::from_secs(120);
    let mut flood_bytes = seen.len();
    let exited = loop {
        match viewer.next_until(deadline).await {
            Some(Received::Output { terminal: t, bytes, .. }) if t == terminal => flood_bytes += bytes.len(),
            Some(Received::Exit { terminal: t, at }) if t == terminal => break at,
            Some(_) => {}
            None => return Err("the flood did not end within 120 s".into()),
        }
    };
    pinger.close().await;
    viewer.close().await;
    if exited < last_ping {
        return Err("the flood ended before the last ping: the pings did not measure a flood".into());
    }
    let p99 = percentile(&samples, 99.0).ok_or("no samples")?;
    let p50 = percentile(&samples, 50.0).ok_or("no samples")?;
    let (budget, word, pass) = flood_verdict(o.flood_ping_p99_ms, ms(p99));
    println!(
        "flood ping p99: {:.2} ms (p50 {:.2} ms, {} pings while a viewer took {:.1} MB of `seq 1 2000000`) ({budget}) {word}",
        ms(p99),
        ms(p50),
        samples.len(),
        flood_bytes as f64 / 1_048_576.0,
    );
    Ok(pass)
}

/// The bench plugin linked, approved and on in the bench's project (once a run); the project.
async fn with_plugin(client: &mut Client, daemon: &Daemon) -> Result<String, String> {
    let added = client.call("project.add", json!({"folder": daemon.project_dir})).await?;
    let project = added.get("id").and_then(Value::as_str).ok_or(format!("project.add answered {added}"))?.to_string();
    if client.call("plugin.status", json!({"plugin": PLUGIN})).await.is_ok() {
        return Ok(project);
    }
    let staged = client.call("plugin.link", json!({"path": PLUGIN_DIR})).await?;
    let stage = staged.get("stage").cloned().ok_or(format!("plugin.link answered {staged}"))?;
    client.call("plugin.approve", json!({"stage": stage, "enableIn": project})).await?;
    Ok(project)
}

/// `aloft bench <verb> <arg>` in `project`, which starts the backend if it is not running; sent, not yet answered.
async fn send_verb(client: &mut Client, project: &str, verb: &str, arg: &str) -> Result<client::Call, String> {
    let params = json!({"run": 1, "name": "bench", "argv": [verb, arg], "cwd": "/", "project": project});
    client.send("command.run", params).await
}

/// A verb's answer: its exit code must be 0.
async fn verb_done(call: client::Call, verb: &str) -> Result<(), String> {
    let answer = call.answer().await?;
    match answer.get("code").and_then(Value::as_i64) {
        Some(0) => Ok(()),
        _ => Err(format!("bench {verb}: {answer}")),
    }
}

async fn bench_verb(client: &mut Client, project: &str, verb: &str, arg: &str) -> Result<(), String> {
    verb_done(send_verb(client, project, verb, arg).await?, verb).await
}

async fn host_rss(daemon: &Daemon) -> Outcome {
    let mut client = Client::connect(daemon.addr, &daemon.token).await?;
    let project = with_plugin(&mut client, daemon).await?;
    bench_verb(&mut client, &project, "echo", "up").await?;
    tokio::time::sleep(SETTLE).await;
    let status = client.call("plugin.status", json!({"plugin": PLUGIN})).await?;
    let pid = status
        .get("hosts")
        .and_then(Value::as_array)
        .and_then(|hosts| hosts.iter().find_map(|h| h.get("pid").and_then(Value::as_u64)))
        .ok_or(format!("plugin.status gave no backend pid: {status}"))?;
    let mb = daemon::rss_kb(pid as u32)? as f64 / 1024.0;
    println!("host rss: {mb:.1} MB, the bench plugin's idle backend after {} s (report)", SETTLE.as_secs());
    client.close().await;
    Ok(true)
}

async fn echo_busy(daemon: &Daemon, o: &Options) -> Outcome {
    let mut busy = Client::connect(daemon.addr, &daemon.token).await?;
    let project = with_plugin(&mut busy, daemon).await?;
    // Started before the echo, so the backend is up and working through the whole measure.
    bench_verb(&mut busy, &project, "echo", "up").await?;
    // The first round is on its way before the first key.
    let busy_ms = BUSY_MS.to_string();
    let first = send_verb(&mut busy, &project, "busy", &busy_ms).await?;
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let worker = {
        let stop = stop.clone();
        tokio::spawn(async move {
            verb_done(first, "busy").await?;
            let mut rounds = 1u32;
            while !stop.load(std::sync::atomic::Ordering::Acquire) {
                bench_verb(&mut busy, &project, "busy", &busy_ms).await?;
                rounds += 1;
            }
            busy.close().await;
            Ok::<u32, String>(rounds)
        })
    };
    let outcome = echo(daemon, o, "echo p99 while a plugin is busy").await;
    stop.store(true, std::sync::atomic::Ordering::Release);
    worker.await.map_err(|e| format!("the busy worker: {e}"))??;
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_slow_flood_ping_fails_only_a_gate() {
        assert_eq!(flood_verdict(None, 2000.0), ("reported, target < 50 ms".to_string(), "report", true));
        assert_eq!(flood_verdict(Some(50.0), 2000.0), ("budget < 50 ms".to_string(), "FAIL", false));
        assert_eq!(flood_verdict(Some(50.0), 3.0), ("budget < 50 ms".to_string(), "pass", true));
    }

    #[test]
    fn terminals_is_a_count_from_one() {
        let with = |v: &str| parse(["--daemon", "/bin/sh", "--terminals", v].map(String::from));
        assert_eq!(parse(["--daemon", "/bin/sh"].map(String::from)).map(|o| o.terminals), Ok(1));
        assert_eq!(with("11").map(|o| o.terminals), Ok(11));
        for bad in ["0", "2.5", "65", "x"] {
            assert!(with(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn only_release_builds_are_measured() {
        assert_eq!(release_only(false, Ok("release\n".into())), Ok(()));
        assert!(release_only(true, Ok("release\n".into())).unwrap_err().contains("the bench is a debug build"));
        assert!(release_only(false, Ok("debug\n".into())).unwrap_err().contains("the daemon is a debug build"));
        assert!(release_only(false, Err("old".into())).is_err());
        assert!(release_only(false, Ok("".into())).is_err());
    }

    #[test]
    fn the_plugin_measures_are_picked_by_name() {
        let only = |v: &str| parse(["--daemon", "/bin/sh", "--only", v].map(String::from));
        let o = only("host,echo-busy").unwrap();
        assert!(o.host && o.echo_busy && !o.rss && !o.echo && !o.flood);
        let o = only("echo").unwrap();
        assert!(!o.host && !o.echo_busy && o.echo);
        assert!(std::path::Path::new(PLUGIN_DIR).join("plugin.json").is_file(), "{PLUGIN_DIR}");
    }
}
