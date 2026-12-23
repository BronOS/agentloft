//! `aloft browser`: shows a page in the project's window.
//!
//! ```text
//! aloft browser open [<url|file>] [--tab|--panel|--overlay] [--new] [--project <path>]
//! aloft browser reload|url|close [<page>] [--project <path>]
//! ```
//!
//! `open` prints `{"page": n, "address": "…"}`; a path is read from the current folder. An agent's next `open` shows in
//! the page it opened last, unless `--new`. When the person is asked about the file's folder first, a second line says
//! so. Without a page, the others mean the last one: an agent's own, or at a shell the project's. `url` prints the page
//! and its address, title and state.
//!
//! Inside a tab (`AGENTLOFT_TOKEN`) the project is the tab's own, and `--project` is a usage error.
//!
//! Exit codes: 0 done, 1 the daemon refused or went away, 2 usage (nothing sent).

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::connect_as;
use crate::overlay::{project_of, request};

const USAGE: &str = "usage: aloft browser open [<url|file>] [--tab|--panel|--overlay] [--new] [--project <path>]
       aloft browser reload|url|close [<page>] [--project <path>]";

/// What the command line asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cmd {
    pub what: What,
    pub project: Option<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum What {
    Open { address: String, place: Option<&'static str>, new: bool },
    Reload(Option<u32>),
    Url(Option<u32>),
    Close(Option<u32>),
}

/// Reads the arguments after `browser`. Pure: nothing is read or sent.
pub fn parse(args: &[String]) -> Result<Cmd, String> {
    let (verb, rest) = args.split_first().ok_or(USAGE)?;
    let open = verb == "open";
    let (mut subject, mut place, mut new, mut project) = (None, None, false, None);
    let mut it = rest.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--tab" | "--panel" | "--overlay" if open => {
                let asked = match arg.as_str() {
                    "--tab" => "tab",
                    "--panel" => "panel",
                    _ => "overlay",
                };
                if place.replace(asked).is_some() {
                    return Err("one of --tab, --panel and --overlay".into());
                }
            }
            "--new" if open => new = true,
            "--project" if project.is_none() => {
                project = Some(PathBuf::from(it.next().ok_or("--project needs a folder")?));
            }
            option if option.starts_with("--") => return Err(format!("unknown option {option}\n{USAGE}")),
            _ if subject.is_some() => return Err(USAGE.into()),
            _ => subject = Some(arg.clone()),
        }
    }
    let page = || {
        let number = |s: &String| s.parse::<u32>().map_err(|_| format!("not a page: {s}"));
        subject.as_ref().map(number).transpose()
    };
    let what = match verb.as_str() {
        "open" => What::Open { address: subject.unwrap_or_default(), place, new },
        "reload" => What::Reload(page()?),
        "url" => What::Url(page()?),
        "close" => What::Close(page()?),
        _ => return Err(USAGE.into()),
    };
    Ok(Cmd { what, project })
}

/// `aloft browser ...` with the arguments after `browser`, as the local shell (`token` empty) or a tab's agent. Lines
/// of output go to `out`, errors to stderr; answers the exit code.
pub async fn run(args: &[String], socket: &Path, token: &str, out: &mut dyn FnMut(&str)) -> i32 {
    let cmd = match parse(args) {
        Ok(cmd) if cmd.project.is_some() && !token.is_empty() => {
            Err("--project is for a shell: inside a tab the page opens in the tab's own project".to_string())
        }
        other => other,
    };
    let (code, error) = match cmd {
        Err(e) => (2, e),
        Ok(cmd) => match execute(cmd, socket, token, out).await {
            Ok(()) => return 0,
            Err(e) => (1, e),
        },
    };
    eprintln!("aloft: {}", crate::said(&error));
    code
}

async fn execute(cmd: Cmd, socket: &Path, token: &str, out: &mut dyn FnMut(&str)) -> Result<(), String> {
    let (mut ws, welcome) = connect_as(socket, token).await?;
    let project = project_of(&mut ws, &welcome, cmd.project.as_deref()).await?;
    let (method, page) = match cmd.what {
        What::Open { address, place, new } => {
            let cwd = std::env::current_dir().map_err(|e| format!("the current folder: {e}"))?;
            let mut params = json!({"project": project, "address": address, "cwd": cwd, "new": new});
            if let Some(place) = place {
                params["place"] = json!(place);
            }
            let (opened, _) = request(&mut ws, "browser.open", params).await?;
            let page = &opened["page"];
            out(&json!({"page": page["id"], "address": page["address"]}).to_string());
            if page["state"]["kind"] == "asksFolder" {
                let folder = &page["state"]["folder"];
                out(&json!({"waiting": "the person is asked whether pages may show this folder", "folder": folder})
                    .to_string());
            }
            return Ok(());
        }
        What::Reload(page) => ("browser.reload", page),
        What::Close(page) => ("browser.close", page),
        What::Url(page) => ("", page),
    };
    let (listed, _) = request(&mut ws, "browser.list", json!({"project": project})).await?;
    let pages = listed["pages"].as_array().ok_or("the daemon listed no pages")?;
    let found: Option<&Value> = match page {
        Some(id) => pages.iter().find(|p| p["id"] == id),
        None => pages.last(),
    };
    let found = found.ok_or(if token.is_empty() { "no such page" } else { "no such page of yours" })?;
    if method.is_empty() {
        let line = json!({
            "page": found["id"], "address": found["address"], "title": found["title"], "state": found["state"],
        });
        out(&line.to_string());
        return Ok(());
    }
    request(&mut ws, method, json!({"page": found["id"]})).await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(a: &[&str]) -> Result<Cmd, String> {
        parse(&a.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn the_command_line_reads_as_documented() {
        let open = |address: &str, place, new| What::Open { address: address.into(), place, new };
        for (args, want) in [
            (&["open", "mock/a.html"][..], open("mock/a.html", None, false)),
            (&["open", "--overlay", "localhost:5173", "--new"], open("localhost:5173", Some("overlay"), true)),
            (&["open"], open("", None, false)),
            (&["reload"], What::Reload(None)),
            (&["close", "3"], What::Close(Some(3))),
            (&["url", "4"], What::Url(Some(4))),
        ] {
            assert_eq!(read(args).unwrap(), Cmd { what: want, project: None }, "{args:?}");
        }
        assert_eq!(read(&["url", "--project", "/p"]).unwrap().project, Some(PathBuf::from("/p")));
        for bad in [
            &[][..],
            &["show"],
            &["open", "a", "b"],
            &["open", "a", "--tab", "--panel"],
            &["open", "a", "--big"],
            &["reload", "--new"],
            &["close", "x"],
            &["open", "--project"],
        ] {
            assert!(read(bad).is_err(), "{bad:?}");
        }
    }
}
