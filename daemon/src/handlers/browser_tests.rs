use serde_json::{Value, json};

use super::*;
use crate::domain::SqlDomains;
use crate::ports::{Pages as _, Projects as _};
use crate::router::Answer;
use crate::viewers::testing::Conn;

struct Rig {
    _tmp: tempfile::TempDir,
    base: PathBuf,
    d: Arc<SqlDomains>,
    s: Arc<State>,
    r: Router<State>,
    p: ProjectId,
}

fn rig() -> Rig {
    let tmp = tempfile::Builder::new().prefix("browser").tempdir().unwrap();
    let base = tmp.path().canonicalize().unwrap();
    for (path, text) in [
        ("project/mock/a.html", "page a"),
        ("project/mock/index.html", "index"),
        ("project/.env", "TOKEN"),
        ("project/.git/config", "x"),
        ("mocks/b.html", "page b"),
        ("data/x", ""),
    ] {
        std::fs::create_dir_all(base.join(path).parent().unwrap()).unwrap();
        std::fs::write(base.join(path), text).unwrap();
    }
    let d = Arc::new(SqlDomains::memory(Arc::new(crate::ports::SystemClock)).unwrap());
    let p = d.add(base.join("project")).unwrap().id;
    let s = Arc::new(crate::domain::tests::state_with(&d, |ports| {
        ports.plugins.fence = crate::plugins::fence::port(base.join("data"));
    }));
    s.files.at(base.join("data"));
    s.files.client_at("http://localhost:7433".into());
    Rig { _tmp: tmp, base, d, s, r: crate::router(), p }
}

impl Rig {
    async fn call(&self, c: &Conn, method: &str, params: Value) -> Result<Value, WireError> {
        match self.r.handle(&self.s, &c.caller, method, params, Default::default()).answer {
            Answer::Now(answer) => answer,
            Answer::Later { future, .. } => future.await.0,
        }
    }
    async fn open(&self, c: &Conn, address: &str) -> Result<PageInfo, WireError> {
        let got = self.call(c, "browser.open", json!({"project": self.p.0, "address": address})).await?;
        Ok(serde_json::from_value(got["page"].clone()).unwrap())
    }
    async fn load(&self, c: &Conn, page: &PageInfo) -> PageLoad {
        let got = self.call(c, "browser.load", json!({"page": page.id.0})).await.unwrap();
        serde_json::from_value(got["load"].clone()).unwrap()
    }
    fn owner(&self) -> Conn {
        Conn::new(&self.s, crate::state::owner(), 1)
    }
    /// An agent in a terminal of the project.
    fn agent(&self, connection: u32) -> Conn {
        use crate::ports::CreateTab as _;
        let shell = crate::ports::Launch::Shell;
        let t = self.d.create_tab(&self.p, shell, None, &Identity::LocalShell).unwrap().id;
        Conn::new(&self.s, Identity::Agent { terminal: t }, connection)
    }
}

async fn body(url: &str) -> (u16, String) {
    let got = reqwest::Client::builder().no_proxy().build().unwrap().get(url).send().await.unwrap();
    (got.status().as_u16(), got.text().await.unwrap())
}

#[tokio::test]
async fn an_agent_opens_a_file_and_the_window_loads_it() {
    let r = rig();
    let (agent, me) = (r.agent(2), r.owner());
    let page = r.open(&agent, "mock/a.html").await.unwrap();
    assert_eq!((page.address.as_str(), &page.state), ("mock/a.html", &PageState::Waiting));
    let PageLoad::Url { url, .. } = r.load(&me, &page).await else { panic!("not loaded") };
    assert_eq!(body(&url).await, (200, "page a".into()));
    let report = json!({"page": page.id.0, "loads": page.loads, "title": "A\nb", "url": url});
    r.call(&me, "browser.report", report).await.unwrap();
    let now = r.d.page(page.id).unwrap();
    assert_eq!((now.title.as_str(), now.address.as_str(), now.state), ("A b", "mock/a.html", PageState::Loaded));
    // The next open replaces it; a new one is asked for by name. A folder means its index.
    let next = r.open(&agent, "mock").await.unwrap();
    assert_eq!((next.id, next.address.as_str()), (page.id, "mock/index.html"));
    let new = json!({"project": r.p.0, "address": "mock/a.html", "new": true, "place": "tab"});
    r.call(&agent, "browser.open", new).await.unwrap();
    assert_eq!(r.d.pages_of(&r.p).len(), 2);
}

#[tokio::test]
async fn an_agent_reaches_only_the_pages_it_opened_and_never_a_key() {
    let r = rig();
    let (agent, other, me) = (r.agent(2), r.agent(3), r.owner());
    let page = r.open(&agent, "mock/a.html").await.unwrap();
    let id = json!({"page": page.id.0});
    for (who, method) in [
        (&other, "browser.reload"),
        (&other, "browser.close"),
        (&agent, "browser.load"),
        (&agent, "browser.report"),
        (&agent, "browser.go"),
    ] {
        let mut params = id.clone();
        params["loads"] = json!(1);
        params["address"] = json!("");
        assert_eq!(r.call(who, method, params).await.unwrap_err().code, ErrorCode::Refused, "{method}");
    }
    let mine = |v: Value| v["pages"].as_array().unwrap().len();
    let list = json!({"project": r.p.0});
    assert_eq!(mine(r.call(&agent, "browser.list", list.clone()).await.unwrap()), 1);
    assert_eq!(mine(r.call(&other, "browser.list", list.clone()).await.unwrap()), 0);
    assert_eq!(mine(r.call(&me, "browser.list", list).await.unwrap()), 1);
    let folder = json!({"project": r.p.0, "folder": r.base.join("mocks").to_str()});
    for method in ["browser.allowFolder", "browser.forgetFolder", "browser.folders"] {
        assert_eq!(r.call(&agent, method, folder.clone()).await.unwrap_err().code, ErrorCode::Refused, "{method}");
    }
    r.call(&agent, "browser.close", id).await.unwrap();
    assert!(r.d.page(page.id).is_none());
}

#[tokio::test]
async fn a_folder_outside_is_asked_once_until_it_is_taken_back() {
    let r = rig();
    let (agent, me) = (r.agent(2), r.owner());
    let outside = r.base.join("mocks/b.html");
    let mocks = r.base.join("mocks").display().to_string();
    let page = r.open(&agent, outside.to_str().unwrap()).await.unwrap();
    assert_eq!(page.state, PageState::AsksFolder { folder: mocks.clone() });
    assert_eq!(r.load(&me, &page).await, PageLoad::AskFolder { folder: mocks.clone() });
    let folder = json!({"project": r.p.0, "folder": mocks});
    r.call(&me, "browser.allowFolder", folder.clone()).await.unwrap();
    assert!(r.d.page(page.id).unwrap().loads > page.loads, "the page loads again by itself");
    let PageLoad::Url { url, .. } = r.load(&me, &page).await else { panic!("not loaded") };
    assert_eq!(body(&url).await, (200, "page b".into()));
    assert_eq!(r.open(&agent, outside.to_str().unwrap()).await.unwrap().state, PageState::Waiting, "not asked again");
    r.call(&me, "browser.forgetFolder", folder.clone()).await.unwrap();
    assert_eq!(r.load(&me, &page).await, PageLoad::AskFolder { folder: mocks });
    // From a desktop window, only after the system's dialog.
    let mut window = Conn::new(&r.s, crate::state::owner(), 9);
    window.caller = window.caller.by_ticket();
    assert_eq!(r.call(&window, "browser.allowFolder", folder).await.unwrap_err().code, ErrorCode::Refused);
    let data = json!({"project": r.p.0, "folder": r.base.join("data").to_str()});
    assert_eq!(r.call(&me, "browser.allowFolder", data).await.unwrap_err().code, ErrorCode::Failed);
}

/// A removed project takes its yeses with it: the folder's address is dead, and a project of its own there loads anew.
#[tokio::test]
async fn a_removed_project_s_folders_are_served_no_more() {
    let r = rig();
    let me = r.owner();
    let mocks = r.base.join("mocks");
    let there = r.d.add(mocks.clone()).unwrap().id;
    let page = r.open(&me, mocks.join("b.html").to_str().unwrap()).await.unwrap();
    r.call(&me, "browser.allowFolder", json!({"project": r.p.0, "folder": mocks.to_str()})).await.unwrap();
    let PageLoad::Url { url, .. } = r.load(&me, &page).await else { panic!("not loaded") };
    let own = r.call(&me, "browser.open", json!({"project": there.0, "address": "b.html"})).await.unwrap();
    let own: PageInfo = serde_json::from_value(own["page"].clone()).unwrap();
    assert_eq!(body(&url).await.0, 200);
    r.call(&me, "project.remove", json!({"project": r.p.0})).await.unwrap();
    assert!(!r.s.files.holds_a_key(&url), "its key is gone");
    assert!(r.d.page(own.id).unwrap().loads > own.loads, "the other project's page loads again");
    let PageLoad::Url { url, .. } = r.load(&me, &own).await else { panic!("not loaded") };
    assert_eq!(body(&url).await, (200, "page b".into()));
}

/// A page can write its own address, key and all, anywhere: what it reports with the key in it is not kept.
#[tokio::test]
async fn a_reported_key_is_not_kept() {
    let r = rig();
    let me = r.owner();
    let page = r.open(&me, "mock/a.html").await.unwrap();
    let PageLoad::Url { url, .. } = r.load(&me, &page).await else { panic!("not loaded") };
    let other = url.replace("localhost", "127.0.0.1");
    let loads = r.d.page(page.id).unwrap().loads;
    let told = json!({"page": page.id.0, "loads": loads, "url": other, "title": format!("at {url}")});
    r.call(&me, "browser.report", told).await.unwrap();
    let now = r.d.page(page.id).unwrap();
    assert_eq!((now.address.as_str(), now.title.as_str(), now.state), ("mock/a.html", "", PageState::Loaded));
}

#[tokio::test]
async fn a_refused_address_says_why_and_opens_nothing() {
    let r = rig();
    let agent = r.agent(2);
    for (address, says) in [
        (".env", "dot"),
        (".git/config", ".git"),
        ("mock/none.html", "There is no file"),
        ("javascript:alert(1)", "not javascript"),
    ] {
        let err = r.open(&agent, address).await.unwrap_err();
        assert!(err.message.contains(says), "{address}: {}", err.message);
    }
    assert!(r.d.pages_of(&r.p).is_empty());
}

#[tokio::test]
async fn a_server_on_this_machine_loads_at_its_own_address() {
    let r = rig();
    let me = r.owner();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let app = axum::Router::new().fallback(|| async { ([("x-frame-options", "DENY")], "hi") });
    let server = tokio::spawn(async move { axum::serve(listener, app).await });
    let page = r.open(&me, &format!("localhost:{port}/x")).await.unwrap();
    let url = format!("http://localhost:{port}/x");
    assert_eq!(r.load(&me, &page).await, PageLoad::Url { url, refuses_framing: true });
    server.abort();
    let _ = server.await;
    let PageLoad::Refused { reason } = r.load(&me, &page).await else { panic!("loaded") };
    assert!(reason.contains("Nothing answers"), "{reason}");
    assert_eq!(r.d.page(page.id).unwrap().state, PageState::Failed { reason });
    let own = r.open(&me, "localhost:7433").await.unwrap();
    assert!(matches!(r.load(&me, &own).await, PageLoad::Refused { .. }), "agentloft never shows itself");
}

#[tokio::test]
async fn a_window_from_elsewhere_gets_no_address_of_this_computer() {
    let r = rig();
    let (here, away) = (r.owner(), Conn::new(&r.s, crate::state::owner(), 5));
    let _ = away.caller.outbox.clone().from_elsewhere();
    let file = r.open(&here, "mock/a.html").await.unwrap();
    assert!(matches!(r.load(&here, &file).await, PageLoad::Url { .. }));
    assert_eq!(r.load(&away, &file).await, PageLoad::NotFromElsewhere);
    // A server of this machine, whether or not it answers: nothing is said about it, and the page stays as it was.
    for address in ["localhost:1", "http://127.0.0.1:1/x", "[::1]:1"] {
        let page = r.open(&here, address).await.unwrap();
        assert_eq!(r.load(&away, &page).await, PageLoad::NotFromElsewhere, "{address}");
        assert_eq!(r.d.page(page.id).unwrap().state, PageState::Waiting, "{address}");
    }
    // What is no address is the same everywhere.
    let blank = r.open(&here, "").await.unwrap();
    assert_eq!(r.load(&away, &blank).await, PageLoad::Blank);
}
