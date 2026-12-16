//! agentloftd: the daemon (foundations §1): a loopback WebSocket listener that authenticates a connection from a
//! token, dispatches the protocol's methods through the one grant check, and answers through the connection's capped
//! outbox. Every module of the daemon core is declared here, and [`router`] registers every handler file.
//!
//! The daemon is a library with a thin `main.rs`, so tests and tools can build it in process.

pub mod access;
pub mod audit;
pub mod auth;
pub mod domain;
pub mod handlers {
    pub mod access;
    pub mod client;
    pub mod settings;
    pub mod state;
    pub mod terminal;
}
pub mod http;
pub mod outbox;
pub mod ports;
pub mod projects;
pub mod restore;
pub mod router;
pub mod server;
pub mod state;
pub mod store;
pub mod terminal;
pub mod viewers;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use agentloft_protocol::{DeviceId, ProjectId, TerminalId};
use serde::Deserialize;
use tokio::io::AsyncReadExt;

use crate::access::{Identity, Scope};
use crate::outbox::Limits;
use crate::ports::fake::MemModel;
use crate::router::Router;
use crate::state::{Ports, Spawner, State};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

/// The daemon's port when `--port` is not given.
pub const DEFAULT_PORT: u16 = 7433;

/// How long an exiting daemon waits for its connections to take their close frames.
const CLOSE_CONNECTIONS_WAIT: std::time::Duration = std::time::Duration::from_secs(1);

/// The command line: `agentloft-daemon [--port 7433] [--principals <file>] [--exit-with-stdin]`.
/// - `--port`: the loopback port, on `127.0.0.1` and `[::1]` both. A taken port stops the daemon (exit 2); it never
///   moves to another. `0` picks a free one (tests: no harness binds 7433).
/// - `--principals`: until the store arrives, a JSON seed of the in-memory model, `{ "tokens": { "<token>":
///   {"kind": "owner"} | {"kind": "guest", "project": "<id>", "scope": [<terminal id>, …]} }, "projects": { "<id>":
///   {"name": "<name>", "dir": "<absolute folder>"} } }`. The owner token is the trusted `local` device. A guest
///   without `scope` sees every tab of its project; guests only watch, so `"write": true` is refused. `dir` may be
///   left out (no terminal can be opened in that project). Its tokens work on TCP only.
/// - `--exit-with-stdin`: exit when stdin closes, so a test runner that dies never leaves a daemon behind.
/// - `--client-dir <folder>` (debug builds only): serve the web client from a folder instead of the embedded build.
/// - `--outbox-cap-bytes <n>` (for tests, not shown in help): each connection's outbox cap.
///
/// The data folder (`agentloft_protocol::paths::data_dir`, `AGENTLOFT_DATA_DIR` in tests) holds the token file, the
/// access log and the local socket. Prints `listening 127.0.0.1:<port>` on stdout once it accepts connections; the
/// WebSocket is at `/ws`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    pub port: u16,
    pub principals: Option<PathBuf>,
    pub exit_with_stdin: bool,
    pub limits: Limits,
    pub client_dir: Option<PathBuf>,
}

pub fn parse_args(args: impl IntoIterator<Item = String>) -> Result<Config, String> {
    parse_args_for(args, cfg!(debug_assertions))
}

/// [`parse_args`] for a debug (`true`) or release build.
fn parse_args_for(args: impl IntoIterator<Item = String>, debug: bool) -> Result<Config, String> {
    let mut port = DEFAULT_PORT;
    let mut principals = None;
    let mut exit_with_stdin = false;
    let mut limits = Limits::default();
    let mut client_dir = None;
    let mut it = args.into_iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--port" => {
                let v = it.next().ok_or("--port needs a number")?;
                port = v.parse().map_err(|_| format!("--port: not a port: {v}"))?;
            }
            "--principals" => principals = Some(PathBuf::from(it.next().ok_or("--principals needs a file")?)),
            "--exit-with-stdin" => exit_with_stdin = true,
            "--client-dir" if debug => {
                let dir = PathBuf::from(it.next().ok_or("--client-dir needs a folder")?);
                if !dir.is_absolute() {
                    return Err("--client-dir needs an absolute folder".into());
                }
                client_dir = Some(dir);
            }
            "--client-dir" => return Err("--client-dir is for debug builds only".into()),
            "--outbox-cap-bytes" => {
                let v = it.next().ok_or("--outbox-cap-bytes needs a number")?;
                limits.cap = v
                    .parse()
                    .ok()
                    .filter(|n| *n > 0)
                    .ok_or(format!("--outbox-cap-bytes: not a positive number: {v}"))?;
            }
            // `--listen` is gone: the daemon binds loopback only, on `--port`.
            other => return Err(format!("unknown argument {other}")),
        }
    }
    Ok(Config { port, principals, exit_with_stdin, limits, client_dir })
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum PrincipalSpec {
    Owner,
    Guest {
        project: String,
        #[serde(default)]
        write: bool,
        #[serde(default)]
        scope: Option<Vec<u32>>,
    },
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

/// The principals file, read into a model: the projects, the guests, and each token's identity.
pub struct Principals {
    pub tokens: HashMap<String, Identity>,
    pub model: Arc<MemModel>,
}

pub fn load_principals(text: &str) -> Result<Principals, String> {
    let file: PrincipalsFile = serde_json::from_str(text).map_err(|e| e.to_string())?;
    let model = Arc::new(MemModel::new(ports::Clock::now(&ports::SystemClock)));
    // Sorted, so ids and colours do not depend on the file's key order.
    let mut projects: Vec<_> = file.projects.into_iter().collect();
    projects.sort_by(|a, b| a.0.cmp(&b.0));
    for (id, spec) in projects {
        if let Some(dir) = &spec.dir
            && !dir.is_absolute()
        {
            return Err(format!("project {id}: dir {} is not an absolute path", dir.display()));
        }
        // No folder: an empty path, which is not a directory, so nothing opens there.
        model.seed_project(&id, &spec.name, spec.dir.unwrap_or_default());
    }
    let mut entries: Vec<_> = file.tokens.into_iter().collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let mut tokens = HashMap::new();
    for (n, (token, spec)) in entries.into_iter().enumerate() {
        let who = match spec {
            PrincipalSpec::Owner => Identity::Owner { device: DeviceId::local() },
            PrincipalSpec::Guest { write: true, .. } => {
                return Err(format!("token {n}: guests only watch; \"write\": true is refused"));
            }
            PrincipalSpec::Guest { project, scope, write: false } => {
                let scope = match scope {
                    None => Scope::All,
                    Some(ids) => Scope::Only(ids.into_iter().map(TerminalId).collect()),
                };
                // The hash is never looked up here: tokens map straight to identities.
                let mut hash = [0u8; 32];
                hash[..8].copy_from_slice(&(n as u64).to_be_bytes());
                let id = model.seed_guest(&ProjectId(project), "Guest", scope, hash);
                Identity::Guest { id }
            }
        };
        tokens.insert(token, who);
    }
    Ok(Principals { tokens, model })
}

/// The daemon's router with every protocol method's handler, its links on port 7433 (tests; `run` uses
/// [`router_with`] and the bound port).
pub fn router() -> Router<State> {
    router_with(Arc::new(auth::Links::on(DEFAULT_PORT)))
}

/// The daemon's router with every protocol method's handler; `run` refuses to start if one is missing. `links` holds
/// the pairing secrets and the bound port, shared with the front door.
pub fn router_with(links: Arc<auth::Links>) -> Router<State> {
    let mut r = Router::default();
    projects::register(&mut r);
    handlers::state::register(&mut r);
    handlers::terminal::register(&mut r);
    handlers::client::register(&mut r);
    handlers::settings::register(&mut r);
    handlers::access::register(&mut r, links);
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
/// waiting at most a couple of seconds, and returns. The caller exits the process. `data` is the data folder.
///
/// The order matters: the data folder is checked first, then the port is bound, so a second daemon stops (exit 2)
/// before it touches the first one's token file or socket.
pub async fn run(config: Config, data: PathBuf, spawner: Spawner) -> Result<(), Fatal> {
    let fatal = |code, message: String| Fatal { code, message };
    let socket_path = agentloft_protocol::paths::socket_path(&data).map_err(|e| fatal(2, e.to_string()))?;
    auth::token_file::ensure_private_dir(&data).map_err(|e| fatal(2, e))?;
    let principals = match &config.principals {
        Some(file) => {
            let text = std::fs::read_to_string(file).map_err(|e| fatal(2, format!("{}: {e}", file.display())))?;
            load_principals(&text).map_err(|e| fatal(2, format!("{}: {e}", file.display())))?
        }
        None => Principals {
            tokens: HashMap::new(),
            model: Arc::new(MemModel::new(ports::Clock::now(&ports::SystemClock))),
        },
    };

    let links = Arc::new(auth::Links::default());
    let router = router_with(links.clone());
    let missing = router.missing();
    if !missing.is_empty() {
        return Err(fatal(1, format!("no handler for {}", missing.join(", "))));
    }

    // The port first: a taken one stops the daemon before it writes anything.
    let loopback = auth::front_door::bind_loopback(config.port).map_err(|e| fatal(2, e))?;
    links.bound(loopback.port);
    let socket = auth::socket::bind(&socket_path).map_err(|e| fatal(2, e))?;
    let local = auth::token_file::write(&data).map_err(|e| fatal(2, e))?;
    audit::install(audit::AccessLog::open(&data).map_err(|e| fatal(2, e))?);

    let open = Arc::new(server::Open::default());
    let model = principals.model;
    let revoker = Arc::new(auth::end::Revoker::new(model.clone(), open.clone()));
    let agents = Arc::new(auth::AgentTokens::default());
    let mut ports = Ports::mem(model.clone(), open.clone());
    ports.revoke = revoker.clone();
    ports.agent_tokens = agents.clone();
    let clock = ports.clock.clone();
    let state = Arc::new(State::new(spawner, ports));
    model.wire(open.clone(), state.live_status());
    let connections: std::sync::Weak<dyn server::Connections + Send + Sync> = Arc::downgrade(&state) as _;
    revoker.wire(connections);

    let credentials = Arc::new(auth::Credentials::new(local, model.clone(), agents).with_seeded(principals.tokens));
    let daemon = Arc::new(server::Daemon::with(
        router,
        state.clone(),
        credentials,
        config.limits,
        open,
        model.clone(),
        clock.clone(),
    ));
    let files = config.client_dir.clone().map_or(http::Files::Embedded, http::Files::Dir);
    let front = Arc::new(http::Front::new(links, model, clock, files));
    let app = http::app(daemon.clone(), front);

    let tcp = |l: std::net::TcpListener| -> Result<tokio::net::TcpListener, Fatal> {
        l.set_nonblocking(true).map_err(|e| fatal(2, e.to_string()))?;
        tokio::net::TcpListener::from_std(l).map_err(|e| fatal(2, e.to_string()))
    };
    let mut servers = tokio::task::JoinSet::new();
    servers.spawn(http::serve(tcp(loopback.v4)?, app.clone()));
    if let Some(v6) = loopback.v6 {
        servers.spawn(http::serve(tcp(v6)?, app));
    }
    socket.set_nonblocking(true).map_err(|e| fatal(2, e.to_string()))?;
    let socket = tokio::net::UnixListener::from_std(socket).map_err(|e| fatal(2, e.to_string()))?;
    servers.spawn(server::serve_socket(socket, daemon.clone()));
    println!("listening 127.0.0.1:{}", loopback.port);

    tokio::select! {
        _ = servers.join_next() => eprintln!("agentloft-daemon: a listener stopped"),
        why = shutdown_signal(config.exit_with_stdin) => {
            // Terminals live until closed or the daemon exits: close every one, bounded, before exiting.
            eprintln!("agentloft-daemon: {why}; closing terminals");
            state.close_all(handlers::terminal::CLOSE_WAIT).await;
            // Then every connection, after its last events, with the reason (a client otherwise sees the socket drop).
            daemon.close_connections(CloseCode::Away, "daemon exiting", CLOSE_CONNECTIONS_WAIT).await;
        }
    }
    servers.abort_all();
    let _ = std::fs::remove_file(&socket_path);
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
        // There is no way to name an address: only a port, bound on the loopbacks.
        assert!(parse_args(args(&["--listen", "0.0.0.0:0"])).is_err());
        assert!(parse_args(args(&["--listen", "127.0.0.1:0"])).is_err());
        assert_eq!(parse_args(args(&["--port", "0"])).unwrap().port, 0);
        assert_eq!(parse_args(args(&[])).unwrap().port, DEFAULT_PORT);
        assert!(parse_args(args(&["--port", "65536"])).is_err());
    }

    fn no_terminals() -> Spawner {
        Spawner {
            backend: None,
            grid: Arc::new(|c, r| Box::new(terminal::fake::ReplayGrid::new(c, r))),
            env: Vec::new(),
        }
    }

    /// Runs the daemon expecting it to refuse to start; returns its exit code and message.
    async fn refused(port: u16, data: &std::path::Path) -> (i32, String) {
        let config = parse_args(args(&["--port", &port.to_string()])).unwrap();
        let run = run(config, data.to_path_buf(), no_terminals());
        let fatal = tokio::time::timeout(std::time::Duration::from_secs(10), run)
            .await
            .expect("refuses at once")
            .expect_err("refuses to start");
        (fatal.code, fatal.message)
    }

    #[tokio::test]
    async fn a_taken_port_refuses_to_start() {
        let dir = auth::testdir::TestDir::new();
        let held = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = held.local_addr().unwrap().port();
        let (code, message) = refused(port, dir.path()).await;
        assert_eq!(code, 2);
        assert!(message.contains(&port.to_string()), "{message}");
        assert!(!dir.path().join(auth::token_file::FILE_NAME).exists(), "nothing written before the port");
    }

    #[tokio::test]
    async fn a_squatted_v6_loopback_refuses_to_start() {
        let dir = auth::testdir::TestDir::new();
        let Ok(held) = std::net::TcpListener::bind("[::1]:0") else {
            eprintln!("no IPv6 loopback here: nothing can squat it");
            return;
        };
        let port = held.local_addr().unwrap().port();
        let (code, message) = refused(port, dir.path()).await;
        assert_eq!(code, 2);
        assert!(message.contains("::1"), "{message}");
    }

    #[tokio::test]
    async fn a_loose_data_folder_refuses_to_start() {
        use std::os::unix::fs::PermissionsExt;
        let dir = auth::testdir::TestDir::new();
        let data = dir.path().join("data");
        std::fs::create_dir(&data).unwrap();
        std::fs::set_permissions(&data, std::fs::Permissions::from_mode(0o750)).unwrap();
        let (code, message) = refused(0, &data).await;
        assert_eq!((code, message.contains("0750")), (2, true), "{message}");

        let elsewhere = dir.path().join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        std::fs::set_permissions(&elsewhere, std::fs::Permissions::from_mode(0o700)).unwrap();
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&elsewhere, &link).unwrap();
        let (code, message) = refused(0, &link).await;
        assert_eq!(code, 2, "a symlinked data folder: {message}");
        // Another owner needs a second user; `token_file`'s own tests check the owner rule.
    }

    #[tokio::test]
    async fn a_socket_path_over_104_bytes_refuses_to_start() {
        let dir = auth::testdir::TestDir::new();
        let data = dir.path().join("d".repeat(100));
        let (code, message) = refused(0, &data).await;
        assert_eq!(code, 2);
        assert!(message.contains("longer than 103 bytes"), "{message}");
        assert!(!data.exists(), "refused before anything is created");
    }

    #[test]
    fn client_dir_is_refused_in_a_release_build() {
        assert!(parse_args_for(args(&["--client-dir", "/tmp/dist"]), false).is_err());
        let debug = parse_args_for(args(&["--client-dir", "/tmp/dist"]), true).unwrap();
        assert_eq!(debug.client_dir, Some(PathBuf::from("/tmp/dist")));
        assert!(parse_args_for(args(&["--client-dir", "dist"]), true).is_err(), "relative");
    }

    #[test]
    fn projects_have_a_name_and_an_optional_absolute_folder() {
        use crate::access::Grant;
        use crate::ports::Model;
        let p = load_principals(
            r#"{"tokens": {"o": {"kind": "owner"}, "g": {"kind": "guest", "project": "p1"},
                           "s": {"kind": "guest", "project": "p1", "scope": [2]}},
                "projects": {"p1": {"name": "One", "dir": "/tmp/one"}, "p2": {"name": "Two"}}}"#,
        )
        .unwrap();
        let one = p.model.project(&ProjectId("p1".into())).unwrap();
        assert_eq!((one.name.as_str(), one.folder.to_str().unwrap()), ("One", "/tmp/one"));
        assert_eq!(p.model.project(&ProjectId("p2".into())).unwrap().folder, PathBuf::new());
        assert_eq!(p.tokens["o"], Identity::Owner { device: DeviceId::local() });
        assert_eq!(p.model.grant(&p.tokens["o"]), Some(Grant::Owner { trusted: true }));
        assert_eq!(
            p.model.grant(&p.tokens["g"]),
            Some(Grant::Guest { project: ProjectId("p1".into()), scope: Scope::All })
        );
        let only = Scope::Only([TerminalId(2)].into_iter().collect());
        assert_eq!(p.model.grant(&p.tokens["s"]), Some(Grant::Guest { project: ProjectId("p1".into()), scope: only }));
        let relative = load_principals(r#"{"tokens": {}, "projects": {"p1": {"name": "One", "dir": "one"}}}"#);
        assert!(relative.err().unwrap().contains("not an absolute path"));
        // The old bare-name form is refused rather than read as a project without a folder.
        assert!(load_principals(r#"{"tokens": {}, "projects": {"p1": "One"}}"#).is_err());
    }

    /// Guests only watch: a principals file with a typing guest stops the daemon rather than starting a weaker one.
    #[test]
    fn a_write_guest_is_refused() {
        let file = r#"{"tokens": {"w": {"kind": "guest", "project": "p1", "write": true}},
                       "projects": {"p1": {"name": "One", "dir": "/tmp"}}}"#;
        assert!(load_principals(file).err().unwrap().contains("guests only watch"));
        let read = r#"{"tokens": {"r": {"kind": "guest", "project": "p1", "write": false}},
                       "projects": {"p1": {"name": "One", "dir": "/tmp"}}}"#;
        assert!(load_principals(read).is_ok(), "write: false is accepted, so old files that say it still load");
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
