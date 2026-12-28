//! `aloft file`: shows one of the project's files in its window.
//!
//! ```text
//! aloft file open <path>[:<line>] [--project <path>]
//! ```
//!
//! A path is read from the current folder. A file whose own name ends in `:12` opens by that name; only when there is
//! none is `:12` a line. `open` prints `{"file": n, "path": "…"}`, with the line when one was given, or
//! `{"terminal": n, "path": "…"}` when the person's own command runs for it, which hears of no line; the path is the
//! file's in the project either way. A file already open is brought up. At a shell the file stays open. Typed in a shell
//! of agentloft's it comes in front of that shell while the person is still there; an agent's opens beside what the
//! person has in front. For a file outside the project, in a folder the person has not allowed yet, `open` prints a
//! second line, `{"waiting": "…", "folder": "…"}`: its pane asks them.
//!
//! Inside a tab (`AGENTLOFT_TOKEN`) the project is the tab's own, and `--project` is a usage error.
//!
//! Exit codes: 0 done, 1 the daemon refused or went away, 2 usage (nothing sent).

use std::path::{Component, Path, PathBuf};

use serde_json::json;

use crate::connect_as;
use crate::overlay::{project_of, request};

const USAGE: &str = "usage: aloft file open <path>[:<line>] [--project <path>]";

/// What the command line asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cmd {
    /// As typed, with the line if there is one.
    pub path: String,
    pub project: Option<PathBuf>,
}

/// Reads the arguments after `file`. Pure: nothing is read or sent. After `--` everything is a path.
pub fn parse(args: &[String]) -> Result<Cmd, String> {
    let (verb, rest) = args.split_first().ok_or(USAGE)?;
    if verb != "open" {
        return Err(USAGE.into());
    }
    let (mut path, mut project, mut plain) = (None, None, false);
    let mut it = rest.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--" if !plain => plain = true,
            "--project" if !plain && project.is_none() => {
                project = Some(PathBuf::from(it.next().ok_or("--project needs a folder")?));
            }
            option if !plain && option.starts_with("--") => {
                return Err(format!("unknown option {option}\n{USAGE}"));
            }
            _ if path.is_some() || arg.is_empty() => return Err(USAGE.into()),
            _ => path = Some(arg.clone()),
        }
    }
    Ok(Cmd { path: path.ok_or(USAGE)?, project })
}

/// The file `typed` names from `cwd`, and its line: the name as it is when there is such a file, else without a
/// trailing `:<line>`.
fn resolve(typed: &str, cwd: &Path) -> (PathBuf, Option<u32>) {
    let whole = cwd.join(typed);
    if !whole.exists()
        && let Some((path, line)) = typed.rsplit_once(':')
        && !path.is_empty()
        && line.bytes().all(|b| b.is_ascii_digit())
        && let Some(line) = line.parse().ok().filter(|n| *n > 0)
    {
        return (real(&cwd.join(path)), Some(line));
    }
    (real(&whole), None)
}

/// The path without `..` and links, as the disk has it; one that is not there without its `..` alone: the daemon says
/// what is wrong with it.
fn real(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| {
        path.components().fold(PathBuf::new(), |mut out, part| {
            match part {
                Component::ParentDir => drop(out.pop()),
                Component::CurDir => {}
                _ => out.push(part),
            }
            out
        })
    })
}

/// `aloft file ...` with the arguments after `file`, as the local shell (`token` empty) or a tab's agent. The line of
/// output goes to `out`, errors to stderr; answers the exit code.
pub async fn run(args: &[String], socket: &Path, token: &str, out: &mut dyn FnMut(&str)) -> i32 {
    let cmd = match parse(args) {
        Ok(cmd) if cmd.project.is_some() && !token.is_empty() => {
            Err("--project is for a shell: inside a tab the file opens in the tab's own project".to_string())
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
    let cwd = std::env::current_dir().map_err(|e| format!("the current folder: {e}"))?;
    let (path, line) = resolve(&cmd.path, &cwd);
    let path = path.to_str().ok_or("that path is not UTF-8")?;
    let (mut ws, welcome) = connect_as(socket, token).await?;
    let project = project_of(&mut ws, &welcome, cmd.project.as_deref()).await?;
    let mut params = json!({"project": project, "path": path});
    if let Some(line) = line {
        params["line"] = json!(line);
    }
    // What the person names stays open when they look at the next file; an agent's always does, and it may not ask.
    if welcome["principal"]["kind"] != "agent" {
        params["keep"] = json!(true);
    }
    let (opened, _) = request(&mut ws, "files.open", params).await?;
    let file = &opened["file"];
    let said = match line {
        _ if opened["kind"] == "terminal" => json!({"terminal": opened["terminal"], "path": opened["path"]}),
        Some(line) => json!({"file": file["id"], "path": file["path"], "line": line}),
        None => json!({"file": file["id"], "path": file["path"]}),
    };
    out(&said.to_string());
    if let Some(folder) = file["asks"].as_str() {
        out(&json!({"waiting": "the person is asked whether files from this folder may be shown", "folder": folder})
            .to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(a: &[&str]) -> Result<Cmd, String> {
        parse(&a.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn the_command_line_reads_as_documented() {
        let open = |path: &str, project: Option<&str>| Cmd { path: path.into(), project: project.map(PathBuf::from) };
        assert_eq!(read(&["open", "src/a.rs:12"]), Ok(open("src/a.rs:12", None)));
        assert_eq!(read(&["open", "--project", "/p", "a"]), Ok(open("a", Some("/p"))));
        assert_eq!(read(&["open", "--", "--a"]), Ok(open("--a", None)));
        for bad in [
            &[][..],
            &["show", "a"],
            &["open"],
            &["open", ""],
            &["open", "a", "b"],
            &["open", "--tab", "a"],
            &["open", "a", "--project"],
        ] {
            assert!(read(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn a_line_is_a_line_unless_a_file_has_that_name() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path().canonicalize().unwrap();
        std::fs::create_dir(root.join("sub")).unwrap();
        for name in ["a.rs", "log:12", "sub/b"] {
            std::fs::write(root.join(name), "").unwrap();
        }
        for (typed, path, line) in [
            ("a.rs", "a.rs", None),
            ("a.rs:7", "a.rs", Some(7)),
            ("log:12", "log:12", None),
            ("log:12:3", "log:12", Some(3)),
            ("../sub/b:1", "sub/b", Some(1)),
            ("../sub/.././a.rs", "a.rs", None),
            // No line, so the whole of it is a name, which the daemon finds or not.
            ("a.rs:0", "sub/a.rs:0", None),
            ("a.rs:x", "sub/a.rs:x", None),
            ("a.rs:99999999999", "sub/a.rs:99999999999", None),
            ("../../gone", "../gone", None),
        ] {
            let from = if typed.starts_with("..") || path.starts_with("sub/a") { "sub" } else { "" };
            let want = if path == "../gone" { root.parent().unwrap().join("gone") } else { root.join(path) };
            assert_eq!(resolve(typed, &root.join(from)), (want, line), "{typed}");
        }
        let whole = root.join("a.rs:4").display().to_string();
        assert_eq!(resolve(&whole, Path::new("/")), (root.join("a.rs"), Some(4)), "an absolute path");
    }
}
