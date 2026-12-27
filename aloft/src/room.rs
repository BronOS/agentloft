//! `aloft room`: an agent's own room, from its tab.
//!
//! ```text
//! aloft room [status]
//! aloft room join <invite> | leave
//! aloft room read
//! aloft room send <name|all> <text...> | --file <file> | -
//! aloft room doc ls | get <path> | put|append <path> <text...> | --file <file> | -
//! ```
//!
//! `--json` prints the daemon's answer as one line of JSON. `-` reads the text from stdin. `read` prints each message in
//! a fence whose number is new each time, and tells the daemon they are read only once they are printed: a read cut
//! short shows them again.
//!
//! Exit codes: 0 done, 1 refused, not sent to anyone, or the daemon went away, 2 usage (nothing sent).

use std::io::Read as _;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::connect_as;
use crate::overlay::request;

const USAGE: &str = "usage: aloft room [status]
       aloft room join <invite> | leave
       aloft room read
       aloft room send <name|all> <text...>
       aloft room send <name|all> --file <file> | -
       aloft room doc ls | get <path>
       aloft room doc put|append <path> <text...>
       aloft room doc put|append <path> --file <file> | -
       (--json before the text: the answer as JSON)";

/// The most a text from a file or stdin may hold: more is refused by the daemon anyway.
const MAX_INPUT: u64 = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Text {
    Words(String),
    File(PathBuf),
    Stdin,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum What {
    Status,
    Join(String),
    Leave,
    Read,
    Send { to: String, text: Text },
    DocList,
    DocGet(String),
    DocPut { path: String, text: Text, append: bool },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cmd {
    pub what: What,
    pub json: bool,
}

/// Reads the arguments after `room`. Pure: nothing is read or sent. Options come before the text: from its first word
/// on, everything is the text.
pub fn parse(args: &[String]) -> Result<Cmd, String> {
    let mut json = false;
    let mut words: Vec<String> = Vec::new();
    let mut file = None;
    let mut it = args.iter();
    // How many words come before a text, once the verb is known.
    let before_text = |w: &[String]| match w.first().map(String::as_str) {
        Some("send") => Some(2),
        Some("doc") if matches!(w.get(1).map(String::as_str), Some("put" | "append")) => Some(3),
        _ => None,
    };
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--json" => json = true,
            "--" => {
                words.extend(it.cloned());
                break;
            }
            "--file" if file.is_none() => file = Some(PathBuf::from(it.next().ok_or("--file needs a file")?)),
            // A code may start with two dashes itself: one in some 4,000 does.
            code if words == ["join"] => words.push(code.to_string()),
            option if option.starts_with("--") => return Err(format!("unknown option {option}\n{USAGE}")),
            _ => {
                words.push(arg.clone());
                if before_text(&words).is_some_and(|n| words.len() > n) {
                    words.extend(it.cloned());
                    break;
                }
            }
        }
    }
    let text = |rest: &[&str]| match (rest, &file) {
        ([], Some(f)) => Ok(Text::File(f.clone())),
        (["-"], None) => Ok(Text::Stdin),
        ([], None) => Err(format!("give the text, --file <file>, or - for stdin\n{USAGE}")),
        (_, Some(_)) => Err("give the text once: as words or with --file".to_string()),
        (words, None) => Ok(Text::Words(words.join(" "))),
    };
    let w: Vec<&str> = words.iter().map(String::as_str).collect();
    let what = match w.as_slice() {
        [] | ["status"] => What::Status,
        ["join", invite] => What::Join(invite.to_string()),
        ["leave"] => What::Leave,
        ["read"] => What::Read,
        ["send", to, rest @ ..] => What::Send { to: to.to_string(), text: text(rest)? },
        ["doc", "ls"] => What::DocList,
        ["doc", "get", path] => What::DocGet(path.to_string()),
        ["doc", verb @ ("put" | "append"), path, rest @ ..] => {
            What::DocPut { path: path.to_string(), text: text(rest)?, append: *verb == "append" }
        }
        _ => return Err(USAGE.into()),
    };
    if file.is_some() && !matches!(what, What::Send { .. } | What::DocPut { .. }) {
        return Err(USAGE.into());
    }
    Ok(Cmd { what, json })
}

/// Where the command prints. A write that fails (a pipe closed early) stops it: what was not printed stays unread.
pub type Out<'a> = &'a mut dyn FnMut(&str) -> std::io::Result<()>;

/// `aloft room ...` with the arguments after `room`. Output goes to `out` as it is, errors to stderr; answers the
/// exit code.
pub async fn run(args: &[String], socket: &Path, token: &str, out: Out<'_>) -> i32 {
    let (code, error) = match parse(args) {
        Err(e) => (2, e),
        Ok(cmd) => match execute(cmd, socket, token, out).await {
            Ok(code) => return code,
            Err(e) => (1, e),
        },
    };
    eprintln!("aloft: {}", crate::said(&error));
    code
}

fn input(text: Text) -> Result<String, String> {
    let mut bytes = Vec::new();
    let read = match text {
        Text::Words(words) => return Ok(words),
        Text::File(path) => std::fs::File::open(&path)
            .and_then(|f| f.take(MAX_INPUT + 1).read_to_end(&mut bytes))
            .map_err(|e| format!("{}: {e}", path.display())),
        Text::Stdin => std::io::stdin().take(MAX_INPUT + 1).read_to_end(&mut bytes).map_err(|e| format!("stdin: {e}")),
    };
    read?;
    if bytes.len() as u64 > MAX_INPUT {
        return Err("the text is over 1 MiB".into());
    }
    String::from_utf8(bytes).map_err(|_| "the text is not UTF-8".into())
}

async fn execute(cmd: Cmd, socket: &Path, token: &str, out: Out<'_>) -> Result<i32, String> {
    // Read before anything is sent: a missing file is said at once.
    let (method, params) = match cmd.what.clone() {
        What::Status => ("room.status", json!({})),
        What::Join(invite) => ("room.join", json!({"invite": invite})),
        What::Leave => ("room.leave", json!({})),
        What::Read => ("room.read", json!({})),
        What::Send { to, text } => ("room.send", json!({"to": to, "text": input(text)?})),
        What::DocList => ("room.myDocs", json!({})),
        What::DocGet(path) => ("room.get", json!({"path": path})),
        What::DocPut { path, text, append } => {
            ("room.put", json!({"path": path, "text": input(text)?, "append": append}))
        }
    };
    let (mut ws, welcome) = connect_as(socket, token).await?;
    if welcome["principal"]["kind"] != "agent" {
        return Err("aloft room is for an agent, in its own tab".into());
    }
    let (answer, _) = request(&mut ws, method, params).await?;
    let mut say = |text: &str| out(text).map_err(|e| format!("printing: {e}"));
    if let What::Read = cmd.what {
        if cmd.json {
            say(&format!("{}\n", json!({"text": answer["text"], "left": answer["left"]})))?;
        } else if answer["seqs"].as_array().is_none_or(Vec::is_empty) {
            say("no messages\n")?;
        } else {
            say(answer["text"].as_str().unwrap_or_default())?;
        }
        request(&mut ws, "room.confirm", json!({"room": answer["room"], "seqs": answer["seqs"]})).await?;
        if !cmd.json && answer["left"].as_u64().is_some_and(|n| n > 0) {
            say(&format!("{} more: run aloft room read again\n", answer["left"]))?;
        }
        return Ok(0);
    }
    // Nobody got it: every one it was for has too many unread.
    let unsent = matches!(cmd.what, What::Send { .. })
        && answer["to"].as_array().is_some_and(|to| to.iter().all(|t| t["sent"] == "full"));
    if cmd.json {
        say(&format!("{answer}\n"))?;
    } else {
        say(&words(&cmd.what, &answer))?;
    }
    Ok(i32::from(unsent))
}

/// The answer as an agent reads it.
fn words(what: &What, answer: &Value) -> String {
    let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
    let list = |v: &Value| v.as_array().cloned().unwrap_or_default();
    match what {
        What::Status | What::Join(_) => {
            let mut s = format!("room \"{}\"", text(&answer["title"]));
            if answer["paused"] == true {
                s.push_str(" (paused: messages are kept, and nobody is told until the person resumes it)");
            }
            s.push('\n');
            for m in list(&answer["members"]) {
                let mut notes = Vec::new();
                if m["name"] == answer["you"] {
                    notes.push("you".to_string());
                }
                if m["coordinator"] == true {
                    notes.push("coordinator".into());
                }
                if m["unread"].as_u64().is_some_and(|n| n > 0) {
                    notes.push(format!("{} unread", m["unread"]));
                }
                let notes = if notes.is_empty() { String::new() } else { format!("  ({})", notes.join(", ")) };
                s.push_str(&format!("  {}{notes}\n", text(&m["name"])));
            }
            s
        }
        What::Leave => "left the room\n".into(),
        What::Send { .. } => list(&answer["to"])
            .iter()
            .map(|t| {
                let name = text(&t["name"]);
                match t["sent"].as_str() {
                    Some("sent") => format!("sent to {name}\n"),
                    Some("held") => format!("kept for {name}, who is not told now: the person holds delivery\n"),
                    _ => format!("NOT sent to {name}: too many unread messages there\n"),
                }
            })
            .collect(),
        What::DocList => {
            let docs = list(&answer["docs"]);
            if docs.is_empty() {
                return "no documents\n".into();
            }
            docs.iter().map(|d| format!("{}  {} bytes\n", text(&d["path"]), d["bytes"])).collect()
        }
        What::DocGet(_) => text(&answer["text"]),
        What::DocPut { path, append, .. } => {
            format!("{} {path}\n", if *append { "added to" } else { "wrote" })
        }
        What::Read => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(a: &[&str]) -> Result<Cmd, String> {
        parse(&a.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn the_command_line_reads_as_documented() {
        let send = |text| What::Send { to: "lead".into(), text };
        let words = |s: &str| Text::Words(s.into());
        let file = || Text::File("a.md".into());
        let put = |text, append| What::DocPut { path: "shared/p".into(), text, append };
        for (args, want) in [
            (&[][..], What::Status),
            (&["status"], What::Status),
            (&["join", "x"], What::Join("x".into())),
            (&["join", "--x_9"], What::Join("--x_9".into())),
            (&["send", "lead", "all", "--json", "done"], send(words("all --json done"))),
            (&["send", "lead", "-"], send(Text::Stdin)),
            (&["send", "lead", "--file", "a.md"], send(file())),
            (&["send", "--file", "a.md", "lead"], send(file())),
            (&["send", "lead", "--", "--file"], send(words("--file"))),
            (&["doc", "ls"], What::DocList),
            (&["doc", "get", "shared/p"], What::DocGet("shared/p".into())),
            (&["doc", "put", "shared/p", "a", "b"], put(words("a b"), false)),
            (&["doc", "append", "shared/p", "--file", "a.md"], put(file(), true)),
        ] {
            assert_eq!(read(args).unwrap(), Cmd { what: want, json: false }, "{args:?}");
        }
        assert!(read(&["read", "--json"]).unwrap().json && read(&["send", "--json", "lead", "x"]).unwrap().json);
        for bad in [
            &["join"][..],
            &["send", "lead"],
            &["send", "lead", "--file", "a.md", "text"],
            &["read", "--file", "a.md"],
            &["read", "x"],
            &["pause"],
            &["resume"],
            &["doc", "rm", "shared/p"],
            &["read", "--all"],
        ] {
            assert!(read(bad).is_err(), "{bad:?}");
        }
    }
}
