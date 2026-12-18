//! `host.notify`: a short notice in the owner's clients, from a plugin. It goes to the owner's client that caused the
//! call when there is one, else to every owner client, and into the plugin's log. Six a minute per plugin; the text is
//! cleaned like any label (no controls, no bidi or zero-width characters) and cut at 300 characters.

use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

use agentloft_protocol::HostNotify;

use crate::router::Router;
use crate::state::State;

/// The handler waits for the hub (the owner's clients and the plugin log); until then `host.notify` answers
/// `unavailable`.
pub fn register(r: &mut Router<State>) {
    super::stub::<HostNotify>(r);
}

/// Notices a plugin may show in [`WINDOW`].
pub const PER_MINUTE: usize = 6;
pub const WINDOW: Duration = Duration::from_secs(60);
/// The longest notice, in characters.
pub const MAX_CHARS: usize = 300;

/// The text as shown: cleaned, cut with an ellipsis past [`MAX_CHARS`]. `None` when nothing is left to show.
pub fn text(raw: &str) -> Option<String> {
    let clean = crate::label::clean(raw);
    if clean.is_empty() {
        return None;
    }
    if clean.chars().count() <= MAX_CHARS {
        return Some(clean);
    }
    let mut cut: String = clean.chars().take(MAX_CHARS - 1).collect();
    cut.truncate(cut.trim_end().len());
    cut.push('…');
    Some(cut)
}

/// The per-plugin rate gate; the clock is passed in.
#[derive(Default)]
pub struct Gate {
    shown: HashMap<String, VecDeque<Instant>>,
}

impl Gate {
    /// Whether `plugin` may show one more now; counts it when so.
    pub fn allow(&mut self, plugin: &str, now: Instant) -> bool {
        let times = self.shown.entry(plugin.to_string()).or_default();
        while times.front().is_some_and(|&t| now.duration_since(t) >= WINDOW) {
            times.pop_front();
        }
        if times.len() >= PER_MINUTE {
            return false;
        }
        times.push_back(now);
        true
    }

    /// Forgets a plugin (uninstalled).
    pub fn forget(&mut self, plugin: &str) {
        self.shown.remove(plugin);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notify_cap() {
        let mut gate = Gate::default();
        let t0 = Instant::now();
        for _ in 0..PER_MINUTE {
            assert!(gate.allow("dev.a.b", t0));
        }
        assert!(!gate.allow("dev.a.b", t0), "the seventh in a minute");
        assert!(gate.allow("dev.a.c", t0), "per plugin");
        assert!(!gate.allow("dev.a.b", t0 + WINDOW - Duration::from_secs(1)));
        assert!(gate.allow("dev.a.b", t0 + WINDOW), "a minute later");
    }

    #[test]
    fn plugin_text_is_plain() {
        assert_eq!(
            text("Build\u{202E}gnissap\u{200B} done\n\x1b[31mred").as_deref(),
            Some("Buildgnissap done [31mred")
        );
        assert_eq!(text(" \u{200B}\n "), None);
        let long = text(&"a".repeat(1000)).unwrap();
        assert_eq!(long.chars().count(), MAX_CHARS);
        assert!(long.ends_with('…'));
        let words = text(&"ab ".repeat(200)).unwrap();
        assert!(words.chars().count() <= MAX_CHARS && words.ends_with("ab…"), "{words}");
        assert_eq!(text("ok").as_deref(), Some("ok"));
    }
}
