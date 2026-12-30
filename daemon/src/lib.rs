//! agentloftd: the daemon (foundations §1): a loopback WebSocket listener that authenticates a connection from a
//! token, dispatches the protocol's methods through the one grant check, and answers through the connection's capped
//! outbox. Every module of the daemon core is declared here, and [`router`] registers every handler file.
//!
//! The daemon is a library with a thin `main.rs`, so tests and tools can build it in process.

pub mod access;
pub mod agents;
pub mod audit;
pub mod auth;
pub mod browser;
pub mod conns;
pub mod domain;
pub mod environment;
pub mod files;
pub mod folders;
pub mod handlers {
    pub mod access;
    pub mod agents;
    pub mod browser;
    pub mod client;
    pub mod daemon;
    pub mod files;
    pub mod folders;
    pub mod frame;
    pub mod layout;
    pub mod network;
    pub mod overlay;
    pub mod plugin;
    pub mod rooms;
    pub mod settings;
    pub mod state;
    pub mod terminal;
    pub mod uploads;
}
pub mod http;
pub mod label;
pub mod layout;
pub mod network;
pub mod outbox;
pub mod plugins;
pub mod ports;
pub mod projects;
pub mod restore;
pub mod rooms;
pub mod router;
pub mod server;
pub mod shell_line;
pub mod state;
pub mod store;
pub mod terminal;
pub mod transfers;
pub mod viewers;

use std::path::PathBuf;
use std::sync::Arc;

use tokio::io::AsyncReadExt;

use crate::outbox::Limits;
use crate::router::Router;
use crate::state::{Ports, Spawner, State};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

/// The daemon's port when `--port` is not given.
pub const DEFAULT_PORT: u16 = 7433;

/// How long an exiting daemon waits for its connections to take their close frames.
const CLOSE_CONNECTIONS_WAIT: std::time::Duration = std::time::Duration::from_secs(1);

/// The command line: `agentloft-daemon [--port <n>] [--exit-with-stdin]`.
/// - `--port`: the port, in place of the network settings' (7433 until they are changed). It is served on `127.0.0.1`
///   and `[::1]` always, and where the settings say. A taken port stops the daemon (exit 2); it never moves to another. `0` picks a free one (tests: no harness binds 7433).
/// - `--exit-with-stdin`: exit when stdin closes, so a test runner that dies never leaves a daemon behind.
/// - `--client-dir <folder>` (debug builds only): serve the web client from a folder instead of the embedded build.
/// - `--outbox-cap-bytes <n>` (for tests, not shown in help): each connection's outbox cap.
/// - `--paths`: print `{"data": …, "socket": …, "port": …}` and exit, starting nothing (the desktop app reads it).
/// - `--plugin-test <json>` (debug builds only): the plugin runtime's timings and test seams ([`plugins::knobs`]).
///
/// The data folder (`agentloft_protocol::paths::data_dir`, `AGENTLOFT_DATA_DIR` in tests) holds the store, the token
/// file, the access log and the local socket. A client signs in from the token file (this Mac), a pairing link or an
/// invite; nothing is configured on the command line. Prints `listening 127.0.0.1:<port>` on stdout once it accepts connections; the
/// WebSocket is at `/ws`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    /// `--port`; without it, the port of the network settings.
    pub port: Option<u16>,
    pub exit_with_stdin: bool,
    pub limits: Limits,
    pub client_dir: Option<PathBuf>,
    /// `--paths`: print where the daemon keeps things ([`paths`]) and exit.
    pub paths: bool,
    /// `--plugin-test`: absent, the runtime's own values.
    pub plugin_test: plugins::knobs::Knobs,
    /// The daemon runs inside another program (a test) that also starts processes of its own, such as `aloft`
    /// without a token: those are the person at a shell, not programs the daemon started. Off, a token-less process
    /// with the daemon as an ancestor is nobody. Only code that calls [`run`] can set it; no argument does.
    pub hosted: bool,
}

pub fn parse_args(args: impl IntoIterator<Item = String>) -> Result<Config, String> {
    parse_args_for(args, cfg!(debug_assertions))
}

/// [`parse_args`] for a debug (`true`) or release build.
fn parse_args_for(args: impl IntoIterator<Item = String>, debug: bool) -> Result<Config, String> {
    let mut port = None;
    let mut exit_with_stdin = false;
    let mut limits = Limits::default();
    let mut client_dir = None;
    let mut paths = false;
    let mut plugin_test = plugins::knobs::Knobs::default();
    let mut it = args.into_iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--port" => {
                let v = it.next().ok_or("--port needs a number")?;
                port = Some(v.parse().map_err(|_| format!("--port: not a port: {v}"))?);
            }
            "--exit-with-stdin" => exit_with_stdin = true,
            "--paths" => paths = true,
            "--client-dir" if debug => {
                let dir = PathBuf::from(it.next().ok_or("--client-dir needs a folder")?);
                if !dir.is_absolute() {
                    return Err("--client-dir needs an absolute folder".into());
                }
                client_dir = Some(dir);
            }
            "--client-dir" => return Err("--client-dir is for debug builds only".into()),
            "--plugin-test" if debug => {
                plugin_test = plugins::knobs::Knobs::parse(&it.next().ok_or("--plugin-test needs its JSON")?)?;
            }
            "--plugin-test" => return Err("--plugin-test is for debug builds only".into()),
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
    Ok(Config { port, exit_with_stdin, limits, client_dir, paths, plugin_test, hosted: false })
}

/// What `--paths` prints: the data folder, the local socket and the port, as one JSON line. Nothing is opened,
/// bound or created.
pub fn paths(config: &Config, data: &std::path::Path) -> Result<String, String> {
    let socket = agentloft_protocol::paths::socket_path(data).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({"data": data, "socket": socket, "port": config.port.unwrap_or(DEFAULT_PORT)}).to_string())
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
    folders::register(&mut r);
    handlers::state::register(&mut r);
    handlers::terminal::register(&mut r);
    handlers::client::register(&mut r);
    handlers::settings::register(&mut r);
    handlers::daemon::register(&mut r, links.clone());
    handlers::access::register(&mut r, links.clone());
    handlers::layout::register(&mut r);
    handlers::overlay::register(&mut r);
    handlers::frame::register(&mut r);
    handlers::browser::register(&mut r);
    handlers::folders::register(&mut r, links.clone());
    handlers::files::register(&mut r);
    handlers::uploads::register(&mut r);
    handlers::network::register(&mut r, links.clone());
    handlers::rooms::register(&mut r);
    handlers::agents::register(&mut r);
    handlers::plugin::register_with(&mut r, links);
    r
}

/// How terminals start: `backend` and `grid`, with the daemon's environment minus its own variables (all but the data
/// folder) for the children.
/// Under the systemd unit, the user manager's session variables are laid over it at each start ([`environment`]).
pub fn spawner(backend: Arc<dyn terminal::PtyBackend>, grid: state::GridFactory) -> Spawner {
    let base = utf8_vars(std::env::vars_os());
    let service = environment::under_service(&base);
    let env = environment::source(terminal::child_env(&base), service, environment::systemctl());
    Spawner { backend: Some(backend), grid, env }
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

/// How long the plugin backends have to stop when the daemon exits.
const HOSTS_STOP_WAIT: std::time::Duration = std::time::Duration::from_secs(8);

/// The daemon is exiting: every terminal closes and every plugin backend stops, together, each bounded.
async fn end_programs(state: &State) {
    let by = std::time::Instant::now() + HOSTS_STOP_WAIT;
    tokio::join!(state.close_all(handlers::terminal::CLOSE_WAIT), state.plugins.hosts.stop_all(by));
}

/// `--reap <lifeline-fd> -- argv…`: the hidden mode a plugin's program runs under (`plugins::procs`). `None`: the
/// arguments are not that mode's. Refused on a terminal (it is never run by hand) and without an open lifeline
/// descriptor.
pub fn reap_args(
    args: &[String],
    on_a_tty: bool,
    fd_open: impl Fn(i32) -> bool,
) -> Option<Result<plugins::procs::Reap, String>> {
    if args.first().map(String::as_str) != Some("--reap") {
        return None;
    }
    let check = || {
        if on_a_tty {
            return Err("--reap is not for a terminal".to_string());
        }
        let fd: i32 = args.get(1).and_then(|s| s.parse().ok()).ok_or("--reap needs its lifeline descriptor")?;
        if fd < 3 || !fd_open(fd) {
            return Err(format!("--reap: descriptor {fd} is not an open lifeline"));
        }
        if args.get(2).map(String::as_str) != Some("--") || args.len() < 4 {
            return Err("--reap: the program goes after --".into());
        }
        Ok(plugins::procs::Reap { lifeline: fd, argv: args[3..].to_vec() })
    };
    Some(check())
}

/// Why the daemon could not start, and the exit code to stop with.
#[derive(Debug)]
pub struct Fatal {
    pub code: i32,
    pub message: String,
}

/// Runs the daemon until SIGTERM, SIGINT, `daemon.stop` or (with `--exit-with-stdin`) stdin closing; then closes
/// every terminal, waiting at most a couple of seconds, and returns. The caller exits the process. `data` is the data
/// folder.
///
/// The order matters: the data folder is checked first, then the port is bound, so a second daemon stops before it
/// touches the first one's token file or socket. When the port or the store is taken and this data folder's socket
/// answers, agentloft is already running: that is not a failure (exit 0, so no service manager restarts it).
/// Anything else that holds them is (exit 2).
pub async fn run(config: Config, data: PathBuf, spawner: Spawner) -> Result<(), Fatal> {
    release();
    let fatal = |code, message: String| Fatal { code, message };
    let socket_path = agentloft_protocol::paths::socket_path(&data).map_err(|e| fatal(2, e.to_string()))?;
    auth::token_file::ensure_private_dir(&data).map_err(|e| fatal(2, e))?;
    let links = Arc::new(auth::Links::default());
    let router = router_with(links.clone());
    let missing = router.missing();
    if !missing.is_empty() {
        return Err(fatal(1, format!("no handler for {}", missing.join(", "))));
    }

    // The store's lock first (it knows the port), then the port: a second daemon stops at one of them, before it touches
    // the first one's socket or token file.
    let taken = |message: String| {
        if auth::socket::answers(&socket_path) {
            fatal(0, format!("already running (its socket {} answers)", socket_path.display()))
        } else {
            fatal(2, message)
        }
    };
    let clock: Arc<dyn ports::Clock> = Arc::new(ports::SystemClock);
    let domains = Arc::new(domain::SqlDomains::open(&data, clock.clone()).map_err(|e| match e {
        store::StoreError::Locked => taken(format!("another agentloft is using {}", data.display())),
        other => fatal(2, format!("the store in {}: {other}", data.display())),
    })?);
    // `--port 0` (tests) is any free port until the settings keep one, and does not win over them.
    let fixed = config.port.filter(|p| *p != 0);
    let network = network::listener::starting(&*domains, fixed);
    let any = config.port == Some(0) && ports::NetworkStore::network(&*domains).is_none();
    let port = if any { 0 } else { network.settings.port };
    let loopback = auth::front_door::bind_loopback(port).map_err(taken)?;
    links.bound(loopback.port);
    let socket = auth::socket::bind(&socket_path).map_err(|e| fatal(2, e))?;
    let local = auth::token_file::write(&data).map_err(|e| fatal(2, e))?;
    audit::install(audit::AccessLog::open(&data).map_err(|e| fatal(2, e))?);

    let open = Arc::new(server::Open::default());
    let revoker = Arc::new(auth::end::Revoker::new(domains.clone(), open.clone()));
    let agents = Arc::new(auth::AgentTokens::default());
    // The daemon is built after the hub; the supervisor finds it here.
    let late: Arc<std::sync::OnceLock<_>> = Arc::default();
    let ports = Ports {
        model: domains.clone(),
        records: domains.clone(),
        access: domains.clone(),
        revoke: revoker.clone(),
        terminals_port: Arc::new(ports::fake::NotBuilt),
        project_store: domains.clone(),
        settings_store: domains.clone(),
        fanout: open.clone(),
        agent_tokens: agents.clone(),
        clock: clock.clone(),
        layouts: domains.clone(),
        pages: domains.clone(),
        folders: domains.clone(),
        rooms: domains.clone(),
        file_panes: domains.clone(),
        save_temps: domains.clone(),
        plugins: plugins::Hub::real(&plugins::hub::Deps {
            data: data.clone(),
            clock: clock.clone(),
            knobs: Arc::new(config.plugin_test.clone()),
            records: domains.clone(),
            store: domains.plugin_store(),
            model: domains.clone(),
            placements: domains.clone(),
            fanout: open.clone(),
            daemon: late.clone(),
            port: loopback.port,
            tokens: agents.clone(),
        }),
    };
    let state = Arc::new(State::new(spawner, ports));
    state.files.at(data.clone());
    state.files.client_at(auth::front_door::canonical_origin(loopback.port));
    tokio::spawn(handlers::plugin::manage::keep_index_fresh(Arc::downgrade(&state)));
    tokio::spawn(handlers::plugin::manage::follow_secrets(Arc::downgrade(&state)));
    tokio::spawn(handlers::rooms::follow_plugins(Arc::downgrade(&state)));
    domains.wire(open.clone(), state.live_status());
    handlers::plugin::manage::place_fresh(&state);
    let connections: std::sync::Weak<dyn server::Connections + Send + Sync> = Arc::downgrade(&state) as _;
    revoker.wire(connections);
    // Before anyone can save: what the saves and uploads of an earlier run left beside their files.
    state.transfers.sweep_left();
    tokio::spawn(transfers::drops::keep_swept(Arc::downgrade(&state.transfers)));
    tokio::spawn(plugins::blobs::keep_swept(Arc::downgrade(&state.plugins.blobs)));
    // Before any terminal starts: the folder that puts the daemon's own `aloft` first on their PATH.
    if let Err(e) = crate::agents::bin::make(&data, crate::agents::bin::beside().as_deref()) {
        eprintln!("agentloft-daemon: {}: {e}", crate::agents::bin::dir(&data).display());
    }
    // The stored tabs come back before anyone can connect: shells fresh, commands stopped, missing folders marked.
    let restored = state.restore().await;
    eprintln!(
        "agentloft-daemon: restored tabs: {} started, {} stopped, {} with a missing folder, {} agents to resume",
        restored.started, restored.stopped, restored.missing, restored.resuming
    );
    // After the restore: wiring sweeps the homes of tabs that are no longer kept.
    state.wire_agents();
    // The gate's ports before any agent reports: a report before the first send still reaches the terminal's line.
    crate::handlers::agents::send::wire(&state);

    let mut credentials =
        auth::Credentials::new(local, domains.clone(), agents, links.tickets.clone()).with_clock(clock.clone());
    if config.hosted {
        credentials = credentials.hosted();
    }
    let credentials = Arc::new(credentials);
    let stop = links.stop.clone();
    let daemon = Arc::new(
        server::Daemon::with(
            router,
            state.clone(),
            credentials,
            config.limits,
            open.clone(),
            domains.clone(),
            clock.clone(),
        )
        .telling_port(links.clone()),
    );
    let _ = late.set(Arc::downgrade(&daemon));
    let files = config.client_dir.clone().map_or(http::Files::Embedded, http::Files::Dir);
    let lookup = state.clone();
    let grant: plugins::page_files::GrantOf = Arc::new(move |who| access::Lookup::grant(&*lookup, who));
    let views = plugins::page_files::PageFiles::over(&state.plugins, grant, &data);
    let front = Arc::new(
        http::Front::new(links.clone(), domains.clone(), clock, files)
            .with_views(views)
            .with_transfers(state.transfers.clone()),
    );
    let app = http::app(daemon.clone(), front);

    let port = loopback.port;
    let conns = Arc::new(conns::Conns::default());
    let deps = network::listener::Deps {
        store: domains,
        fanout: open,
        links: links.clone(),
        conns,
        state: state.clone(),
        app,
        fixed,
    };
    let listener = network::listener::Listener::start(deps, network, loopback).await.map_err(|e| fatal(2, e))?;
    let _ = links.listener.set(listener);
    let mut servers = tokio::task::JoinSet::new();
    socket.set_nonblocking(true).map_err(|e| fatal(2, e.to_string()))?;
    let socket = tokio::net::UnixListener::from_std(socket).map_err(|e| fatal(2, e.to_string()))?;
    servers.spawn(server::serve_socket(socket, daemon.clone()));
    tokio::spawn(agents::detect::serve(Arc::downgrade(&state)));
    tokio::spawn(agents::start::after_listen(state.clone()));
    // Now that it serves their links; nothing here waits for them.
    state.plugins.hosts.keep_running();
    println!("listening 127.0.0.1:{port}");

    let ending = tokio::select! {
        _ = servers.join_next() => {
            eprintln!("agentloft-daemon: a listener stopped");
            None
        }
        why = shutdown_signal(config.exit_with_stdin) => Some((why, CloseCode::Away, "daemon exiting")),
        () = stop.notified() => {
            let stopped = CloseCode::from(agentloft_protocol::close::DAEMON_STOPPED);
            Some(("stopped on request", stopped, "daemon stopped"))
        }
    };
    if let Some((why, code, reason)) = ending {
        // Terminals and plugin backends live until closed or the daemon exits: end every one, bounded, before exiting.
        eprintln!("agentloft-daemon: {why}; closing terminals and stopping plugins");
        end_programs(&state).await;
        state.plugins.blobs.clear();
        // Then every connection, after its last events, with the reason (a client otherwise sees the socket drop).
        daemon.close_connections(code, reason, CLOSE_CONNECTIONS_WAIT).await;
    }
    servers.abort_all();
    let _ = std::fs::remove_file(&socket_path);
    Ok(())
}

/// The release this program is: `VERSION` beside it, as it was at the first question. An update may replace the folder
/// while the daemon runs, so it is asked at the start.
pub(crate) fn release() -> Option<&'static str> {
    static RELEASE: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    RELEASE.get_or_init(|| release_in(std::env::current_exe().ok()?.parent()?)).as_deref()
}

fn release_in(folder: &std::path::Path) -> Option<String> {
    let v = std::fs::read_to_string(folder.join("VERSION")).ok()?.trim().to_string();
    let plain = |c: char| c.is_ascii_alphanumeric() || ".-+".contains(c);
    (v.starts_with(|c: char| c.is_ascii_digit()) && v.len() <= 64 && v.chars().all(plain)).then_some(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn the_outbox_cap_flag_sets_the_cap_only() {
        let config = parse_args(args(&["--outbox-cap-bytes", "65536"])).unwrap();
        assert_eq!(config.limits.cap, 65536);
        assert_eq!(config.limits.headroom, Limits::default().headroom);
        assert_eq!(parse_args(args(&[])).unwrap().limits, Limits::default());
        assert!(parse_args(args(&["--outbox-cap-bytes", "0"])).is_err());
        assert!(parse_args(args(&["--outbox-cap-bytes", "lots"])).is_err());
    }

    #[test]
    fn no_argument_hosts_the_daemon() {
        for debug in [false, true] {
            assert!(!parse_args_for(args(&[]), debug).unwrap().hosted);
            for flag in ["--hosted", "--hosted=true", "hosted"] {
                assert!(parse_args_for(args(&[flag]), debug).is_err(), "{flag} (debug: {debug})");
            }
        }
        let every =
            args(&["--port", "0", "--exit-with-stdin", "--paths", "--plugin-test", "{}", "--client-dir", "/tmp"]);
        assert!(!parse_args_for(every, true).unwrap().hosted, "every argument a debug build takes");
    }

    #[test]
    fn a_release_build_refuses_plugin_test() {
        let knobs = args(&["--plugin-test", r#"{"idleMs":5}"#]);
        assert!(parse_args_for(knobs.clone(), false).unwrap_err().contains("debug builds only"));
        let debug = parse_args_for(knobs, true).unwrap();
        assert_eq!(debug.plugin_test.idle_ms, Some(5));
        assert!(parse_args_for(args(&["--plugin-test", r#"{"nope":1}"#]), true).is_err(), "an unknown knob");
    }

    #[test]
    fn reap_refuses_a_tty_and_a_missing_fd() {
        let open = |fd: i32| fd == 7;
        let reap = args(&["--reap", "7", "--", "lsp", "--stdio"]);
        let ok = reap_args(&reap, false, open).unwrap().unwrap();
        assert_eq!((ok.lifeline, ok.argv), (7, args(&["lsp", "--stdio"])));
        assert!(reap_args(&reap, true, open).unwrap().is_err(), "on a terminal");
        assert!(reap_args(&args(&["--reap", "8", "--", "lsp"]), false, open).unwrap().is_err(), "a closed descriptor");
        assert!(reap_args(&args(&["--reap", "--", "lsp"]), false, open).unwrap().is_err(), "no descriptor");
        assert!(
            reap_args(&args(&["--reap", "0", "--", "lsp"]), false, |_| true).unwrap().is_err(),
            "stdin is no lifeline"
        );
        assert!(reap_args(&args(&["--reap", "7", "--"]), false, open).unwrap().is_err(), "no program");
        assert!(reap_args(&args(&["--port", "1"]), false, open).is_none(), "not the mode");
    }

    /// The daemon's exit stops every plugin backend, beside closing the terminals.
    #[tokio::test]
    async fn daemon_exit_stops_all_hosts() {
        let hosts = Arc::new(plugins::fake::RecordingHosts::default());
        let h = hosts.clone();
        let f = state::fake_with(&["p1"], terminal::fake::FakeScript::default(), move |ports, _| {
            ports.plugins.hosts = h;
        });
        end_programs(&f.state).await;
        assert!(hosts.stopped_all.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn principals_are_gone() {
        assert!(parse_args(args(&["--principals", "p.json"])).unwrap_err().contains("unknown argument"));
    }

    #[test]
    fn only_loopback_is_accepted() {
        // The command line names no address: that is the network settings'.
        assert!(parse_args(args(&["--listen", "0.0.0.0:0"])).is_err());
        assert!(parse_args(args(&["--listen", "127.0.0.1:0"])).is_err());
        assert_eq!(parse_args(args(&["--port", "0"])).unwrap().port, Some(0));
        assert_eq!(parse_args(args(&[])).unwrap().port, None);
        assert!(parse_args(args(&["--port", "65536"])).is_err());
    }

    fn no_terminals() -> Spawner {
        Spawner {
            backend: None,
            grid: Arc::new(|c, r| Box::new(terminal::fake::ReplayGrid::new(c, r))),
            env: Arc::new(Vec::new),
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
