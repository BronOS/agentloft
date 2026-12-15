//! agentloft-bench: starts the release daemon and measures what a person feels, against budgets.
//!
//! - **Idle memory:** the daemon's resident memory with one idle shell and one attached viewer, after 5 s settled.
//! - **Echo:** one key in flight at a time into `cat`, timed from sending `terminal.input` to the output frame that
//!   holds its echo; letters a to z in turn, a newline every 64 keys, the first keys a warm-up left out.
//! - **Ping under a flood:** `system.ping` from a second connection while a viewer takes a terminal's flood of output.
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
use crate::daemon::{Daemon, PROJECT, TOKEN};
use crate::stats::{EchoModel, key, ms, percentile};

const USAGE: &str = "usage: agentloft-bench [--daemon <path>] [--only rss,echo,flood] [--rss-budget-mb <n>] \
[--echo-p99-ms <n>] [--echo-target-ms <n>] [--flood-ping-p99-ms <n>] [--time-limit-secs <n>] [--memory-cap-mb <n>]";

/// How long a measured sample may take before it counts as a failure.
const SAMPLE_DEADLINE: Duration = Duration::from_secs(2);
const ECHO_KEYS: usize = 1000;
const WARM_UP_KEYS: usize = 50;
const PINGS: usize = 200;
const SETTLE: Duration = Duration::from_secs(5);
const FLOOD: &str = "read go; seq 1 2000000";

struct Options {
    daemon: PathBuf,
    rss: bool,
    echo: bool,
    flood: bool,
    rss_budget_mb: f64,
    echo_p99_ms: f64,
    /// Shown beside the echo gate: the number aimed for on a person's machine.
    echo_target_ms: f64,
    /// Gates the ping under a flood only when given; otherwise it is reported.
    flood_ping_p99_ms: Option<f64>,
    time_limit: Duration,
    memory_cap_mb: u64,
}

fn parse(args: impl IntoIterator<Item = String>) -> Result<Options, String> {
    let beside = std::env::current_exe().ok().and_then(|exe| Some(exe.parent()?.join("agentloft-daemon")));
    let mut o = Options {
        daemon: beside.unwrap_or_else(|| PathBuf::from("agentloft-daemon")),
        rss: true,
        echo: true,
        flood: true,
        rss_budget_mb: 50.0,
        echo_p99_ms: 50.0,
        echo_target_ms: 10.0,
        flood_ping_p99_ms: None,
        time_limit: Duration::from_secs(300),
        memory_cap_mb: 1000,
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
                (o.rss, o.echo, o.flood) = (false, false, false);
                for name in list.split(',') {
                    match name {
                        "rss" => o.rss = true,
                        "echo" => o.echo = true,
                        "flood" => o.flood = true,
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
    let daemon = match Daemon::start(&options.daemon, options.time_limit, options.memory_cap_mb * 1024) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("agentloft-bench: {e}");
            return ExitCode::from(2);
        }
    };
    let mut passed = true;
    let mut ran = true;
    let measures: [(bool, &str); 3] = [(options.rss, "rss"), (options.echo, "echo"), (options.flood, "flood")];
    for (wanted, name) in measures {
        if !wanted {
            continue;
        }
        let outcome = match name {
            "rss" => idle_rss(&daemon, &options).await,
            "echo" => echo(&daemon, &options).await,
            _ => flood(&daemon, &options).await,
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
    drop(daemon);
    if !ran {
        ExitCode::from(2)
    } else if !passed {
        ExitCode::from(1)
    } else {
        ExitCode::SUCCESS
    }
}

fn verdict(pass: bool) -> &'static str {
    if pass { "pass" } else { "FAIL" }
}

async fn open(client: &mut Client, argv: &[&str]) -> Result<u32, String> {
    let opened =
        client.call("terminal.open", json!({"project": PROJECT, "argv": argv, "cols": 80, "rows": 24})).await?;
    opened.get("terminal").and_then(Value::as_u64).map(|t| t as u32).ok_or(format!("terminal.open answered {opened}"))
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
    let mut client = Client::connect(daemon.addr, TOKEN).await?;
    // A plain shell, not the login shell: the person's own startup files would change the number.
    let terminal = open(&mut client, &["/bin/sh"]).await?;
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

async fn echo(daemon: &Daemon, o: &Options) -> Outcome {
    let mut client = Client::connect(daemon.addr, TOKEN).await?;
    let terminal = open(&mut client, &["/bin/cat"]).await?;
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
            "echo p99: FAIL (key {i} not echoed within {} ms; a timed-out key counts as a failure)",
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
        "echo p99: {:.2} ms (p50 {:.2} ms, {} keys after {} warm-up, one in flight) (budget < {} ms, target < {} ms) {}",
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
    let mut viewer = Client::connect(daemon.addr, TOKEN).await?;
    let mut pinger = Client::connect(daemon.addr, TOKEN).await?;
    // The flood waits for a line, so it starts only once the viewer is attached.
    let terminal = open(&mut viewer, &["/bin/sh", "-c", FLOOD]).await?;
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
                println!("flood ping p99: FAIL (a ping took over {} ms)", SAMPLE_DEADLINE.as_millis());
                return Ok(false);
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
    let (budget, pass) = match o.flood_ping_p99_ms {
        Some(b) => (format!("budget < {b} ms"), ms(p99) < b),
        None => ("reported, target < 50 ms".to_string(), true),
    };
    let word = if o.flood_ping_p99_ms.is_some() { verdict(pass) } else { "report" };
    println!(
        "flood ping p99: {:.2} ms (p50 {:.2} ms, {} pings while a viewer took {:.1} MB of `seq 1 2000000`) ({budget}) {word}",
        ms(p99),
        ms(p50),
        samples.len(),
        flood_bytes as f64 / 1_048_576.0,
    );
    Ok(pass)
}
