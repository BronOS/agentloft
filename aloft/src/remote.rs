//! `aloft remote` and `aloft link`: reaching this daemon from elsewhere (design 017).
//!
//! ```text
//! aloft remote                    the network settings, and what the daemon listens on
//! aloft remote set [--listen <ip>] [--port <n>] [--allow <ips>|any] [--public-url <url>|none] [--yes]
//! aloft remote reset              back to this computer only
//! aloft remote test               whether the public URL reaches this daemon
//! aloft link [--yes]              a one-time link that lets another browser or app in as you
//! ```
//!
//! `set` and `link` say what they are about to do and ask first (`--yes` answers for a script). The daemon refuses them
//! to an agent, and to a shell in one of agentloft's own terminals, which it takes for that terminal's agent.

use std::io::Write;
use std::path::Path;
use std::time::Duration;

use serde_json::{Value, json};

use crate::plugin::Ask;
use crate::{call, call_with, connect, said};

const USAGE: &str = "usage: aloft remote [status] | reset | test
       aloft remote set [--listen <ip>] [--port <n>] [--allow <ips>|any] [--public-url <url>|none] [--yes]";
const LINK_USAGE: &str = "usage: aloft link [--yes]";
/// The test waits for the public URL, up to the daemon's own limit.
const TEST_WAIT: Duration = Duration::from_secs(25);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Cmd {
    Status,
    Set { changes: Vec<(&'static str, Value)>, yes: bool },
    Reset,
    Test,
    Link { yes: bool },
}

/// `aloft remote <args>`. `Err` is the usage.
pub fn parse(args: &[String]) -> Result<Cmd, String> {
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    let bad = || USAGE.to_string();
    match words.as_slice() {
        [] | ["status"] => Ok(Cmd::Status),
        ["reset"] => Ok(Cmd::Reset),
        ["test"] => Ok(Cmd::Test),
        ["set", rest @ ..] => {
            let (mut changes, mut yes) = (Vec::new(), false);
            let mut it = rest.iter();
            while let Some(flag) = it.next() {
                if *flag == "--yes" {
                    yes = true;
                    continue;
                }
                let value = *it.next().ok_or_else(bad)?;
                let empty = |word: &str| if value == word { json!("") } else { json!(value) };
                let change = match *flag {
                    "--listen" => ("listen", json!(value)),
                    "--port" => ("port", json!(value.parse::<u16>().map_err(|_| bad())?)),
                    "--allow" => ("allow", empty("any")),
                    "--public-url" => ("publicUrl", empty("none")),
                    _ => return Err(bad()),
                };
                if changes.iter().any(|(key, _)| *key == change.0) {
                    return Err(bad());
                }
                changes.push(change);
            }
            if changes.is_empty() { Err(bad()) } else { Ok(Cmd::Set { changes, yes }) }
        }
        _ => Err(bad()),
    }
}

/// `aloft link <args>`. `Err` is the usage.
pub fn parse_link(args: &[String]) -> Result<Cmd, String> {
    match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        [] => Ok(Cmd::Link { yes: false }),
        ["--yes"] => Ok(Cmd::Link { yes: true }),
        _ => Err(LINK_USAGE.into()),
    }
}

const NAMES: [(&str, &str, &str); 4] = [
    ("listen", "Listen address", ""),
    ("port", "Port", ""),
    ("allow", "Allowed IPs", "any"),
    ("publicUrl", "Public URL", "none"),
];

fn shown(value: &Value, empty: &str) -> String {
    match value.as_str() {
        Some("") => empty.into(),
        Some(text) => said(text),
        None => said(&value.to_string()),
    }
}

/// The settings and their state, as `aloft remote` prints them.
fn describe(info: &Value) -> String {
    let mut out = String::new();
    for (key, name, empty) in NAMES {
        out += &format!("{name:<16}{}\n", shown(&info["settings"][key], empty));
    }
    let (listen, port) = (shown(&info["settings"]["listen"], ""), &info["settings"]["port"]);
    out += &match info["state"]["kind"].as_str() {
        Some("waiting") => format!("Waiting for {listen}. Listening on localhost:{port} meanwhile.\n"),
        Some("failed") => {
            format!("{} Listening on localhost:{port}.\n", shown(&info["state"]["why"], "It could not listen there."))
        }
        _ => format!("Listening on {}:{port}.\n", if listen.contains(':') { format!("[{listen}]") } else { listen }),
    };
    out + &format!("Links start with {}\n", shown(&info["links"], ""))
}

/// What the daemon says when it refuses, with the likely reason.
pub(crate) fn explained(e: String) -> String {
    if e.starts_with("refused") {
        "refused: run this in a terminal outside agentloft. In one of its tabs it counts as that tab's agent.".into()
    } else {
        e
    }
}

pub(crate) fn agreed(yes: bool, question: &str, ask: &mut dyn Ask) -> Result<(), String> {
    if yes || ask.ask(question).ok_or("answer on a terminal, or add --yes")? {
        Ok(())
    } else {
        Err("nothing changed".into())
    }
}

/// A QR code's rows as half blocks, two rows a line, light on dark reversed so that it reads on either background:
/// the light squares are drawn, with a quiet zone around.
fn drawn(rows: &[String]) -> String {
    let width = rows.first().map_or(0, String::len) as isize;
    let light = |row: isize, col: isize| {
        let dark = row >= 0
            && col >= 0
            && rows.get(row as usize).and_then(|r| r.as_bytes().get(col as usize)).is_some_and(|b| *b == b'1');
        !dark
    };
    let mut out = String::new();
    let mut row = -2;
    while row < rows.len() as isize + 2 {
        // White on black, whatever the terminal's own colours are.
        out += "\x1b[97;40m";
        for col in -2..width + 2 {
            out.push(match (light(row, col), light(row + 1, col)) {
                (true, true) => '█',
                (true, false) => '▀',
                (false, true) => '▄',
                (false, false) => ' ',
            });
        }
        out += "\x1b[0m\n";
        row += 2;
    }
    out
}

pub async fn execute(
    cmd: Cmd,
    socket: &Path,
    token: &str,
    out: &mut dyn Write,
    colour: bool,
    ask: &mut dyn Ask,
) -> Result<(), String> {
    let mut ws = connect(socket, token).await?;
    let mut print = |text: &str| out.write_all(text.as_bytes()).and_then(|()| out.flush()).map_err(|e| e.to_string());
    match cmd {
        Cmd::Status => print(&describe(&call(&mut ws, "network.get", json!({})).await.map_err(explained)?)),
        Cmd::Reset => {
            let info = call(&mut ws, "network.reset", json!({})).await.map_err(explained)?;
            print(&describe(&info))
        }
        Cmd::Test => {
            let r = call_with(&mut ws, "network.test", json!({}), TEST_WAIT).await.map_err(explained)?;
            print(&format!("{}\n", shown(&r["message"], "")))?;
            // One that cannot be told from here is not called a failure.
            let failed = !matches!(r["kind"].as_str(), Some("works" | "unreachable"));
            if failed { Err("the public URL does not reach this agentloft".into()) } else { Ok(()) }
        }
        Cmd::Set { changes, yes } => {
            let now = call(&mut ws, "network.get", json!({})).await.map_err(explained)?["settings"].clone();
            let mut then = now.clone();
            for (key, value) in changes {
                then[key] = value;
            }
            let checked = call(&mut ws, "network.check", json!({"settings": then})).await.map_err(explained)?;
            let problems: Vec<String> =
                checked["problems"].as_array().into_iter().flatten().map(|p| shown(&p["message"], "")).collect();
            if !problems.is_empty() {
                return Err(problems.join("\n"));
            }
            let then = checked["settings"].clone();
            let differs: Vec<_> = NAMES.iter().filter(|(key, ..)| now[*key] != then[*key]).collect();
            if differs.is_empty() {
                return print("It is set so already.\n");
            }
            for (key, name, empty) in differs {
                print(&format!("{name:<16}{} -> {}\n", shown(&now[*key], empty), shown(&then[*key], empty)))?;
            }
            agreed(yes, "Change it?", ask)?;
            let info = call(&mut ws, "network.set", json!({"settings": then})).await.map_err(explained)?;
            print(&format!("\n{}", describe(&info)))
        }
        Cmd::Link { yes } => {
            print(
                "Whoever opens this link can use agentloft on this computer as you. It works once, for 10 minutes.\n",
            )?;
            agreed(yes, "Make it?", ask)?;
            let r = call(&mut ws, "access.pairLink", json!({"client": true})).await.map_err(explained)?;
            let link = shown(&r["link"], "");
            let rows: Vec<String> =
                r["qr"].as_array().into_iter().flatten().filter_map(|row| Some(row.as_str()?.to_string())).collect();
            if colour && !rows.is_empty() {
                print(&format!("\n{}", drawn(&rows)))?;
            }
            print(&format!("\n{link}\n"))?;
            if link.starts_with("http://localhost") {
                print(
                    "\nIt works on this computer only: agentloft listens on localhost. aloft remote set changes that.\n",
                )?;
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(words: &[&str]) -> Vec<String> {
        words.iter().map(|w| w.to_string()).collect()
    }

    #[test]
    fn what_is_typed_is_read() {
        assert_eq!(parse(&[]), Ok(Cmd::Status));
        assert_eq!(parse(&args(&["reset"])), Ok(Cmd::Reset));
        let set = ["set", "--listen", "0.0.0.0", "--port", "8000", "--allow", "any", "--public-url", "none", "--yes"];
        let changes =
            vec![("listen", json!("0.0.0.0")), ("port", json!(8000)), ("allow", json!("")), ("publicUrl", json!(""))];
        assert_eq!(parse(&args(&set)), Ok(Cmd::Set { changes, yes: true }));
        for wrong in [
            &["set"][..],
            &["set", "--yes"],
            &["set", "--port", "x"],
            &["set", "--port", "70000"],
            &["set", "--listen"],
            &["set", "--listen", "a", "--listen", "b"],
            &["set", "--tls", "on"],
            &["open"],
        ] {
            assert_eq!(parse(&args(wrong)), Err(USAGE.into()), "{wrong:?}");
        }
        assert_eq!(parse_link(&args(&["--yes"])), Ok(Cmd::Link { yes: true }));
        assert!(parse_link(&args(&["now"])).is_err());
    }

    #[test]
    fn a_code_is_drawn_two_rows_a_line_with_a_quiet_zone() {
        let lines: Vec<String> = drawn(&["10".into(), "01".into()])
            .lines()
            .map(|l| l.trim_start_matches("\x1b[97;40m").trim_end_matches("\x1b[0m").to_string())
            .collect();
        assert_eq!(lines, ["██████", "██▄▀██", "██████"]);
    }
}
