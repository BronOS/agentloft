//! The one limiter of links, the clipboard, focus and reveal.

use std::sync::{Arc, Mutex};

use agentloft_protocol::{
    DeviceId, Effect, ErrorCode, GuestId, PlacementId, PluginId, ProjectId, RevealTarget, Target, TerminalId,
};

use super::{GESTURE_MS, Limiter, MAX_COPY, plain_link};
use crate::access::{Grant, Identity, Lookup, Resolve, Resolved, Scope};
use crate::outbox::{Limits, Outbox};
use crate::plugins::click::{Click, Use};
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

/// To one address and with nothing else, and only from a page, which the person clicks in.
#[test]
fn a_page_s_mail_link_is_one_address() {
    let w = world();
    let page = |url: &str| w.effects.send_in(OWNER, Effect::Open { url: url.into() }, &a(), Some(PlacementId(4)));
    page("mailto:me@example.com").unwrap();
    page("MAILTO:a.b+c@example.com?subject=Hi&attach=/etc/passwd#x").unwrap();
    let sent: Vec<_> = effects_in(&w.owner).iter().map(|e| e["effect"]["url"].clone()).collect();
    assert_eq!(sent, ["mailto:me@example.com", "mailto:a.b+c@example.com"]);
    for bad in ["mailto:", "mailto:@x", "mailto:a@", "mailto:a@b.c,d@e.f", "mailto:a@b.c%0Abcc:x@y.z", "mailto:a b@c.d"]
    {
        assert_eq!(page(bad).map_err(|e| e.code), Err(ErrorCode::BadParams), "{bad}");
    }
    assert!(page("javascript:alert(1)").is_err());
    assert!(w.effects.send(OWNER, Effect::Open { url: "mailto:me@example.com".into() }, &a()).is_err(), "a backend's");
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
    w.effects.gesture(OWNER, &a(), None);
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
    w.effects.gesture(GUEST, &a(), None);
    w.effects.send(OWNER, link(0), &a()).unwrap();
    assert_eq!(effects_in(&w.owner)[0]["click"], false);
}

/// S17: a gesture is the plugin's whose page or button the person used: another plugin acting in that window in the
/// next 2 s still gets the one-click notice.
#[test]
fn a_gesture_is_one_plugins() {
    let w = world();
    let b = PluginId("b".into());
    w.effects.gesture(OWNER, &a(), None);
    w.effects.send(OWNER, link(0), &b).unwrap();
    w.effects.send(OWNER, link(1), &a()).unwrap();
    let clicks: Vec<bool> = effects_in(&w.owner).iter().map(|d| d["click"].as_bool().unwrap()).collect();
    assert_eq!(clicks, [false, true], "b's link waits for its own click; a's acts at once");
}

#[test]
fn a_guest_cause_opens_no_link() {
    let w = world();
    w.effects.gesture(GUEST, &a(), None);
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

/// One click is good for one thing: it brings one view to the front, however often that one is asked for, and the next one
/// asks. The next press is another click, also where the window counts it as the same act.
#[test]
fn one_click_brings_one_view_to_the_front() {
    let w = world();
    let show = |n: u32| {
        let target = RevealTarget::Placement(PlacementId(n));
        w.effects.send(OWNER, Effect::Reveal { target }, &a()).unwrap()
    };
    for act in [None, Some(Arc::new(Click::new(Time(1_000_000))))] {
        w.effects.gesture(OWNER, &a(), act.as_ref());
        assert_eq!([show(7), show(7), show(8), show(7)], [true, true, false, true]);
        assert!(w.effects.send(OWNER, link(1), &a()).unwrap(), "a link goes by itself");
        if let Some(act) = &act {
            act.again(Time(1_000_000));
        }
        w.effects.gesture(OWNER, &a(), act.as_ref());
        assert_eq!([show(8), show(7)], [true, false], "another press, for another view");
    }
    // One that went to no window brought nothing.
    let act = Arc::new(Click::new(Time(1_000_000)));
    w.effects.gesture(GUEST, &a(), Some(&act));
    let target = RevealTarget::Placement(PlacementId(7));
    w.effects.send(GUEST, Effect::Reveal { target }, &a()).unwrap_err();
    assert_eq!(act.shows(PlacementId(8)), Some(true));
}

/// A click another plugin handed on: one act, at once, of the two it allows, and never a notice in its place.
#[test]
fn a_handed_click_does_one_of_two_things_once() {
    let w = world();
    let view = || Effect::Reveal { target: RevealTarget::Placement(PlacementId(7)) };
    let now = || *w.clock.0.lock().unwrap();
    let handed = || {
        let there = Arc::new(Click::new(now())).hand_on(now()).unwrap();
        there.arrived();
        there
    };
    let reason = |sent: Result<(), agentloft_protocol::WireError>| sent.unwrap_err().reason;
    let act = handed();
    for other in [
        Effect::Copy { text: "x".into() },
        Effect::Focus { placement: PlacementId(7) },
        Effect::Reveal { target: RevealTarget::Terminal(TerminalId(1)) },
        Effect::OpenFile { project: ProjectId("p1".into()), path: "a".into(), line: None, place: None, keep: false },
        Effect::RevealFile { project: ProjectId("p1".into()), path: "a".into() },
        Effect::DownloadFile { project: ProjectId("p1".into()), path: "a".into() },
        Effect::ShowFileTypes {},
    ] {
        let why = format!("{other:?}");
        assert_eq!(reason(w.effects.send_handed(OWNER, other, &a(), &act)).as_deref(), Some("noClick"), "{why}");
    }
    assert_eq!(reason(w.effects.send_handed(GUEST, view(), &a(), &act)).as_deref(), Some("noClient"));
    assert!(act.is_good(now(), &Use::Handed), "what did not happen uses nothing up");
    assert!(effects_in(&w.owner).is_empty() && effects_in(&w.guest).is_empty());

    w.effects.send_handed(OWNER, view(), &a(), &act).unwrap();
    assert_eq!(reason(w.effects.send_handed(OWNER, view(), &a(), &act)).as_deref(), Some("noClick"), "once");
    assert_eq!(reason(w.effects.send_handed(OWNER, link(1), &a(), &act)).as_deref(), Some("noClick"));
    let sent = effects_in(&w.owner);
    assert_eq!(sent.len(), 1);
    assert_eq!((&sent[0]["click"], &sent[0]["handed"], &sent[0]["plugin"]), (&true.into(), &true.into(), &"a".into()));

    let late = handed();
    at(&w, GESTURE_MS + 1);
    assert_eq!(reason(w.effects.send_handed(OWNER, view(), &a(), &late)).as_deref(), Some("noClick"), "over 2 s old");
    // A click that nobody handed on is not one: the plugin's own goes by the rules of its own.
    let own = Click::new(now());
    assert_eq!(reason(w.effects.send_handed(OWNER, view(), &a(), &own)).as_deref(), Some("noClick"));
    // It leaves no gesture behind for the plugin: a link of its own after it still asks.
    w.effects.send_handed(OWNER, link(2), &a(), &handed()).unwrap();
    w.effects.send(OWNER, link(3), &a()).unwrap();
    let clicks: Vec<_> = effects_in(&w.owner).iter().map(|d| (d["click"].clone(), d["handed"].clone())).collect();
    assert_eq!(clicks[1..], [(true.into(), true.into()), (false.into(), serde_json::Value::Null)]);
    // A sign-in's page counts as a link does; refused for that, the click is still there.
    w.effects.send(OWNER, link(4), &a()).unwrap();
    let over = handed();
    assert_eq!(w.effects.send_handed(OWNER, link(5), &a(), &over).unwrap_err().code, ErrorCode::Limited);
    assert!(over.is_good(now(), &Use::Handed));
}

/// One press is a link or a click handed on, whichever comes first; a link that did not open takes nothing away.
#[test]
fn a_press_that_opened_a_link_is_not_handed_on() {
    let w = world();
    let now = Time(1_000_000);
    let press = || Arc::new(Click::new(now));
    let click = press();
    w.effects.gesture(OWNER, &a(), Some(&click));
    w.effects.send(OWNER, Effect::Copy { text: "x".into() }, &a()).unwrap();
    w.effects.send(OWNER, Effect::Reveal { target: RevealTarget::Placement(PlacementId(7)) }, &a()).unwrap();
    assert!(effects_in(&w.owner).iter().all(|e| e["click"] == true), "both at once");
    assert!(click.hand_on(now).is_some(), "a copy and a view of its own leave it (and the call gave it back)");
    w.effects.send_in(OWNER, link(1), &a(), Some(PlacementId(7))).unwrap();
    assert!(click.hand_on(now).is_none(), "it opened a link");
    assert_eq!(effects_in(&w.owner).last().unwrap()["click"], true);

    // No window to open it in, and one too many in 10 s: no link, so the click is still there. The one before it stays.
    let click = press();
    w.effects.gesture(GUEST, &a(), Some(&click));
    w.effects.send(GUEST, link(2), &a()).unwrap_err();
    w.effects.gesture(OWNER, &a(), Some(&click));
    w.effects.send(OWNER, link(3), &a()).unwrap();
    assert_eq!(w.effects.send(OWNER, link(4), &a()).unwrap_err().code, ErrorCode::Limited);
    assert!(click.hand_on(now).is_none(), "the first link did open");
    let click = press();
    w.effects.gesture(OWNER, &a(), Some(&click));
    assert_eq!(w.effects.send(OWNER, link(5), &a()).unwrap_err().code, ErrorCode::Limited);
    assert!(click.hand_on(now).is_some());
}

/// The window of a click that nothing came of hears it, and shows nothing for it.
#[test]
fn the_window_hears_that_nothing_came_of_a_click() {
    let w = world();
    w.effects.nothing_came(OWNER, &a());
    w.effects.nothing_came(GUEST, &a());
    let sent = effects_in(&w.owner);
    assert_eq!((sent.len(), &sent[0]["effect"]), (1, &serde_json::json!({"kind": "nothing"})));
    assert_eq!((&sent[0]["handed"], &sent[0]["plugin"]), (&true.into(), &"a".into()));
    assert!(effects_in(&w.guest).is_empty());
}

/// A click handed on is used up for the plugin that did it: its own links, clipboard writes and views ask first again,
/// however many messages of that act come. What did not arrive gives the gesture back with the click.
#[test]
fn a_gesture_handed_on_is_none_of_the_plugins_own() {
    let w = world();
    let now = Time(1_000_000);
    let view = || Effect::Reveal { target: RevealTarget::Placement(PlacementId(7)) };
    let click = Arc::new(Click::new(now));
    w.effects.gesture(OWNER, &a(), Some(&click));
    let there = click.hand_on(now).unwrap();
    w.effects.send(OWNER, link(0), &a()).unwrap();
    // The page's next message of the same act.
    w.effects.gesture(OWNER, &a(), Some(&click));
    w.effects.send(OWNER, view(), &a()).unwrap();
    there.arrived();
    drop(there);
    w.effects.send(OWNER, Effect::Copy { text: "x".into() }, &a()).unwrap();
    // The next press is a gesture as ever, and stays one when its call did not reach the other plugin.
    let next = Arc::new(Click::after(click, now));
    w.effects.gesture(OWNER, &a(), Some(&next));
    drop(next.hand_on(now).unwrap());
    w.effects.send(OWNER, view(), &a()).unwrap();
    let clicks: Vec<bool> = effects_in(&w.owner).iter().map(|d| d["click"].as_bool().unwrap()).collect();
    assert_eq!(clicks, [false, false, false, true]);
}
