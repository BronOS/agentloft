//! `aloft open` against a real daemon run in this process, on a data folder of its own.

use std::cell::Cell;
use std::path::{Path, PathBuf};
use std::time::Duration;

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

/// Counts the links it was asked to open.
#[derive(Default)]
struct FakeOpener(Cell<u32>);

impl aloft::Opener for FakeOpener {
    fn open(&self, _: &str) -> Result<(), String> {
        self.0.set(self.0.get() + 1);
        Ok(())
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

// One test, one daemon: the daemon's access log is process-wide.
#[tokio::test(flavor = "multi_thread")]
async fn aloft_open() {
    let folder = Folder::new();
    let data = folder.0.join("data");
    let socket = start_daemon(&data).await;

    // The local shell gets a link; with --print nothing is opened.
    let opener = FakeOpener::default();
    let mut printed = Vec::new();
    aloft::open(&socket, "", true, &opener, &mut |l| printed.push(l.to_string())).await.unwrap();
    assert_eq!(printed.len(), 1);
    assert!(printed[0].starts_with("http://localhost:") && printed[0].contains("/open#"), "{printed:?}");
    assert_eq!(opener.0.get(), 0, "--print opens nothing");

    // Without --print it opens only where `opens` says (macOS), after printing.
    let mut printed = Vec::new();
    aloft::open(&socket, "", false, &opener, &mut |l| printed.push(l.to_string())).await.unwrap();
    assert_eq!(printed.len(), 1);
    assert_eq!(opener.0.get(), u32::from(aloft::opens(false)));

    // An AGENTLOFT_TOKEN the daemon does not know is refused, never taken for the local shell.
    let mut printed = Vec::new();
    let err =
        aloft::open(&socket, "not-an-agent", true, &opener, &mut |l| printed.push(l.to_string())).await.unwrap_err();
    assert!(err.contains("does not know"), "{err}");
    assert!(printed.is_empty());

    // The refusal is in access.log, and no link or secret is.
    let log = std::fs::read_to_string(data.join("access.log")).unwrap();
    assert!(log.lines().any(|l| l.contains("\"hello-refused\"")), "{log}");
    assert!(!log.contains("/open#"), "{log}");
}
