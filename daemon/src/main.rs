//! agentloftd's entry point: parse the command line and run the daemon (`lib.rs` says how to use it).

fn main() {
    // The reaper shim a plugin's program runs under: before any runtime starts, and never on a terminal.
    let args: Vec<String> = std::env::args().skip(1).collect();
    // SAFETY: isatty and fcntl only read the descriptor table.
    let on_a_tty = unsafe { libc::isatty(0) == 1 || libc::isatty(1) == 1 };
    let fd_open = |fd: i32| unsafe { libc::fcntl(fd, libc::F_GETFD) } != -1;
    if let Some(reap) = agentloft_daemon::reap_args(&args, on_a_tty, fd_open) {
        match reap {
            Ok(reap) => std::process::exit(agentloft_daemon::plugins::procs::reap_main(reap)),
            Err(e) => {
                eprintln!("agentloft-daemon: {e}");
                std::process::exit(2);
            }
        }
    }
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap_or_else(|e| {
        eprintln!("agentloft-daemon: no runtime: {e}");
        std::process::exit(2);
    });
    runtime.block_on(daemon());
}

async fn daemon() {
    // For the bench: which build this is (its numbers are a release build's).
    if std::env::args().nth(1).as_deref() == Some("--build-profile") {
        println!("{}", if cfg!(debug_assertions) { "debug" } else { "release" });
        return;
    }
    let config = agentloft_daemon::parse_args(std::env::args().skip(1)).unwrap_or_else(|e| {
        eprintln!("agentloft-daemon: {e}");
        std::process::exit(2);
    });
    // The one place the data folder is resolved: `AGENTLOFT_DATA_DIR`, else the platform's folder.
    let data = agentloft_protocol::paths::data_dir().unwrap_or_else(|e| {
        eprintln!("agentloft-daemon: {e}");
        std::process::exit(2);
    });
    if config.paths {
        match agentloft_daemon::paths(&config, &data) {
            Ok(line) => println!("{line}"),
            Err(e) => {
                eprintln!("agentloft-daemon: {e}");
                std::process::exit(2);
            }
        }
        return;
    }
    let spawner = agentloft_daemon::spawner(
        std::sync::Arc::new(agentloft_daemon::terminal::pty::PortablePtyBackend::new()),
        std::sync::Arc::new(agentloft_daemon::terminal::default_grid),
    );
    if let Err(fatal) = agentloft_daemon::run(config, data, spawner).await {
        // Code 0 too: "already running" is said, and is not a failure.
        eprintln!("agentloft-daemon: {}", fatal.message);
        std::process::exit(fatal.code);
    }
    // Exit at once: a blocking stdin read would otherwise hold the runtime's shutdown.
    std::process::exit(0);
}
