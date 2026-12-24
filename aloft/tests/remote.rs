//! `aloft remote` and `aloft link` against a real daemon run in this process, on a data folder of its own. No port is
//! opened beyond this machine.

use std::path::{Path, PathBuf};
use std::time::Duration;

use aloft::plugin::Ask;
use aloft::remote::{execute, parse, parse_link};

/// A number no other call in this process gets: the clock alone can repeat (macOS counts microseconds), so two tests
/// running at once could name the same folder.
fn unique() -> u32 {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// A private folder under /tmp (short, for the socket path), removed on drop.
struct Folder(PathBuf);

impl Folder {
    fn new() -> Folder {
        use std::os::unix::fs::PermissionsExt;
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = PathBuf::from(format!("/tmp/aloft-test-{}-{nanos}-{}", std::process::id(), unique()));
        std::fs::create_dir(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        Folder(dir)
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn start_daemon(data: &Path) -> PathBuf {
    let config = agentloft_daemon::parse_args(["--port".to_string(), "0".to_string()]).unwrap();
    let spawner = agentloft_daemon::state::Spawner {
        backend: None,
        grid: std::sync::Arc::new(agentloft_daemon::terminal::default_grid),
        env: std::sync::Arc::new(Vec::new),
    };
    let data = data.to_path_buf();
    let socket = agentloft_protocol::paths::socket_path(&data).unwrap();
    tokio::spawn(async move {
        if let Err(e) = agentloft_daemon::run(config, data, spawner).await {
            panic!("the daemon stopped: {}", e.message);
        }
    });
    for _ in 0..500 {
        if tokio::net::UnixStream::connect(&socket).await.is_ok() {
            return socket;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the daemon's socket did not appear");
}

/// Answers every question the same way, and counts them.
struct Says(Option<bool>, usize);

impl Ask for Says {
    fn ask(&mut self, _: &str) -> Option<bool> {
        self.1 += 1;
        self.0
    }
}

async fn run(socket: &Path, words: &[&str], says: Option<bool>) -> (Result<(), String>, String, usize) {
    let args: Vec<String> = words[1..].iter().map(|w| w.to_string()).collect();
    let cmd = if words[0] == "link" { parse_link(&args) } else { parse(&args) }.unwrap();
    let (mut out, mut ask) = (Vec::new(), Says(says, 0));
    let done = execute(cmd, socket, "", &mut out, true, &mut ask).await;
    (done, String::from_utf8(out).unwrap(), ask.1)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_change_is_shown_and_asked_and_a_link_starts_with_the_public_url() {
    let dir = Folder::new();
    let socket = start_daemon(&dir.0.join("data")).await;
    let (done, text, _) = run(&socket, &["remote"], None).await;
    done.unwrap();
    assert!(text.contains("Listening on 127.0.0.1:") && text.contains("Allowed IPs     any"), "{text}");

    let set = ["remote", "set", "--public-url", "https://example.com/", "--allow", "10.0.0.0/8"];
    let (done, text, asked) = run(&socket, &set, Some(false)).await;
    assert_eq!((done.unwrap_err().as_str(), asked), ("nothing changed", 1));
    assert!(text.contains("Public URL      none -> https://example.com\n"), "{text}");
    let (done, _, _) = run(&socket, &set, None).await;
    assert!(done.unwrap_err().contains("--yes"), "no terminal to ask on");
    let (done, text, _) = run(&socket, &set, Some(true)).await;
    done.unwrap();
    assert!(text.contains("Links start with https://example.com"), "{text}");
    let (_, text, asked) = run(&socket, &set, None).await;
    assert_eq!((text.as_str(), asked), ("It is set so already.\n", 0));
    let (done, _, asked) = run(&socket, &["remote", "set", "--allow", "10.0.0/8", "--yes"], None).await;
    assert!(done.unwrap_err().contains("Did you mean 10.0.0.0/8?") && asked == 0);

    let (done, text, asked) = run(&socket, &["link"], Some(true)).await;
    done.unwrap();
    assert!(asked == 1 && text.contains("\nhttps://example.com/open#") && text.contains('█'), "{text}");
    let (done, text, _) = run(&socket, &["remote", "reset"], None).await;
    done.unwrap();
    assert!(text.contains("Public URL      none") && text.contains("10.0.0.0/8"), "{text}");
    let (_, text, _) = run(&socket, &["link", "--yes"], None).await;
    assert!(text.contains("It works on this computer only"), "{text}");
}

/// What the desktop app reads over SSH: the port that is really listened on, a link only when asked, and why not.
#[tokio::test(flavor = "multi_thread")]
async fn the_server_s_end_of_a_tunnel_says_the_port_and_makes_a_link() {
    let dir = Folder::new();
    let socket = start_daemon(&dir.0.join("data")).await;
    let said = aloft::tunnel::answer(&socket, "", false).await;
    let port = said["port"].as_u64().unwrap() as u16;
    tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    assert_eq!(said["link"], serde_json::Value::Null);
    let install = said["install"].clone();
    assert_eq!(install.as_str().map(str::len), Some(32), "{said}");
    let said = aloft::tunnel::answer(&socket, "", true).await;
    assert_eq!(said["install"], install);
    assert!(said["link"].as_str().unwrap().contains("/open#"), "{said}");

    let said = aloft::tunnel::answer(&dir.0.join("none.sock"), "", true).await;
    assert_eq!(said["error"], "notRunning");
    let said = aloft::tunnel::answer(&socket, "no-such-token", true).await;
    assert!(said["error"].is_string() && said["link"].is_null(), "{said}");
}
