//! What core does in a client for a plugin (design §8 "Gestures", §7 `links`, §16): open a link, put text on the
//! clipboard, focus or reveal something. One limiter for all of them:
//! - only an owner's client connection receives one, never a guest's, a shell's or an agent's;
//! - a link is `http` or `https`, with a host and no `user:pass@`; clipboard text is at most 1 MiB;
//! - links and the clipboard together: 3 per 10 s per plugin, a refusal counting none;
//! - a gesture in that connection within 2 s makes it act at once (`click`); without one the client shows a
//!   one-click notice instead, so a plugin never acts in a person's browser on its own. A gesture whose act the plugin
//!   handed on to another (ADR 0063) counts no more;
//! - one act brings one view of the plugin's to the front at once: another one asks first, however soon ([`Click::shows`]);
//! - a file opened or shown takes the [`Click`] of the very act the call answers, and uses it up: one file for one click.
//!   Without one it counts as a link does, and the notice asks. Finder and the file manager are only in the desktop
//!   app's windows on this computer;
//! - a click that another plugin handed on (ADR 0063) does one of two things, once: the plugin's sign-in page, or its own
//!   view to the front. It acts at once or is refused, never a notice, and leaves the plugin no gesture for anything else.
//!   One that opened a link at once is not handed on. When nothing came of it the window hears that
//!   ([`Effect::Nothing`]), since it is used up all the same.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use agentloft_protocol::reason;
use agentloft_protocol::{
    ClientEffect, ClientEffectData, Effect, ErrorCode, PlacementId, PluginId, RevealTarget, WireError,
};

use super::click::{self, Click, Use};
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

struct Gesture {
    at: Time,
    /// The act it is of; one of its own where that is not known.
    act: Arc<Click>,
}

impl Gesture {
    /// At most [`GESTURE_MS`] old, and not handed on to another plugin.
    fn is_good(&self, now: Time) -> bool {
        (0..=GESTURE_MS).contains(&(now.0 - self.at.0)) && !self.act.is_handed_on()
    }
}

#[derive(Default)]
struct Inner {
    /// The last gesture in each connection, by the plugin whose page or button it was in.
    gestures: HashMap<(ConnectionId, PluginId), Gesture>,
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

/// A link that a page's person may click besides [`plain_link`]: a mail one, to one plain address. Answers that address
/// alone, as the desktop app does: what else such a link says (`?attach=`, `bcc=`) is the mail program's business and no
/// page's. No `%`, which could be a line break or a comma, and so another recipient. `None`: it is no mail link.
fn mail_link(url: &str) -> Option<Result<String, WireError>> {
    let rest = url.get(..7).filter(|s| s.eq_ignore_ascii_case("mailto:")).map(|_| &url[7..])?;
    let address = rest.split(['?', '#']).next().unwrap_or_default();
    let plain = |s: &str, more: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || more.contains(c));
    let good = address.split_once('@').is_some_and(|(who, host)| {
        who.len() <= 64
            && plain(who, ".!#$&'*+/=^_`{|}~-")
            && host.len() <= 253
            && host.split('.').all(|part| plain(part, "-"))
    });
    let bad = || WireError::new(ErrorCode::BadParams, "a mail link has one plain address");
    Some(if good { Ok(format!("mailto:{address}")) } else { Err(bad()) })
}

/// The effect as the client gets it (a link as parsed), or why not. `page`: a page asked for it, not a backend.
fn check(effect: Effect, page: bool) -> Result<Effect, WireError> {
    match effect {
        Effect::Open { url } => {
            let mail = if page { mail_link(&url) } else { None };
            Ok(Effect::Open { url: mail.unwrap_or_else(|| plain_link(&url))? })
        }
        Effect::Copy { text } if text.len() > MAX_COPY => {
            Err(refused("clipboard text is at most 1 MiB", reason::TOO_BIG))
        }
        other @ (Effect::Copy { .. }
        | Effect::Focus { .. }
        | Effect::Reveal { .. }
        | Effect::OpenFile { .. }
        | Effect::OpenFileWith { .. }
        | Effect::RevealFile { .. }
        | Effect::DownloadFile { .. }
        | Effect::ShowFileTypes {}
        | Effect::Nothing {}) => Ok(other),
    }
}

/// What it takes a click of its own for; `None`: any recent gesture does.
fn once(effect: &Effect) -> Option<Use> {
    match effect {
        Effect::OpenFile { project, path, .. } => Some(Use::File(project.clone(), path.clone())),
        Effect::OpenFileWith { .. }
        | Effect::RevealFile { .. }
        | Effect::DownloadFile { .. }
        | Effect::ShowFileTypes {} => Some(Use::Other),
        Effect::Open { .. }
        | Effect::Copy { .. }
        | Effect::Focus { .. }
        | Effect::Reveal { .. }
        | Effect::Nothing {} => None,
    }
}

/// What an effect goes by, beside the plugin's recent gestures.
#[derive(Clone, Copy)]
enum Act<'a> {
    /// Nothing.
    None,
    /// The act of the very call it answers, for what takes a click of its own.
    Own(&'a Click),
    /// A click another plugin handed on: that, or nothing.
    Handed(&'a Click),
}

/// The two things a click handed on allows. A link here is a sign-in's page: `links.open` never comes this way.
fn for_a_handed_click(effect: &Effect) -> bool {
    matches!(effect, Effect::Open { .. } | Effect::Reveal { target: RevealTarget::Placement(_) })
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

impl Limiter {
    /// Whether it acts at once in the window; else that asks the person first.
    fn send_for(
        &self,
        connection: ConnectionId,
        effect: Effect,
        by: &PluginId,
        placement: Option<PlacementId>,
        act: Act,
    ) -> Result<bool, WireError> {
        let effect = check(effect, placement.is_some())?;
        let handed = matches!(act, Act::Handed(_));
        if handed && !for_a_handed_click(&effect) {
            return Err(click::no_click());
        }
        let now = self.clock.now();
        let key = (connection, by.clone());
        // The act that this is the first link of, and the one that this is the first view for.
        let mut link: Option<Arc<Click>> = None;
        let mut view: Option<Arc<Click>> = None;
        let unlink = |link: &Option<Arc<Click>>| link.iter().for_each(|act| act.opened_no_link());
        let (click, capped) = {
            let mut inner = self.inner.lock().expect("effects lock");
            let what = once(&effect);
            let asks = what.is_some();
            let click = match (act, what) {
                // Taken below, once nothing else refuses.
                (Act::Handed(act), _) if act.is_good(now, &Use::Handed) => true,
                (Act::Handed(_), _) => return Err(click::no_click()),
                (Act::Own(act), Some(what)) => act.take(now, what),
                (Act::None, Some(_)) => false,
                (_, None) => match inner.gestures.get(&key) {
                    Some(g) if g.is_good(now) => match &effect {
                        Effect::Open { .. } => {
                            let first = g.act.opens_a_link();
                            link = (first == Some(true)).then(|| g.act.clone());
                            first.is_some()
                        }
                        Effect::Reveal { target: RevealTarget::Placement(id) } => {
                            let first = g.act.shows(*id);
                            view = (first == Some(true)).then(|| g.act.clone());
                            first.is_some()
                        }
                        _ => true,
                    },
                    _ => false,
                },
            };
            let capped = matches!(effect, Effect::Open { .. } | Effect::Copy { .. }) || (asks && !click);
            if capped && let Err(wait) = self.take(&mut inner, by, now) {
                let mut e =
                    WireError::new(ErrorCode::Limited, "3 links, clipboard writes or files without a click in 10 s");
                e.retry_ms = Some(wait);
                unlink(&link);
                return Err(e);
            }
            // Only here, under this lock, is one used: it is as good as a moment ago.
            if let Act::Handed(act) = act {
                act.take(now, Use::Handed);
            }
            (click, capped)
        };
        let here = matches!(effect, Effect::RevealFile { .. });
        let used = match act {
            Act::Handed(act) => Some(act),
            Act::Own(act) => (click && once(&effect).is_some()).then_some(act),
            Act::None => None,
        };
        let data = ClientEffectData { placement, plugin: by.clone(), effect, click, handed };
        // Delivered outside the lock: the outbox takes its own.
        let mut sent = false;
        self.fanout.to(connection, &mut |who, outbox| {
            if matches!(who, Identity::Owner { .. }) && (!here || outbox.is_by_ticket()) {
                sent = outbox.send_event::<ClientEffect>(&data);
            }
        });
        if sent {
            return Ok(click);
        }
        if capped {
            self.give_back(by, now);
        }
        if let Some(act) = used {
            act.give_back();
        }
        unlink(&link);
        if let Some(act) = view {
            act.showed_none();
        }
        let why = if here {
            "only the desktop app on this computer can show it"
        } else {
            "no owner's client connection to do it in"
        };
        Err(refused(why, reason::NO_CLIENT))
    }
}

impl Effects for Limiter {
    fn send(&self, connection: ConnectionId, effect: Effect, by: &PluginId) -> Result<bool, WireError> {
        self.send_for(connection, effect, by, None, Act::None)
    }

    fn send_in(
        &self,
        connection: ConnectionId,
        effect: Effect,
        by: &PluginId,
        placement: Option<PlacementId>,
    ) -> Result<(), WireError> {
        self.send_for(connection, effect, by, placement, Act::None).map(|_| ())
    }

    fn send_once(
        &self,
        connection: ConnectionId,
        effect: Effect,
        by: &PluginId,
        act: Option<&Click>,
    ) -> Result<(), WireError> {
        self.send_for(connection, effect, by, None, act.map_or(Act::None, Act::Own)).map(|_| ())
    }

    fn send_handed(
        &self,
        connection: ConnectionId,
        effect: Effect,
        by: &PluginId,
        act: &Click,
    ) -> Result<(), WireError> {
        self.send_for(connection, effect, by, None, Act::Handed(act)).map(|_| ())
    }

    fn nothing_came(&self, connection: ConnectionId, by: &PluginId) {
        let effect = Effect::Nothing {};
        let data = ClientEffectData { placement: None, plugin: by.clone(), effect, click: true, handed: true };
        self.fanout.to(connection, &mut |who, outbox| {
            if matches!(who, Identity::Owner { .. }) {
                outbox.send_event::<ClientEffect>(&data);
            }
        });
    }

    fn gesture(&self, connection: ConnectionId, plugin: &PluginId, act: Option<&Arc<Click>>) {
        let now = self.clock.now();
        let mut inner = self.inner.lock().expect("effects lock");
        inner.gestures.retain(|_, g| now.0 - g.at.0 <= GESTURE_MS);
        let act = act.cloned().unwrap_or_else(|| Arc::new(Click::new(now)));
        inner.gestures.insert((connection, plugin.clone()), Gesture { at: now, act });
    }
}

#[cfg(test)]
#[path = "effects_tests.rs"]
mod tests;
