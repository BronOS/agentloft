//! A plugin's data over the wire, against the daemon binary on throwaway data: a secret setting is never answered,
//! only said to be set, and outlives an uninstall unless the person deletes the data; plain settings go with the
//! install.

mod common;
mod plugins;

use std::path::{Path, PathBuf};

use common::*;
use serde_json::{Value, json};

fn manifest(id: &str, version: &str, extra: Value) -> Value {
    let mut m = json!({
        "api": 2, "id": id, "name": "N", "version": version, "sdk": "^1.0", "scope": "project", "main": "main.ts",
    });
    for (k, v) in extra.as_object().unwrap() {
        m[k] = v.clone();
    }
    m
}

fn write_plugin(dir: &Path, m: &Value) -> PathBuf {
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(dir.join("plugin.json"), m.to_string()).unwrap();
    std::fs::write(dir.join("main.ts"), "export default {}").unwrap();
    dir.to_path_buf()
}

async fn settings(ws: &mut Ws<tokio::net::TcpStream>) -> Value {
    let got = ws.call("plugin.settings.get", json!({"plugin": "dev.it.data"})).await;
    got["result"]["fields"].clone()
}

fn field<'a>(fields: &'a Value, key: &str) -> &'a Value {
    fields.as_array().unwrap().iter().find(|f| f["key"] == key).unwrap_or_else(|| panic!("{key}: {fields}"))
}

#[tokio::test]
async fn uninstall_keeps_data_unless_asked() {
    let folder = Folder::new("pl-data");
    let fields = json!([
        {"key": "name", "type": "string", "label": "Name"},
        {"key": "token", "type": "secret", "label": "Token"}
    ]);
    let m = manifest("dev.it.data", "1.0.0", json!({"contributes": {"settings": {"fields": fields}}}));
    let dir = write_plugin(&folder.0.join("pl"), &m);
    let d = plugins::start(&folder.0, json!({}));
    let mut ws = plugins::owner(&d).await;
    plugins::link_and_approve(&d, &dir, None).await;
    for (key, value) in [("name", "Ann"), ("token", "TOKEN-DATA-9f1")] {
        let set = ws.call("plugin.settings.set", json!({"plugin": "dev.it.data", "key": key, "value": value})).await;
        assert!(set.get("result").is_some(), "{set}");
    }
    let got = settings(&mut ws).await;
    assert_eq!(field(&got, "name")["value"], "Ann");
    assert_eq!(field(&got, "token")["set"], true);
    assert!(!got.to_string().contains("TOKEN-DATA-9f1"), "a secret is never answered: {got}");

    ws.call("plugin.uninstall", json!({"plugin": "dev.it.data", "deleteData": false})).await;
    plugins::link_and_approve(&d, &dir, None).await;
    let got = settings(&mut ws).await;
    assert_eq!(field(&got, "token")["set"], true, "the secret is kept");
    assert!(field(&got, "name").get("value").is_none_or(Value::is_null), "plain settings go: {got}");

    ws.call("plugin.uninstall", json!({"plugin": "dev.it.data", "deleteData": true})).await;
    plugins::link_and_approve(&d, &dir, None).await;
    let got = settings(&mut ws).await;
    assert_eq!(field(&got, "token")["set"], false, "deleted when asked: {got}");
}
