//! agentloftd: the daemon (foundations §1). Step 1 skeleton: a loopback WebSocket listener that authenticates a
//! connection from a token, dispatches the protocol's methods through the one grant check, and answers.
//!
//! Usage: `agentloft-daemon --principals <file> [--listen 127.0.0.1:0] [--exit-with-stdin]`
//! - `--principals`: skeleton-only JSON, `{ "tokens": { "<token>": {"kind": "owner"} |
//!   {"kind": "guest", "project": "<id>", "write": false} }, "projects": { "<id>": "<name>" } }`.
//! - `--exit-with-stdin`: exit when stdin closes, so a test runner that dies never leaves a daemon behind.
//!
//! Prints `listening <addr>` on stdout once it accepts connections.

mod access;
mod projects;
mod router;
mod server;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

use agentloft_protocol::ProjectId;
use serde::Deserialize;
use tokio::io::AsyncReadExt;

use crate::access::Principal;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum PrincipalSpec {
    Owner,
    Guest { project: String, write: bool },
}

#[derive(Deserialize)]
struct PrincipalsFile {
    tokens: HashMap<String, PrincipalSpec>,
    #[serde(default)]
    projects: HashMap<String, String>,
}

struct Args {
    listen: SocketAddr,
    principals: String,
    exit_with_stdin: bool,
}

fn parse_args() -> Result<Args, String> {
    let mut listen: SocketAddr = "127.0.0.1:0".parse().expect("a valid default address");
    let mut principals = None;
    let mut exit_with_stdin = false;
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--listen" => {
                let v = it.next().ok_or("--listen needs an address")?;
                listen = v.parse().map_err(|_| format!("--listen: not an address: {v}"))?;
            }
            "--principals" => principals = Some(it.next().ok_or("--principals needs a file")?),
            "--exit-with-stdin" => exit_with_stdin = true,
            other => return Err(format!("unknown argument {other}")),
        }
    }
    // No sign-in, Host or Origin checks exist yet: the skeleton never listens beyond loopback.
    if !listen.ip().is_loopback() {
        return Err(format!("{listen} is not a loopback address; the skeleton listens on loopback only"));
    }
    Ok(Args { listen, principals: principals.ok_or("--principals is required")?, exit_with_stdin })
}

#[tokio::main]
async fn main() {
    let args = parse_args().unwrap_or_else(|e| {
        eprintln!("agentloft-daemon: {e}");
        std::process::exit(2);
    });
    let file: PrincipalsFile = std::fs::read_to_string(&args.principals)
        .map_err(|e| e.to_string())
        .and_then(|s| serde_json::from_str(&s).map_err(|e| e.to_string()))
        .unwrap_or_else(|e| {
            eprintln!("agentloft-daemon: {}: {e}", args.principals);
            std::process::exit(2);
        });

    let router = projects::router();
    let missing = router.missing();
    if !missing.is_empty() {
        eprintln!("agentloft-daemon: no handler for {}", missing.join(", "));
        std::process::exit(1);
    }

    let state = projects::State::default();
    *state.projects.lock().expect("projects lock") =
        file.projects.into_iter().map(|(id, name)| (ProjectId(id), name)).collect();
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

    let listener = tokio::net::TcpListener::bind(args.listen).await.unwrap_or_else(|e| {
        eprintln!("agentloft-daemon: cannot listen on {}: {e}", args.listen);
        std::process::exit(1);
    });
    println!("listening {}", listener.local_addr().expect("a bound listener has an address"));

    let daemon = Arc::new(server::Daemon { router, state, tokens });
    if args.exit_with_stdin {
        tokio::spawn(async {
            let mut sink = Vec::new();
            let _ = tokio::io::stdin().read_to_end(&mut sink).await;
            std::process::exit(0);
        });
    }
    server::serve(listener, daemon).await;
}
