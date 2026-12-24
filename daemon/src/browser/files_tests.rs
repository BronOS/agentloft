use super::*;
use agentloft_protocol::DeviceId;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;

struct Rig {
    _tmp: tempfile::TempDir,
    dir: PathBuf,
    files: Files,
    port: u16,
    ended: Arc<Mutex<Vec<Identity>>>,
}

fn owner(id: &str) -> Identity {
    Identity::Owner { device: DeviceId(id.into()) }
}

async fn rig() -> Rig {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().canonicalize().unwrap();
    let dir = base.join("project");
    for (path, text) in [
        ("project/mock/a page.html", "<h1>hi</h1>"),
        ("project/mock/index.html", "index"),
        ("project/shared/a.css", "body{}"),
        ("project/.env", "TOKEN=1"),
        ("project/.git/config", "secret"),
        ("project/.mock/p.html", "hidden page"),
        ("project/.aws/keys", "secret"),
        ("project/s.mp3", "0123456789"),
        ("outside.txt", "secret"),
        ("data/x", "x"),
    ] {
        std::fs::create_dir_all(base.join(path).parent().unwrap()).unwrap();
        std::fs::write(base.join(path), text).unwrap();
    }
    std::os::unix::fs::symlink("../outside.txt", dir.join("out.txt")).unwrap();
    std::os::unix::fs::symlink(".env", dir.join("env.txt")).unwrap();
    std::os::unix::fs::symlink(".git", dir.join("g")).unwrap();
    let ended: Arc<Mutex<Vec<Identity>>> = Arc::default();
    let gone = ended.clone();
    let alive: Alive = Arc::new(move |who| !gone.lock().unwrap().contains(who));
    let files = Files::new(crate::plugins::fence::port(base.join("data")), alive);
    files.at(base.join("data"));
    files.client_at("http://localhost:7433".into());
    let port = files.serve(&dir, None, None).unwrap().port;
    Rig { _tmp: tmp, dir, files, port, ended }
}

/// One raw request: the status, the head in lower case, and the body.
async fn ask(port: u16, method: &str, path: &str, extra: &str) -> (u16, String, String) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let host = if extra.contains("Host:") { String::new() } else { format!("Host: localhost:{port}\r\n") };
    s.write_all(format!("{method} {path} HTTP/1.1\r\n{host}Connection: close\r\n{extra}\r\n").as_bytes())
        .await
        .unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    let (head, body) = out.split_once("\r\n\r\n").unwrap();
    let status = head.split(' ').nth(1).unwrap().parse().unwrap();
    // A body of unknown length would come in chunks; every answer here says its length.
    (status, head.to_lowercase(), body.to_string())
}

impl Rig {
    fn open(&self, file: &str, who: &Identity) -> Result<String, NoFile> {
        self.files.open(&self.dir, file, who, |_| None, |_, _| {})
    }
    fn path(&self, file: &str) -> String {
        let url = self.open(file, &owner("d1")).unwrap();
        url.strip_prefix(&format!("http://localhost:{}", self.port)).unwrap().to_string()
    }
    fn beside(&self, rel: &str) -> String {
        let page = self.path("mock/index.html");
        format!("{}{rel}", page.strip_suffix("mock/index.html").unwrap())
    }
}

#[tokio::test]
async fn a_page_and_what_it_loads_are_served() {
    let r = rig().await;
    let page = r.path("mock/a page.html");
    assert!(page.ends_with("/mock/a%20page.html"), "{page}");
    let (status, head, body) = ask(r.port, "GET", &page, "").await;
    assert_eq!((status, body.as_str()), (200, "<h1>hi</h1>"));
    for want in ["text/html", "frame-ancestors 'self' http://localhost:7433", "no-store", "no-referrer", "nosniff"] {
        assert!(head.contains(want), "{want} in {head}");
    }
    assert_eq!(ask(r.port, "GET", &r.beside("shared/a.css"), "").await.2, "body{}");
    assert_eq!(ask(r.port, "GET", &r.beside("mock/"), "").await.2, "index");
    let (status, head, _) = ask(r.port, "GET", &r.beside("mock"), "").await;
    assert_eq!(status, 307);
    assert!(head.contains("/mock/"), "{head}");
    let (status, _, body) = ask(r.port, "HEAD", &page, "").await;
    assert_eq!((status, body.as_str()), (200, ""));
}

#[tokio::test]
async fn no_secret_or_outside_file_is_served() {
    let r = rig().await;
    for rel in [
        ".env",
        "%2eenv",
        "env.txt",
        ".git/config",
        "g/config",
        ".aws/keys",
        ".mock/p.html",
        "out.txt",
        "../outside.txt",
        "%2e%2e/outside.txt",
        "mock/../.env",
        "none.html",
    ] {
        let (status, _, body) = ask(r.port, "GET", &r.beside(rel), "").await;
        assert_eq!(status, 404, "{rel}");
        assert!(!body.contains("secret") && !body.contains("TOKEN"), "{rel}: {body}");
    }
    let who = owner("d1");
    assert_eq!(r.open(".env", &who), Err(NoFile::Rule(NotServed::HiddenFile)));
    assert_eq!(r.open("env.txt", &who), Err(NoFile::Rule(NotServed::HiddenFile)));
    assert_eq!(r.open("g/config", &who), Err(NoFile::Rule(NotServed::Git)));
    assert_eq!(r.open("out.txt", &who), Err(NoFile::Missing));
}

#[tokio::test]
async fn a_hidden_folder_opens_to_its_own_pages_only() {
    let r = rig().await;
    let url = r.open(".mock/p.html", &owner("d1")).unwrap();
    let (port, path) = url.strip_prefix("http://localhost:").unwrap().split_once('/').unwrap();
    let (port, path): (u16, _) = (port.parse().unwrap(), format!("/{path}"));
    assert_ne!(port, r.port, "an origin of its own");
    assert_eq!(ask(port, "GET", &path, "").await.2, "hidden page");
    let beside = |rel: &str| path.replace(".mock/p.html", rel);
    assert_eq!(ask(port, "GET", &beside("shared/a.css"), "").await.2, "body{}");
    assert_eq!(ask(port, "GET", &beside(".aws/keys"), "").await.0, 404);
    // Another page of the root reads nothing of it, and neither page's key works at the other.
    assert_eq!(ask(r.port, "GET", &r.beside(".mock/p.html"), "").await.0, 404);
    assert_eq!(ask(port, "GET", &r.beside(".mock/p.html"), "").await.0, 404);
    assert_eq!(ask(r.port, "GET", &path, "").await.0, 404);
    // A plain name that links into a hidden folder opens nothing.
    std::os::unix::fs::symlink(".mock", r.dir.join("plain")).unwrap();
    assert_eq!(r.open("plain/p.html", &owner("d1")), Err(NoFile::Rule(NotServed::HiddenFolder)));
    r.files.forget_folder(&r.dir);
    assert!(!r.files.holds_a_key(&url), "forgotten with its root");
}

#[tokio::test]
async fn a_folder_replaced_by_a_link_is_served_no_more() {
    let r = rig().await;
    let page = r.path("mock/index.html");
    let moved = r.dir.with_file_name("moved");
    std::fs::rename(&r.dir, &moved).unwrap();
    std::os::unix::fs::symlink(&moved, &r.dir).unwrap();
    assert_eq!(ask(r.port, "GET", &page, "").await.0, 404);
    assert_eq!(r.open("mock/index.html", &owner("d1")), Err(NoFile::Missing));
}

#[tokio::test]
async fn a_request_needs_a_living_key_the_host_and_a_read() {
    let r = rig().await;
    let page = r.path("mock/index.html");
    assert_eq!(ask(r.port, "GET", "/mock/index.html", "").await.0, 404);
    assert_eq!(ask(r.port, "GET", &format!("/{}/mock/index.html", "0".repeat(32)), "").await.0, 404);
    assert_eq!(ask(r.port, "GET", &page, "Host: evil.test\r\n").await.0, 404);
    assert_eq!(ask(r.port, "GET", &page, &format!("Host: 127.0.0.1:{}\r\n", r.port)).await.0, 404);
    assert_eq!(ask(r.port, "POST", &page, "Content-Length: 0\r\n").await.0, 405);
    let other = r.open("mock/index.html", &owner("d2")).unwrap();
    assert!(!other.ends_with(&page), "a key per device");
    r.ended.lock().unwrap().push(owner("d1"));
    assert_eq!(ask(r.port, "GET", &page, "").await.0, 404);
    let other = other.strip_prefix(&format!("http://localhost:{}", r.port)).unwrap();
    assert_eq!(ask(r.port, "GET", other, "").await.0, 200);
}

#[tokio::test]
async fn an_address_of_ours_reads_back_as_its_file() {
    let r = rig().await;
    let url = r.open("mock/a page.html", &owner("d1")).unwrap();
    assert_eq!(r.files.file_at(&format!("{url}?a=1#b")), Some(Some(r.dir.join("mock/a page.html"))));
    assert_eq!(r.files.file_at(&format!("http://localhost:{}/made-up/x", r.port)), Some(None));
    assert_eq!(r.files.file_at("https://a.test/"), None);
    let key = url.split('/').nth(3).unwrap();
    assert!(r.files.holds_a_key(&format!("http://127.0.0.1:{}/{key}/mock/x", r.port)));
    assert!(!r.files.holds_a_key("https://a.test/"));
}

#[tokio::test]
async fn media_seeks() {
    let r = rig().await;
    let sound = r.path("s.mp3");
    for (range, status, body, says) in [
        ("bytes=2-4", 206, "234", "content-range: bytes 2-4/10"),
        ("bytes=7-", 206, "789", "content-range: bytes 7-9/10"),
        ("bytes=-3", 206, "789", "content-range: bytes 7-9/10"),
        ("bytes=5-99", 206, "56789", "content-range: bytes 5-9/10"),
        ("bytes=10-", 416, "", "content-range: bytes */10"),
        ("bytes=0-1,4-5", 200, "0123456789", "audio/mpeg"),
        ("lines=1-2", 200, "0123456789", "accept-ranges: bytes"),
    ] {
        let got = ask(r.port, "GET", &sound, &format!("Range: {range}\r\n")).await;
        assert_eq!((got.0, got.2.as_str()), (status, body), "{range}");
        assert!(got.1.contains(says), "{range}: {}", got.1);
    }
}

#[tokio::test]
async fn a_root_keeps_its_port_and_a_forgotten_one_closes() {
    let r = rig().await;
    assert_eq!(r.files.serve(&r.dir, None, None).unwrap().port, r.port);
    let mock = r.dir.join("mock");
    let taken = r.files.serve(&mock, None, Some(r.port)).unwrap().port;
    assert_ne!(taken, r.port, "a taken port gives another");
    let page = r.path("mock/index.html");
    r.files.forget_folder(&r.dir);
    // The listener's task ends at its next turn; whichever comes first, nothing is served.
    if let Ok(mut s) = TcpStream::connect(("127.0.0.1", r.port)).await {
        let _ = s.write_all(format!("GET {page} HTTP/1.1\r\nHost: localhost:{}\r\n\r\n", r.port).as_bytes()).await;
        let mut out = Vec::new();
        let _ = s.read_to_end(&mut out).await;
        assert!(!String::from_utf8_lossy(&out).contains("index"));
    }
}
