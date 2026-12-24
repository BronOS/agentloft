//! `aloft`'s entry point; `lib.rs` says what each command does.

const USAGE: &str = "usage: aloft open [--print]
       aloft overlay [--size 40-100] [--title <t>] [--project <path>] [--wait [--button id=Label]...] -- <argv...>
       aloft overlay [...] --agent <id> [--model <m>] [--effort <e>]
       aloft overlay close <terminal>
       aloft browser open [<url|file>] [--tab|--panel|--overlay] [--new] | reload | url | close
       aloft room [status] | join <invite> | leave | read | send <name|all> <text...> | doc ls|get|put|append ...
       aloft remote [status] | set ... | reset | test   (reaching agentloft from elsewhere)
       aloft link [--yes]                               (let another browser or app in)
       aloft service install [--daemon <path>] | uninstall | status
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
        Some("room") => {
            let (socket, token) = daemon();
            let mut print = |text: &str| {
                use std::io::Write as _;
                let mut out = std::io::stdout().lock();
                out.write_all(text.as_bytes()).and_then(|()| out.flush())
            };
            std::process::exit(aloft::room::run(&args[1..], &socket, &token, &mut print).await);
        }
        Some("service") => service(&args[1..]),
        Some("plugin") => plugin(&args[1..]).await,
        Some("remote") => remote(aloft::remote::parse(&args[1..])).await,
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

/// `aloft tunnel`: one line for the app, then nothing until the app's end closes.
async fn tunnel(args: &[String]) {
    let link = aloft::tunnel::parse(args).unwrap_or_else(|usage| {
        eprintln!("{usage}");
        std::process::exit(2)
    });
    let (socket, token) = daemon();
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

fn service(args: &[String]) {
    use aloft::service::{self, Os, SystemManager};
    use std::time::Duration;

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
            let daemon = match rest {
                [] => std::env::current_exe()
                    .map(|exe| exe.with_file_name("agentloft-daemon"))
                    .unwrap_or_else(|e| fail(&format!("where is aloft? {e}"))),
                ["--daemon", path] => std::path::absolute(path).unwrap_or_else(|e| fail(&format!("{path}: {e}"))),
                _ => fail(USAGE),
            };
            // The login shell gets 5 s to say its PATH (macOS); a slow profile leaves launchd's own.
            let shell = std::env::var("SHELL").ok();
            let session = service::session(os, shell.as_deref(), &SystemManager { limit: Duration::from_secs(5) });
            if let Err(e) = service::install(os, &dirs, &daemon, &session, &manager) {
                fail(&e);
            }
            println!("installed: agentloft starts at login, and now");
        }
        _ => fail(USAGE),
    }
}

fn fail(message: &str) -> ! {
    eprintln!("aloft: {}", aloft::said(message));
    std::process::exit(if message == USAGE { 2 } else { 1 });
}
