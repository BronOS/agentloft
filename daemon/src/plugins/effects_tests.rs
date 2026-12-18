//! The one limiter of links, the clipboard, focus and reveal.

use std::sync::{Arc, Mutex};

use agentloft_protocol::{DeviceId, Effect, ErrorCode, GuestId, PlacementId, PluginId, ProjectId, Target};

use super::{GESTURE_MS, Limiter, MAX_COPY, plain_link};
use crate::access::{Grant, Identity, Lookup, Resolve, Resolved, Scope};
use crate::outbox::{Limits, Outbox};
use crate::plugins::ports::Effects;
use crate::ports::Time;
use crate::ports::fake::{FixedClock, RecordingFanout};
use crate::router::ConnectionId;

struct World {
    effects: Limiter,
    clock: Arc<FixedClock>,
    owner: Outbox,
    guest: Outbox,
}

const OWNER: ConnectionId = ConnectionId(1);
const GUEST: ConnectionId = ConnectionId(2);
const SHELL: ConnectionId = ConnectionId(3);

fn a() -> PluginId {
    PluginId("a".into())
}

fn link(n: u32) -> Effect {
    Effect::Open { url: format!("https://example.com/{n}") }
}

/// Everyone connected is who they say: an owner, a guest of p1, the shell.
struct Everyone;

impl Lookup for Everyone {
    fn grant(&self, who: &Identity) -> Option<Grant> {
        Some(match who {
            Identity::Guest { .. } => Grant::Guest {
                project: ProjectId("p1".into()),
                scope: Scope::All,
                plugins: Default::default(),
                views: Default::default(),
            },
            Identity::LocalShell => Grant::LocalShell,
            _ => Grant::Owner { trusted: true },
        })
    }
}

impl Resolve for Everyone {
    fn resolve(&self, target: &Target) -> Option<Resolved> {
        matches!(target, Target::None).then_some(Resolved::None)
    }
}

fn world() -> World {
    let mem = Arc::new(Everyone);
    let guest_id = GuestId("g1".into());
    let fanout = Arc::new(RecordingFanout::default());
    let who = Identity::Owner { device: DeviceId::local() };
    let owner = Outbox::new(who.clone(), mem.clone(), Limits::default());
    fanout.add_connection(OWNER, who, owner.clone());
    let g = Identity::Guest { id: guest_id };
    let guest = Outbox::new(g.clone(), mem.clone(), Limits::default());
    fanout.add_connection(GUEST, g, guest.clone());
    let shell = Outbox::new(Identity::LocalShell, mem.clone(), Limits::default());
    fanout.add_connection(SHELL, Identity::LocalShell, shell);
    let clock = Arc::new(FixedClock(Mutex::new(Time(1_000_000))));
    World { effects: Limiter::new(fanout, clock.clone()), clock, owner, guest }
}

fn at(w: &World, ms: i64) {
    *w.clock.0.lock().unwrap() = Time(1_000_000 + ms);
}

/// The `client.effect` events an outbox was sent.
fn effects_in(outbox: &Outbox) -> Vec<serde_json::Value> {
    outbox
        .queued_text()
        .iter()
        .map(|t| serde_json::from_str::<serde_json::Value>(t).unwrap())
        .filter(|m| m["topic"] == "client.effect")
        .map(|m| m["data"].clone())
        .collect()
}

#[test]
fn only_plain_http_links() {
    for ok in ["https://example.com/", "http://example.com:8080/a?b=c#d", "https://xn--e1afmkfd.xn--p1ai/"] {
        assert!(plain_link(ok).is_ok(), "{ok}");
    }
    for bad in [
        "javascript:alert(1)",
        "file:///etc/passwd",
        "ftp://example.com/",
        "data:text/html,x",
        "https://user:pass@example.com/",
        "https://user@example.com/",
        "/relative",
        "example.com",
        "https://exa mple.com/",
        "https://example.com/\n",
        "",
    ] {
        assert_eq!(plain_link(bad).map_err(|e| e.code), Err(ErrorCode::BadParams), "{bad}");
    }
    assert!(plain_link(&format!("https://example.com/{}", "a".repeat(9000))).is_err(), "too long");
    // The client is sent the address as parsed, so it opens what was checked.
    assert_eq!(plain_link("HTTPS://Example.COM\\@evil.example/").unwrap(), "https://example.com/@evil.example/");
    assert_eq!(plain_link("http:///nohost").unwrap(), "http://nohost/");
    let w = world();
    assert!(w.effects.send(OWNER, Effect::Open { url: "javascript:x".into() }, &a()).is_err());
    assert!(effects_in(&w.owner).is_empty());
}

#[test]
fn effect_caps() {
    let w = world();
    for n in 0..3 {
        w.effects.send(OWNER, link(n), &a()).unwrap();
        at(&w, 1_000 * i64::from(n + 1));
    }
    let e = w.effects.send(OWNER, Effect::Copy { text: "x".into() }, &a()).unwrap_err();
    assert_eq!((e.code, e.retry_ms), (ErrorCode::Limited, Some(7_000)), "links and the clipboard share 3 per 10 s");
    assert!(w.effects.send(OWNER, link(9), &PluginId("b".into())).is_ok(), "per plugin");
    assert!(w.effects.send(OWNER, Effect::Focus { placement: PlacementId(1) }, &a()).is_ok(), "focus is not capped");
    at(&w, 10_000);
    assert!(w.effects.send(OWNER, link(4), &a()).is_ok(), "the first one left the window");
    assert_eq!(effects_in(&w.owner).len(), 6);
    // A refusal takes no turn.
    let w = world();
    for _ in 0..5 {
        assert!(w.effects.send(GUEST, link(0), &a()).is_err());
    }
    for n in 0..3 {
        assert!(w.effects.send(OWNER, link(n), &a()).is_ok(), "{n}");
    }
}

#[test]
fn a_gesture_is_good_for_two_seconds() {
    let w = world();
    w.effects.send(OWNER, link(0), &a()).unwrap();
    w.effects.gesture(OWNER, &a());
    at(&w, GESTURE_MS);
    w.effects.send_in(OWNER, Effect::Copy { text: "t".into() }, &a(), Some(PlacementId(7))).unwrap();
    at(&w, GESTURE_MS + 1);
    w.effects.send(OWNER, Effect::Focus { placement: PlacementId(7) }, &a()).unwrap();
    let sent = effects_in(&w.owner);
    let clicks: Vec<bool> = sent.iter().map(|d| d["click"].as_bool().unwrap()).collect();
    assert_eq!(clicks, [false, true, false], "no gesture: the one-click notice; within 2 s: at once");
    assert_eq!(sent[1]["placement"], 7);
    assert_eq!(sent[1]["plugin"], "a");
    assert_eq!(sent[1]["effect"], serde_json::json!({"kind": "copy", "text": "t"}));
    // Another connection's gesture is not this one's.
    let w = world();
    w.effects.gesture(GUEST, &a());
    w.effects.send(OWNER, link(0), &a()).unwrap();
    assert_eq!(effects_in(&w.owner)[0]["click"], false);
}

/// S17: a gesture is the plugin's whose page or button the person used: another plugin acting in that window in the
/// next 2 s still gets the one-click notice.
#[test]
fn a_gesture_is_one_plugins() {
    let w = world();
    let b = PluginId("b".into());
    w.effects.gesture(OWNER, &a());
    w.effects.send(OWNER, link(0), &b).unwrap();
    w.effects.send(OWNER, link(1), &a()).unwrap();
    let clicks: Vec<bool> = effects_in(&w.owner).iter().map(|d| d["click"].as_bool().unwrap()).collect();
    assert_eq!(clicks, [false, true], "b's link waits for its own click; a's acts at once");
}

#[test]
fn a_guest_cause_opens_no_link() {
    let w = world();
    w.effects.gesture(GUEST, &a());
    for effect in [link(0), Effect::Copy { text: "x".into() }, Effect::Focus { placement: PlacementId(1) }] {
        let e = w.effects.send(GUEST, effect, &a()).unwrap_err();
        assert_eq!((e.code, e.reason.as_deref()), (ErrorCode::Refused, Some("noClient")));
    }
    assert!(effects_in(&w.guest).is_empty());
    assert!(w.effects.send(SHELL, link(0), &a()).is_err(), "a shell has no browser");
    assert!(w.effects.send(ConnectionId(99), link(0), &a()).is_err(), "a connection that is gone");
}

#[test]
fn clipboard_text_is_at_most_a_mebibyte() {
    let w = world();
    assert!(w.effects.send(OWNER, Effect::Copy { text: "x".repeat(MAX_COPY) }, &a()).is_ok());
    let e = w.effects.send(OWNER, Effect::Copy { text: "x".repeat(MAX_COPY + 1) }, &a()).unwrap_err();
    assert_eq!((e.code, e.reason.as_deref()), (ErrorCode::Refused, Some("tooBig")));
}
