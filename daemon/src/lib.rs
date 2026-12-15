//! agentloftd: the daemon (foundations §1). Step 1 skeleton grown for terminals: a loopback WebSocket listener that
//! authenticates a connection from a token, dispatches the protocol's methods through the one grant check, and
//! answers through the connection's capped outbox.
//!
//! The daemon is a library with a thin `main.rs`, so tests and tools can build it in process.

pub mod access;
pub mod handlers {
    pub mod terminal;
}
pub mod outbox;
pub mod projects;
pub mod router;
pub mod server;
pub mod state;
pub mod terminal;
pub mod viewers;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use agentloft_protocol::ProjectId;
use serde::Deserialize;
use tokio::io::AsyncReadExt;

use crate::access::Principal;
use crate::outbox::Limits;
use crate::router::Router;
use crate::state::{Project, Spawner, State};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

/// How long an exiting daemon waits for its connections to take their close frames.
const CLOSE_CONNECTIONS_WAIT: std::time::Duration = std::time::Duration::from_secs(1);

/// The command line: `agentloft-daemon --principals <file> [--listen 127.0.0.1:0] [--exit-with-stdin]`.
/// - `--principals`: skeleton-only JSON, `{ "tokens": { "<token>": {"kind": "owner"} |
///   {"kind": "guest", "project": "<id>", "write": false} }, "projects": { "<id>": {"name": "<name>",
///   "dir": "<absolute folder>"} } }`; `dir` may be left out (no terminal can be opened in that project).
/// - `--exit-with-stdin`: exit when stdin closes, so a test runner that dies never leaves a daemon behind.
/// - `--outbox-cap-bytes <n>` (for tests, not shown in help): each connection's outbox cap.
///
/// Prints `listening <addr>` on stdout once it accepts connections.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    pub listen: SocketAddr,
    pub principals: PathBuf,
    pub exit_with_stdin: bool,
    pub limits: Limits,
}

pub fn parse_args(args: impl IntoIterator<Item = String>) -> Result<Config, String> {
    let mut listen: SocketAddr = "127.0.0.1:0".parse().expect("a valid default address");
    let mut principals = None;
    let mut exit_with_stdin = false;
    let mut limits = Limits::default();
    let mut it = args.into_iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--listen" => {
                let v = it.next().ok_or("--listen needs an address")?;
                listen = v.parse().map_err(|_| format!("--listen: not an address: {v}"))?;
            }
            "--principals" => principals = Some(PathBuf::from(it.next().ok_or("--principals needs a file")?)),
            "--exit-with-stdin" => exit_with_stdin = true,
            "--outbox-cap-bytes" => {
                let v = it.next().ok_or("--outbox-cap-bytes needs a number")?;
                limits.cap = v
                    .parse()
                    .ok()
                    .filter(|n| *n > 0)
                    .ok_or(format!("--outbox-cap-bytes: not a positive number: {v}"))?;
            }
            other => return Err(format!("unknown argument {other}")),
        }
    }
    // No sign-in, Host or Origin checks exist yet: the skeleton never listens beyond loopback.
    if !listen.ip().is_loopback() {
        return Err(format!("{listen} is not a loopback address; the skeleton listens on loopback only"));
    }
    Ok(Config { listen, principals: principals.ok_or("--principals is required")?, exit_with_stdin, limits })
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum PrincipalSpec {
    Owner,
    Guest { project: String, write: bool },
}

#[derive(Deserialize)]
struct ProjectSpec {
    name: String,
    #[serde(default)]
    dir: Option<PathBuf>,
}

#[derive(Deserialize)]
struct PrincipalsFile {
    tokens: HashMap<String, PrincipalSpec>,
    #[serde(default)]
    projects: HashMap<String, ProjectSpec>,
}

/// The principals file, read: tokens and the projects they may name.
#[derive(Debug)]
pub struct Principals {
    pub tokens: HashMap<String, Principal>,
    pub projects: HashMap<ProjectId, Project>,
}

pub fn load_principals(text: &str) -> Result<Principals, String> {
    let file: PrincipalsFile = serde_json::from_str(text).map_err(|e| e.to_string())?;
    let mut projects = HashMap::new();
    for (id, spec) in file.projects {
        if let Some(dir) = &spec.dir
            && !dir.is_absolute()
        {
            return Err(format!("project {id}: dir {} is not an absolute path", dir.display()));
        }
        projects.insert(ProjectId(id), Project { name: spec.name, dir: spec.dir });
    }
    let tokens = file
        .tokens
        .into_iter()
        .map(|(token, spec)| {
            let who = match spec {
                PrincipalSpec::Owner => Principal::Owner,
                PrincipalSpec::Guest { project, write } => Principal::Guest { project: ProjectId(project), write },
            };
            (token, who)
        })
        .collect();
    Ok(Principals { tokens, projects })
}

/// The daemon's router with every protocol method's handler; `run` refuses to start if one is missing.
pub fn router() -> Router<State> {
    let mut r = Router::default();
    projects::register(&mut r);
    handlers::terminal::register(&mut r);
    r
}

/// How terminals start: `backend` and `grid`, with the daemon's environment minus its own variables for the children.
pub fn spawner(backend: Arc<dyn terminal::PtyBackend>, grid: state::GridFactory) -> Spawner {
    let base = utf8_vars(std::env::vars_os());
    Spawner { backend: Some(backend), grid, env: terminal::child_env(&base) }
}

/// The variables that are UTF-8, name and value; the others are left out of the children's environment (`vars()`
/// would panic on one).
fn utf8_vars(vars: impl IntoIterator<Item = (std::ffi::OsString, std::ffi::OsString)>) -> Vec<(String, String)> {
    vars.into_iter().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect()
}

/// What ends the daemon: SIGTERM, SIGINT, or stdin closing when `--exit-with-stdin` was given.
async fn shutdown_signal(exit_with_stdin: bool) -> &'static str {
    use tokio::signal::unix::{SignalKind, signal};
    let mut term = signal(SignalKind::terminate()).expect("a SIGTERM handler");
    let mut int = signal(SignalKind::interrupt()).expect("a SIGINT handler");
    let stdin = async {
        if exit_with_stdin {
            let mut sink = Vec::new();
            let _ = tokio::io::stdin().read_to_end(&mut sink).await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    tokio::select! {
        _ = term.recv() => "SIGTERM",
        _ = int.recv() => "SIGINT",
        () = stdin => "stdin closed",
    }
}

/// Why the daemon could not start, and the exit code to stop with.
#[derive(Debug)]
pub struct Fatal {
    pub code: i32,
    pub message: String,
}

/// Runs the daemon until SIGTERM, SIGINT or (with `--exit-with-stdin`) stdin closing; then closes every terminal,
/// waiting at most a couple of seconds, and returns. The caller exits the process.
pub async fn run(config: Config, spawner: Spawner) -> Result<(), Fatal> {
    let fatal = |code, message: String| Fatal { code, message };
    let text = std::fs::read_to_string(&config.principals)
        .map_err(|e| fatal(2, format!("{}: {e}", config.principals.display())))?;
    let principals = load_principals(&text).map_err(|e| fatal(2, format!("{}: {e}", config.principals.display())))?;

    let router = router();
    let missing = router.missing();
    if !missing.is_empty() {
        return Err(fatal(1, format!("no handler for {}", missing.join(", "))));
    }

    let state = State::new(spawner);
    *state.projects.lock().expect("projects lock") = principals.projects;
    let state = Arc::new(state);

    let listener = tokio::net::TcpListener::bind(config.listen)
        .await
        .map_err(|e| fatal(1, format!("cannot listen on {}: {e}", config.listen)))?;
    println!("listening {}", listener.local_addr().expect("a bound listener has an address"));

    let daemon = Arc::new(server::Daemon::new(router, state.clone(), principals.tokens, config.limits));
    tokio::select! {
        () = server::serve(listener, daemon.clone()) => {}
        why = shutdown_signal(config.exit_with_stdin) => {
            // Terminals live until closed or the daemon exits: close every one, bounded, before exiting.
            eprintln!("agentloft-daemon: {why}; closing terminals");
            state.close_all(handlers::terminal::CLOSE_WAIT).await;
            // Then every connection, after its last events, with the reason (a client otherwise sees the socket drop).
            daemon.close_connections(CloseCode::Away, "daemon exiting", CLOSE_CONNECTIONS_WAIT).await;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn the_outbox_cap_flag_sets_the_cap_only() {
        let config = parse_args(args(&["--principals", "p.json", "--outbox-cap-bytes", "65536"])).unwrap();
        assert_eq!(config.limits.cap, 65536);
        assert_eq!(config.limits.headroom, Limits::default().headroom);
        assert_eq!(parse_args(args(&["--principals", "p.json"])).unwrap().limits, Limits::default());
        assert!(parse_args(args(&["--principals", "p.json", "--outbox-cap-bytes", "0"])).is_err());
        assert!(parse_args(args(&["--principals", "p.json", "--outbox-cap-bytes", "lots"])).is_err());
    }

    #[test]
    fn only_loopback_is_accepted() {
        assert!(parse_args(args(&["--principals", "p.json", "--listen", "0.0.0.0:0"])).is_err());
        assert!(parse_args(args(&["--principals", "p.json", "--listen", "127.0.0.1:0"])).is_ok());
    }

    #[test]
    fn projects_have_a_name_and_an_optional_absolute_folder() {
        let p = load_principals(
            r#"{"tokens": {"o": {"kind": "owner"}, "g": {"kind": "guest", "project": "p1", "write": true}},
                "projects": {"p1": {"name": "One", "dir": "/tmp/one"}, "p2": {"name": "Two"}}}"#,
        )
        .unwrap();
        assert_eq!(p.projects[&ProjectId("p1".into())], Project { name: "One".into(), dir: Some("/tmp/one".into()) });
        assert_eq!(p.projects[&ProjectId("p2".into())], Project { name: "Two".into(), dir: None });
        assert_eq!(p.tokens["g"], Principal::Guest { project: ProjectId("p1".into()), write: true });
        let relative = load_principals(r#"{"tokens": {}, "projects": {"p1": {"name": "One", "dir": "one"}}}"#);
        assert!(relative.unwrap_err().contains("not an absolute path"));
        // The old bare-name form is refused rather than read as a project without a folder.
        assert!(load_principals(r#"{"tokens": {}, "projects": {"p1": "One"}}"#).is_err());
    }

    #[test]
    fn variables_that_are_not_utf8_are_left_out() {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;
        let vars = vec![
            (OsString::from("KEEP"), OsString::from("yes")),
            (OsString::from("BAD_VALUE"), OsString::from_vec(vec![0x66, 0xff])),
            (OsString::from_vec(vec![0xfe, 0x41]), OsString::from("bad name")),
        ];
        assert_eq!(utf8_vars(vars), vec![("KEEP".to_string(), "yes".to_string())]);
    }
}
