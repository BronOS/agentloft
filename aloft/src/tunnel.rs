//! The two ends of the desktop app's SSH connection (design 018).
//!
//! ```text
//! aloft tunnel [--needs N] [--link]
//!                           on the server, run by the app through `ssh`: says where the daemon listens (with --link,
//!                           also a one-time link that lets the app in as you), then stays until its input closes
//! ```
//!
//! It answers in one line of JSON, so whatever a login script prints around it does no harm. The connection lasts as
//! long as the command does: the app closes its end, or goes away, and `ssh` ends.
//!
//! The other end is [`askpass`]: `ssh` runs `aloft` on the person's own computer to ask them something (`SSH_ASKPASS`),
//! and it passes the question to the app over the socket named in [`ASKPASS_VAR`]. An answer goes to `ssh` only: no
//! file, no argument, no environment.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;

use serde_json::{Value, json};

use crate::{call, connect};

pub const USAGE: &str = "usage: aloft tunnel [--needs N] [--link]   (run by the desktop app, over ssh)";
/// What this end can do for the app, one more with each thing the app came to need of it. An app that needs more is
/// refused as one that says something unknown is, with the usage and exit 2, and offers to update this end.
const SPEAKS: u32 = 1;
/// Set by the app for the `ssh` it starts: the socket its questions go to. `aloft` is then `ssh`'s askpass program.
pub const ASKPASS_VAR: &str = "AGENTLOFT_ASKPASS";
/// What `ssh` says a question is: nothing for a secret, `confirm` for a yes or no, `none` for a notice (touch your
/// security key) that it takes away itself.
const KIND_VAR: &str = "SSH_ASKPASS_PROMPT";
/// An answer longer than this is no answer.
const MAX_ANSWER: u64 = 16 * 1024;

/// `aloft tunnel <args>`: whether to make a link. `Err` is the usage.
pub fn parse(args: &[String]) -> Result<bool, String> {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let rest = match args.as_slice() {
        ["--needs", n, rest @ ..] if n.parse::<u32>().is_ok_and(|n| n <= SPEAKS) => rest,
        rest => rest,
    };
    match rest {
        [] => Ok(false),
        ["--link"] => Ok(true),
        _ => Err(USAGE.into()),
    }
}

/// The line the app reads: the daemon's port and its installation's id, and the link when asked for; or `error`, `notRunning` or `refused`.
pub async fn answer(socket: &Path, token: &str, link: bool) -> Value {
    let said = |error: &str, why: String| json!({"aloftTunnel": 1, "error": error, "why": why});
    let mut ws = match connect(socket, token).await {
        Ok(ws) => ws,
        Err(why) => return said("notRunning", why),
    };
    let mut line = match call(&mut ws, "network.get", json!({})).await {
        Ok(info) => json!({"aloftTunnel": 1, "port": info["settings"]["port"], "install": info["installId"]}),
        Err(why) => return said("refused", why),
    };
    if !link {
        return line;
    }
    match call(&mut ws, "access.pairLink", json!({"client": true})).await {
        Ok(made) => {
            line["link"] = made["link"].clone();
            line
        }
        Err(why) => said("refused", why),
    }
}

/// Asks the app at `socket` what `ssh` wants to know, and writes the answer to `out`. The exit code `ssh` reads: 0 for
/// an answer (or a yes), 1 for none.
pub fn askpass(socket: &Path, prompt: &str, kind: Option<&str>, out: &mut dyn Write) -> i32 {
    let ask = || -> std::io::Result<Option<String>> {
        let mut app = UnixStream::connect(socket)?;
        writeln!(app, "{}", json!({"prompt": prompt, "kind": kind.unwrap_or("")}))?;
        let mut line = String::new();
        std::io::Read::take(BufReader::new(app), MAX_ANSWER).read_line(&mut line)?;
        let answer: Value = serde_json::from_str(&line)?;
        Ok(answer["answer"].as_str().map(str::to_string))
    };
    match ask() {
        Ok(Some(answer)) if writeln!(out, "{answer}").and_then(|()| out.flush()).is_ok() => 0,
        _ => 1,
    }
}

/// `ssh`'s question from this process's own arguments and environment, when the app's `ssh` started it.
pub fn asked() -> Option<i32> {
    let socket = std::env::var_os(ASKPASS_VAR)?;
    let prompt = std::env::args().nth(1).unwrap_or_default();
    let kind = std::env::var(KIND_VAR).ok();
    Some(askpass(Path::new(&socket), &prompt, kind.as_deref(), &mut std::io::stdout()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;

    #[test]
    fn what_is_typed_is_read() {
        assert_eq!(parse(&[]), Ok(false));
        assert_eq!(parse(&["--link".into()]), Ok(true));
        let said = |line: &str| parse(&line.split(' ').map(String::from).collect::<Vec<_>>());
        assert_eq!((said("--needs 1"), said("--needs 1 --link")), (Ok(false), Ok(true)));
        for refused in ["now", "--needs", "--needs 2", "--needs 2 --link", "--needs x"] {
            assert_eq!(said(refused), Err(USAGE.into()), "{refused}");
        }
    }

    /// One question over a socket, answered with `reply`: the code, what `ssh` reads, and what the app was asked.
    fn one(reply: Option<&'static str>) -> (i32, String, Value) {
        let dir =
            std::path::PathBuf::from(format!("/tmp/aloft-ask-{}-{}", std::process::id(), reply.map_or(0, str::len)));
        std::fs::create_dir(&dir).unwrap();
        let socket = dir.join("s");
        let app = UnixListener::bind(&socket).unwrap();
        let answering = std::thread::spawn(move || {
            let (mut stream, _) = app.accept().unwrap();
            let mut line = String::new();
            BufReader::new(stream.try_clone().unwrap()).read_line(&mut line).unwrap();
            if let Some(reply) = reply {
                writeln!(stream, "{reply}").unwrap();
            }
            serde_json::from_str(&line).unwrap()
        });
        let mut out = Vec::new();
        let code = askpass(&socket, "x@y's password: ", Some("confirm"), &mut out);
        let asked = answering.join().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        (code, String::from_utf8(out).unwrap(), asked)
    }

    #[test]
    fn ssh_s_question_reaches_the_app_and_its_answer_only_ssh() {
        let (code, out, asked) = one(Some(r#"{"answer":"a \"b\" ü"}"#));
        assert_eq!((code, out.as_str()), (0, "a \"b\" ü\n"));
        assert_eq!(asked, json!({"prompt": "x@y's password: ", "kind": "confirm"}));
        for none in [Some(r#"{"answer":null}"#), Some("x"), None] {
            let (code, out, _) = one(none);
            assert_eq!((code, out.as_str()), (1, ""), "{none:?}");
        }
        assert_eq!(askpass(Path::new("/tmp/aloft-no-such-socket"), "x", None, &mut Vec::new()), 1);
    }
}
