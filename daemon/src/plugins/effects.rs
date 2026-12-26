//! What core does in a client for a plugin (design §8 "Gestures", §7 `links`, §16): open a link, put text on the
//! clipboard, focus or reveal something. One limiter for all of them:
//! - only an owner's client connection receives one, never a guest's, a shell's or an agent's;
//! - a link is `http` or `https`, with a host and no `user:pass@`; clipboard text is at most 1 MiB;
//! - links and the clipboard together: 3 per 10 s per plugin, a refusal counting none;
//! - a gesture in that connection within 2 s makes it act at once (`click`); without one the client shows a
//!   one-click notice instead, so a plugin never acts in a person's browser on its own;
//! - a file opened or shown uses its gesture up: one file for one click. Without one it counts as a link does, and the
//!   notice asks. Finder and the file manager are only in the desktop app's windows on this computer.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use agentloft_protocol::reason;
use agentloft_protocol::{ClientEffect, ClientEffectData, Effect, ErrorCode, PlacementId, PluginId, WireError};

use super::hub::Deps;
use super::ports::Effects;
use crate::access::Identity;
use crate::ports::{Clock, Fanout, Time};
use crate::router::ConnectionId;

/// How long a gesture lets an effect act at once.
pub const GESTURE_MS: i64 = 2_000;
/// Links and clipboard writes a plugin may send in [`WINDOW_MS`].
pub const PER_WINDOW: usize = 3;
pub const WINDOW_MS: i64 = 10_000;
/// The most text one clipboard write carries (S81).
pub const MAX_COPY: usize = 1 << 20;
/// The longest link.
pub const MAX_URL: usize = 8 * 1024;

pub fn build(deps: &Deps) -> Arc<dyn Effects> {
    Arc::new(Limiter::new(deps.fanout.clone(), deps.clock.clone()))
}

pub struct Limiter {
    fanout: Arc<dyn Fanout>,
    clock: Arc<dyn Clock>,
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    /// The last gesture in each connection, by the plugin whose page or button it was in.
    gestures: HashMap<(ConnectionId, PluginId), Time>,
    /// The same gestures, each until a file has used it up.
    clicks: HashMap<(ConnectionId, PluginId), VecDeque<Time>>,
    /// When each plugin's recent links and clipboard writes went out.
    sent: HashMap<PluginId, VecDeque<Time>>,
}

fn refused(message: &str, why: &str) -> WireError {
    WireError::new(ErrorCode::Refused, message).because(why)
}

/// A link a person's browser may be sent to: `http` or `https`, a host, no user or password, no spaces or controls.
/// Answers the address as parsed, which is what the client is sent: it opens exactly what was checked.
pub fn plain_link(url: &str) -> Result<String, WireError> {
    let bad = || WireError::new(ErrorCode::BadParams, "an http(s) address with a host and no user:pass@");
    if url.len() > MAX_URL || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(bad());
    }
    let parsed = reqwest::Url::parse(url).map_err(|_| bad())?;
    let plain = matches!(parsed.scheme(), "http" | "https")
        && parsed.host_str().is_some_and(|h| !h.is_empty())
        && parsed.username().is_empty()
        && parsed.password().is_none();
    if plain { Ok(parsed.to_string()) } else { Err(bad()) }
}

/// The effect as the client gets it (a link as parsed), or why not.
fn check(effect: Effect) -> Result<Effect, WireError> {
    match effect {
        Effect::Open { url } => Ok(Effect::Open { url: plain_link(&url)? }),
        Effect::Copy { text } if text.len() > MAX_COPY => {
            Err(refused("clipboard text is at most 1 MiB", reason::TOO_BIG))
        }
        other @ (Effect::Copy { .. }
        | Effect::Focus { .. }
        | Effect::Reveal { .. }
        | Effect::OpenFile { .. }
        | Effect::OpenFileWith { .. }
        | Effect::RevealFile { .. }
        | Effect::ShowFileTypes {}) => Ok(other),
    }
}

/// Whether it takes a gesture of its own.
fn once(effect: &Effect) -> bool {
    matches!(
        effect,
        Effect::OpenFile { .. } | Effect::OpenFileWith { .. } | Effect::RevealFile { .. } | Effect::ShowFileTypes {}
    )
}

impl Inner {
    fn take_click(&mut self, key: &(ConnectionId, PluginId), now: Time) -> bool {
        let Some(clicks) = self.clicks.get_mut(key) else { return false };
        clicks.retain(|t| (0..=GESTURE_MS).contains(&(now.0 - t.0)));
        clicks.pop_front().is_some()
    }
}

impl Limiter {
    pub fn new(fanout: Arc<dyn Fanout>, clock: Arc<dyn Clock>) -> Limiter {
        Limiter { fanout, clock, inner: Mutex::default() }
    }

    /// Takes one of the plugin's links-and-clipboard turns, or answers how long until one is free.
    fn take(&self, inner: &mut Inner, by: &PluginId, now: Time) -> Result<(), u32> {
        let sent = inner.sent.entry(by.clone()).or_default();
        while sent.front().is_some_and(|t| now.0 - t.0 >= WINDOW_MS) {
            sent.pop_front();
        }
        if sent.len() >= PER_WINDOW {
            let oldest = sent.front().map_or(now.0, |t| t.0);
            return Err(u32::try_from((oldest + WINDOW_MS - now.0).max(1)).unwrap_or(u32::MAX));
        }
        sent.push_back(now);
        Ok(())
    }

    fn give_back(&self, by: &PluginId, at: Time) {
        let mut inner = self.inner.lock().expect("effects lock");
        if let Some(sent) = inner.sent.get_mut(by)
            && let Some(i) = sent.iter().rposition(|t| *t == at)
        {
            sent.remove(i);
        }
    }
}

impl Effects for Limiter {
    fn send(&self, connection: ConnectionId, effect: Effect, by: &PluginId) -> Result<(), WireError> {
        self.send_in(connection, effect, by, None)
    }

    fn send_in(
        &self,
        connection: ConnectionId,
        effect: Effect,
        by: &PluginId,
        placement: Option<PlacementId>,
    ) -> Result<(), WireError> {
        let effect = check(effect)?;
        let now = self.clock.now();
        let key = (connection, by.clone());
        let (click, capped) = {
            let mut inner = self.inner.lock().expect("effects lock");
            let recent = |t: &Time| (0..=GESTURE_MS).contains(&(now.0 - t.0));
            let click = match once(&effect) {
                true => inner.take_click(&key, now),
                false => inner.gestures.get(&key).is_some_and(recent),
            };
            let capped = matches!(effect, Effect::Open { .. } | Effect::Copy { .. }) || (once(&effect) && !click);
            if capped && let Err(wait) = self.take(&mut inner, by, now) {
                let mut e =
                    WireError::new(ErrorCode::Limited, "3 links, clipboard writes or files without a click in 10 s");
                e.retry_ms = Some(wait);
                return Err(e);
            }
            (click, capped)
        };
        let here = matches!(effect, Effect::RevealFile { .. });
        let data = ClientEffectData { placement, plugin: by.clone(), effect, click };
        // Delivered outside the lock: the outbox takes its own.
        let mut sent = false;
        self.fanout.to(connection, &mut |who, outbox| {
            if matches!(who, Identity::Owner { .. }) && (!here || outbox.is_by_ticket()) {
                sent = outbox.send_event::<ClientEffect>(&data);
            }
        });
        if sent {
            return Ok(());
        }
        if capped {
            self.give_back(by, now);
        }
        let why = if here {
            "only the desktop app on this computer can show it"
        } else {
            "no owner's client connection to do it in"
        };
        Err(refused(why, reason::NO_CLIENT))
    }

    fn gesture(&self, connection: ConnectionId, plugin: &PluginId) {
        let now = self.clock.now();
        let mut inner = self.inner.lock().expect("effects lock");
        inner.gestures.retain(|_, t| now.0 - t.0 <= GESTURE_MS);
        inner.gestures.insert((connection, plugin.clone()), now);
        inner.clicks.retain(|_, all| all.back().is_some_and(|t| now.0 - t.0 <= GESTURE_MS));
        inner.clicks.entry((connection, plugin.clone())).or_default().push_back(now);
    }

    fn take_click(&self, connection: ConnectionId, plugin: &PluginId) -> bool {
        let now = self.clock.now();
        self.inner.lock().expect("effects lock").take_click(&(connection, plugin.clone()), now)
    }
}

#[cfg(test)]
#[path = "effects_tests.rs"]
mod tests;
