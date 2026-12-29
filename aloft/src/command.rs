//! A plugin's own command: `aloft <name> args...` when `<name>` is no core command. The daemon runs it in the plugin
//! (`command.run`) for this caller: inside a tab, that tab's agent and project; at a plain shell, the local shell and
//! the open project whose folder holds the current folder. stdin is sent only with `aloft --stdin <name>`, read to its
//! end (at most 1 MiB) before anything connects: a pipe that never closes, as a tool's shell gives, never holds a
//! command. Ctrl+C asks the daemon to abort the run; the exit code is the plugin's.
//!
//! An answer may have the command go on (ADR 0075, `goes_on.rs`): then what the caller typed after `--` runs here.
//!
//! What the plugin prints is made inert before it reaches the terminal: ESC, the C1 controls and every C0 control but
//! tab and newline are dropped, so a plugin cannot set the clipboard (`ESC]52;`), plant a link (`ESC]8;`) or move the
//! cursor over what the person reads.

use std::io::{Read, Write};
use std::path::Path;
use std::time::Duration;

use agentloft_protocol::CommandGoesOn;
use agentloft_protocol::plugin::own_command;
use futures_util::SinkExt;
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

use crate::{Ws, connect_as, describe, next};

/// The most stdin a command takes (design §16).
pub const MAX_STDIN: usize = 1024 * 1024;
/// A command's own limit (design §16) and what `aloft` waits past it.
const COMMAND_WAIT: Duration = Duration::from_secs(30 + 5);
/// The run's id on this connection.
const RUN: u32 = 1;

/// Whether `word` could name a plugin command: `[a-z][a-z0-9-]{0,31}`.
pub fn is_command_name(word: &str) -> bool {
    let b = word.as_bytes();
    !b.is_empty()
        && b.len() <= 32
        && b[0].is_ascii_lowercase()
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// `bytes` as text with what could act on a terminal dropped: ESC, C1 (U+0080 to U+009F) and C0 but tab and newline,
/// and DEL. Bytes that are not UTF-8 become U+FFFD.
pub fn inert(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).chars().filter(|&c| c == '\t' || c == '\n' || !(c.is_control())).collect()
}

/// stdin to its end, for `--stdin`: refused past [`MAX_STDIN`] before anything is sent.
pub fn read_stdin(stdin: &mut dyn Read) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    stdin.take(MAX_STDIN as u64 + 1).read_to_end(&mut buf).map_err(|e| format!("reading stdin: {e}"))?;
    if buf.len() > MAX_STDIN {
        return Err(format!("stdin is over {} MiB; pass a smaller input", MAX_STDIN >> 20));
    }
    Ok(buf)
}

/// The plugin commands the daemon knows for this caller (`command.list`), by name.
pub async fn list(ws: &mut Ws) -> Result<Vec<String>, String> {
    let result = crate::call(ws, "command.list", json!({})).await?;
    Ok(result["commands"]
        .as_array()
        .map(|a| a.iter().filter_map(|c| c["name"].as_str().map(str::to_string)).collect())
        .unwrap_or_default())
}

/// What a run printed, and its exit code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ran {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub code: i32,
    /// The caller's own command goes on with this.
    pub run: Option<CommandGoesOn>,
}

/// Runs `name` with `argv` through `ws`; `interrupt` resolving (Ctrl+C) sends `command.abort` once and waits for the
/// answer.
pub async fn run(
    ws: &mut Ws,
    name: &str,
    argv: &[String],
    stdin: Option<&[u8]>,
    cwd: &Path,
    interrupt: impl std::future::Future<Output = ()>,
) -> Result<Ran, String> {
    let mut params = json!({"run": RUN, "name": name, "argv": argv, "cwd": cwd.to_string_lossy()});
    if let Some(bytes) = stdin {
        params["stdin"] = json!(crate::base64::encode(bytes));
    }
    send(ws, json!({"type": "request", "id": 1, "method": "command.run", "params": params})).await?;
    tokio::pin!(interrupt);
    let mut aborted = false;
    let deadline = tokio::time::Instant::now() + COMMAND_WAIT;
    loop {
        let message = tokio::select! {
            m = next(ws, None) => m?,
            () = &mut interrupt, if !aborted => {
                aborted = true;
                send(ws, json!({"type": "request", "id": 2, "method": "command.abort", "params": {"run": RUN}})).await?;
                continue;
            }
            () = tokio::time::sleep_until(deadline) => return Err("the daemon did not answer".into()),
        };
        if message["id"] != 1 {
            continue;
        }
        let Some(result) = message.get("result").filter(|_| message["type"] == "response") else {
            return Err(describe(&message));
        };
        return ran(result);
    }
}

fn ran(result: &Value) -> Result<Ran, String> {
    let bytes = |key: &str| -> Result<Vec<u8>, String> {
        match result[key].as_str() {
            None => Ok(Vec::new()),
            Some(text) => {
                crate::base64::decode(text).ok_or_else(|| format!("the daemon sent {key} that is not base64"))
            }
        }
    };
    let code = result["code"].as_i64().and_then(|c| i32::try_from(c).ok()).ok_or("the daemon sent no exit code")?;
    let run = match result.get("run") {
        None | Some(Value::Null) => None,
        // The error of a value that is no string would quote it.
        Some(on) => {
            Some(serde_json::from_value(on.clone()).map_err(|_| "the daemon sent a command to run that is none")?)
        }
    };
    Ok(Ran { stdout: bytes("stdout")?, stderr: bytes("stderr")?, code, run })
}

async fn send(ws: &mut Ws, msg: Value) -> Result<(), String> {
    ws.send(Message::text(msg.to_string())).await.map_err(|e| format!("talking to the daemon: {e}"))
}

/// `aloft [--stdin] <name> args...`: `Ok(None)` when the daemon knows no command by that name (the caller prints
/// usage), else the exit code after the output was written, inert, to `out` and `err`. `stdin` is what
/// `--stdin` read, before anything connected; without it the command gets none, so a pipe that never closes (a tool's
/// shell) cannot hold it.
pub async fn fall_through(
    socket: &Path,
    token: &str,
    name: &str,
    argv: &[String],
    stdin: Option<Vec<u8>>,
    out: &mut dyn Write,
    err: &mut dyn Write,
) -> Result<Option<i32>, String> {
    if !is_command_name(name) {
        return Ok(None);
    }
    let (mut ws, _) = connect_as(socket, token).await?;
    if !list(&mut ws).await?.iter().any(|n| n == name) {
        let _ = ws.close(None).await;
        return Ok(None);
    }
    let cwd = std::env::current_dir().map_err(|e| format!("the current folder: {e}"))?;
    let interrupt = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    let ran = run(&mut ws, name, argv, stdin.as_deref(), &cwd, interrupt).await?;
    let _ = ws.close(None).await;
    let _ = out.write_all(inert(&ran.stdout).as_bytes());
    let _ = err.write_all(inert(&ran.stderr).as_bytes());
    let _ = out.flush();
    let Some(on) = ran.run else { return Ok(Some(ran.code)) };
    on.check(argv)?;
    let own = own_command(argv).ok_or("no command after --")?;
    crate::goes_on::run(own, &on, name, out, err).await.map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What a plugin prints cannot act on the terminal: OSC 52 (the clipboard), OSC 8 (links), CSI, C1 and C0 go;
    /// tab, newline and every script stay.
    #[test]
    fn plugin_output_is_inert() {
        let evil = "ok\x1b]52;c;cHduZWQ=\x07 link:\x1b]8;;https://x\x1b\\here\x1b]8;;\x1b\\ \x1b[2J\u{9b}31m\u{85}\r\x08\x7f end";
        assert_eq!(inert(evil.as_bytes()), "ok]52;c;cHduZWQ= link:]8;;https://x\\here]8;;\\ [2J31m end");
        assert_eq!(inert("a\tb\nc — ünïcode 日本".as_bytes()), "a\tb\nc — ünïcode 日本");
        assert_eq!(inert(&[b'a', 0x9b, b'b']), "a\u{fffd}b", "a raw C1 byte is not UTF-8: replaced, never passed");
    }

    #[test]
    fn stdin_is_capped() {
        assert_eq!(read_stdin(&mut &b"in"[..]), Ok(b"in".to_vec()));
        let exact = vec![b'x'; MAX_STDIN];
        assert_eq!(read_stdin(&mut &exact[..]).unwrap().len(), MAX_STDIN);
        let over = vec![b'x'; MAX_STDIN + 1];
        assert!(read_stdin(&mut &over[..]).is_err());
    }

    #[test]
    fn command_names() {
        for ok in ["note", "probe-hidden", "a1", "x"] {
            assert!(is_command_name(ok), "{ok}");
        }
        for bad in ["", "Note", "-x", "1a", "a_b", "a.b", &"a".repeat(33)] {
            assert!(!is_command_name(bad), "{bad}");
        }
    }

    #[test]
    fn an_answer_is_read() {
        let r = ran(&json!({"stdout": crate::base64::encode(b"hi\n"), "stderr": "", "code": 3})).unwrap();
        assert_eq!(r, Ran { stdout: b"hi\n".to_vec(), stderr: vec![], code: 3, run: None });
        assert!(ran(&json!({"stdout": "!!", "code": 0})).is_err());
        assert!(ran(&json!({"stdout": ""})).is_err());
    }
}
