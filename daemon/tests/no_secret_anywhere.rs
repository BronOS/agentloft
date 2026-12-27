//! After a pairing, an invite, two redeems and a revoke, no secret or credential appears anywhere it could leak: the
//! daemon's stderr, `access.log`, the store's files, or any frame sent to another owner connection or to the guest.
//! A link appears only in the answer to the connection that asked for it.

mod common;
mod plugins;

use std::time::Duration;

use common::*;
use serde_json::json;

fn files_under(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
    for entry in std::fs::read_dir(dir).unwrap().map_while(Result::ok) {
        let path = entry.path();
        let kind = entry.file_type().unwrap();
        if kind.is_dir() {
            files_under(&path, out);
        } else if kind.is_file() {
            out.push(path);
        }
    }
}

#[tokio::test]
async fn no_secret_or_credential_is_written_or_sent_anywhere_else() {
    let folder = Folder::new("nosecret");
    let mut d = Daemon::start(&folder.0);

    let mut asker = tcp(&d).await;
    asker.hello(&d.token).await;
    let mut other_owner = tcp(&d).await;
    other_owner.hello(&d.token).await;

    let project = asker.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let pair_link = asker.call("access.pairLink", json!({})).await["result"]["link"].as_str().unwrap().to_string();
    let invite = asker
        .call(
            "access.invite",
            json!({"project": project, "name": "Dana", "scope": "all", "tabs": [], "expires": "day"}),
        )
        .await;
    let invite_link = invite["result"]["link"].as_str().unwrap_or_else(|| panic!("{invite}")).to_string();
    let device_credential = credential(&redeem(&d, "pair", &secret(&pair_link)).await);
    let guest_credential = credential(&redeem(&d, "invite", &secret(&invite_link)).await);

    let mut browser = tcp(&d).await;
    browser.hello(&device_credential).await;

    // A desktop window: a ticket and an approval from the local socket, spent by the window's pairLink.
    let mut shell = unix(&d).await;
    shell.hello("").await;
    let ticket = shell.call("access.windowTicket", json!({})).await["result"]["ticket"].as_str().unwrap().to_string();
    let approval = shell.call("access.approve", json!({"what": {"kind": "pair"}})).await;
    let approval = approval["result"]["approval"].as_str().unwrap_or_else(|| panic!("{approval}")).to_string();
    let mut window = tcp(&d).await;
    window.hello(&ticket).await;
    let window_link = window.call("access.pairLink", json!({"approval": approval})).await;
    let window_link = window_link["result"]["link"].as_str().unwrap_or_else(|| panic!("{window_link}")).to_string();
    let mut guest = tcp(&d).await;
    let welcome = guest.hello(&guest_credential).await;
    let guest_id = welcome["principal"]["guest"].as_str().unwrap().to_string();
    guest.drain(Duration::from_millis(200)).await;
    let removed = asker.call("access.removeGuest", json!({"guest": guest_id})).await;
    assert!(removed.get("result").is_some(), "{removed}");
    for ws in [&mut other_owner, &mut browser] {
        ws.drain(Duration::from_millis(300)).await;
    }
    asker.drain(Duration::from_millis(100)).await;
    let _ = guest.next_text().await;
    d.stop();

    let secrets = [
        secret(&pair_link),
        secret(&invite_link),
        device_credential.clone(),
        guest_credential.clone(),
        ticket.clone(),
        approval.clone(),
        secret(&window_link),
    ];
    let mut places: Vec<(String, Vec<u8>)> = vec![("stderr".into(), d.stderr.lock().unwrap().clone().into_bytes())];
    let mut files = Vec::new();
    files_under(&d.data, &mut files);
    assert!(files.iter().any(|f| f.ends_with("access.log")), "{files:?}");
    for f in files {
        // The token file holds this Mac's token by design; it is checked as a secret everywhere else.
        if f.ends_with("local-token") {
            continue;
        }
        places.push((f.display().to_string(), std::fs::read(&f).unwrap()));
    }
    for (name, frames) in
        [("the other owner", &other_owner.seen), ("the browser", &browser.seen), ("the guest", &guest.seen)]
    {
        places.push((name.into(), frames.join("\n").into_bytes()));
    }
    let local = d.token.clone();
    for (place, bytes) in &places {
        let text = String::from_utf8_lossy(bytes);
        for s in secrets.iter().chain([&local]) {
            assert!(!text.contains(s.as_str()), "a secret or credential in {place}");
        }
        assert!(!text.contains("/open#") && !text.contains("/join#"), "a link in {place}");
    }
    // Each use is logged, without the secret (checked above).
    let log = std::fs::read_to_string(d.data.join("access.log")).unwrap();
    for event in ["window-ticket", "ticket-signed-in", "approved", "approval-spent"] {
        assert!(log.contains(&format!("\"event\":\"{event}\"")), "no {event} line: {log}");
    }
    // The asker saw each link exactly once: in its own answers.
    let asked = asker.seen.join("\n");
    assert_eq!(asked.matches(&secret(&pair_link)).count(), 1);
    assert_eq!(asked.matches(&secret(&invite_link)).count(), 1);
    assert!(!asked.contains(&device_credential) && !asked.contains(&guest_credential));
}

/// The key in a file's address, which opens the project's folder to whoever has it: only the window that loads the page
/// gets it. It is in no file, no line of stderr, no frame to another connection, and in no event.
#[tokio::test]
async fn a_file_page_s_key_goes_only_to_the_window_that_loads_it() {
    let folder = Folder::new("filekey");
    let root = folder.0.join("harbor");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("a.html"), "<title>A</title>shown").unwrap();
    let mut d = Daemon::start(&folder.0);
    let mut window = tcp(&d).await;
    window.hello(&d.token).await;
    let mut shell = unix(&d).await;
    shell.hello("").await;
    let project =
        shell.call("project.add", json!({"folder": root})).await["result"]["id"].as_str().unwrap().to_string();
    let opened = shell.call("browser.open", json!({"project": project, "address": "a.html"})).await;
    let page = opened["result"]["page"]["id"].as_u64().unwrap_or_else(|| panic!("{opened}"));

    let load = window.call("browser.load", json!({"page": page})).await;
    let url = load["result"]["load"]["url"].as_str().unwrap_or_else(|| panic!("{load}")).to_string();
    let body = reqwest::get(&url).await.unwrap().text().await.unwrap();
    assert!(body.contains("shown"), "{body}");
    let key = url.split('/').nth(3).unwrap().to_string();
    assert_eq!(key.len(), 32, "{url}");
    let loads = load["result"]["loads"].clone();
    // The window tells where the page went by that address; the page keeps the path.
    let told = window.call("browser.report", json!({"page": page, "loads": loads, "url": url, "title": "A"})).await;
    assert!(told.get("result").is_some(), "{told}");
    let missing = reqwest::get(url.replace("a.html", ".env")).await.unwrap();
    assert!(missing.status().is_client_error(), "{}", missing.status());
    shell.drain(Duration::from_millis(300)).await;
    window.drain(Duration::from_millis(100)).await;
    d.stop();

    assert_eq!(window.seen.join("\n").matches(&key).count(), 1, "in the answer to its own load");
    assert!(!shell.seen.join("\n").contains(&key), "a frame to another connection");
    assert!(!d.stderr.lock().unwrap().contains(&key), "stderr");
    let mut files = Vec::new();
    files_under(&d.data, &mut files);
    for f in files {
        let bytes = std::fs::read(&f).unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains(&key), "{}", f.display());
    }
}

/// A token for a file's bytes, used, refused and unused: only in the answer to the window that asked for it.
#[tokio::test]
async fn a_file_token_goes_only_to_the_window_that_asked() {
    let folder = Folder::new("nosecret-token");
    std::fs::write(folder.0.join("a.md"), "notes").unwrap();
    let mut d = Daemon::start(&folder.0);
    let (mut window, mut other) = (tcp(&d).await, tcp(&d).await);
    window.hello(&d.token).await;
    other.hello(&d.token).await;
    let project = window.call("project.add", json!({"folder": folder.0})).await["result"]["id"].clone();
    let file = window.call("files.open", json!({"project": project, "path": "a.md"})).await["result"]["file"].clone();
    let mut tokens = Vec::new();
    for _ in 0..3 {
        let read = json!({"file": file["id"], "generation": file["generation"], "form": "text"});
        let read = window.call("files.read", read).await;
        tokens.push(read["result"]["bytes"]["token"].as_str().unwrap_or_else(|| panic!("{read}")).to_string());
    }
    // A download's too: one that is used, one that waits.
    for _ in 0..2 {
        let down = window.call("files.download", json!({"project": project, "path": "a.md"})).await;
        tokens.push(down["result"]["token"].as_str().unwrap_or_else(|| panic!("{down}")).to_string());
    }
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let at = |token: &str| format!("http://localhost:{}/d/{token}", d.port);
    for used in [0, 3] {
        for status in [200, 204] {
            assert_eq!(http.get(at(&tokens[used])).send().await.unwrap().status(), status);
        }
    }
    // One the front door refuses, which it does log.
    let foreign = http.get(at(&tokens[1])).header("origin", "http://evil.example").send().await.unwrap();
    assert_eq!(foreign.status(), 403);
    other.drain(Duration::from_millis(300)).await;
    window.drain(Duration::from_millis(100)).await;
    d.stop();

    let mut files = Vec::new();
    files_under(&d.data, &mut files);
    for token in &tokens {
        assert_eq!(window.seen.join("\n").matches(token).count(), 1, "in its own answer");
        assert!(!other.seen.join("\n").contains(token), "a frame to another connection");
        assert!(!d.stderr.lock().unwrap().contains(token), "stderr");
        for f in &files {
            let bytes = std::fs::read(f).unwrap();
            assert!(!String::from_utf8_lossy(&bytes).contains(token), "{}", f.display());
        }
    }
}

/// The same for a save: the token, and the text sent with it, used, refused and cut off.
#[tokio::test]
async fn a_save_s_token_and_text_go_nowhere_else() {
    let folder = Folder::new("nosecret-save");
    std::fs::create_dir(folder.0.join("project")).unwrap();
    std::fs::write(folder.0.join("project/a.md"), "notes").unwrap();
    let mut d = Daemon::start(&folder.0);
    let (mut window, mut other) = (tcp(&d).await, tcp(&d).await);
    window.hello(&d.token).await;
    other.hello(&d.token).await;
    let project = window.call("project.add", json!({"folder": folder.0.join("project")})).await["result"]["id"].clone();
    let plugin = plugins::editor_plugin(&folder.0.join("editor"));
    plugins::link_and_approve(&d, &plugin, project.as_str()).await;
    let file = window.call("files.open", json!({"project": project, "path": "a.md"})).await["result"]["file"].clone();
    let mut params = json!({"file": file["id"], "generation": file["generation"]});
    params["revision"] = window.call("files.read", params.clone()).await["result"]["revision"].clone();
    let mut tokens = Vec::new();
    for _ in 0..4 {
        let begun = window.call("files.save", params.clone()).await;
        tokens.push(begun["result"]["token"].as_str().unwrap_or_else(|| panic!("{begun}")).to_string());
    }
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let put = async |token: &str, origin: &str| {
        let url = format!("http://localhost:{}/u/{token}", d.port);
        http.put(url).header("origin", origin).body("NOSECRET-TEXT-4b").send().await.unwrap().status().as_u16()
    };
    let mine = d.origin();
    assert_eq!(put(&tokens[0], &mine).await, 200);
    assert_eq!(put(&tokens[0], &mine).await, 204);
    assert_eq!(put(&tokens[1], &mine).await, 409, "the file is another by now");
    assert_eq!(put(&tokens[2], "http://evil.example").await, 403);
    // An upload's: one that is used up, one refused, one cut off by the window's end.
    let sent = json!((0..3).map(|n| json!({"path": format!("up{n}"), "size": 40})).collect::<Vec<_>>());
    let begun = window.call("files.upload", json!({"project": project, "folder": "", "files": sent})).await;
    for (file, origin, status) in [(0, mine.as_str(), 200), (1, "http://evil.example", 403), (2, mine.as_str(), 200)] {
        let of = json!({"upload": begun["result"]["upload"], "file": file});
        let got = window.call("files.uploadFile", of).await;
        let token = got["result"]["token"].as_str().unwrap_or_else(|| panic!("{got}")).to_string();
        assert_eq!(put(&format!("{token}?at=0"), origin).await, status);
        tokens.push(token);
    }
    other.drain(Duration::from_millis(300)).await;
    window.drain(Duration::from_millis(100)).await;
    d.stop();

    let mut files = Vec::new();
    files_under(&d.data, &mut files);
    for secret in tokens.iter().map(String::as_str).chain(["NOSECRET-TEXT-4b"]) {
        let own = usize::from(tokens.iter().any(|t| t == secret));
        assert_eq!(window.seen.join("\n").matches(secret).count(), own, "in its own answer");
        assert!(!other.seen.join("\n").contains(secret), "a frame to another connection");
        assert!(!d.stderr.lock().unwrap().contains(secret), "stderr");
        for f in &files {
            let bytes = std::fs::read(f).unwrap();
            assert!(!String::from_utf8_lossy(&bytes).contains(secret), "{}", f.display());
        }
    }
}

/// A plugin's sign-in: the daemon keeps the refresh token and the client secret sealed in its secret store. Neither is
/// in stderr, `access.log`, any file in the data folder or a frame to another owner connection, and the backend's answer
/// carries only the access token. The owner's client is the person's browser here: it follows the page the effect
/// opens.
#[tokio::test]
async fn an_oauth_sign_in_leaves_no_refresh_token_anywhere() {
    use axum::routing::post;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    let tokens =
        r#"{"access_token":"ACCESS-TOKEN-1","token_type":"Bearer","expires_in":60,"refresh_token":"RT-NOSECRET-7c1"}"#;
    let app = axum::Router::new().route(
        "/token",
        post(move |_: String| async move { ([(axum::http::header::CONTENT_TYPE, "application/json")], tokens) }),
    );
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let folder = Folder::new("nosecret-oauth");
    // The provider is a local server under a public-looking name (a test daemon's `netNames`).
    let knobs = json!({"netAllow": [at.to_string()], "netNames": {"provider.test:80": at.to_string()}});
    let mut d = plugins::start(&folder.0, knobs);
    let mut asker = plugins::owner(&d).await;
    let mut other_owner = plugins::owner(&d).await;
    let project = asker.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let plugin = plugins::reach_plugin(
        &folder.0.join("oauth-plugin"),
        json!({"net": ["provider.test", "plain.test"], "oauth": ["provider.test", "plain.test"]}),
    );
    let approved = plugins::link_and_approve(&d, &plugin, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");

    // Plain http to a host the manifest lists but no test knob names is the daemon's to refuse (the SDK leaves the scheme
    // to it): refused before any page opens.
    let plain = json!({"authUrl": "http://plain.test/auth", "tokenUrl": "http://plain.test/token", "clientId": "c1",
        "scopes": []});
    let refused = plugins::reach(&d, &project, "oauth.authorize", json!([plain])).await;
    assert_eq!(refused["error"]["code"], "refused", "{refused}");

    // The command runs for the asker, so the page opens in the asker's client: follow it as a browser would.
    let provider = json!({"authUrl": "http://provider.test/auth", "tokenUrl": "http://provider.test/token",
        "clientId": "c1", "clientSecret": "CLIENT-SECRET-NOSECRET-2b", "scopes": ["mail"]});
    let argv = ["oauth.authorize".to_string(), json!([provider]).to_string()];
    let run = json!({"type": "request", "id": 9000, "method": "command.run",
        "params": {"run": 1, "name": "reach", "argv": argv, "cwd": "/", "project": project}});
    futures_util::SinkExt::send(&mut asker.ws, tokio_tungstenite::tungstenite::Message::text(run.to_string()))
        .await
        .unwrap();
    let auth_page = "http://provider.test/auth?".to_string();
    let answer = loop {
        let frame = asker.next_text().await.expect("an answer to the sign-in");
        if frame["id"] == 9000 {
            break frame;
        }
        let text = frame.to_string();
        if let Some(page) = text.split('"').find(|s| s.starts_with(&auth_page)) {
            let query: std::collections::HashMap<String, String> = page[auth_page.len()..]
                .split('&')
                .filter_map(|kv| kv.split_once('=').map(|(k, v)| (k.to_string(), v.to_string())))
                .collect();
            let back = query["redirect_uri"].replace("%3A", ":").replace("%2F", "/");
            let back = format!("{back}?code=good&state={}", query["state"]);
            tokio::spawn(async move {
                let rest = back.strip_prefix("http://").unwrap().to_string();
                let (host, path) = rest.split_once('/').unwrap();
                let mut s = tokio::net::TcpStream::connect(host).await.unwrap();
                let line = format!("GET /{path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
                tokio::io::AsyncWriteExt::write_all(&mut s, line.as_bytes()).await.unwrap();
                let mut sink = Vec::new();
                let _ = tokio::io::AsyncReadExt::read_to_end(&mut s, &mut sink).await;
            });
        }
    };
    let stdout = answer["result"]["stdout"].as_str().unwrap_or_else(|| panic!("{answer}"));
    use base64::Engine;
    let said = base64::engine::general_purpose::STANDARD.decode(stdout).unwrap_or_else(|_| stdout.as_bytes().to_vec());
    let said: serde_json::Value = serde_json::from_slice(&said).unwrap();
    assert_eq!(said["result"]["accessToken"], "ACCESS-TOKEN-1", "{said}");
    assert!(!said.to_string().contains("RT-NOSECRET-7c1"), "the backend got the refresh token: {said}");
    other_owner.drain(Duration::from_millis(200)).await;
    d.stop();

    let mut places: Vec<(String, Vec<u8>)> = vec![("stderr".into(), d.stderr.lock().unwrap().clone().into_bytes())];
    let mut files = Vec::new();
    files_under(&d.data, &mut files);
    assert!(files.iter().any(|f| f.ends_with("plugins/secrets.sealed")), "{files:?}");
    for f in files {
        places.push((f.display().to_string(), std::fs::read(&f).unwrap()));
    }
    places.push(("the other owner".into(), other_owner.seen.join("\n").into_bytes()));
    for (place, bytes) in &places {
        let text = String::from_utf8_lossy(bytes);
        for s in ["RT-NOSECRET-7c1", "CLIENT-SECRET-NOSECRET-2b"] {
            assert!(!text.contains(s), "{s} in {place}");
        }
    }
}

/// A plugin's secret setting and its own secret: kept only sealed in the secret store. Neither is in stderr,
/// `access.log`, any file of the data folder (the store, the key file, the sealed file), an answer that lists the
/// settings, or a frame to another owner connection.
#[tokio::test]
async fn a_secret_setting_is_kept_only_sealed() {
    let folder = Folder::new("nosecret-setting");
    let mut d = plugins::start(&folder.0, json!({}));
    let mut asker = plugins::owner(&d).await;
    let mut other_owner = plugins::owner(&d).await;
    let dir = folder.0.join("secret-plugin");
    std::fs::create_dir_all(&dir).unwrap();
    let manifest = json!({
        "api": 2, "id": "dev.nosecret.setting", "name": "S", "version": "1.0.0", "sdk": "^1.0", "scope": "app",
        "main": "main.ts",
        "contributes": { "settings": { "fields": [{ "key": "token", "type": "secret", "label": "Token" }] } }
    });
    std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
    std::fs::write(dir.join("main.ts"), "export default {}").unwrap();
    let approved = plugins::link_and_approve(&d, &dir, None).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let value = "SETTING-NOSECRET-4e9";
    let set = asker
        .call("plugin.settings.set", json!({"plugin": "dev.nosecret.setting", "key": "token", "value": value}))
        .await;
    assert!(set.get("result").is_some(), "{set}");
    let got = asker.call("plugin.settings.get", json!({"plugin": "dev.nosecret.setting"})).await;
    assert_eq!(got["result"]["fields"][0]["set"], true, "{got}");
    let list = asker.call("plugin.list", json!({})).await;
    assert_eq!(list["result"]["secrets"]["state"], "ready", "{list}");
    other_owner.drain(Duration::from_millis(200)).await;
    d.stop();

    let mut places: Vec<(String, Vec<u8>)> = vec![("stderr".into(), d.stderr.lock().unwrap().clone().into_bytes())];
    let mut files = Vec::new();
    files_under(&d.data, &mut files);
    assert!(files.iter().any(|f| f.ends_with("plugins/secrets.sealed")), "{files:?}");
    for f in files {
        places.push((f.display().to_string(), std::fs::read(&f).unwrap()));
    }
    places.push(("the other owner".into(), other_owner.seen.join("\n").into_bytes()));
    places.push(("the asker".into(), asker.seen.join("\n").into_bytes()));
    for (place, bytes) in &places {
        assert!(!String::from_utf8_lossy(bytes).contains(value), "the secret setting in {place}");
    }
}

/// A secret a running backend keeps (`ctx.secrets.set`): it reaches the sealed file only. It is in no stderr line, no
/// other file of the data folder, the plugin's log, or a frame to another owner connection.
#[tokio::test]
async fn a_backends_secret_is_kept_only_sealed() {
    let folder = Folder::new("nosecret-backend");
    let mut d = plugins::start(&folder.0, json!({}));
    let mut asker = plugins::owner(&d).await;
    let mut other_owner = plugins::owner(&d).await;
    let project = asker.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let plugin = plugins::reach_plugin(&folder.0.join("secret-backend"), json!({}));
    let approved = plugins::link_and_approve(&d, &plugin, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let value = "BACKEND-NOSECRET-5d2";
    let set = plugins::reach(&d, &project, "secrets.set", json!(["token", value])).await;
    let log = plugins::plugin_log(&d, "dev.test.reach").await;
    assert!(set.get("result").is_some(), "{set}; log: {log:?}");
    let got = plugins::reach(&d, &project, "secrets.get", json!(["token"])).await;
    assert_eq!(got["result"], value, "the backend reads its own secret back");
    other_owner.drain(std::time::Duration::from_millis(200)).await;
    let log = plugins::plugin_log(&d, "dev.test.reach").await.join("\n");
    d.stop();

    let mut places: Vec<(String, Vec<u8>)> = vec![("stderr".into(), d.stderr.lock().unwrap().clone().into_bytes())];
    let mut files = Vec::new();
    files_under(&d.data, &mut files);
    assert!(files.iter().any(|f| f.ends_with("plugins/secrets.sealed")), "{files:?}");
    for f in files {
        places.push((f.display().to_string(), std::fs::read(&f).unwrap()));
    }
    places.push(("the plugin's log".into(), log.into_bytes()));
    places.push(("the other owner".into(), other_owner.seen.join("\n").into_bytes()));
    for (place, bytes) in &places {
        assert!(!String::from_utf8_lossy(bytes).contains(value), "the backend's secret in {place}");
    }
}

/// Waits until `file` exists.
async fn appears(file: &std::path::Path, what: &str) {
    let deadline = std::time::Instant::now() + WAIT;
    while !file.exists() {
        assert!(std::time::Instant::now() < deadline, "{what}: no {}", file.display());
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// An adapter's secret setting reaches its agent's environment, at the first start and again after the daemon restarts
/// and resumes it, and is otherwise kept only sealed: no stderr line, no other file of the data folder (the agent's
/// home among them), the plugin's log, or a frame to the owner.
#[tokio::test]
async fn an_agent_s_secret_reaches_only_its_environment() {
    let folder = Folder::new("nosecret-agent");
    let project_dir = folder.0.join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::create_dir_all(folder.0.join(".qa")).unwrap();
    std::fs::write(folder.0.join(".qa/auth.json"), "{}").unwrap();
    std::fs::write(folder.0.join(".qa/config.toml"), "[qa]\n").unwrap();
    let mut d = plugins::start(&folder.0, json!({}));
    let mut owner = plugins::owner(&d).await;
    let project = owner.call("project.add", json!({"folder": project_dir})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let adapter = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins/test.agent");
    let approved = plugins::link_and_approve(&d, &adapter, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let program =
        owner.call("plugin.settings.grant", json!({"plugin": "test.agent", "key": "agent", "value": stand_in()})).await;
    assert!(program.get("result").is_some(), "{program}");
    let value = "AGENT-NOSECRET-7c1";
    let set = owner.call("plugin.settings.set", json!({"plugin": "test.agent", "key": "secret", "value": value})).await;
    assert!(set.get("result").is_some(), "{set}");
    let state = folder.0.join("stand-in-state");
    let stand_in_state = json!({"state": state}).to_string();
    let told = plugins::run_command(&d, &project, "qa-agent", &["set", "standIn", &stand_in_state]).await;
    assert!(told.get("result").is_some(), "{told}");

    let open = json!({"project": project, "launch": {"kind": "agent", "agent": "qa"}, "cols": 80, "rows": 24});
    let opened = owner.call("terminal.open", open).await;
    let terminal = opened["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("{opened}"));
    // Input reaches a terminal only from a connection attached to it.
    let attach = json!({"terminal": terminal, "cols": 80, "rows": 24});
    owner.call("terminal.attach", attach.clone()).await;
    // A turn that leaves a mark when the variable is set, never printing it.
    let check = |mark: &std::path::Path| format!("run test -n \"$TEST_AGENT_SECRET\" && touch '{}'\r", mark.display());
    let first = folder.0.join("had-secret-1");
    owner.call("terminal.input", json!({"terminal": terminal, "data": check(&first)})).await;
    appears(&first, "the agent's first start has the secret").await;
    let mut stderr = d.stderr.lock().unwrap().clone();
    owner.drain(Duration::from_millis(200)).await;
    let mut frames = owner.seen.join("\n");
    drop(owner);
    d.stop();
    drop(d);

    // The daemon starts again and resumes the agent, from its record and the sealed store.
    let d = plugins::start(&folder.0, json!({}));
    let mut owner = plugins::owner(&d).await;
    let second = folder.0.join("had-secret-2");
    let deadline = std::time::Instant::now() + WAIT;
    // The tab is resuming at first: it can be attached once its new run is up.
    loop {
        let attached = owner.call("terminal.attach", attach.clone()).await;
        if attached.get("result").is_some() {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "the resumed agent's tab attaches: {attached}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    while !second.exists() {
        assert!(std::time::Instant::now() < deadline, "the resumed agent has the secret");
        owner.call("terminal.input", json!({"terminal": terminal, "data": check(&second)})).await;
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    owner.drain(Duration::from_millis(200)).await;
    let log = plugins::plugin_log(&d, "test.agent").await.join("\n");
    frames.push_str(&owner.seen.join("\n"));
    drop(owner);
    let mut d = d;
    d.stop();
    stderr.push_str(&d.stderr.lock().unwrap());

    let mut places: Vec<(String, Vec<u8>)> = vec![("stderr".into(), stderr.into_bytes())];
    let mut files = Vec::new();
    files_under(&d.data, &mut files);
    assert!(files.iter().any(|f| f.ends_with("plugins/secrets.sealed")), "{files:?}");
    assert!(files.iter().any(|f| f.components().any(|c| c.as_os_str() == "agents")), "the agent's home: {files:?}");
    for f in files.iter().filter(|f| !f.ends_with("plugins/secrets.sealed")) {
        places.push((f.display().to_string(), std::fs::read(f).unwrap()));
    }
    places.push(("the plugin's log".into(), log.into_bytes()));
    places.push(("the owner's frames".into(), frames.into_bytes()));
    for (place, bytes) in &places {
        assert!(!String::from_utf8_lossy(bytes).contains(value), "the agent's secret in {place}");
    }
}
