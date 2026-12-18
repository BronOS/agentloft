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

/// A plugin's sign-in: the daemon keeps the refresh token and the client secret sealed in its secret store. Neither is
/// in stderr, `access.log`, any file in the data folder or a frame to another owner connection, and the backend's answer
/// carries only the access token. The owner's client is the person's browser here: it follows the page the effect
/// opens.
#[tokio::test]
#[ignore = "needs the Effects port: the page opens in the owner's client"]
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
#[ignore = "needs a running plugin backend"]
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
