//! agentloftd's entry point: parse the command line and run the daemon (`lib.rs` says how to use it).

#[tokio::main]
async fn main() {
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
