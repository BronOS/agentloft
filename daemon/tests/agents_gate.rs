//! The send gate on the wire: a send answers its id at once, refused or not, and its outcome reaches the sending
//! connection only. A tab no adapter claims, an unknown one and a bad text to either give one answer: not an agent's.

mod common;

use std::time::Duration;

use common::*;
use serde_json::{Value, json};

/// The `agents.outcome` events seen so far, by send id.
fn outcomes<S>(ws: &Ws<S>) -> Vec<Value> {
    ws.seen
        .iter()
        .filter_map(|t| serde_json::from_str::<Value>(t).ok())
        .filter(|v| v["topic"] == "agents.outcome")
        .map(|v| v["data"].clone())
        .collect()
}

async fn owner_with_a_shell(d: &Daemon, folder: &Folder) -> (Ws<tokio::net::TcpStream>, Value) {
    let mut owner = tcp(d).await;
    owner.hello(&d.token).await;
    let project = owner.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let open = json!({"project": project, "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
    let opened = owner.call("terminal.open", open).await;
    let terminal = opened["result"]["terminal"].clone();
    assert!(terminal.is_u64(), "{opened}");
    (owner, terminal)
}

#[tokio::test]
async fn a_send_to_a_tab_no_adapter_claims_is_refused_like_an_unknown_one() {
    let folder = Folder::new("gate-wire");
    let d = Daemon::start(&folder.0);
    let (mut owner, shell) = owner_with_a_shell(&d, &folder).await;
    let mut other = tcp(&d).await;
    other.hello(&d.token).await;

    let sends = [
        json!({"terminal": shell, "text": "hello"}),
        json!({"terminal": 99999, "text": "hello"}),
        json!({"terminal": shell, "text": "/clear"}),
        json!({"terminal": 99999, "text": "\u{1b}[2J"}),
    ];
    let mut ids = Vec::new();
    let mut requests = Vec::new();
    for s in &sends {
        let answer = owner.call("agents.send", s.clone()).await;
        let id = answer["result"]["send"].as_str().unwrap_or_else(|| panic!("a refusal answers its id: {answer}"));
        ids.push(id.to_string());
        requests.push(answer["id"].clone());
    }
    owner.drain(Duration::from_millis(300)).await;
    // Each answer comes before its outcome: the sender knows the id before anything comes under it.
    let frames: Vec<Value> = owner.seen.iter().map(|t| serde_json::from_str(t).unwrap()).collect();
    for (id, request) in ids.iter().zip(&requests) {
        let answer = frames.iter().position(|f| f["type"] == "response" && &f["id"] == request);
        let outcome = frames.iter().position(|f| f["topic"] == "agents.outcome" && f["data"]["send"] == id.as_str());
        assert!(
            answer.is_some() && outcome.is_some() && answer < outcome,
            "{id}: answer at {answer:?}, outcome at {outcome:?}"
        );
    }
    let got = outcomes(&owner);
    for (s, id) in sends.iter().zip(&ids) {
        let o: Vec<&Value> = got.iter().filter(|o| o["send"] == id.as_str()).collect();
        assert_eq!(o.len(), 1, "one outcome for {id}: {got:?}");
        assert_eq!(o[0]["outcome"], "refused");
        assert_eq!(o[0]["reason"], "notAnAgent", "{s}");
        assert_eq!(o[0]["terminal"], s["terminal"]);
    }
    other.drain(Duration::from_millis(300)).await;
    assert!(outcomes(&other).is_empty(), "the outcome is the sending connection's only");
}

#[tokio::test]
async fn a_blank_send_or_a_send_id_not_minted_is_bad_params() {
    let folder = Folder::new("gate-bad");
    let d = Daemon::start(&folder.0);
    let (mut owner, shell) = owner_with_a_shell(&d, &folder).await;
    for params in [
        json!({"terminal": shell, "text": "  \n\t"}),
        json!({"terminal": shell, "text": ""}),
        json!({"terminal": shell, "text": "hi", "send": "send-1", "placement": 1}),
    ] {
        let answer = owner.call("agents.send", params.clone()).await;
        assert_eq!(answer["error"]["code"], "badParams", "{params}: {answer}");
    }
    owner.drain(Duration::from_millis(200)).await;
    assert!(outcomes(&owner).is_empty(), "bad params is no send: no outcome");
}

#[tokio::test]
async fn a_tab_with_nothing_queued_lists_none_and_clears_quietly() {
    let folder = Folder::new("gate-queue");
    let d = Daemon::start(&folder.0);
    let (mut owner, shell) = owner_with_a_shell(&d, &folder).await;
    assert_eq!(
        owner.call("agents.queue", json!({"terminal": shell})).await["result"],
        json!({"queued": [], "settled": []})
    );
    assert_eq!(owner.call("agents.clear", json!({"terminal": shell})).await["result"], json!({}));
    assert_eq!(owner.call("agents.cancel", json!({"send": "send-404"})).await["result"], json!({}));
}
