//! `aloft plugin ...`: plugins from the command line, over the same methods the settings screens use.
//!
//! ```text
//! aloft plugin link <dir> [--project <folder>] [--yes] [--downgrade] [--old-data keep|delete] [--no-file-types]
//! aloft plugin install <https-url> <tag> [the same options]
//! aloft plugin list | status <id> | log <id> [--lines <n>] | restart <id>
//! aloft plugin enable|disable <id> [--project <folder>]
//! aloft plugin uninstall <id> [--delete-data]
//! ```
//!
//! `link` and `install` stage first and print what the plugin may do, in the daemon's words; then, on a terminal, ask
//! before approving (`--yes` answers for a script; the daemon still decides who may link). A downgrade and a plugin's
//! old data from another source are never passed silently: each needs its own flag or answer. The kinds of file a new
//! plugin would open from now on are a question of their own: a no, or `--no-file-types`, installs it without them, and
//! `--yes` alone takes them. The plugin is turned on
//! in the open project holding `--project` or the current folder, if one does. Without `--project`, `enable` and
//! `disable` act on every project that exists now.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Value, json};

use crate::command::inert;
use crate::{Ws, connect_as};

/// `plugin.stage`'s limit (git's 60 s plus the copy and checks) and what `aloft` waits past it.
const STAGE_WAIT: Duration = Duration::from_secs(90 + 5);
/// `plugin.approve`'s limit and what `aloft` waits past it.
const APPROVE_WAIT: Duration = Duration::from_secs(30 + 5);

pub const USAGE: &str =
    "usage: aloft plugin link <dir> [--project <folder>] [--yes] [--downgrade] [--old-data keep|delete]
                         [--no-file-types]
       aloft plugin install <https-url> <tag> [same options]
       aloft plugin list | status <id> | log <id> [--lines <n>] | restart <id>
       aloft plugin enable|disable <id> [--project <folder>]
       aloft plugin uninstall <id> [--delete-data]

  --yes            approve without asking, the kinds of file it opens included
  --no-file-types  files open as before; the plugin is only offered under \"Open with...\"";

/// What to do with a plugin's data from an earlier install of another source.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OldData {
    Keep,
    Delete,
}

/// The answers to an install's questions given up front.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Answers {
    pub project: Option<PathBuf>,
    pub yes: bool,
    pub downgrade: bool,
    pub old_data: Option<OldData>,
    /// It takes over no kind of file.
    pub no_file_types: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Cmd {
    Link { dir: PathBuf, answers: Answers },
    Install { url: String, tag: String, answers: Answers },
    List,
    Status { id: String },
    Log { id: String, lines: Option<u32> },
    Restart { id: String },
    Enable { id: String, on: bool, project: Option<PathBuf> },
    Uninstall { id: String, delete_data: bool },
}

/// `args` after `plugin`.
pub fn parse(args: &[String]) -> Result<Cmd, String> {
    let usage = || USAGE.to_string();
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    let (verb, rest) = words.split_first().ok_or_else(usage)?;
    let mut positional = Vec::new();
    let mut answers = Answers::default();
    let mut lines = None;
    let mut delete_data = false;
    let mut it = rest.iter();
    while let Some(&w) = it.next() {
        match w {
            "--project" if answers.project.is_none() => {
                answers.project = Some(PathBuf::from(it.next().ok_or_else(usage)?));
            }
            "--yes" if !answers.yes => answers.yes = true,
            "--downgrade" if !answers.downgrade => answers.downgrade = true,
            "--no-file-types" if !answers.no_file_types => answers.no_file_types = true,
            "--old-data" if answers.old_data.is_none() => {
                answers.old_data = Some(match it.next().copied() {
                    Some("keep") => OldData::Keep,
                    Some("delete") => OldData::Delete,
                    _ => return Err(usage()),
                });
            }
            "--lines" if lines.is_none() => {
                let n: u32 =
                    it.next().and_then(|n| n.parse().ok()).filter(|n| (1..=1000).contains(n)).ok_or_else(usage)?;
                lines = Some(n);
            }
            "--delete-data" if !delete_data => delete_data = true,
            w if w.starts_with('-') => return Err(usage()),
            w => positional.push(w.to_string()),
        }
    }
    let install_flags = answers != Answers::default();
    let only_project = answers.yes || answers.downgrade || answers.old_data.is_some() || answers.no_file_types;
    let cmd = match (*verb, positional.as_slice()) {
        ("link", [dir]) => Cmd::Link { dir: PathBuf::from(dir), answers },
        ("install", [url, tag]) => Cmd::Install { url: url.clone(), tag: tag.clone(), answers },
        ("list", []) if !install_flags => Cmd::List,
        ("status", [id]) if !install_flags => Cmd::Status { id: id.clone() },
        ("log", [id]) if !install_flags => Cmd::Log { id: id.clone(), lines },
        ("restart", [id]) if !install_flags => Cmd::Restart { id: id.clone() },
        ("enable" | "disable", [id]) if !only_project => {
            Cmd::Enable { id: id.clone(), on: *verb == "enable", project: answers.project }
        }
        ("uninstall", [id]) if !install_flags => Cmd::Uninstall { id: id.clone(), delete_data },
        _ => return Err(usage()),
    };
    let lines_ok = lines.is_none() || matches!(cmd, Cmd::Log { .. });
    let delete_ok = !delete_data || matches!(cmd, Cmd::Uninstall { .. });
    if lines_ok && delete_ok { Ok(cmd) } else { Err(usage()) }
}

/// One permission as a line (and its note), as the approval dialog draws it: `!` marks what runs as the person.
pub fn permission_lines(p: &Value) -> Vec<String> {
    let text: String = p["text"]
        .as_array()
        .map(|parts| {
            parts
                .iter()
                .map(|part| match part {
                    Value::String(s) => s.clone(),
                    other => format!("`{}`", other["code"].as_str().unwrap_or_default()),
                })
                .collect()
        })
        .unwrap_or_default();
    let mark = if p["tone"] == "run" { "!" } else { "-" };
    let new = if p["new"] == true { " (new)" } else { "" };
    let mut out = vec![inert(format!("  {mark} {text}{new}").as_bytes())];
    if let Some(more) = p["more"].as_str() {
        out.push(inert(format!("      {more}").as_bytes()));
    }
    out
}

/// What a stage says, for the person to read before approving.
pub fn staged_lines(staged: &Value) -> Vec<String> {
    let plugin = &staged["plugin"];
    let source = &staged["source"];
    let from = match source["kind"].as_str() {
        Some("linked") => format!("the folder {}", source["path"].as_str().unwrap_or_default()),
        Some(_) => format!(
            "{} at {} (commit {})",
            source["url"].as_str().unwrap_or_default(),
            source["tag"].as_str().unwrap_or_default(),
            source["commit"].as_str().unwrap_or_default()
        ),
        None => String::new(),
    };
    let mut out = vec![inert(
        format!(
            "{} {} ({}), from {from}",
            plugin["name"].as_str().unwrap_or_default(),
            plugin["version"].as_str().unwrap_or_default(),
            plugin["id"].as_str().unwrap_or_default()
        )
        .as_bytes(),
    )];
    if let Some(installed) = staged.get("installed").filter(|v| v.is_object()) {
        out.push(inert(format!("Installed now: {}", installed["version"].as_str().unwrap_or_default()).as_bytes()));
    }
    let perms = staged["permissions"].as_array().cloned().unwrap_or_default();
    out.push(
        if staged.get("installed").is_some_and(Value::is_object) { "New in this version:" } else { "It asks to:" }
            .into(),
    );
    if perms.is_empty() {
        out.push("  - nothing new".into());
    }
    out.extend(perms.iter().flat_map(permission_lines));
    if let Some(kept) = staged["kept"].as_array().filter(|k| !k.is_empty()) {
        out.push("Already allowed:".into());
        out.extend(kept.iter().flat_map(permission_lines));
    }
    if let Some(takes) = staged["takes"].as_array().filter(|t| !t.is_empty()) {
        out.push("From now on it:".into());
        out.extend(takes.iter().map(|t| inert(format!("  - {}", t.as_str().unwrap_or_default()).as_bytes())));
    }
    if staged["guestAware"] == Value::Bool(true) {
        out.push(GUESTS_LINE.into());
    }
    out
}

/// Not an ask: what the person may do with it later, project by project.
pub const GUESTS_LINE: &str = "It can be shown to guests you invite, in a project where you turn that on.";

/// Asks a yes/no question on the terminal; anything but y or yes is no.
pub trait Ask {
    /// `None` when there is no terminal to ask on.
    fn ask(&mut self, question: &str) -> Option<bool>;
}

/// The terminal: stdin and stderr, only when both are terminals.
pub struct Terminal;

impl Ask for Terminal {
    fn ask(&mut self, question: &str) -> Option<bool> {
        use std::io::IsTerminal;
        if !std::io::stdin().is_terminal() || !std::io::stderr().is_terminal() {
            return None;
        }
        eprint!("{question} [y/N] ");
        let _ = std::io::stderr().flush();
        let mut line = String::new();
        std::io::stdin().read_line(&mut line).ok()?;
        Some(matches!(line.trim().to_ascii_lowercase().as_str(), "y" | "yes"))
    }
}

/// The `plugin.approve` params for `staged`, after asking what the flags did not answer. `Err` when the person said
/// no, or a question could not be asked.
pub fn approval(
    staged: &Value,
    answers: &Answers,
    enable_in: Option<&str>,
    ask: &mut dyn Ask,
) -> Result<Value, String> {
    let mut params = json!({"stage": staged["stage"]});
    if let Some(project) = enable_in {
        params["enableIn"] = json!(project);
    }
    if staged["downgrade"] == true {
        let installed = staged["installed"]["version"].as_str().unwrap_or("the installed one");
        let yes = answers.downgrade
            || ask
                .ask(&format!("This is older than {installed}. Install the older version?"))
                .ok_or("this is a downgrade: add --downgrade to install it")?;
        if !yes {
            return Err("not installed".into());
        }
        params["downgrade"] = json!(true);
    }
    if let Some(old) = staged.get("oldData").filter(|v| v.is_object()) {
        let from = old["source"]["url"].as_str().or(old["source"]["path"].as_str()).unwrap_or("another source");
        let keep = match answers.old_data {
            Some(choice) => choice == OldData::Keep,
            None => ask
                .ask(&inert(
                    format!("Data and sign-ins from an earlier install ({from}) are kept. Let this one read them?")
                        .as_bytes(),
                ))
                .ok_or("it has data from another source: add --old-data keep or --old-data delete")?,
        };
        params["oldData"] = json!(if keep { "keep" } else { "delete" });
    }
    if staged["takes"].as_array().is_some_and(|t| !t.is_empty()) {
        let take = !answers.no_file_types
            && (answers.yes
                || ask
                    .ask("Open these files with it from now on? With a no it is still installed.")
                    .ok_or("approve on a terminal, or add --yes")?);
        if !take {
            params["openTypes"] = json!(false);
        }
    }
    let yes = answers.yes || ask.ask("Approve?").ok_or("approve on a terminal, or add --yes")?;
    if !yes {
        return Err("not installed".into());
    }
    Ok(params)
}

/// One request with its own wait.
async fn call(ws: &mut Ws, method: &str, params: Value, wait: Duration) -> Result<Value, String> {
    crate::call_with(ws, method, params, wait).await
}

/// The open project holding `path`, by the daemon's list.
async fn project_holding(ws: &mut Ws, path: &Path) -> Result<Option<String>, String> {
    let state = crate::call(ws, "state.sync", json!({})).await?;
    Ok(crate::overlay::holding(&state["projects"], path))
}

/// Runs `cmd`; lines go to `out`.
pub async fn execute(
    cmd: Cmd,
    socket: &Path,
    token: &str,
    out: &mut dyn Write,
    ask: &mut dyn Ask,
) -> Result<(), String> {
    let (mut ws, _) = connect_as(socket, token).await?;
    let mut say = |line: &str| {
        let _ = writeln!(out, "{line}");
    };
    match cmd {
        Cmd::Link { dir, answers } => {
            let dir = std::path::absolute(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
            let staged = call(&mut ws, "plugin.link", json!({"path": dir}), STAGE_WAIT).await?;
            install(&mut ws, &staged, &answers, &mut say, ask).await?;
        }
        Cmd::Install { url, tag, answers } => {
            let source = json!({"kind": "git", "url": url, "tag": tag});
            let staged = call(&mut ws, "plugin.stage", json!({"source": source}), STAGE_WAIT).await?;
            install(&mut ws, &staged, &answers, &mut say, ask).await?;
        }
        Cmd::List => {
            let list = crate::call(&mut ws, "plugin.list", json!({})).await?;
            let plugins = list["plugins"].as_array().cloned().unwrap_or_default();
            if plugins.is_empty() {
                say("no plugins installed");
            }
            for p in plugins {
                let on = p["on"].as_array().map_or(0, Vec::len);
                say(&inert(
                    format!(
                        "{}\t{}\t{}\ton in {on} project{}",
                        p["id"].as_str().unwrap_or_default(),
                        p["version"].as_str().unwrap_or_default(),
                        p["state"].as_str().unwrap_or_default(),
                        if on == 1 { "" } else { "s" }
                    )
                    .as_bytes(),
                ));
            }
        }
        Cmd::Status { id } => {
            let status = crate::call(&mut ws, "plugin.status", json!({"plugin": id})).await?;
            say(&inert(status.to_string().as_bytes()));
        }
        Cmd::Log { id, lines } => {
            let mut params = json!({"plugin": id});
            if let Some(n) = lines {
                params["lines"] = json!(n);
            }
            let log = crate::call(&mut ws, "plugin.log", params).await?;
            for line in log["lines"].as_array().into_iter().flatten() {
                say(&inert(line.as_str().unwrap_or_default().as_bytes()));
            }
        }
        Cmd::Restart { id } => {
            crate::call(&mut ws, "plugin.restart", json!({"plugin": id})).await?;
            say("restarted");
        }
        Cmd::Enable { id, on, project } => {
            let project = match project {
                Some(folder) => Some(
                    project_holding(&mut ws, &folder)
                        .await?
                        .ok_or_else(|| format!("no open project holds {}", folder.display()))?,
                ),
                None => None,
            };
            crate::call(&mut ws, "plugin.enable", json!({"plugin": id, "project": project, "on": on})).await?;
            say(match (on, project.is_some()) {
                (true, true) => "on in that project",
                (true, false) => "on in all current projects",
                (false, true) => "off in that project",
                (false, false) => "off in every project",
            });
        }
        Cmd::Uninstall { id, delete_data } => {
            crate::call(&mut ws, "plugin.uninstall", json!({"plugin": id, "deleteData": delete_data})).await?;
            say(if delete_data {
                "uninstalled; its data and sign-ins are deleted"
            } else {
                "uninstalled; its data and sign-ins are kept"
            });
        }
    }
    let _ = ws.close(None).await;
    Ok(())
}

async fn install(
    ws: &mut Ws,
    staged: &Value,
    answers: &Answers,
    say: &mut dyn FnMut(&str),
    ask: &mut dyn Ask,
) -> Result<(), String> {
    for line in staged_lines(staged) {
        say(&line);
    }
    let here = match &answers.project {
        Some(p) => p.clone(),
        None => std::env::current_dir().map_err(|e| format!("the current folder: {e}"))?,
    };
    let enable_in = project_holding(ws, &here).await?;
    if answers.project.is_some() && enable_in.is_none() {
        return Err(format!("no open project holds {}", here.display()));
    }
    let params = match approval(staged, answers, enable_in.as_deref(), ask) {
        Ok(params) => params,
        Err(e) => {
            let _ = crate::call(ws, "plugin.discard", json!({"stage": staged["stage"]})).await;
            return Err(e);
        }
    };
    let approved = call(ws, "plugin.approve", params, APPROVE_WAIT).await?;
    let plugin = &approved["plugin"];
    say(&inert(
        format!(
            "installed {} {}{}",
            plugin["id"].as_str().unwrap_or_default(),
            plugin["version"].as_str().unwrap_or_default(),
            if enable_in.is_some() { ", on in this project" } else { ", on in no project yet" }
        )
        .as_bytes(),
    ));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn the_verbs_parse() {
        assert_eq!(
            parse(&args(&["link", "dir", "--yes", "--project", "/p"])),
            Ok(Cmd::Link {
                dir: "dir".into(),
                answers: Answers { project: Some("/p".into()), yes: true, ..Answers::default() }
            })
        );
        assert_eq!(
            parse(&args(&["install", "https://x/y", "v1", "--old-data", "keep", "--downgrade"])),
            Ok(Cmd::Install {
                url: "https://x/y".into(),
                tag: "v1".into(),
                answers: Answers { downgrade: true, old_data: Some(OldData::Keep), ..Answers::default() }
            })
        );
        assert_eq!(parse(&args(&["list"])), Ok(Cmd::List));
        assert_eq!(parse(&args(&["log", "a.b", "--lines", "50"])), Ok(Cmd::Log { id: "a.b".into(), lines: Some(50) }));
        assert_eq!(
            parse(&args(&["disable", "a.b", "--project", "."])),
            Ok(Cmd::Enable { id: "a.b".into(), on: false, project: Some(".".into()) })
        );
        assert_eq!(
            parse(&args(&["uninstall", "a.b", "--delete-data"])),
            Ok(Cmd::Uninstall { id: "a.b".into(), delete_data: true })
        );
        for bad in [
            &["link"][..],
            &["link", "a", "b"],
            &["list", "--yes"],
            &["enable", "a", "--yes"],
            &["enable", "a", "--no-file-types"],
            &["log", "a", "--lines", "0"],
            &["log", "a", "--lines", "1001"],
            &["status", "a", "--delete-data"],
            &["link", "a", "--old-data", "maybe"],
            &["link", "a", "--yes", "--yes"],
            &["link", "a", "--force"],
            &["frob", "a"],
            &[],
        ] {
            assert!(parse(&args(bad)).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn words_are_drawn_from_the_daemons_permissions() {
        let staged = json!({
            "stage": "s1",
            "plugin": {"id": "dev.x", "name": "X\u{1b}[31m", "version": "1.0.0"},
            "source": {"kind": "git", "url": "https://h/r", "tag": "v1", "commit": "abc"},
            "permissions": [
                {"key": "run:git", "tone": "run", "text": ["Run ", {"code": "git"}, " as you, outside the sandbox"],
                 "more": "A program it runs can do anything you can.", "new": true},
                {"key": "net:h", "tone": "net", "text": ["Connect to ", {"code": "api.example.com"}]}
            ],
            "takes": ["Opens .sh files, instead of Shell"],
            "downgrade": false
        });
        assert_eq!(
            staged_lines(&staged),
            vec![
                "X[31m 1.0.0 (dev.x), from https://h/r at v1 (commit abc)",
                "It asks to:",
                "  ! Run `git` as you, outside the sandbox (new)",
                "      A program it runs can do anything you can.",
                "  - Connect to `api.example.com`",
                "From now on it:",
                "  - Opens .sh files, instead of Shell",
            ]
        );
    }

    struct Script(Vec<Option<bool>>, Vec<String>);

    impl Ask for Script {
        fn ask(&mut self, question: &str) -> Option<bool> {
            self.1.push(question.to_string());
            self.0.remove(0)
        }
    }

    #[test]
    fn a_downgrade_and_old_data_are_never_passed_silently() {
        let staged = json!({"stage": "s", "downgrade": true, "installed": {"version": "2.0.0"},
                            "oldData": {"source": {"kind": "git", "url": "https://other/r"}}});
        // No terminal and no flags: refused with what to add.
        let err =
            approval(&staged, &Answers { yes: true, ..Answers::default() }, None, &mut Script(vec![None], vec![]));
        assert!(err.unwrap_err().contains("--downgrade"));
        let flags = Answers { yes: true, downgrade: true, old_data: None, ..Answers::default() };
        let err = approval(&staged, &flags, None, &mut Script(vec![None], vec![]));
        assert!(err.unwrap_err().contains("--old-data"));
        // Flags answer everything: nothing is asked.
        let all = Answers { yes: true, downgrade: true, old_data: Some(OldData::Delete), ..Answers::default() };
        let mut script = Script(vec![], vec![]);
        let params = approval(&staged, &all, Some("p1"), &mut script).unwrap();
        assert_eq!(params, json!({"stage": "s", "enableIn": "p1", "downgrade": true, "oldData": "delete"}));
        // On a terminal each is asked, in order; a no stops it.
        let mut script = Script(vec![Some(true), Some(true), Some(false)], vec![]);
        assert!(approval(&staged, &Answers::default(), None, &mut script).is_err());
        assert_eq!(script.1.len(), 3);
        assert!(script.1[0].contains("older than 2.0.0") && script.1[1].contains("https://other/r"));
    }

    /// The kinds of file are a question of their own: a no, or the flag, still installs.
    #[test]
    fn a_plugin_is_installed_without_the_files_it_would_open() {
        let staged = json!({"stage": "s", "downgrade": false, "takes": ["Opens .sh files, instead of Shell"]});
        let took = |answers: &Answers, said: &[bool]| {
            let mut script = Script(said.iter().copied().map(Some).collect(), vec![]);
            let params = approval(&staged, answers, None, &mut script).unwrap();
            assert!(script.0.is_empty(), "asked all: {:?}", script.1);
            params.get("openTypes") != Some(&json!(false))
        };
        assert!(took(&Answers::default(), &[true, true]));
        assert!(!took(&Answers::default(), &[false, true]));
        assert!(took(&Answers { yes: true, ..Answers::default() }, &[]));
        let Ok(Cmd::Link { answers, .. }) = parse(&args(&["link", "d", "--no-file-types"])) else { panic!("parses") };
        assert!(!took(&answers, &[true]));
        assert!(!took(&Answers { yes: true, ..answers }, &[]));
        assert!(USAGE.contains("--no-file-types  files open as before"));
        // An update takes none: nothing to ask, and nothing to say no to.
        let update = json!({"stage": "s", "downgrade": false});
        let flag = Answers { yes: true, no_file_types: true, ..Answers::default() };
        assert_eq!(approval(&update, &flag, None, &mut Script(vec![], vec![])), Ok(json!({"stage": "s"})));
    }

    /// Being shown to guests is said on its own line, after what it asks.
    #[test]
    fn guests_are_said_apart_from_the_asks() {
        let staged = json!({
            "plugin": {"id": "dev.x", "name": "X", "version": "1.0.0"},
            "source": {"kind": "linked", "path": "/p"},
            "permissions": [],
            "downgrade": false,
            "guestAware": true
        });
        let lines = staged_lines(&staged);
        assert_eq!(&lines[1..], ["It asks to:", "  - nothing new", GUESTS_LINE], "{lines:?}");
        assert!(!staged_lines(&json!({"permissions": [], "downgrade": false})).contains(&GUESTS_LINE.to_string()));
    }

    #[test]
    fn approval_needs_a_yes() {
        let staged = json!({"stage": "s", "downgrade": false});
        assert!(approval(&staged, &Answers::default(), None, &mut Script(vec![None], vec![])).is_err());
        assert!(approval(&staged, &Answers::default(), None, &mut Script(vec![Some(false)], vec![])).is_err());
        let ok = approval(&staged, &Answers::default(), None, &mut Script(vec![Some(true)], vec![])).unwrap();
        assert_eq!(ok, json!({"stage": "s"}));
    }
}
