//! `aloft secrets`: where the key is that seals what plugins keep secret (ADR 0076).
//!
//! ```text
//! aloft secrets                                    where the key is, and whether the store is open
//! aloft secrets unlock                             try a locked store again
//! aloft secrets migrate keychain|keyfile [--yes]   move the key; the secrets stay
//! ```
//!
//! The daemon lets the local shell alone move the key: never an agent, nor a shell in one of agentloft's own terminals.

use std::io::Write;
use std::path::Path;
use std::time::Duration;

use serde_json::{Value, json};

use crate::plugin::Ask;
use crate::remote::{agreed, explained};
use crate::{call, call_with, connect};

const USAGE: &str = "usage: aloft secrets [status] | unlock
       aloft secrets migrate keychain|keyfile [--yes]";
/// The system may ask the person first; the daemon's own limit is shorter.
const MOVE_WAIT: Duration = Duration::from_secs(130);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Cmd {
    Status,
    Unlock,
    Migrate { keychain: bool, yes: bool },
}

/// `aloft secrets <args>`. `Err` is the usage.
pub fn parse(args: &[String]) -> Result<Cmd, String> {
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    let (to, yes) = match words.as_slice() {
        [] | ["status"] => return Ok(Cmd::Status),
        ["unlock"] => return Ok(Cmd::Unlock),
        ["migrate", to] => (*to, false),
        ["migrate", to, "--yes"] | ["migrate", "--yes", to] => (*to, true),
        _ => return Err(USAGE.into()),
    };
    match to {
        "keychain" => Ok(Cmd::Migrate { keychain: true, yes }),
        "keyfile" => Ok(Cmd::Migrate { keychain: false, yes }),
        _ => Err(USAGE.into()),
    }
}

fn describe(info: &Value) -> String {
    let place = match info["backend"].as_str() {
        Some("keychain") => "The key to your plugins' secrets is in this computer's keychain.",
        _ => "The key to your plugins' secrets is a file in agentloft's data folder.",
    };
    let state = match info["why"].as_str() {
        None => "The secrets are open.",
        Some("asking") => "Locked: the system is asking for your permission, on the screen of agentloft's computer.",
        Some("refused") => "Locked: the keychain refused the key. Try again with aloft secrets unlock.",
        Some("missing") => "Locked: the key is gone, and nothing else opens the secrets.",
        Some(_) => "Locked: the key does not open the secrets, or their file is damaged.",
    };
    format!("{place}\n{state}\n")
}

pub async fn execute(
    cmd: Cmd,
    socket: &Path,
    token: &str,
    out: &mut dyn Write,
    ask: &mut dyn Ask,
) -> Result<(), String> {
    let mut ws = connect(socket, token).await?;
    let mut print = |text: &str| out.write_all(text.as_bytes()).and_then(|()| out.flush()).map_err(|e| e.to_string());
    match cmd {
        Cmd::Status => {
            let list = call(&mut ws, "plugin.list", json!({})).await.map_err(explained)?;
            print(&describe(&list["secrets"]))
        }
        Cmd::Unlock => print(&describe(&call(&mut ws, "secrets.unlock", json!({})).await.map_err(explained)?)),
        Cmd::Migrate { keychain, yes } => {
            let to = if keychain { "keychain" } else { "keyfile" };
            let now = call(&mut ws, "plugin.list", json!({})).await.map_err(explained)?["secrets"].clone();
            if now["backend"] == to {
                return print("It is there already.\n");
            }
            print(if keychain {
                "The key to your plugins' secrets moves into this computer's keychain. The secrets themselves stay.\n\
                 A copy of agentloft's data folder, such as a backup, then opens them only together with that keychain.\n"
            } else {
                "The key to your plugins' secrets moves into a file in agentloft's data folder. The secrets themselves stay.\n\
                 Whoever has a copy of that folder can then open them.\n"
            })?;
            agreed(yes, "Move it?", ask)?;
            let info = call_with(&mut ws, "secrets.migrate", json!({"to": to}), MOVE_WAIT).await.map_err(explained)?;
            print(&format!("\n{}", describe(&info)))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_typed_is_read() {
        let read = |words: &str| parse(&words.split_whitespace().map(String::from).collect::<Vec<_>>());
        assert_eq!(read(""), Ok(Cmd::Status));
        assert_eq!(read("unlock"), Ok(Cmd::Unlock));
        assert_eq!(read("migrate keychain"), Ok(Cmd::Migrate { keychain: true, yes: false }));
        assert_eq!(read("migrate keyfile --yes"), Ok(Cmd::Migrate { keychain: false, yes: true }));
        for wrong in ["migrate", "migrate vault", "migrate --yes", "open"] {
            assert_eq!(read(wrong), Err(USAGE.into()), "{wrong}");
        }
    }
}
