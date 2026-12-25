//! `aloft browser` against a real daemon in this process, on throwaway data: a file opens at its path and never prints
//! its keyed address, a refusal is an exit code, and the other verbs find the page.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Value, json};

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
        let dir = PathBuf::from(format!("/tmp/aloft-br-{}-{nanos}-{}", std::process::id(), unique()));
        std::fs::create_dir(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        Folder(dir.canonicalize().unwrap())
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn start_daemon(data: &Path) -> PathBuf {
    let config = agentloft_daemon::parse_args(["--port".to_string(), "0".to_string()]).unwrap();
    // The children find the daemon's socket through the data folder, as `aloft` in a real tab does.
    let env = vec![
        ("AGENTLOFT_DATA_DIR".to_string(), data.display().to_string()),
        ("PATH".to_string(), "/usr/bin:/bin".to_string()),
    ];
    let spawner = agentloft_daemon::state::Spawner {
        backend: Some(std::sync::Arc::new(agentloft_daemon::terminal::pty::PortablePtyBackend)),
        grid: std::sync::Arc::new(agentloft_daemon::terminal::default_grid),
        env: std::sync::Arc::new(move || env.clone()),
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

async fn browser(folder: &Folder, socket: &Path, args: &[&str]) -> (i32, Vec<Value>) {
    let mut all: Vec<String> = args.iter().map(|a| a.to_string()).collect();
    all.extend(["--project".to_string(), folder.0.join("p").display().to_string()]);
    let mut lines = Vec::new();
    let code = aloft::browser::run(&all, socket, "", &mut |l| lines.push(serde_json::from_str(l).unwrap())).await;
    (code, lines)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_page_opens_reloads_and_closes() {
    let folder = Folder::new();
    let project = folder.0.join("p");
    std::fs::create_dir(&project).unwrap();
    std::fs::write(project.join("a.html"), "<title>A</title>").unwrap();
    std::fs::write(project.join(".env"), "S=1").unwrap();
    let socket = start_daemon(&folder.0.join("data")).await;
    let mut shell = aloft::connect(&socket, "").await.unwrap();
    aloft::call(&mut shell, "project.add", json!({"folder": project})).await.unwrap();

    let file = project.join("a.html").display().to_string();
    let (code, lines) = browser(&folder, &socket, &["open", &file]).await;
    assert_eq!((code, lines.len()), (0, 1), "{lines:?}");
    assert_eq!(lines[0]["address"], "a.html", "the path, not the address with this device's key");
    let page = lines[0]["page"].as_u64().unwrap().to_string();

    let (code, lines) = browser(&folder, &socket, &["url"]).await;
    assert_eq!((code, lines[0]["page"].to_string()), (0, page.clone()));

    let secret = project.join(".env").display().to_string();
    assert_eq!(browser(&folder, &socket, &["open", &secret]).await, (1, vec![]));
    // A folder outside the project: the page asks the person, and the second line says so.
    let (code, lines) = browser(&folder, &socket, &["open", "--new", "file:///etc/passwd"]).await;
    assert_eq!((code, lines.len()), (0, 2), "{lines:?}");
    // On macOS /etc is a link to /private/etc.
    let etc = std::fs::canonicalize("/etc").unwrap().display().to_string();
    assert_eq!(lines[1]["folder"], etc);
    let asking = lines[0]["page"].to_string();
    assert_eq!(browser(&folder, &socket, &["close", &asking]).await, (0, vec![]));

    assert_eq!(browser(&folder, &socket, &["reload", &page]).await, (0, vec![]));
    assert_eq!(browser(&folder, &socket, &["close", &page]).await, (0, vec![]));
    assert_eq!(browser(&folder, &socket, &["url"]).await, (1, vec![]), "none is left");
}
