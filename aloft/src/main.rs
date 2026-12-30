//! `aloft`'s entry point; `lib.rs` says what each command does.

use std::time::Duration;

const USAGE: &str = "usage: aloft open [--print]
       aloft overlay [--size 40-100] [--title <t>] [--project <path>] [--wait [--button id=Label]...] -- <argv...>
       aloft overlay [...] --agent <id> [--model <m>] [--effort <e>]
       aloft overlay close <terminal>
       aloft browser open [<url|file>] [--tab|--panel|--overlay] [--new] | reload | url | close
       aloft file open <path>[:<line>]
       aloft room [status] | join <invite> | leave | read | send <name|all> <text...> | doc ls|get|put|append ...
       aloft remote [status] | set ... | reset | test   (reaching agentloft from elsewhere)
       aloft link [--yes]                               (let another browser or app in)
       aloft secrets [status] | unlock | migrate keychain|keyfile   (the key to your plugins' secrets)
       aloft service install [--daemon <path> | --restart] | uninstall | status
       aloft plugin link|install|list|status|log|restart|enable|disable|uninstall ... (aloft plugin for more)
       aloft [--stdin] <command> [args...]   a plugin's own command (--stdin: send stdin, read to its end)";

#[tokio::main(flavor = "current_thread")]
async fn main() {
    // Started by the app's `ssh` to ask the person something: nothing else is looked at.
    if let Some(code) = aloft::tunnel::asked() {
        std::process::exit(code);
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("open") => open(&args[1..]).await,
        Some("overlay") => {
            let (socket, token) = daemon();
            let code = aloft::overlay::run(&args[1..], &socket, &token, &mut |line| println!("{line}")).await;
            std::process::exit(code);
        }
        Some("browser") => {
            let (socket, token) = daemon();
            let code = aloft::browser::run(&args[1..], &socket, &token, &mut |line| println!("{line}")).await;
            std::process::exit(code);
        }
        Some("file") => {
            let (socket, token) = daemon();
            let code = aloft::file::run(&args[1..], &socket, &token, &mut |line| println!("{line}")).await;
            std::process::exit(code);
        }
        Some("room") => {
            let (socket, token) = daemon();
            let mut print = |text: &str| {
                use std::io::Write as _;
                let mut out = std::io::stdout().lock();
                out.write_all(text.as_bytes()).and_then(|()| out.flush())
            };
            std::process::exit(aloft::room::run(&args[1..], &socket, &token, &mut print).await);
        }
        Some("service") => service(&args[1..]).await,
        Some("plugin") => plugin(&args[1..]).await,
        Some("remote") => remote(aloft::remote::parse(&args[1..])).await,
        Some("secrets") => secrets(&args[1..]).await,
        Some("link") => remote(aloft::remote::parse_link(&args[1..])).await,
        Some("tunnel") => tunnel(&args[1..]).await,
        Some("hook") => {
            hook(&args[1..]).await;
            std::process::exit(0)
        }
        Some(name) if !aloft::ALOFT_COMMANDS.contains(&name) => command(name, &args[1..]).await,
        _ => fail(USAGE),
    }
}

/// `aloft hook <event>`: silent, and exits 0 within its deadline whatever happens (`aloft::hook`).
async fn hook(args: &[String]) {
    // Nothing reaches the agent's terminal, not even a panic's words, and a panic still exits 0.
    std::panic::set_hook(Box::new(|_| std::process::exit(0)));
    let [event] = args else { return };
    if !aloft::hook::event_ok(event) {
        return;
    }
    let Ok(data) = agentloft_protocol::paths::data_dir() else { return };
    let Ok(socket) = agentloft_protocol::paths::socket_path(&data) else { return };
    let token = std::env::var("AGENTLOFT_TOKEN").unwrap_or_default();
    let _ = tokio::time::timeout(aloft::hook::DEADLINE, aloft::hook::run(socket, token, event.clone())).await;
}

async fn remote(cmd: Result<aloft::remote::Cmd, String>) {
    use std::io::IsTerminal;
    let cmd = cmd.unwrap_or_else(|usage| {
        eprintln!("{usage}");
        std::process::exit(2)
    });
    let (socket, token) = daemon();
    let mut out = std::io::stdout();
    let colour = out.is_terminal();
    if let Err(e) = aloft::remote::execute(cmd, &socket, &token, &mut out, colour, &mut aloft::plugin::Terminal).await {
        fail(&e);
    }
}

async fn secrets(args: &[String]) {
    let cmd = aloft::secrets::parse(args).unwrap_or_else(|usage| {
        eprintln!("{usage}");
        std::process::exit(2)
    });
    let (socket, token) = daemon();
    let mut out = std::io::stdout();
    if let Err(e) = aloft::secrets::execute(cmd, &socket, &token, &mut out, &mut aloft::plugin::Terminal).await {
        fail(&e);
    }
}

/// `aloft tunnel`: one line for the app, then nothing until the app's end closes.
async fn tunnel(args: &[String]) {
    let link = aloft::tunnel::parse(args).unwrap_or_else(|usage| {
        eprintln!("{usage}");
        std::process::exit(2)
    });
    let (socket, token) = daemon();
    // Signing in may be what starts it there: the service is up before the daemon answers.
    if std::env::var_os(agentloft_protocol::paths::DATA_DIR_VAR).is_none() {
        wait_for(&socket, true, Duration::from_secs(20), service_runs).await;
    }
    let line = aloft::tunnel::answer(&socket, &token, link).await;
    println!("{line}");
    if line["error"].is_null() {
        let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
    }
}

async fn plugin(args: &[String]) {
    let cmd = aloft::plugin::parse(args).unwrap_or_else(|usage| {
        eprintln!("{usage}");
        std::process::exit(2)
    });
    let (socket, token) = daemon();
    let mut out = std::io::stdout();
    if let Err(e) = aloft::plugin::execute(cmd, &socket, &token, &mut out, &mut aloft::plugin::Terminal).await {
        fail(&e);
    }
}

/// A plugin's command; usage when no plugin has one by that name. `--stdin` first reads stdin to its end, before
/// anything connects; without it the command gets none.
async fn command(name: &str, args: &[String]) {
    let (name, args, stdin) = match (name, args.split_first()) {
        ("--stdin", Some((name, rest))) => {
            let stdin = aloft::command::read_stdin(&mut std::io::stdin()).unwrap_or_else(|e| fail(&e));
            (name.as_str(), rest, Some(stdin))
        }
        (name, _) => (name, args, None),
    };
    if !aloft::command::is_command_name(name) {
        fail(USAGE);
    }
    let (socket, token) = daemon();
    let (mut out, mut err) = (std::io::stdout(), std::io::stderr());
    match aloft::command::fall_through(&socket, &token, name, args, stdin, &mut out, &mut err).await {
        Ok(Some(code)) => std::process::exit(code),
        Ok(None) => fail(USAGE),
        Err(e) => fail(&e),
    }
}

async fn open(args: &[String]) {
    let print_only = match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        [] => false,
        ["--print"] => true,
        _ => fail(USAGE),
    };
    let (socket, token) = daemon();
    if let Err(e) = aloft::open(&socket, &token, print_only, &aloft::SystemOpener, &mut |link| println!("{link}")).await
    {
        fail(&e);
    }
}

/// The daemon's socket, and who this caller is to it.
fn daemon() -> (std::path::PathBuf, String) {
    let data = agentloft_protocol::paths::data_dir().unwrap_or_else(|e| fail(&e));
    let socket = agentloft_protocol::paths::socket_path(&data).unwrap_or_else(|e| fail(&e.to_string()));
    // Inside a terminal the daemon started this is the terminal's agent token; elsewhere, none: the local shell.
    let token = std::env::var("AGENTLOFT_TOKEN").unwrap_or_default();
    (socket, token)
}

async fn service(args: &[String]) {
    use aloft::service::{self, Os, SystemManager};

    let command = args.first().map(String::as_str).unwrap_or_default();
    if !matches!(command, "install" | "uninstall" | "status") {
        fail(USAGE);
    }
    // First, before any file or variable is read: an agent never touches the service.
    if let Some(why) = service::refusal(command, |k| std::env::var_os(k).is_some()) {
        fail(why);
    }
    let os = Os::current().unwrap_or_else(|| fail("aloft service is built for macOS and Linux only"));
    let home = std::env::var_os("HOME")
        .map(std::path::PathBuf::from)
        .filter(|h| h.is_absolute())
        .unwrap_or_else(|| fail("HOME is not set to an absolute path"));
    let dirs = service::Dirs::new(&home, std::env::var_os("XDG_CONFIG_HOME").as_deref());
    let manager = SystemManager { limit: Duration::from_secs(10) };
    match args.iter().skip(1).map(String::as_str).collect::<Vec<_>>().as_slice() {
        [] if command == "status" => println!("{}", service::status(os, &dirs, &manager).json()),
        [] if command == "uninstall" => match service::uninstall(os, &dirs, &manager) {
            Ok(true) => println!("removed: agentloft no longer starts at login; the running daemon goes on until then"),
            Ok(false) => println!("nothing to remove"),
            Err(e) => fail(&e),
        },
        rest if command == "install" => {
            let replace = rest == ["--restart"];
            let data = agentloft_protocol::paths::data_dir().unwrap_or_else(|e| fail(&e));
            let patient = SystemManager { limit: Duration::from_secs(60) };
            if replace && let Err(e) = service::answers(os, &manager) {
                fail(&e);
            }
            let mut turn = None;
            let daemon = match rest {
                [] | ["--restart"] => {
                    // The file itself: Homebrew links it into its own folder.
                    let exe = std::env::current_exe()
                        .and_then(|e| e.canonicalize())
                        .unwrap_or_else(|e| fail(&format!("where is aloft? {e}")));
                    let beside = exe.parent().unwrap_or(&exe);
                    // An unpacked release goes to its place first; a build runs from where it is.
                    match aloft::package::at(beside) {
                        Some(package) => {
                            turn = Some(aloft::package::lock(&data).unwrap_or_else(|e| fail(&e)));
                            aloft::package::place(&package, &data).unwrap_or_else(|e| fail(&e))
                        }
                        None => beside.to_path_buf(),
                    }
                    .join("agentloft-daemon")
                }
                ["--daemon", path] => std::path::absolute(path).unwrap_or_else(|e| fail(&format!("{path}: {e}"))),
                _ => fail(USAGE),
            };
            // The login shell gets 5 s to say its PATH (macOS); a slow profile leaves launchd's own.
            let shell = std::env::var("SHELL").ok();
            let session = service::session(os, shell.as_deref(), &SystemManager { limit: Duration::from_secs(5) });
            let before = service::written(os, &dirs);
            let (socket, token) = self::daemon();
            let ran = replace && service::status(os, &dirs, &manager).running;
            if replace && !ran {
                stop_other(&socket, &token).await;
            }
            if let Err(e) = service::install(os, &dirs, &daemon, &session, &manager) {
                fail(&e);
            }
            if replace {
                let up = match (ran || os == Os::Mac).then(|| service::restart(os, &dirs, &patient)) {
                    Some(Err(e)) => Err(e),
                    _ if serves(&manager, &socket, &token, Duration::from_secs(60)).await => Ok(()),
                    _ => Err("it did not answer".to_string()),
                };
                if let Err(why) = up {
                    let back = match before.as_ref().filter(|_| ran) {
                        Some(before) => {
                            service::put_back(os, &dirs, before, &patient).is_ok()
                                && serves(&manager, &socket, &token, Duration::from_secs(30)).await
                        }
                        None => false,
                    };
                    // The one that did not start goes, unless it is the earlier one, received again.
                    let new = daemon.parent().filter(|_| back && turn.is_some());
                    if let Some(new) =
                        new.filter(|_| before.as_ref() != Some(&service::file(os, &dirs, &daemon, &session).1))
                    {
                        let _ = std::fs::remove_dir_all(new);
                    }
                    let log = match os {
                        Os::Mac => "~/Library/Logs/agentloft/daemon.log",
                        Os::Linux => "journalctl --user -u agentloft",
                    };
                    let now = if back { "; the earlier one runs again" } else { "" };
                    fail(&format!("the new agentloft did not start ({why}){now}. Its log: {log}"));
                }
                if let Some(version) = daemon.parent().filter(|_| turn.is_some()) {
                    aloft::package::sweep(&data, version);
                }
            }
            drop(turn);
            println!("installed: agentloft starts at login, and now");
        }
        _ => fail(USAGE),
    }
}

/// Ends a daemon that runs outside the service: started by hand, or by the desktop app.
async fn stop_other(socket: &std::path::Path, token: &str) {
    if tokio::net::UnixStream::connect(socket).await.is_err() {
        return;
    }
    if let Ok(mut ws) = aloft::connect(socket, token).await {
        let _ = aloft::call(&mut ws, "daemon.stop", serde_json::json!({})).await;
    }
    if !wait_for(socket, false, Duration::from_secs(20), || true).await {
        fail("the agentloft that runs there did not stop");
    }
}

/// Waits until the daemon on `socket` answers a request: it listens before it has read its store and its tabs.
async fn serves(manager: &dyn aloft::service::Manager, socket: &std::path::Path, token: &str, limit: Duration) -> bool {
    let start = std::time::Instant::now();
    while start.elapsed() < limit {
        if aloft::tunnel::answer(socket, token, false).await["error"].is_null() {
            return true;
        }
        if aloft::service::Os::current().is_some_and(|os| aloft::service::gave_up(os, manager)) {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    false
}

/// Waits until a daemon listens on `socket`, or none does, while `on` holds: whether it came to that.
async fn wait_for(socket: &std::path::Path, up: bool, limit: Duration, on: impl Fn() -> bool) -> bool {
    let start = std::time::Instant::now();
    loop {
        if tokio::net::UnixStream::connect(socket).await.is_ok() == up {
            return true;
        }
        if start.elapsed() > limit || !on() {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// Whether the login service runs now.
fn service_runs() -> bool {
    use aloft::service::{Dirs, Os, SystemManager, status};
    let (Some(os), Some(home)) = (Os::current(), std::env::var_os("HOME")) else { return false };
    let dirs = Dirs::new(std::path::Path::new(&home), std::env::var_os("XDG_CONFIG_HOME").as_deref());
    status(os, &dirs, &SystemManager { limit: Duration::from_secs(5) }).running
}

fn fail(message: &str) -> ! {
    eprintln!("aloft: {}", aloft::said(message));
    std::process::exit(if message == USAGE { 2 } else { 1 });
}
