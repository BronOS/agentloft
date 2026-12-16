//! Prints a grid's snapshots at given byte offsets of a recorded fixture, for the fidelity harness (node) to compare
//! against xterm.js.
//!
//! Usage: `fidelity-snapshot [--grid alacritty|vt100] FIXTURE [OFFSET...]` (offsets from stdin when none are given).
//! With `--replies COLS ROWS` instead of a fixture, it feeds stdin to the grid and prints the grid's answers to the
//! queries in it (to compare them with xterm.js's).
//! An offset counts output bytes; a snapshot at k is taken after everything at k, resizes included. Output, per offset
//! in ascending order: offset u32, cols u16, rows u16, length u32 (all big-endian), then the snapshot's bytes.

use std::io::{self, Read, Write};
use std::process::ExitCode;

use agentloft_daemon::terminal::Grid;
use agentloft_daemon::terminal::fixture::{Fixture, Record};
use agentloft_daemon::terminal::grid;

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("fidelity-snapshot: {e}");
            ExitCode::from(2)
        }
    }
}

fn run() -> Result<(), String> {
    let mut args = std::env::args().skip(1).peekable();
    let mut grid_name = String::from("alacritty");
    if args.peek().map(String::as_str) == Some("--grid") {
        args.next();
        grid_name = args.next().ok_or("--grid needs a name")?;
    }
    let path = args.next().ok_or("usage: fidelity-snapshot [--grid NAME] FIXTURE [OFFSET...]")?;
    if path == "--replies" {
        let mut size = || args.next().and_then(|v| v.parse::<u16>().ok()).ok_or("--replies COLS ROWS");
        let (cols, rows) = (size()?, size()?);
        let mut grid = grid::by_name(&grid_name, cols, rows).ok_or_else(|| format!("no grid named {grid_name}"))?;
        let mut stream = Vec::new();
        io::stdin().read_to_end(&mut stream).map_err(|e| e.to_string())?;
        let replies = grid.feed(&stream);
        return io::stdout().write_all(&replies).map_err(|e| e.to_string());
    }
    let mut words: Vec<String> = args.collect();
    if words.is_empty() {
        let mut s = String::new();
        io::stdin().read_to_string(&mut s).map_err(|e| e.to_string())?;
        words = s.split_whitespace().map(String::from).collect();
    }
    let mut cuts: Vec<usize> =
        words.iter().map(|w| w.parse().map_err(|_| format!("not an offset: {w}"))).collect::<Result<_, _>>()?;
    cuts.sort_unstable();
    cuts.dedup();

    let bytes = std::fs::read(&path).map_err(|e| format!("{path}: {e}"))?;
    let fixture = Fixture::decode(&bytes).map_err(|e| format!("{path}: {e}"))?;
    let (cols, rows) = (fixture.header.cols, fixture.header.rows);
    let mut grid = grid::by_name(&grid_name, cols, rows).ok_or_else(|| format!("no grid named {grid_name}"))?;

    let mut out = io::BufWriter::new(io::stdout().lock());
    let mut next = cuts.into_iter().peekable();
    let mut pos = 0usize;
    let emit = |grid: &mut dyn Grid, at: usize, out: &mut dyn Write| -> io::Result<()> {
        let snapshot = grid.snapshot();
        let (cols, rows) = grid.size();
        out.write_all(&(at as u32).to_be_bytes())?;
        out.write_all(&cols.to_be_bytes())?;
        out.write_all(&rows.to_be_bytes())?;
        out.write_all(&(snapshot.len() as u32).to_be_bytes())?;
        out.write_all(&snapshot)
    };
    for record in &fixture.records {
        match record {
            Record::Resize { cols, rows } => grid.resize(*cols, *rows),
            Record::Output(chunk) => {
                // Everything at `pos` is done (the resizes there included): its snapshots first.
                while let Some(&k) = next.peek().filter(|&&k| k <= pos) {
                    emit(grid.as_mut(), k.max(pos), &mut out).map_err(|e| e.to_string())?;
                    next.next();
                }
                let end = pos + chunk.len();
                let mut fed = pos;
                while let Some(&k) = next.peek().filter(|&&k| k < end) {
                    grid.feed(&chunk[fed - pos..k - pos]);
                    fed = k;
                    emit(grid.as_mut(), k, &mut out).map_err(|e| e.to_string())?;
                    next.next();
                }
                grid.feed(&chunk[fed - pos..]);
                pos = end;
            }
        }
    }
    for k in next {
        if k <= pos {
            emit(grid.as_mut(), k, &mut out).map_err(|e| e.to_string())?;
        }
    }
    out.flush().map_err(|e| e.to_string())
}
