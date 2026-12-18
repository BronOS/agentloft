//! The closure: only marked, aware plugins, and never one linked to a plugin the guest cannot see.

use std::collections::BTreeSet;
use std::sync::Arc;

use agentloft_protocol::{PluginId, PluginScope, ProjectId};
use proptest::prelude::*;

use super::{compute, held_by};
use crate::plugins::record::{PluginRecord, test_record};

fn p1() -> ProjectId {
    ProjectId("p1".into())
}

/// A plugin on in p1, guest-aware, marked visible there when `marked`, with these services.
fn plugin(id: &str, marked: bool, provides: &[&str], uses: &[&str], collects: &[&str]) -> PluginRecord {
    let mut r = test_record(id, PluginScope::App, &["p1"], Default::default());
    let mut m = serde_json::to_value(&*r.manifest).unwrap();
    m["guests"] = serde_json::json!({ "aware": true });
    let map = |names: &[&str]| -> serde_json::Value {
        names.iter().map(|n| (n.to_string(), serde_json::json!("1.0"))).collect::<serde_json::Map<_, _>>().into()
    };
    let uses: serde_json::Value =
        uses.iter().map(|n| (n.to_string(), serde_json::json!("^1.0"))).collect::<serde_json::Map<_, _>>().into();
    m["contributes"] =
        serde_json::json!({ "services": { "provides": map(provides), "uses": uses, "collects": collects } });
    r.manifest = Arc::new(serde_json::from_value(m).unwrap());
    if marked {
        r.guests.insert(p1());
    }
    r
}

fn ids(names: &[&str]) -> BTreeSet<PluginId> {
    names.iter().map(|n| PluginId(n.to_string())).collect()
}

/// qa's case (goal 19): an app provider, linked and on, not marked; the plugin using its service is marked. The
/// user is hidden until its provider is visible too.
#[test]
fn a_plugin_using_a_hidden_provider_is_hidden() {
    let provider = plugin("test.provider", false, &["test-echo"], &[], &[]);
    let runtime = plugin("test.runtime", true, &[], &["test-echo"], &[]);
    assert_eq!(compute([&provider, &runtime], &p1()), ids(&[]));
    let provider = plugin("test.provider", true, &["test-echo"], &[], &[]);
    assert_eq!(compute([&provider, &runtime], &p1()), ids(&["test.provider", "test.runtime"]));
    // Either way round: a marked provider whose user is hidden is hidden.
    let runtime = plugin("test.runtime", false, &[], &["test-echo"], &[]);
    assert_eq!(compute([&provider, &runtime], &p1()), ids(&[]));
    // Collecting links as using does; an unlinked marked plugin stays.
    let collector = plugin("c", true, &[], &[], &["test-echo"]);
    let alone = plugin("alone", true, &["other"], &[], &[]);
    assert_eq!(compute([&provider, &collector, &alone], &p1()), ids(&["alone", "c", "test.provider"]));
    let hidden = plugin("h", false, &["test-echo"], &[], &[]);
    assert_eq!(compute([&provider, &collector, &alone, &hidden], &p1()), ids(&["alone"]), "every provider links");
    // A provider off in the project links nothing.
    let mut off = plugin("off", false, &["test-echo"], &[], &[]);
    off.on.clear();
    assert_eq!(compute([&provider, &collector, &off], &p1()), ids(&["c", "test.provider"]));
}

/// What holds a marked plugin back (D92): the plugins of its linked group guests cannot see, through a marked one too;
/// nothing once it is seen, or when it is not marked.
#[test]
fn a_hidden_marked_plugin_names_what_holds_it_back() {
    let provider = plugin("test.provider", false, &["test-echo"], &[], &[]);
    let runtime = plugin("test.runtime", true, &[], &["test-echo"], &[]);
    assert_eq!(held_by([&provider, &runtime], &p1(), &PluginId("test.runtime".into())), ids(&["test.provider"]));
    assert_eq!(held_by([&provider, &runtime], &p1(), &PluginId("test.provider".into())), ids(&[]), "not marked");
    // A chain: the runtime uses a marked middle, which uses the hidden end; the unlinked plugin is not named.
    let middle = plugin("middle", true, &["test-echo"], &["end"], &[]);
    let end = plugin("end", false, &["end"], &[], &[]);
    let alone = plugin("alone", false, &["other"], &[], &[]);
    let all = [&runtime, &middle, &end, &alone];
    assert_eq!(held_by(all, &p1(), &PluginId("test.runtime".into())), ids(&["end"]));
    let end = plugin("end", true, &["end"], &[], &[]);
    assert_eq!(held_by([&runtime, &middle, &end, &alone], &p1(), &PluginId("test.runtime".into())), ids(&[]), "seen");
}

/// What a guest's grant carries is the closure (the guest projection, `ticket` checks and `state.sync` read it).
#[test]
fn a_guests_grant_follows_the_closure() {
    let provider = plugin("test.provider", false, &["test-echo"], &[], &[]);
    let runtime = plugin("test.runtime", true, &[], &["test-echo"], &[]);
    assert_eq!(crate::plugins::record::guest_plugins([&provider, &runtime], &p1()), ids(&[]));
}

const SERVICES: [&str; 3] = ["s1", "s2", "s3"];

fn any_plugin(id: String) -> impl Strategy<Value = PluginRecord> {
    let names = || proptest::sample::subsequence(SERVICES.to_vec(), 0..=2);
    (any::<bool>(), any::<bool>(), names(), names(), names()).prop_map(
        move |(marked, aware, provides, uses, collects)| {
            let mut r = plugin(&id, marked, &provides, &uses, &collects);
            if !aware {
                let mut m = serde_json::to_value(&*r.manifest).unwrap();
                m["guests"] = serde_json::json!({ "aware": false });
                r.manifest = Arc::new(serde_json::from_value(m).unwrap());
            }
            r
        },
    )
}

fn any_plugins() -> impl Strategy<Value = Vec<PluginRecord>> {
    (0usize..6).prop_flat_map(|n| (0..n).map(|i| any_plugin(format!("p{i}"))).collect::<Vec<_>>())
}

proptest! {
    /// Adding a hidden plugin, linked however, never widens what a guest sees.
    #[test]
    fn the_closure_never_widens_by_a_hidden_plugin(rs in any_plugins(), extra in any_plugin("extra".into())) {
        let before = compute(&rs, &p1());
        let mut hidden = extra;
        hidden.guests.clear();
        let mut more = rs.clone();
        more.push(hidden);
        let after = compute(&more, &p1());
        prop_assert!(after.is_subset(&before), "{before:?} -> {after:?}");
    }

    /// Every plugin seen is marked and aware, and every plugin linked to it is seen.
    #[test]
    fn the_closure_is_closed(rs in any_plugins()) {
        let seen = compute(&rs, &p1());
        for r in rs.iter().filter(|r| seen.contains(&r.id)) {
            prop_assert!(r.seen_by_guests_of(&p1()));
            for other in &rs {
                if super::linked(r, other) {
                    prop_assert!(seen.contains(&other.id), "{} seen, linked {} not", r.id.0, other.id.0);
                }
            }
        }
    }

    /// A marked plugin is held back exactly when the closure hides it; what holds it is on there and unseen, and
    /// showing all of it to guests shows the plugin.
    #[test]
    fn what_holds_a_plugin_back_is_what_hides_it(rs in any_plugins()) {
        let seen = compute(&rs, &p1());
        for r in rs.iter().filter(|r| r.seen_by_guests_of(&p1())) {
            let by = held_by(&rs, &p1(), &r.id);
            prop_assert_eq!(by.is_empty(), seen.contains(&r.id), "{} held by {:?}", r.id.0, by);
            let mut shown = rs.clone();
            for h in shown.iter_mut().filter(|h| by.contains(&h.id)) {
                prop_assert!(!h.seen_by_guests_of(&p1()));
                let mut m = serde_json::to_value(&*h.manifest).unwrap();
                m["guests"] = serde_json::json!({ "aware": true });
                h.manifest = Arc::new(serde_json::from_value(m).unwrap());
                h.guests.insert(p1());
            }
            prop_assert!(compute(&shown, &p1()).contains(&r.id), "{} still hidden after showing {:?}", r.id.0, by);
        }
    }
}
