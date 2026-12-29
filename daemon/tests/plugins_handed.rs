//! A click handed on to another plugin (ADR 0063), from outside: the real daemon and the real Deno, the owner's window
//! with `test.runtime`'s page in it, and `test.provider`, which signs in at a server on this machine or brings its own
//! page to the front. A provider that has to start first, a sign-in that ends long after the call that began it, a second
//! one while the first waits, a double click, and what is no click of the owner's.

mod common;
mod plugins;

use std::path::Path;
use std::time::{Duration, Instant};

use common::*;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// The longest a call of the page's to the provider may take: over before the sign-in here ends, too.
const CALL_MS: u32 = 2500;
/// A backend stops this long after its last work: well before the sign-in here ends.
const IDLE: Duration = Duration::from_millis(1000);

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), &target).unwrap();
        }
    }
}

/// The owner's window with `test.runtime`'s page, and both plugins on in its project.
struct World {
    window: Ws<tokio::net::TcpStream>,
    placement: Value,
    instance: Value,
    requests: u32,
    project: String,
    d: Daemon,
    _dir: Folder,
}

impl World {
    async fn new() -> World {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = listener.local_addr().unwrap().to_string();
        let tokens = r#"{"access_token":"AT-1","token_type":"Bearer","expires_in":60,"refresh_token":"RT-1"}"#;
        let json_body = [(axum::http::header::CONTENT_TYPE, "application/json")];
        let token = axum::routing::post(move |_: String| async move { (json_body, tokens) });
        let app = axum::Router::new().route("/token", token);
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let dir = Folder::new("handed");
        let knobs = json!({"idleMs": IDLE.as_millis() as u32, "readyMs": 10_000, "netAllow": [at],
            "netNames": {"provider.test:80": at}});
        let d = plugins::start(&dir.0, knobs);
        let mut window = plugins::owner(&d).await;
        let project = window.call("project.add", json!({"folder": dir.0})).await;
        let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
        for name in ["test.provider", "test.runtime"] {
            let folder = dir.0.join("plugins").join(name);
            copy_dir(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins").join(name), &folder);
            let approved = plugins::link_and_approve(&d, &folder, Some(&project)).await;
            assert!(approved.get("result").is_some(), "{name}: {approved}");
        }
        let mut w = World { window, placement: Value::Null, instance: Value::Null, requests: 0, project, d, _dir: dir };
        w.placement = w.probe(&["open-view", "tab"]).await["placement"].clone();
        let attached = w.window.call("view.attach", json!({"placement": w.placement})).await;
        w.instance = attached["result"]["instance"].clone();
        assert!(w.instance.is_u64(), "{attached}");
        w
    }

    async fn command(&self, name: &str, argv: &[&str]) -> Value {
        use base64::Engine;
        let answer = plugins::run_command(&self.d, &self.project, name, argv).await;
        let stdout = answer["result"]["stdout"].as_str().unwrap_or_else(|| panic!("{name} {argv:?}: {answer}"));
        serde_json::from_slice(&base64::engine::general_purpose::STANDARD.decode(stdout).unwrap()).unwrap()
    }

    async fn probe(&self, argv: &[&str]) -> Value {
        self.command("probe", argv).await
    }

    /// The page asks its backend for a call of the provider with the click handed on, as part of the person's act `act`
    /// (none: without one); its number.
    async fn ask(&mut self, method: &str, act: Option<u32>) -> u32 {
        self.say(json!({"t": "service", "method": method, "hand": true, "timeoutMs": CALL_MS}), act).await
    }

    /// The page sends its backend a request; its number.
    async fn say(&mut self, data: Value, act: Option<u32>) -> u32 {
        self.requests += 1;
        let mut params = json!({"placement": self.placement, "instance": self.instance, "gesture": act.is_some(),
            "data": data, "req": self.requests});
        if let Some(act) = act {
            params["act"] = json!(act);
        }
        let request = json!({"type": "request", "id": 90_000 + self.requests, "method": "view.post", "params": params});
        let text = tokio_tungstenite::tungstenite::Message::text(request.to_string());
        futures_util::SinkExt::send(&mut self.window.ws, text).await.unwrap();
        self.requests
    }

    /// The first frame the window got, or gets, that `pick` takes something from.
    async fn frame<T>(&mut self, pick: impl Fn(&Value) -> Option<T>) -> T {
        let seen = self.window.seen.iter().find_map(|t| pick(&serde_json::from_str(t).unwrap()));
        if let Some(found) = seen {
            return found;
        }
        loop {
            if let Some(found) = pick(&self.window.next_text().await.expect("the window stays open")) {
                return found;
            }
        }
    }

    /// What the backend answered to a request of the page: how it went, or the refusal's reason.
    async fn answer(&mut self, req: u32) -> Result<Value, Value> {
        let data = self
            .frame(|m| {
                let ours = m["topic"] == "view.message" && m["data"]["re"] == req;
                ours.then(|| m["data"]["data"].clone())
            })
            .await;
        if data["ok"] == true { Ok(data["result"].clone()) } else { Err(data["error"]["reason"].clone()) }
    }

    /// The `n`th effect the window was asked for, counted from 0.
    async fn effect(&mut self, n: usize) -> Value {
        while self.effects().len() <= n {
            self.window.next_text().await.expect("the window stays open");
        }
        self.effects()[n].clone()
    }

    fn effects(&self) -> Vec<Value> {
        let all = self.window.seen.iter().map(|t| serde_json::from_str::<Value>(t).unwrap());
        all.filter(|m| m["topic"] == "client.effect").map(|m| m["data"].clone()).collect()
    }

    /// The titles of the project's overlays, the top one last.
    async fn stack(&mut self) -> Vec<String> {
        let all = self.window.call("state.sync", json!({})).await["result"].clone();
        let title = |at: &Value| {
            let view = all["views"].as_array().unwrap().iter().find(|v| v["placement"] == *at);
            view.unwrap_or_else(|| panic!("{at} in {all}"))["title"].as_str().unwrap().to_string()
        };
        let layouts = all["layouts"].as_array().unwrap();
        let ours = layouts.iter().find(|l| l["project"] == *self.project).unwrap();
        ours["layout"]["overlays"].as_array().unwrap().iter().map(|o| title(&o["placement"])).collect()
    }

    /// Waits for the stack that a message with no answer brings about.
    async fn until_stack(&mut self, want: &[&str]) {
        let until = Instant::now() + WAIT;
        while self.stack().await != want {
            assert!(Instant::now() < until, "{:?}, not {want:?}", self.stack().await);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// Whether the provider's backend runs.
    async fn provider_runs(&mut self) -> bool {
        let status = self.window.call("plugin.status", json!({"plugin": "test.provider"})).await;
        let hosts = status["result"]["hosts"].as_array().unwrap_or_else(|| panic!("{status}"));
        hosts.iter().any(|h| h["state"] != "absent")
    }

    /// How the provider's sign-ins ended, once there are `n`.
    async fn signed_in(&self, n: usize) -> Vec<Value> {
        let until = Instant::now() + WAIT;
        loop {
            let seen = self.command("provider-probe", &["seen", "signIn"]).await["seen"].clone();
            let seen = seen.as_array().unwrap().clone();
            if seen.len() >= n {
                return seen.into_iter().map(|s| s["data"].clone()).collect();
            }
            assert!(Instant::now() < until, "only {seen:?}\n{}", self.d.stderr.lock().unwrap());
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

/// The person allows it on the provider's page `page`, which sends the browser back to the daemon.
async fn allow(page: &str) {
    let query = page.split_once('?').unwrap().1;
    let get = |name: &str| {
        let pair = query.split('&').find_map(|kv| kv.strip_prefix(&format!("{name}=")));
        pair.unwrap_or_else(|| panic!("{name} in {page}")).replace("%3A", ":").replace("%2F", "/")
    };
    let back = get("redirect_uri");
    let (host, path) = back.strip_prefix("http://").unwrap().split_once('/').unwrap();
    let mut s = tokio::net::TcpStream::connect(host).await.unwrap();
    let head =
        format!("GET /{path}?code=good&state={} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n", get("state"));
    s.write_all(head.as_bytes()).await.unwrap();
    let mut out = Vec::new();
    let _ = tokio::time::timeout(WAIT, s.read_to_end(&mut out)).await.unwrap();
}

/// The provider starts for the call, its handler answers at once, and its sign-in goes on: past the call's deadline, and past the
/// time after which a backend with nothing to do is stopped. A second one meanwhile is refused in the provider, and does
/// not disturb the first.
#[tokio::test]
async fn a_sign_in_outlives_the_call_that_began_it() {
    let mut w = World::new().await;
    assert!(!w.provider_runs().await, "nothing has called the provider yet");
    let req = w.ask("signIn", Some(1)).await;
    let answer = w.answer(req).await.unwrap();
    assert_eq!(answer["started"], true);
    let from = &answer["from"];
    assert_eq!(from["principal"], json!({"kind": "plugin", "plugin": "test.runtime"}), "who called, not whose click");
    assert!(from["handed"].is_u64() && from.get("client").is_none(), "{from}");
    let effect = w.effect(0).await;
    assert_eq!(
        (&effect["plugin"], &effect["click"], &effect["handed"]),
        (&"test.provider".into(), &true.into(), &true.into())
    );
    let page = effect["effect"]["url"].as_str().unwrap().to_string();
    assert!(page.starts_with("http://provider.test/auth?"), "{page}");

    let req = w.ask("signIn", Some(2)).await;
    assert_eq!(w.answer(req).await.unwrap()["started"], true, "the provider was called, and answered");
    let second = w.signed_in(1).await;
    assert_eq!(second[0]["error"]["reason"], "busy", "{second:?}");
    // The second click came to nothing, and is used up all the same: the window hears that, so the next is another.
    let told = w.effect(1).await;
    assert_eq!((&told["effect"], &told["handed"]), (&json!({"kind": "nothing"}), &true.into()));

    tokio::time::sleep(IDLE * 2 + Duration::from_millis(CALL_MS.into())).await;
    assert!(w.provider_runs().await, "it runs while the sign-in waits");
    allow(&page).await;
    let ended = w.signed_in(2).await;
    assert_eq!(ended[1]["ok"], true, "{ended:?}");
    assert_eq!(w.effects().len(), 2, "one page opened, and nothing more is said of its click");
    // Over: nothing holds it any more.
    let until = Instant::now() + WAIT;
    while w.provider_runs().await {
        assert!(Instant::now() < until, "the provider is still up");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// The provider's page comes to the front in the window of the click. Two messages of one act are one click, however fast
/// they come; two acts are two.
#[tokio::test]
async fn a_double_click_is_handed_on_once() {
    let mut w = World::new().await;
    let (one, again) = (w.ask("front", Some(1)).await, w.ask("front", Some(1)).await);
    let (one, again) = (w.answer(one).await, w.answer(again).await);
    assert_eq!(one.unwrap()["how"], "opened");
    assert_eq!(again.unwrap_err(), "noClick");
    let shown = w.effect(0).await;
    assert_eq!(
        (&shown["effect"]["kind"], &shown["click"], &shown["handed"]),
        (&"reveal".into(), &true.into(), &true.into())
    );
    let two = w.ask("front", Some(2)).await;
    assert_eq!(w.answer(two).await.unwrap()["how"], "revealed");
    assert_eq!(w.effect(1).await["effect"], shown["effect"], "the same page");
    assert_eq!(w.effects().len(), 2);
}

/// An item that is open already, under another one, comes to the top of the stack for the click that asks for it again,
/// handed on or in the plugin's own page. An open that no click asked for moves nothing.
#[tokio::test]
async fn an_overlay_asked_for_again_by_a_click_comes_to_the_top() {
    let mut w = World::new().await;
    let order = |item: &str| json!({"t": "service", "method": "front", "args": {"item": item}, "hand": true});
    for (act, item, stack) in
        [(1, "A", vec!["A"]), (2, "B", vec!["A", "B"]), (3, "A", vec!["B", "A"]), (4, "A", vec!["B", "A"])]
    {
        let req = w.say(order(item), Some(act)).await;
        assert_eq!(w.answer(req).await.unwrap()["how"], "opened");
        assert_eq!(w.effect(act as usize - 1).await["handed"], true);
        assert_eq!(w.stack().await, stack, "act {act}");
    }
    // The act is used up: the item stays where it is.
    let mut again = order("B");
    again["hand"] = false.into();
    let req = w.say(again, Some(5)).await;
    w.answer(req).await.unwrap();
    assert_eq!(w.stack().await, ["B", "A"]);

    // The plugin's own page and its own view.
    for (n, key, stack) in
        [(4, "C", vec!["B", "A", "C"]), (5, "D", vec!["B", "A", "C", "D"]), (6, "C", vec!["B", "A", "D", "C"])]
    {
        w.say(json!({"t": "item", "key": key}), Some(n + 2)).await;
        let shown = w.effect(n as usize).await;
        assert_eq!((&shown["click"], shown.get("handed")), (&true.into(), None), "{shown}");
        w.until_stack(&stack).await;
    }
    let by_itself = w.probe(&["open-view", "overlay", "D", "view=item", "focus=take"]).await;
    assert_eq!(by_itself["ok"], true, "{by_itself}");
    assert_eq!(w.stack().await, ["B", "A", "D", "C"]);
}

/// A click handed on is no click of the plugin's own any more: a link its backend opens for the same act asks first, and
/// one for the next press opens at once.
#[tokio::test]
async fn after_a_click_is_handed_on_the_plugins_own_link_asks() {
    let mut w = World::new().await;
    let req = w.ask("front", Some(1)).await;
    w.answer(req).await.unwrap();
    assert_eq!(w.effect(0).await["handed"], true);
    for (act, at_once) in [(1, false), (2, true)] {
        w.say(json!({"t": "link", "url": "https://example.com/"}), Some(act)).await;
        let link = w.effect(act as usize).await;
        assert_eq!((&link["plugin"], &link["effect"]["kind"]), (&"test.runtime".into(), &"open".into()), "{link}");
        assert_eq!(link["click"], at_once, "act {act}");
    }
}

/// The page's own link is of the press its messages are of: one press is a link or a click handed on, never both.
#[tokio::test]
async fn one_press_is_a_link_or_a_click_handed_on() {
    let mut w = World::new().await;
    let req = w.ask("front", Some(1)).await;
    w.answer(req).await.unwrap();
    assert_eq!(w.effect(0).await["handed"], true);
    for (press, at_once) in [(1, false), (2, true)] {
        let link = json!({"placement": w.placement, "instance": w.instance, "gesture": true, "press": press,
            "act": {"kind": "open", "url": "https://example.com/"}});
        let sent = w.window.call("view.act", link).await;
        assert!(sent.get("result").is_some(), "{sent}");
        let link = w.effect(press as usize).await;
        assert_eq!((&link["effect"]["kind"], &link["click"]), (&"open".into(), &at_once.into()), "press {press}");
    }
    let req = w.ask("front", Some(2)).await;
    assert_eq!(w.answer(req).await.unwrap_err(), "noClick", "press 2 opened a link");
    let req = w.ask("front", Some(3)).await;
    assert_eq!(w.answer(req).await.unwrap()["how"], "revealed");
}

/// Without the owner's click in a window nothing is handed on, and the provider is not even started.
#[tokio::test]
async fn what_is_no_click_of_the_owners_never_reaches_the_provider() {
    let mut w = World::new().await;
    let req = w.ask("front", None).await;
    assert_eq!(w.answer(req).await.unwrap_err(), "noClick", "a message with no act behind it");
    for method in ["front", "signIn"] {
        let run = w.probe(&["service", method, "{}", "hand=true"]).await;
        assert_eq!(run["error"]["reason"], "noClick", "{method} from a command: {run}");
    }
    let other = w.probe(&["service", "echo", "{}", "to=test.runtime"]).await;
    assert_eq!(other["error"]["reason"], "noProvider", "{other}");
    assert!(!w.provider_runs().await && w.effects().is_empty());
    // By name, without a click, it is an ordinary call.
    let named = w.probe(&["service", "whoami", "{}", "to=test.provider"]).await;
    assert_eq!(named["result"]["plugin"], "test.provider", "{named}");
    assert!(named["result"]["from"].get("handed").is_none(), "{named}");
}
