//! `aloft overlay`: opens a program in an overlay over its project's window, and with `--wait` hears how it ends.
//!
//! ```text
//! aloft overlay [--size 80] [--title "Review"] [--project <path>] [--wait [--button id=Label]...] -- <argv...>
//! aloft overlay [...] --agent claude [--model opus] [--effort high]
//! aloft overlay close <terminal>
//! ```
//!
//! It prints `{"terminal": n}` and returns; the program goes on. With `--wait` it stays connected and prints one line
//! more, `{"code": n}` when the program ends (`null` for a signal) or `{"button": "id"}` when a person presses one of
//! its buttons, then exits 0: a caller such as an agent's shell reads the output only when the command ends. A press does
//! not end the program (it goes on without the buttons); `aloft overlay close` does. `--wait` is the one wait in
//! `aloft` without a time limit: it ends with the program, the daemon or the caller.
//!
//! Inside a tab (`AGENTLOFT_TOKEN`) the project is the tab's own, and `--project` is a usage error. At a plain shell it
//! is the open project whose folder holds `--project` or the current folder, the deepest one. The argv goes to the daemon
//! as a list and reaches the program as it is, never through a shell.
//!
//! Exit codes: 0 done, 1 the daemon refused or went away, 2 usage (nothing sent).

use std::path::{Path, PathBuf};
use std::time::Duration;

use agentloft_protocol::{AgentId, Button, Launch, TerminalId};
use futures_util::SinkExt;
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

use crate::{Ws, connect_as, next};

/// Every wait on the daemon but `--wait`'s.
const ANSWER_WAIT: Duration = Duration::from_secs(10);

/// What the command line asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Cmd {
    Open(Open),
    Close(TerminalId),
}

/// `aloft overlay ... -- <argv>` or `--agent`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Open {
    pub launch: Launch,
    pub title: Option<String>,
    /// Percent of the window, 40 to 100; absent, the `overlaySize` setting.
    pub size: Option<u8>,
    pub project: Option<PathBuf>,
    pub wait: bool,
    pub buttons: Vec<Button>,
}

/// Reads the arguments after `overlay`. Pure: nothing is read or sent.
pub fn parse(args: &[String]) -> Result<Cmd, String> {
    if args.first().map(String::as_str) == Some("close") {
        return match &args[1..] {
            [n] => n.parse().map(|n| Cmd::Close(TerminalId(n))).map_err(|_| format!("not a terminal: {n}")),
            _ => Err("usage: aloft overlay close <terminal>".into()),
        };
    }
    let (options, argv) = match args.iter().position(|a| a == "--") {
        Some(i) => (&args[..i], Some(&args[i + 1..])),
        None => (args, None),
    };
    let mut open = Open { launch: Launch::Shell, title: None, size: None, project: None, wait: false, buttons: vec![] };
    let (mut agent, mut model, mut effort) = (None, None, None);
    let mut it = options.iter();
    while let Some(option) = it.next() {
        let mut value = |what: &str| it.next().cloned().ok_or_else(|| format!("{option} needs {what}"));
        let once = |slot: bool| if slot { Err(format!("{option} is given twice")) } else { Ok(()) };
        match option.as_str() {
            "--size" => {
                once(open.size.is_some())?;
                let size = value("a size")?;
                match size.parse::<u8>() {
                    Ok(n) if (40..=100).contains(&n) => open.size = Some(n),
                    _ => return Err(format!("--size is 40 to 100, not {size}")),
                }
            }
            "--title" => {
                once(open.title.is_some())?;
                open.title = Some(value("a title")?);
            }
            "--project" => {
                once(open.project.is_some())?;
                open.project = Some(PathBuf::from(value("a folder")?));
            }
            "--wait" => {
                once(open.wait)?;
                open.wait = true;
            }
            "--button" => {
                let button = value("id=Label")?;
                let Some((id, label)) =
                    button.split_once('=').filter(|(id, label)| !id.is_empty() && !label.is_empty())
                else {
                    return Err(format!("--button is id=Label, not {button}"));
                };
                open.buttons.push(Button {
                    id: id.into(),
                    label: label.into(),
                    icon: None,
                    pressed: None,
                    disabled: None,
                });
            }
            "--agent" => {
                once(agent.is_some())?;
                agent = Some(value("an agent")?);
            }
            "--model" => {
                once(model.is_some())?;
                model = Some(value("a model")?);
            }
            "--effort" => {
                once(effort.is_some())?;
                effort = Some(value("an effort")?);
            }
            other => return Err(format!("unknown option {other}")),
        }
    }
    if !open.buttons.is_empty() && !open.wait {
        return Err("--button needs --wait: nobody would hear the press".into());
    }
    open.launch = match (agent, argv) {
        (Some(_), Some(_)) => return Err("--agent runs the agent: no -- <argv> with it".into()),
        (Some(agent), None) => Launch::Agent { agent: AgentId(agent), model, effort },
        (None, _) if model.is_some() || effort.is_some() => return Err("--model and --effort go with --agent".into()),
        (None, Some(argv)) if !argv.is_empty() && !argv[0].is_empty() => Launch::Command { argv: argv.to_vec() },
        (None, _) => return Err("no program: aloft overlay [options] -- <argv...>".into()),
    };
    Ok(Cmd::Open(open))
}

/// `aloft overlay ...` with the arguments after `overlay`, as the local shell (`token` empty) or a tab's agent. Lines
/// of output go to `out`, errors to stderr; answers the exit code.
pub async fn run(args: &[String], socket: &Path, token: &str, out: &mut dyn FnMut(&str)) -> i32 {
    let cmd = match parse(args) {
        Ok(Cmd::Open(open)) if open.project.is_some() && !token.is_empty() => {
            Err("--project is for a shell: inside a tab the overlay opens in the tab's own project".to_string())
        }
        other => other,
    };
    let cmd = match cmd {
        Ok(cmd) => cmd,
        Err(e) => {
            eprintln!("aloft: {e}");
            return 2;
        }
    };
    match execute(cmd, socket, token, out).await {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("aloft: {e}");
            1
        }
    }
}

async fn execute(cmd: Cmd, socket: &Path, token: &str, out: &mut dyn FnMut(&str)) -> Result<(), String> {
    let (mut ws, welcome) = connect_as(socket, token).await?;
    let open = match cmd {
        Cmd::Close(terminal) => {
            request(&mut ws, "overlay.close", json!({"terminal": terminal})).await?;
            let _ = ws.close(None).await;
            return Ok(());
        }
        Cmd::Open(open) => open,
    };
    let project = project_of(&mut ws, &welcome, open.project.as_deref()).await?;
    let mut params = json!({"project": project, "launch": open.launch});
    if let Some(title) = &open.title {
        params["title"] = json!(title);
    }
    if let Some(size) = open.size {
        params["size"] = json!(size);
    }
    if !open.buttons.is_empty() {
        params["buttons"] = json!(open.buttons);
    }
    let (opened, early) = request(&mut ws, "overlay.open", params).await?;
    let terminal = opened["terminal"].as_u64().ok_or("the daemon named no terminal")?;
    out(&json!({"terminal": terminal}).to_string());
    if !open.wait {
        let _ = ws.close(None).await;
        return Ok(());
    }
    // An end can come before the answer: those seen while waiting for it count first.
    for event in early {
        if let Some(line) = heard(&event, terminal) {
            out(&line);
            return Ok(());
        }
    }
    loop {
        let event = next(&mut ws, None).await?;
        if let Some(line) = heard(&event, terminal) {
            out(&line);
            let _ = ws.close(None).await;
            return Ok(());
        }
    }
}

/// The line `--wait` prints for a `frame.event` of `terminal`; `None` for anything else.
fn heard(message: &Value, terminal: u64) -> Option<String> {
    if message["type"] != "event" || message["topic"] != "frame.event" || message["data"]["terminal"] != terminal {
        return None;
    }
    let what = &message["data"]["what"];
    match what["kind"].as_str()? {
        "pressed" => Some(json!({"button": what["button"]}).to_string()),
        "ended" => Some(json!({"code": what["code"]}).to_string()),
        _ => None,
    }
}

/// The project a command is about: an agent's own, else the open one that holds `asked` or the current folder.
pub(crate) async fn project_of(ws: &mut Ws, welcome: &Value, asked: Option<&Path>) -> Result<String, String> {
    let principal = &welcome["principal"];
    if principal["kind"] == "agent" {
        return Ok(principal["project"].as_str().ok_or("the daemon named no project")?.to_string());
    }
    let here = match asked {
        Some(path) => path.to_path_buf(),
        None => std::env::current_dir().map_err(|e| format!("the current folder: {e}"))?,
    };
    let (state, _) = request(ws, "state.sync", json!({})).await?;
    holding(&state["projects"], &here).ok_or_else(|| format!("no open project holds {}", here.display()))
}

/// One request and its result, with the messages that came before it (an overlay's end can).
pub(crate) async fn request(ws: &mut Ws, method: &str, params: Value) -> Result<(Value, Vec<Value>), String> {
    let request = json!({"type": "request", "id": 1, "method": method, "params": params});
    ws.send(Message::text(request.to_string())).await.map_err(|e| format!("talking to the daemon: {e}"))?;
    let mut before = Vec::new();
    loop {
        let message = next(ws, Some(ANSWER_WAIT)).await?;
        if message["id"] != 1 {
            before.push(message);
            continue;
        }
        return match message.get("result") {
            Some(result) if message["type"] == "response" => Ok((result.clone(), before)),
            _ => Err(crate::describe(&message)),
        };
    }
}

/// The open project whose folder holds `path`, the deepest; folders and the path compared as the file system resolves
/// them.
pub(crate) fn holding(projects: &Value, path: &Path) -> Option<String> {
    let real = |p: &Path| p.canonicalize().or_else(|_| std::path::absolute(p)).unwrap_or_else(|_| p.to_path_buf());
    let path = real(path);
    projects
        .as_array()?
        .iter()
        .filter(|p| p["open"] == true)
        .filter_map(|p| Some((p["id"].as_str()?, real(Path::new(p["folder"].as_str()?)))))
        .filter(|(_, folder)| path.starts_with(folder))
        .max_by_key(|(_, folder)| folder.components().count())
        .map(|(id, _)| id.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    /// A number no other call in this process gets: the clock alone can repeat (macOS counts microseconds), so two tests
    /// running at once could name the same folder.
    fn unique() -> u32 {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    }

    /// A socket path of its own under /tmp, short enough for a Unix socket.
    fn socket_path(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        PathBuf::from(format!("/tmp/aloft-{tag}-{}-{nanos}-{}.sock", std::process::id(), unique()))
    }

    #[test]
    fn the_command_line_reads_as_documented() {
        let open = parse(&args(&[
            "--size",
            "80",
            "--title",
            "Review",
            "--wait",
            "--button",
            "done=Done",
            "--",
            "git",
            "diff",
        ]));
        let Ok(Cmd::Open(open)) = open else { panic!("{open:?}") };
        assert_eq!(open.launch, Launch::Command { argv: args(&["git", "diff"]) });
        assert_eq!((open.size, open.title.as_deref(), open.wait), (Some(80), Some("Review"), true));
        assert_eq!((open.buttons[0].id.as_str(), open.buttons[0].label.as_str()), ("done", "Done"));
        let agent = parse(&args(&["--agent", "claude", "--model", "opus", "--effort", "high"])).unwrap();
        let launch =
            Launch::Agent { agent: AgentId("claude".into()), model: Some("opus".into()), effort: Some("high".into()) };
        assert!(matches!(agent, Cmd::Open(Open { launch: l, .. }) if l == launch));
        assert_eq!(parse(&args(&["close", "12"])), Ok(Cmd::Close(TerminalId(12))));
        // What comes after -- is the program's, options included.
        let Ok(Cmd::Open(open)) = parse(&args(&["--", "ls", "--wait", "--"])) else { panic!() };
        assert_eq!(open.launch, Launch::Command { argv: args(&["ls", "--wait", "--"]) });
        assert!(!open.wait);
    }

    /// Every usage error answers 2 before any connection: the socket is never knocked on.
    #[tokio::test]
    async fn bad_usage_never_connects() {
        let path = socket_path("usage");
        let listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
        listener.set_nonblocking(true).unwrap();
        let bad: &[(&[&str], &str)] = &[
            (&["--button", "done=Done", "--", "ls"], ""),
            (&["--agent", "claude", "--", "ls"], ""),
            (&["--"], ""),
            (&[], ""),
            (&["--", ""], ""),
            (&["--size", "39", "--", "ls"], ""),
            (&["--size", "101", "--", "ls"], ""),
            (&["--size", "x", "--", "ls"], ""),
            (&["--model", "opus", "--", "ls"], ""),
            (&["--wait", "--button", "done", "--", "ls"], ""),
            (&["--title", "a", "--title", "b", "--", "ls"], ""),
            (&["--colour", "red", "--", "ls"], ""),
            (&["--size"], ""),
            (&["close"], ""),
            (&["close", "x"], ""),
            (&["close", "1", "2"], ""),
            (&["--project", "/tmp", "--", "ls"], "a-tab-token"),
        ];
        for (bad, token) in bad {
            let mut printed = Vec::new();
            let code = run(&args(bad), &path, token, &mut |l| printed.push(l.to_string())).await;
            assert_eq!(code, 2, "{bad:?}");
            assert!(printed.is_empty(), "{bad:?}: {printed:?}");
            let knocked = listener.accept();
            assert!(
                knocked.as_ref().is_err_and(|e| e.kind() == std::io::ErrorKind::WouldBlock),
                "{bad:?}: {knocked:?}"
            );
            if token.is_empty() {
                assert!(parse(&args(bad)).is_err(), "{bad:?}");
            }
        }
        let _ = std::fs::remove_file(&path);
    }

    /// How the fake daemon answers `overlay.open`.
    #[derive(Clone, Copy, PartialEq)]
    enum Answer {
        /// Terminal 5, whose end it reports a minute later.
        Later,
        /// Terminal 5's end first, then the answer that opened it.
        EndFirst,
        Never,
    }

    /// A daemon on `path` that welcomes a tab's agent and answers its `overlay.open` as `answer` says.
    async fn daemon(path: PathBuf, answer: Answer) -> tokio::task::JoinHandle<()> {
        use futures_util::StreamExt;
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let text = |v: Value| Message::text(v.to_string());
            let _hello = ws.next().await;
            let principal = json!({"kind": "agent", "terminal": 1, "project": "p1"});
            ws.send(text(json!({"type": "welcome", "principal": principal}))).await.unwrap();
            let _open = ws.next().await;
            let opened = text(json!({"type": "response", "id": 1, "result": {"terminal": 5}}));
            let ended = json!({"terminal": 5, "what": {"kind": "ended", "code": 3}});
            let ended = text(json!({"type": "event", "topic": "frame.event", "seq": 1, "data": ended}));
            match answer {
                Answer::Later => {
                    ws.send(opened).await.unwrap();
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    ws.send(ended).await.unwrap();
                }
                Answer::EndFirst => {
                    ws.send(ended).await.unwrap();
                    ws.send(opened).await.unwrap();
                }
                Answer::Never => {}
            }
            while let Some(Ok(_)) = ws.next().await {}
        })
    }

    /// `--wait` waits as long as the program runs, a minute here, past the 10 s every other wait keeps; the request before it is
    /// still bounded.
    #[tokio::test(start_paused = true)]
    async fn the_wait_outlives_the_answer_limit() {
        let path = socket_path("wait");
        let server = daemon(path.clone(), Answer::Later).await;
        let (start, mut printed) = (tokio::time::Instant::now(), Vec::new());
        let code = run(&args(&["--wait", "--", "sleep", "60"]), &path, "t", &mut |l| printed.push(l.to_string())).await;
        assert_eq!(code, 0);
        assert_eq!(printed, [r#"{"terminal":5}"#, r#"{"code":3}"#]);
        assert!(start.elapsed() >= Duration::from_secs(60), "{:?}", start.elapsed());
        server.abort();
        let _ = std::fs::remove_file(&path);

        let path = socket_path("mute");
        let server = daemon(path.clone(), Answer::Never).await;
        let (start, mut printed) = (tokio::time::Instant::now(), Vec::new());
        let code = run(&args(&["--wait", "--", "sleep", "60"]), &path, "t", &mut |l| printed.push(l.to_string())).await;
        assert_eq!(code, 1, "a daemon that never answers the open");
        assert!(printed.is_empty());
        let waited = start.elapsed();
        assert!(waited >= ANSWER_WAIT && waited < ANSWER_WAIT + Duration::from_secs(1), "{waited:?}");
        server.abort();
        let _ = std::fs::remove_file(&path);
    }

    /// A program that ends before its `overlay.open` is answered is still heard: the end seen while waiting counts.
    #[tokio::test(start_paused = true)]
    async fn an_end_before_the_answer_is_heard() {
        let path = socket_path("early");
        let server = daemon(path.clone(), Answer::EndFirst).await;
        let (argv, mut printed) = (args(&["--wait", "--", "true"]), Vec::new());
        let mut print = |l: &str| printed.push(l.to_string());
        let run = run(&argv, &path, "t", &mut print);
        let code =
            tokio::time::timeout(Duration::from_secs(3600), run).await.expect("it did not wait for an end it saw");
        assert_eq!(code, 0);
        assert_eq!(printed, [r#"{"terminal":5}"#, r#"{"code":3}"#]);
        server.abort();
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn the_deepest_open_project_holds_the_path() {
        let root = std::env::temp_dir().canonicalize().unwrap();
        let (outer, inner) = (root.display().to_string(), root.join("inner").display().to_string());
        let projects = json!([
            {"id": "outer", "open": true, "folder": outer},
            {"id": "inner", "open": true, "folder": inner},
            {"id": "closed", "open": false, "folder": root.join("inner/deeper").display().to_string()},
            {"id": "guest", "open": true, "folder": null},
        ]);
        assert_eq!(holding(&projects, &root.join("inner/deeper/x")).as_deref(), Some("inner"));
        assert_eq!(holding(&projects, &root.join("innermost")).as_deref(), Some("outer"), "by folder, not by text");
        assert_eq!(holding(&projects, &root.join("inner")).as_deref(), Some("inner"));
        assert_eq!(holding(&projects, Path::new("/")), None);
    }
}
