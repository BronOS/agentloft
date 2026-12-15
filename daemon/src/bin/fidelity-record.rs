//! Records a fixture for the fidelity harness: runs a program on a real pty, types a script of keys into it, and
//! writes what it printed, chunk by chunk, with the resizes (format in `terminal::fixture`). The program's queries
//! are answered as the daemon answers them, so it behaves as it will under agentloft. Run by hand, once per fixture.
//!
//! Usage: `fidelity-record --out FILE [--cols 80] [--rows 24] [--keys FILE] [--max-secs 60] [--note TEXT] -- ARGV...`
//!
//! Keys file, one step per line (`#` starts a comment):
//! - `send TEXT`: type TEXT; `\\e`, `\\r`, `\\n`, `\\t`, `\\xNN` and `\\\\` are escapes;
//! - `expect TEXT`: wait (at most 30 s) until the screen shows TEXT;
//! - `sleep MS`;
//! - `resize COLS ROWS`.
//!
//! The recording ends when the program exits, or after --max-secs, when its process group is killed.

use std::io::{Read, Write};
use std::process::ExitCode;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use agentloft_daemon::terminal::fixture::{Fixture, Header, Record};
use agentloft_daemon::terminal::grid::AlacrittyGrid;
use agentloft_daemon::terminal::pty::PortablePtyBackend;
use agentloft_daemon::terminal::{Grid, PtyBackend, SpawnSpec, child_env};

const EXPECT_DEADLINE: Duration = Duration::from_secs(30);

struct Args {
    out: String,
    cols: u16,
    rows: u16,
    keys: Vec<String>,
    max: Duration,
    note: String,
    argv: Vec<String>,
}

fn main() -> ExitCode {
    match parse().and_then(record) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("fidelity-record: {e}");
            ExitCode::from(2)
        }
    }
}

fn parse() -> Result<Args, String> {
    let mut a = Args {
        out: String::new(),
        cols: 80,
        rows: 24,
        keys: Vec::new(),
        max: Duration::from_secs(60),
        note: String::new(),
        argv: Vec::new(),
    };
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut value = |name: &str| it.next().ok_or(format!("{name} needs a value"));
        match arg.as_str() {
            "--out" => a.out = value("--out")?,
            "--cols" => a.cols = value("--cols")?.parse().map_err(|_| "--cols: a number")?,
            "--rows" => a.rows = value("--rows")?.parse().map_err(|_| "--rows: a number")?,
            "--keys" => {
                let path = value("--keys")?;
                let text = std::fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))?;
                a.keys = text
                    .lines()
                    .map(str::trim)
                    .filter(|l| !l.is_empty() && !l.starts_with('#'))
                    .map(String::from)
                    .collect();
            }
            "--max-secs" => {
                a.max = Duration::from_secs(value("--max-secs")?.parse().map_err(|_| "--max-secs: a number")?)
            }
            "--note" => a.note = value("--note")?,
            "--" => {
                a.argv = it.by_ref().collect();
                break;
            }
            other => return Err(format!("unknown argument {other}")),
        }
    }
    if a.out.is_empty() || a.argv.is_empty() {
        return Err("usage: fidelity-record --out FILE [options] -- ARGV...".into());
    }
    Ok(a)
}

fn unescape(s: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            let mut buf = [0u8; 4];
            out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
            continue;
        }
        match chars.next() {
            Some('e') => out.push(0x1b),
            Some('r') => out.push(b'\r'),
            Some('n') => out.push(b'\n'),
            Some('t') => out.push(b'\t'),
            Some('\\') => out.push(b'\\'),
            Some('x') => {
                let hex: String = chars.by_ref().take(2).collect();
                out.push(u8::from_str_radix(&hex, 16).map_err(|_| format!("bad \\x escape in {s:?}"))?);
            }
            other => return Err(format!("unknown escape \\{other:?} in {s:?}")),
        }
    }
    Ok(out)
}

fn record(a: Args) -> Result<(), String> {
    let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
    let env: Vec<(String, String)> = std::env::vars().collect();
    let spec = SpawnSpec { argv: Some(a.argv.clone()), cwd, cols: a.cols, rows: a.rows, env: child_env(&env) };
    let mut process = PortablePtyBackend.spawn(&spec).map_err(|e| format!("spawn: {e}"))?;
    let mut reader = process.reader();
    let mut writer = process.writer();
    let kill = process.killer();
    let wait = process.waiter();
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });

    let mut grid = AlacrittyGrid::new(a.cols, a.rows);
    let mut records = Vec::new();
    let started = Instant::now();
    let mut steps = a.keys.iter();
    let mut waiting: Option<(String, Instant)> = None;
    let mut sleeping_until: Option<Instant> = None;
    let mut ended = false;
    while !ended && started.elapsed() < a.max {
        match rx.recv_timeout(Duration::from_millis(10)) {
            Ok(chunk) => {
                let replies = grid.feed(&chunk);
                if !replies.is_empty() {
                    writer.write_all(&replies).map_err(|e| e.to_string())?;
                }
                records.push(Record::Output(chunk));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => ended = true,
        }
        if let Some((text, since)) = &waiting {
            if grid.screen_text().contains(text.as_str()) {
                waiting = None;
            } else if since.elapsed() > EXPECT_DEADLINE {
                let _ = kill.hangup(false).and_then(|()| kill.finish(false));
                return Err(format!("timed out waiting for {text:?}; the screen:\n{}", grid.screen_text()));
            } else {
                continue;
            }
        }
        if sleeping_until.is_some_and(|t| Instant::now() < t) {
            continue;
        }
        sleeping_until = None;
        let Some(step) = steps.next() else { continue };
        let (verb, rest) = step.split_once(' ').unwrap_or((step.as_str(), ""));
        match verb {
            "send" => writer.write_all(&unescape(rest)?).map_err(|e| e.to_string())?,
            "expect" => waiting = Some((rest.to_string(), Instant::now())),
            "sleep" => {
                let ms: u64 = rest.parse().map_err(|_| format!("sleep: {rest:?}"))?;
                sleeping_until = Some(Instant::now() + Duration::from_millis(ms));
            }
            "resize" => {
                let (c, r) = rest.split_once(' ').ok_or("resize COLS ROWS")?;
                let (cols, rows): (u16, u16) =
                    (c.parse().map_err(|_| "resize: cols")?, r.parse().map_err(|_| "resize: rows")?);
                process.resize(cols, rows).map_err(|e| e.to_string())?;
                grid.resize(cols, rows);
                records.push(Record::Resize { cols, rows });
            }
            other => return Err(format!("unknown step {other:?}")),
        }
    }
    if !ended {
        eprintln!("fidelity-record: {:?} passed, killing the program", a.max);
        let _ = kill.hangup(false).and_then(|()| kill.finish(false));
    }
    let status = wait().map_err(|e| e.to_string())?;
    let header = Header { cols: a.cols, rows: a.rows, argv: a.argv, note: a.note };
    let fixture = Fixture { header, records };
    let bytes = fixture.encode();
    std::fs::write(&a.out, &bytes).map_err(|e| format!("{}: {e}", a.out))?;
    eprintln!(
        "fidelity-record: {} records, {} output bytes, exit {status:?}, wrote {}",
        fixture.records.len(),
        fixture.output().len(),
        a.out
    );
    Ok(())
}
