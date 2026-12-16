//! `aloft`'s entry point; `lib.rs` says what each command does.

const USAGE: &str = "usage: aloft open [--print]";

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let print_only = match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["open"] => false,
        ["open", "--print"] => true,
        _ => fail(USAGE),
    };
    let data = agentloft_protocol::paths::data_dir().unwrap_or_else(|e| fail(&e));
    let socket = agentloft_protocol::paths::socket_path(&data).unwrap_or_else(|e| fail(&e.to_string()));
    // Inside a terminal the daemon started this is the terminal's agent token; elsewhere, none: the local shell.
    let token = std::env::var("AGENTLOFT_TOKEN").unwrap_or_default();
    if let Err(e) = aloft::open(&socket, &token, print_only, &aloft::SystemOpener, &mut |link| println!("{link}")).await
    {
        fail(&e);
    }
}

fn fail(message: &str) -> ! {
    eprintln!("aloft: {message}");
    std::process::exit(if message == USAGE { 2 } else { 1 });
}
