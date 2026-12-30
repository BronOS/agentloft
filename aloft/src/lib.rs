//! `aloft`: the agentloft command line. It talks to the daemon over the socket at
//! `agentloft_protocol::paths::socket_path`, as the local shell (no token) or, inside a terminal the daemon started,
//! as that terminal's agent (`AGENTLOFT_TOKEN`). The daemon decides what either may do; `aloft` holds no rights.
//!
//! `aloft open [--print]`: asks the daemon for a one-time sign-in link (`access.pairLink`) and prints it. On macOS it
//! also opens it in the default browser, unless `--print`, by handing it to LaunchServices in this process: never
//! through `/usr/bin/open`, whose arguments every user of the machine can read with `ps`. Elsewhere it only prints,
//! since the openers there take the link as an argument.

use std::path::Path;
use std::time::Duration;

use agentloft_protocol::{ClientMessage, PROTOCOL_VERSION};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

pub mod base64;
pub mod browser;
pub mod command;
pub mod file;
pub mod goes_on;
pub mod hook;
pub mod overlay;
pub mod package;
pub mod plugin;
pub mod remote;
pub mod room;
pub mod secrets;
pub mod service;
pub mod tunnel;

/// The names `aloft` keeps for itself: no plugin command may take one. One list, in the protocol crate, which the
/// manifest's check reads too.
pub use agentloft_protocol::{ALOFT_COMMANDS, CORE_COMMANDS};

/// Every wait on the daemon is bounded.
const ANSWER_WAIT: Duration = Duration::from_secs(10);

/// Opens a link in the browser. Faked in tests.
pub trait Opener {
    fn open(&self, link: &str) -> Result<(), String>;
}

/// LaunchServices, which hands the link to the default browser: called here, so the link is in no process's
/// arguments.
pub struct SystemOpener;

impl Opener for SystemOpener {
    #[cfg(target_os = "macos")]
    fn open(&self, link: &str) -> Result<(), String> {
        launch_services::open(link)
    }

    #[cfg(not(target_os = "macos"))]
    fn open(&self, _: &str) -> Result<(), String> {
        Err("opening a link is only built for macOS".into())
    }
}

#[cfg(target_os = "macos")]
mod launch_services {
    use std::ffi::c_void;

    type CFTypeRef = *const c_void;
    const UTF8: u32 = 0x0800_0100;

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFURLCreateWithBytes(
            alloc: CFTypeRef,
            bytes: *const u8,
            len: isize,
            encoding: u32,
            base: CFTypeRef,
        ) -> CFTypeRef;
        fn CFRelease(cf: CFTypeRef);
    }

    #[link(name = "CoreServices", kind = "framework")]
    unsafe extern "C" {
        fn LSOpenCFURLRef(url: CFTypeRef, launched: *mut CFTypeRef) -> i32;
    }

    /// Opens `link` with the application LaunchServices picks for its scheme.
    pub fn open(link: &str) -> Result<(), String> {
        let len = isize::try_from(link.len()).map_err(|_| "the link is too long".to_string())?;
        // SAFETY: the bytes and length describe `link`, which outlives the call; a null allocator is the default one
        // and a null base means an absolute URL. The URL returned is released below, once.
        let url = unsafe { CFURLCreateWithBytes(std::ptr::null(), link.as_ptr(), len, UTF8, std::ptr::null()) };
        if url.is_null() {
            return Err("not a link LaunchServices can read".into());
        }
        // SAFETY: `url` is a live CFURL; a null out-pointer asks for no launched URL back.
        let status = unsafe { LSOpenCFURLRef(url, std::ptr::null_mut()) };
        // SAFETY: `url` was created above and is released exactly once.
        unsafe { CFRelease(url) };
        if status == 0 { Ok(()) } else { Err(format!("LaunchServices answered {status}")) }
    }
}

/// Whether `aloft open` opens the link here: on macOS, unless `--print`.
pub fn opens(print_only: bool) -> bool {
    cfg!(target_os = "macos") && !print_only
}

/// A WebSocket connection to the daemon over its local socket.
pub type Ws = tokio_tungstenite::WebSocketStream<tokio::net::UnixStream>;

/// A connection to the daemon on `socket`, past `hello`.
pub async fn connect(socket: &Path, token: &str) -> Result<Ws, String> {
    connect_as(socket, token).await.map(|(ws, _)| ws)
}

/// A connection to the daemon on `socket`, past `hello`, and the daemon's `welcome` (who this caller is).
pub async fn connect_as(socket: &Path, token: &str) -> Result<(Ws, Value), String> {
    let stream = tokio::net::UnixStream::connect(socket)
        .await
        .map_err(|e| format!("the daemon is not running ({}: {e})", socket.display()))?;
    // On the socket the URL is only a formality: no Host or Origin is checked there.
    let (mut ws, _) = tokio::time::timeout(ANSWER_WAIT, tokio_tungstenite::client_async("ws://localhost/ws", stream))
        .await
        .map_err(|_| "the daemon did not answer".to_string())?
        .map_err(|e| format!("connecting to the daemon: {e}"))?;
    let hello = ClientMessage::Hello { token: token.to_string(), protocol: PROTOCOL_VERSION };
    send(&mut ws, &serde_json::to_value(&hello).expect("hello serialises")).await?;
    let first = next(&mut ws, Some(ANSWER_WAIT)).await?;
    match first["type"].as_str() {
        Some("welcome") => Ok((ws, first)),
        _ => Err(describe(&first)),
    }
}

async fn send(ws: &mut Ws, msg: &Value) -> Result<(), String> {
    ws.send(Message::text(msg.to_string())).await.map_err(|e| format!("talking to the daemon: {e}"))
}

/// The next text message from the daemon, waiting at most `wait` (`None`: as long as it takes).
pub async fn next(ws: &mut Ws, wait: Option<Duration>) -> Result<Value, String> {
    loop {
        let msg = match wait {
            Some(wait) => {
                tokio::time::timeout(wait, ws.next()).await.map_err(|_| "the daemon did not answer".to_string())?
            }
            None => ws.next().await,
        };
        let msg = msg.ok_or("the daemon closed the connection")?.map_err(|e| format!("talking to the daemon: {e}"))?;
        match msg {
            Message::Text(t) => return serde_json::from_str(t.as_str()).map_err(|e| e.to_string()),
            Message::Close(_) => return Err("the daemon closed the connection".into()),
            _ => continue,
        }
    }
}

fn describe(answer: &Value) -> String {
    match (answer["error"]["code"].as_str(), answer["error"]["message"].as_str()) {
        (Some("unauthenticated"), _) => "the daemon does not know this caller (AGENTLOFT_TOKEN?)".into(),
        (Some(code), Some(message)) => said(&format!("{code}: {message}")),
        _ => said(&format!("unexpected answer: {answer}")),
    }
}

/// Text from outside (the daemon, a plugin's manifest) as it may reach the terminal: no escape sequences, so it sets
/// no title, no colour and no clipboard.
pub fn said(message: &str) -> String {
    command::inert(message.as_bytes())
}

/// One request; its result, or the daemon's error in words.
pub async fn call(ws: &mut Ws, method: &str, params: Value) -> Result<Value, String> {
    call_with(ws, method, params, ANSWER_WAIT).await
}

/// One request that may take longer than most (a method with its own limit): its result, or the daemon's error.
pub async fn call_with(ws: &mut Ws, method: &str, params: Value, wait: Duration) -> Result<Value, String> {
    send(ws, &json!({"type": "request", "id": 1, "method": method, "params": params})).await?;
    loop {
        let answer = next(ws, Some(wait)).await?;
        if answer["id"] != 1 {
            continue;
        }
        return match answer.get("result") {
            Some(result) if answer["type"] == "response" => Ok(result.clone()),
            _ => Err(describe(&answer)),
        };
    }
}

/// `aloft open`: the link is printed (through `print`), then opened when `opens(print_only)`.
pub async fn open(
    socket: &Path,
    token: &str,
    print_only: bool,
    opener: &dyn Opener,
    print: &mut dyn FnMut(&str),
) -> Result<(), String> {
    let mut ws = connect(socket, token).await?;
    let result = call(&mut ws, "access.pairLink", json!({})).await?;
    let _ = ws.close(None).await;
    let link = result["link"].as_str().ok_or("the daemon sent no link")?;
    print(link);
    if opens(print_only) {
        opener.open(link)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    /// What the daemon says reaches the terminal inert: a manifest key holding escape sequences sets no title and no
    /// clipboard.
    #[test]
    fn the_daemons_words_are_printed_inert() {
        let hostile = "plugin.json: unknown field `x \u{1b}]0;PWNED\u{7}\u{1b}[31mRED`";
        let said = super::describe(&serde_json::json!({ "error": { "code": "refused", "message": hostile } }));
        assert!(!said.contains('\u{1b}') && !said.contains('\u{7}'), "{said:?}");
        assert!(said.starts_with("refused: plugin.json: unknown field"), "{said:?}");
        assert!(!super::said(hostile).contains('\u{1b}'));
    }

    /// The link is a secret, and every user of the machine can read every process's arguments (`ps`): `aloft`
    /// starts no process at all, so the link can be in none's.
    #[test]
    fn no_process_is_started_with_the_link() {
        let spawn = concat!("Command", "::new");
        let files = [
            ("lib.rs", include_str!("lib.rs")),
            ("main.rs", include_str!("main.rs")),
            ("overlay.rs", include_str!("overlay.rs")),
            ("plugin.rs", include_str!("plugin.rs")),
            ("command.rs", include_str!("command.rs")),
            ("base64.rs", include_str!("base64.rs")),
            ("hook.rs", include_str!("hook.rs")),
            ("remote.rs", include_str!("remote.rs")),
        ];
        for (file, text) in files {
            assert!(!text.contains(spawn), "{file} starts a process");
        }
    }

    /// Every word `aloft` answers itself is one of its own commands, so a plugin's command can never shadow one.
    #[test]
    fn aloft_arms_are_core_commands() {
        let main = include_str!("main.rs");
        let arms: Vec<&str> =
            main.split("Some(\"").skip(1).filter_map(|rest| rest.split_once("\")").map(|(word, _)| word)).collect();
        assert!(arms.contains(&"open") && arms.contains(&"plugin"), "{arms:?}");
        for arm in arms {
            assert!(super::ALOFT_COMMANDS.contains(&arm), "{arm} is answered by aloft but not reserved");
        }
    }
}
