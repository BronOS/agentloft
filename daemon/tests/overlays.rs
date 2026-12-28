//! Entries, overlays and frames on the real daemon with real ptys: where an entry opens and that it runs once, the
//! stack's caps, a frame's limits and who hears its buttons.

mod common;

use std::time::{Duration, Instant};

use serde_json::{Value, json};

use common::{Daemon, Folder};

type Ws = common::Ws<tokio::net::TcpStream>;

/// A daemon, a signed-in client and a project in the test's folder.
struct Setup {
    d: Daemon,
    a: Ws,
    p: String,
    dir: Folder,
}

async fn setup(tag: &str) -> Setup {
    let dir = Folder::new(tag);
    let d = Daemon::start(&dir.0);
    let mut a = common::tcp(&d).await;
    a.hello(&d.token).await;
    let added = a.call("project.add", json!({"folder": dir.0})).await;
    let p = added["result"]["id"].as_str().unwrap_or_else(|| panic!("project.add: {added}")).to_string();
    Setup { d, a, p, dir }
}

async fn client(d: &Daemon) -> Ws {
    let mut ws = common::tcp(d).await;
    ws.hello(&d.token).await;
    ws
}

fn result(v: &Value, what: &str) -> Value {
    assert!(v["result"].is_object(), "{what}: {v}");
    v["result"].clone()
}

fn refused(v: &Value, code: &str, what: &str) {
    assert_eq!(v["error"]["code"], code, "{what}: {v}");
}

fn cat() -> Value {
    json!({"kind": "command", "argv": ["cat"]})
}

async fn sync(ws: &mut Ws) -> Value {
    let s = ws.call("state.sync", json!({})).await;
    result(&s, "state.sync")
}

fn layout_of(state: &Value, p: &str) -> Value {
    let all = state["layouts"].as_array().expect("layouts");
    all.iter().find(|l| l["project"] == p).unwrap_or_else(|| panic!("no layout for {p}: {state}")).clone()
}

fn overlays(state: &Value, p: &str) -> Vec<u64> {
    let l = layout_of(state, p);
    l["layout"]["overlays"].as_array().expect("overlays").iter().map(|o| o["terminal"].as_u64().unwrap()).collect()
}

fn tab(state: &Value, id: u64) -> Option<Value> {
    state["tabs"].as_array().expect("tabs").iter().find(|t| t["terminal"] == id).cloned()
}

async fn open_overlay(ws: &mut Ws, p: &str, extra: Value) -> Value {
    let mut params = json!({"project": p, "launch": cat()});
    for (k, v) in extra.as_object().expect("an object") {
        params[k] = v.clone();
    }
    ws.call("overlay.open", params).await
}

async fn open_entry(ws: &mut Ws, p: &str, entry: &str) -> Value {
    ws.call("terminal.openEntry", json!({"project": p, "entry": entry, "cols": 80, "rows": 24})).await
}

/// Adds `entry` to the New tab menu.
async fn add_entry(ws: &mut Ws, entry: Value) {
    let state = sync(ws).await;
    let mut menu = state["settings"]["newTabMenu"].as_array().expect("a menu").clone();
    menu.push(entry);
    let set = ws.call("settings.set", json!({"key": "newTabMenu", "value": menu})).await;
    result(&set, "settings.set");
}

/// Reads events until `pred` holds for one; fails after 10 s.
async fn until(ws: &mut Ws, pred: impl Fn(&Value) -> bool) -> Value {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        assert!(Instant::now() < deadline, "not seen within 10 s");
        let v = ws.next_text().await.expect("the socket stays open");
        if pred(&v) {
            return v;
        }
    }
}

fn is_event(v: &Value, topic: &str) -> bool {
    v["type"] == "event" && v["topic"] == topic
}

#[tokio::test]
async fn the_exit_comes_before_the_layout() {
    let Setup { mut d, mut a, p, dir: _dir } = setup("exit-before-layout").await;
    let mut b = client(&d).await;
    let launch = json!({"kind": "command", "argv": ["sh", "-c", "sleep 0.3; exit 0"]});
    let opened = a.call("overlay.open", json!({"project": p, "launch": launch})).await;
    let id = result(&opened, "overlay.open")["terminal"].as_u64().unwrap();
    for (who, ws) in [("the opener", &mut a), ("another client", &mut b)] {
        let (mut exited, mut ended) = (false, false);
        loop {
            let v = until(ws, |v| v["type"] == "event").await;
            if is_event(&v, "terminal.changed") && v["data"]["terminal"] == id && v["data"]["state"]["kind"] == "exited"
            {
                exited = true;
            }
            if is_event(&v, "frame.event") && v["data"]["terminal"] == id {
                assert_eq!(v["data"]["what"], json!({"kind": "ended", "code": 0}), "{who}");
                ended = true;
            }
            if is_event(&v, "layout.changed") {
                let gone =
                    v["data"]["layout"]["overlays"].as_array().is_some_and(|o| o.iter().all(|o| o["terminal"] != id));
                if gone {
                    assert!(exited, "{who}: the exit came before the layout without it");
                    break;
                }
            }
        }
        if who == "the opener" {
            assert!(ended, "the opener is told its overlay's end before it goes");
        } else {
            assert!(!ended, "only the opener hears the frame");
        }
    }
    drop((a, b));
    d.stop();
}

#[tokio::test]
async fn two_presses_of_the_overlay_key_open_one_terminal() {
    let Setup { mut d, mut a, p, dir: _dir } = setup("overlay-key-twice").await;
    let mut b = client(&d).await;
    let (x, y) = tokio::join!(open_entry(&mut a, &p, "quick"), open_entry(&mut b, &p, "quick"));
    let (x, y) = (result(&x, "first"), result(&y, "second"));
    assert_eq!(x["terminal"], y["terminal"], "one terminal for both");
    let mut existing = [x["existing"].as_bool().unwrap(), y["existing"].as_bool().unwrap()];
    existing.sort();
    assert_eq!(existing, [false, true], "one started it, the other was answered it");
    let quick = x["terminal"].as_u64().unwrap();

    // Another overlay on top; the key brings the quick terminal back up, and starts nothing.
    let other = result(&open_overlay(&mut a, &p, json!({})).await, "overlay.open")["terminal"].as_u64().unwrap();
    assert_eq!(overlays(&sync(&mut a).await, &p), [quick, other]);
    let again = result(&open_entry(&mut a, &p, "quick").await, "again");
    assert_eq!(again, json!({"terminal": quick, "existing": true}));
    let state = sync(&mut a).await;
    assert_eq!(overlays(&state, &p), [other, quick], "raised to the top");
    assert_eq!(state["tabs"].as_array().unwrap().len(), 2);
    drop((a, b));
    d.stop();
}

#[tokio::test]
async fn an_entry_opened_as_its_last_run_ends_is_new() {
    let Setup { mut d, mut a, p, dir: _dir } = setup("entry-behind-its-end").await;
    let brief = json!({"kind": "command", "argv": ["sh", "-c", "sleep 0.2"]});
    let entry = json!({"id": "brief", "label": "Brief", "launch": brief, "scope": "all", "place": "overlay"});
    add_entry(&mut a, entry).await;
    for round in 0..3 {
        let first = result(&open_entry(&mut a, &p, "brief").await, "open");
        assert_eq!(first["existing"], false, "round {round}: {first}");
        let id = first["terminal"].as_u64().unwrap();
        until(&mut a, |v| {
            is_event(v, "terminal.changed") && v["data"]["terminal"] == id && v["data"]["state"]["kind"] == "exited"
        })
        .await;
        // Its run has ended and its close is under way: a new one, never the dead one.
        let next = result(&open_entry(&mut a, &p, "brief").await, "behind its end");
        assert_ne!(next["terminal"], id, "round {round}: {next}");
        assert_eq!(next["existing"], false, "round {round}: {next}");
        let next = next["terminal"].as_u64().unwrap();
        until(&mut a, |v| {
            is_event(v, "terminal.changed") && v["data"]["terminal"] == next && v["data"]["state"]["kind"] == "exited"
        })
        .await;
        let deadline = Instant::now() + Duration::from_secs(10);
        while !overlays(&sync(&mut a).await, &p).is_empty() {
            assert!(Instant::now() < deadline, "the overlays close");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    drop(a);
    d.stop();
}

#[tokio::test]
async fn overlay_close_refuses_a_tab() {
    let Setup { mut d, mut a, p, dir: _dir } = setup("overlay-close-tab").await;
    let open = a.call("terminal.open", json!({"project": p, "launch": cat(), "cols": 80, "rows": 24})).await;
    let tab_id = result(&open, "terminal.open")["terminal"].as_u64().unwrap();
    refused(&a.call("overlay.close", json!({"terminal": tab_id})).await, "failed", "a tab");
    assert!(tab(&sync(&mut a).await, tab_id).is_some(), "the tab stays");
    let o = result(&open_overlay(&mut a, &p, json!({})).await, "overlay.open")["terminal"].as_u64().unwrap();
    result(&a.call("overlay.close", json!({"terminal": o})).await, "an overlay");
    let deadline = Instant::now() + Duration::from_secs(10);
    while tab(&sync(&mut a).await, o).is_some() {
        assert!(Instant::now() < deadline, "the overlay closes");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    drop(a);
    d.stop();
}

fn button(id: &str, label: &str) -> Value {
    json!({"id": id, "label": label})
}

#[tokio::test]
async fn frame_limits_refuse() {
    let Setup { mut d, mut a, p, dir: _dir } = setup("frame-limits").await;
    let five: Vec<Value> = (0..5).map(|i| button(&format!("b{i}"), "B")).collect();
    refused(&open_overlay(&mut a, &p, json!({"buttons": five})).await, "badParams", "five buttons");
    let id = result(&open_overlay(&mut a, &p, json!({"title": "T", "buttons": [button("ok", "OK")]})).await, "open")
        ["terminal"]
        .as_u64()
        .unwrap();
    let before = tab(&sync(&mut a).await, id).unwrap()["frame"].clone();
    let bad: [(Value, &str); 6] = [
        (json!({"buttons": (0..5).map(|i| button(&format!("b{i}"), "B")).collect::<Vec<_>>()}), "five buttons"),
        (json!({"buttons": [button("a", &"x".repeat(41))]}), "a 41-character label"),
        (json!({"title": "t".repeat(81)}), "an 81-character title"),
        (json!({"buttons": [button("a b", "A")]}), "a bad id"),
        (json!({"buttons": [button(&"a".repeat(41), "A")]}), "a 41-character id"),
        (json!({"buttons": [button("a", "A"), button("a", "B")]}), "a repeated id"),
    ];
    for (mut params, what) in bad {
        params["terminal"] = json!(id);
        refused(&a.call("frame.set", params).await, "badParams", what);
    }
    assert_eq!(tab(&sync(&mut a).await, id).unwrap()["frame"], before, "nothing changed");
    assert_eq!(before["title"], "T");
    let three: Vec<Value> = (0..4).map(|i| button(&format!("b.{i}_-"), &"x".repeat(40))).collect();
    let at_limits = json!({"terminal": id, "title": "t".repeat(80), "buttons": three});
    result(&a.call("frame.set", at_limits).await, "at the limits");
    drop(a);
    d.stop();
}

#[tokio::test]
async fn a_press_needs_a_live_button() {
    let Setup { mut d, mut a, p, dir: _dir } = setup("press-live-button").await;
    let mut setter = client(&d).await;
    let buttons = json!([button("go", "Go"), {"id": "off", "label": "Off", "disabled": true}]);
    let id =
        result(&open_overlay(&mut setter, &p, json!({"buttons": buttons})).await, "open")["terminal"].as_u64().unwrap();
    let press = |b: &str| json!({"terminal": id, "button": b});
    refused(&a.call("frame.press", press("nope")).await, "failed", "an unknown button");
    refused(&a.call("frame.press", press("off")).await, "failed", "a disabled button");
    result(&a.call("frame.press", press("go")).await, "a live button");
    drop(setter);
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let answer = a.call("frame.press", press("go")).await;
        if answer["error"]["code"] == "failed" {
            break;
        }
        assert!(Instant::now() < deadline, "a frame whose setter is gone refuses: {answer}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    drop(a);
    d.stop();
}

#[tokio::test]
async fn a_press_reaches_only_its_setter() {
    let Setup { mut d, mut a, p, dir: _dir } = setup("press-setter-only").await;
    let mut setter = client(&d).await;
    let mut bystander = client(&d).await;
    let open = a.call("terminal.open", json!({"project": p, "launch": cat(), "cols": 80, "rows": 24})).await;
    let id = result(&open, "terminal.open")["terminal"].as_u64().unwrap();
    let set = setter.call("frame.set", json!({"terminal": id, "buttons": [button("go", "Go")]})).await;
    result(&set, "frame.set");
    result(&a.call("frame.press", json!({"terminal": id, "button": "go"})).await, "press");
    let heard = until(&mut setter, |v| is_event(v, "frame.event")).await;
    assert_eq!(heard["data"], json!({"terminal": id, "what": {"kind": "pressed", "button": "go"}}));
    for ws in [&mut a, &mut bystander] {
        ws.drain(Duration::from_millis(300)).await;
        assert!(!ws.seen.iter().any(|t| t.contains("\"frame.event\"")), "only the setter hears it");
    }
    drop((a, setter, bystander));
    d.stop();
}

#[tokio::test]
async fn buttons_go_with_their_connection() {
    let Setup { mut d, mut a, p, dir: _dir } = setup("buttons-go").await;
    let mut setter = client(&d).await;
    let open = a.call("terminal.open", json!({"project": p, "launch": cat(), "cols": 80, "rows": 24})).await;
    let id = result(&open, "terminal.open")["terminal"].as_u64().unwrap();
    let set = json!({"terminal": id, "title": "Build", "buttons": [button("stop", "Stop")]});
    result(&setter.call("frame.set", set).await, "frame.set");
    assert_eq!(tab(&sync(&mut a).await, id).unwrap()["frame"]["buttons"].as_array().unwrap().len(), 1);
    drop(setter);
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let frame = tab(&sync(&mut a).await, id).unwrap()["frame"].clone();
        if frame["buttons"].as_array().is_none_or(|b| b.is_empty()) {
            assert_eq!(frame["title"], "Build", "the title stays");
            break;
        }
        assert!(Instant::now() < deadline, "the buttons go: {frame}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    drop(a);
    d.stop();
}

#[tokio::test]
async fn a_frame_label_is_cleaned() {
    let Setup { mut d, mut a, p, dir: _dir } = setup("frame-cleaned").await;
    let raw = json!({"title": "Two\nlines\u{202E}", "buttons": [button("go", "Go\tnow\u{0007}")]});
    let id = result(&open_overlay(&mut a, &p, raw.clone()).await, "open")["terminal"].as_u64().unwrap();
    let frame = tab(&sync(&mut a).await, id).unwrap()["frame"].clone();
    for text in [frame["title"].as_str().unwrap(), frame["buttons"][0]["label"].as_str().unwrap()] {
        assert!(!text.chars().any(|c| c.is_control() || c == '\u{202E}'), "cleaned: {text:?}");
    }
    let mut set = raw;
    set["terminal"] = json!(id);
    result(&a.call("frame.set", set).await, "frame.set");
    let frame = tab(&sync(&mut a).await, id).unwrap()["frame"].clone();
    assert!(!frame["title"].as_str().unwrap().contains('\n'), "{frame}");
    drop(a);
    d.stop();
}

#[tokio::test]
async fn overlay_caps_name_their_number() {
    let Setup { mut d, mut a, p, dir: _dir } = setup("overlay-caps").await;
    for n in 0..8 {
        result(&open_overlay(&mut a, &p, json!({})).await, &format!("overlay {n}"));
    }
    let ninth = open_overlay(&mut a, &p, json!({})).await;
    refused(&ninth, "failed", "the 9th");
    assert_eq!(ninth["error"]["refusal"], json!({"kind": "full", "cap": 8}), "{ninth}");
    let state = sync(&mut a).await;
    assert_eq!(overlays(&state, &p).len(), 8);
    assert_eq!(state["tabs"].as_array().unwrap().len(), 8, "nothing started for it");
    drop(a);
    d.stop();
}

#[tokio::test]
async fn a_stopped_entry_is_shown_as_it_is() {
    let Setup { mut d, mut a, p, dir } = setup("stopped-entry").await;
    let entry = json!({"id": "logs", "label": "Logs", "launch": cat(), "scope": "all", "place": "bottom"});
    add_entry(&mut a, entry).await;
    let first = result(&open_entry(&mut a, &p, "logs").await, "open");
    assert_eq!(first["existing"], false);
    let id = first["terminal"].as_u64().unwrap();
    drop(a);
    // A stop is not the program's exit: the docked command comes back stopped.
    d.stop();
    let mut d = Daemon::start(&dir.0);
    let mut a = client(&d).await;
    let before = sync(&mut a).await;
    assert_eq!(tab(&before, id).unwrap()["state"]["kind"], "stopped", "{before}");
    let again = result(&open_entry(&mut a, &p, "logs").await, "again");
    assert_eq!(again, json!({"terminal": id, "existing": true}));
    let after = sync(&mut a).await;
    assert_eq!(tab(&after, id).unwrap()["state"]["kind"], "stopped", "nothing started");
    assert_eq!(after["tabs"], before["tabs"]);
    drop(a);
    d.stop();
}

#[tokio::test]
async fn a_frame_is_not_a_layout_change() {
    let Setup { mut d, mut a, p, dir: _dir } = setup("frame-no-rev").await;
    let id = result(&open_overlay(&mut a, &p, json!({})).await, "open")["terminal"].as_u64().unwrap();
    let rev = layout_of(&sync(&mut a).await, &p)["rev"].clone();
    a.drain(Duration::from_millis(200)).await;
    a.seen.clear();
    let set = json!({"terminal": id, "title": "New", "buttons": [button("go", "Go")]});
    result(&a.call("frame.set", set).await, "frame.set");
    a.drain(Duration::from_millis(300)).await;
    assert!(!a.seen.iter().any(|t| t.contains("\"layout.changed\"")), "no layout.changed");
    assert!(a.seen.iter().any(|t| t.contains("\"terminal.changed\"")), "a terminal.changed instead");
    assert_eq!(layout_of(&sync(&mut a).await, &p)["rev"], rev);
    drop(a);
    d.stop();
}

#[tokio::test]
async fn overlay_sizes_have_bounds() {
    let Setup { mut d, mut a, p, dir: _dir } = setup("overlay-sizes").await;
    for size in [0, 39, 101, 255] {
        refused(&open_overlay(&mut a, &p, json!({"size": size})).await, "badParams", &format!("size {size}"));
    }
    for size in [40, 100] {
        let id = result(&open_overlay(&mut a, &p, json!({"size": size})).await, "open")["terminal"].as_u64().unwrap();
        let l = layout_of(&sync(&mut a).await, &p);
        let o = l["layout"]["overlays"].as_array().unwrap().iter().find(|o| o["terminal"] == id).unwrap().clone();
        assert_eq!(o["size"], size);
    }
    assert_eq!(sync(&mut a).await["tabs"].as_array().unwrap().len(), 2, "nothing started for a refused size");
    drop(a);
    d.stop();
}

/// A terminal opened from an entry is titled with the entry's label, wherever it opens.
#[tokio::test]
async fn an_entry_titles_its_terminal() {
    let Setup { d: _d, mut a, p, dir: _dir } = setup("entry-titles").await;
    for place in ["tab", "split", "bottom", "right", "left", "overlay"] {
        let label = format!("my {place}");
        add_entry(&mut a, json!({"id": place, "label": label, "launch": cat(), "scope": "all", "place": place})).await;
        let id = result(&open_entry(&mut a, &p, place).await, place)["terminal"].as_u64().unwrap();
        let state = sync(&mut a).await;
        let tab = tab(&state, id).unwrap_or_else(|| panic!("{place}: no tab {id}"));
        assert_eq!(tab["title"], label, "{place}: {tab}");
    }
}

/// Each panel entry opens in its own panel, once: a second open answers the running terminal.
#[tokio::test]
async fn a_panel_entry_opens_in_its_panel() {
    let Setup { mut d, mut a, p, dir: _dir } = setup("panel-entries").await;
    for place in ["left", "right", "bottom"] {
        add_entry(&mut a, json!({"id": place, "label": place, "launch": cat(), "scope": "all", "place": place})).await;
        let first = result(&open_entry(&mut a, &p, place).await, place);
        let id = first["terminal"].clone();
        let l = layout_of(&sync(&mut a).await, &p);
        let panel: Vec<Value> = l["layout"][place].as_array().unwrap().iter().map(|d| d["terminal"].clone()).collect();
        assert_eq!(panel, std::slice::from_ref(&id), "{place}: {l}");
        let again = result(&open_entry(&mut a, &p, place).await, place);
        assert_eq!(again, json!({"terminal": id, "existing": true}), "{place}");
    }
    drop(a);
    d.stop();
}

/// Puts one entry in the menu and opens it; answers its tab.
async fn run_entry(s: &mut Setup, launch: Value) -> Value {
    let mut menu = sync(&mut s.a).await["settings"]["newTabMenu"].as_array().expect("a menu").clone();
    menu.retain(|e| e["id"] != "mine");
    menu.push(json!({"id": "mine", "label": "mine", "launch": launch, "scope": "all", "place": "tab"}));
    result(&s.a.call("settings.set", json!({"key": "newTabMenu", "value": menu})).await, "settings.set");
    let open = json!({"project": s.p, "entry": "mine", "cols": 80, "rows": 24});
    result(&s.a.call("terminal.openEntry", open).await, "terminal.openEntry")
}

async fn written(s: &Setup, name: &str) -> String {
    let (file, until) = (s.dir.0.join(name), Instant::now() + Duration::from_secs(10));
    loop {
        match std::fs::read_to_string(&file) {
            Ok(text) if text.ends_with('\n') => return text,
            _ if Instant::now() > until => panic!("{name} was never written"),
            _ => tokio::time::sleep(Duration::from_millis(50)).await,
        }
    }
}

#[tokio::test]
async fn a_menu_command_knows_the_person_s_aliases() {
    let mut s = setup("entry-line").await;
    // The daemon's HOME is the test's folder, its SHELL /bin/sh.
    std::fs::write(s.dir.0.join(".profile"), "alias buu='echo by-alias >>'\nmine() { echo by-function >> $1; }\n")
        .unwrap();
    run_entry(&mut s, json!({"kind": "line", "line": "buu one && mine one"})).await;
    let mut text = written(&s, "one").await;
    for _ in 0..100 {
        if text.lines().count() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        text = written(&s, "one").await;
    }
    assert_eq!(text, "by-alias\nby-function\n");
    // An entry kept as words by an earlier version is the same line.
    run_entry(&mut s, json!({"kind": "command", "argv": ["buu", "two"]})).await;
    assert_eq!(written(&s, "two").await, "by-alias\n");
}

#[tokio::test]
async fn a_line_must_be_one_line() {
    let mut s = setup("line-refused").await;
    for line in ["", "   ", "a\nb"] {
        let open = json!({"project": s.p, "launch": {"kind": "line", "line": line}, "cols": 80, "rows": 24});
        refused(&s.a.call("terminal.open", open).await, "badParams", line);
    }
}
