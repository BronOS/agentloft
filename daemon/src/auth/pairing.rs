//! Pairing a browser on this machine (foundations §1: "a local browser pairs through `aloft open`, which prints a
//! one-time link"), or a client somewhere else (`aloft link`). A pairing secret lives in memory only, works once, and
//! expires minutes after it was minted; a restart forgets every one. Redeeming it mints the browser's own device credential (stored as a hash).

use std::collections::HashMap;
use std::sync::Mutex;

use super::{MintError, Secret};
use crate::access::Identity;

/// How long a pairing link works, in milliseconds.
pub const LIFETIME_MS: i64 = 2 * 60 * 1000;
/// The same for one carried to another client: a phone, another computer.
pub const CLIENT_LIFETIME_MS: i64 = 10 * 60 * 1000;

/// At most this many links wait to be redeemed; minting past it drops the oldest. Only the local shell or the trusted
/// device can mint, so this bounds memory rather than defending against a caller.
pub const MAX_WAITING: usize = 16;

/// A link made and not opened yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Waiting {
    /// Wall time, ms since the epoch.
    until: i64,
    /// Who made it, for the access log.
    pub by: Identity,
    /// It was made for another client, not for a browser on this computer.
    pub client: bool,
}

/// The pairing secrets waiting to be redeemed, by hash.
#[derive(Default)]
pub struct Pairings {
    waiting: Mutex<HashMap<[u8; 32], Waiting>>,
}

impl Pairings {
    pub fn new() -> Pairings {
        Pairings::default()
    }

    /// Mints a secret, for another `client` or a browser on this computer, and answers it with its expiry. The
    /// secret's text goes into the link and nowhere else.
    pub fn mint(&self, now: i64, by: &Identity, client: bool) -> Result<(Secret, i64), MintError> {
        let secret = Secret::mint()?;
        let until = now.saturating_add(if client { CLIENT_LIFETIME_MS } else { LIFETIME_MS });
        let mut waiting = self.waiting.lock().expect("pairings lock");
        waiting.retain(|_, w| w.until >= now);
        while waiting.len() >= MAX_WAITING {
            let oldest = *waiting.iter().min_by_key(|(_, w)| w.until).map(|(h, _)| h).expect("not empty");
            waiting.remove(&oldest);
        }
        waiting.insert(secret.hash(), Waiting { until, by: by.clone(), client });
        Ok((secret, until))
    }

    /// Redeems `presented`: how it was made, once, for a secret this daemon minted that has not expired. Every other
    /// case (unknown, used, expired) is the same `None`, and the secret is gone either way.
    pub fn redeem(&self, presented: &str, now: i64) -> Option<Waiting> {
        let mut waiting = self.waiting.lock().expect("pairings lock");
        waiting.remove(&super::hash(presented)).filter(|w| now <= w.until)
    }
}

/// The name a client gets in the list: the desktop app or the browser's family, and the system it runs on, from
/// `User-Agent`, by plain substring checks (no regex in the listener). Order matters: Chrome's and Edge's agents also
/// say "Safari", the app's also "Chrome", an iPhone's and an iPad's also "Mac OS X", Android's also "Linux".
pub fn device_name(user_agent: Option<&str>) -> String {
    let ua = user_agent.unwrap_or("");
    let first =
        |names: &[(&str, &'static str)]| names.iter().find(|(part, _)| ua.contains(part)).map(|(_, name)| *name);
    let family = first(&[
        ("Electron/", "Desktop app"),
        ("Firefox/", "Firefox"),
        ("FxiOS/", "Firefox"),
        ("Edg/", "Edge"),
        ("Chrome/", "Chrome"),
        ("Chromium/", "Chrome"),
        ("CriOS/", "Chrome"),
        ("Safari/", "Safari"),
    ])
    .unwrap_or("Browser");
    let system = first(&[
        ("iPhone", "iPhone"),
        ("iPad", "iPad"),
        ("Android", "Android"),
        ("Windows", "Windows"),
        ("Macintosh", "Mac"),
        ("Linux", "Linux"),
    ]);
    system.map_or(family.to_string(), |system| format!("{family} on {system}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: i64 = 1_765_000_000_000;

    #[test]
    fn a_pair_secret_works_once() {
        let p = Pairings::new();
        let (secret, expires) = p.mint(T0, &Identity::LocalShell, false).unwrap();
        assert_eq!(expires, T0 + LIFETIME_MS);
        let made = Waiting { until: expires, by: Identity::LocalShell, client: false };
        assert_eq!(p.redeem(secret.text(), T0 + 1), Some(made));
        assert!(p.redeem(secret.text(), T0 + 2).is_none(), "a second redeem");
        assert!(p.redeem("not-a-secret", T0 + 2).is_none(), "an unknown secret");
    }

    #[test]
    fn expires_after_two_minutes() {
        let p = Pairings::new();
        let (at_limit, _) = p.mint(T0, &Identity::LocalShell, false).unwrap();
        assert!(p.redeem(at_limit.text(), T0 + LIFETIME_MS).is_some(), "still good at exactly two minutes");
        let (late, _) = p.mint(T0, &Identity::LocalShell, false).unwrap();
        assert!(p.redeem(late.text(), T0 + LIFETIME_MS + 1000).is_none(), "2 min + 1 s");
        assert!(p.redeem(late.text(), T0).is_none(), "an expired redeem used it up");
        let (client, _) = p.mint(T0, &Identity::LocalShell, true).unwrap();
        assert!(p.redeem(client.text(), T0 + CLIENT_LIFETIME_MS).is_some_and(|w| w.client), "ten for another client");
    }

    #[test]
    fn does_not_survive_a_restart() {
        let (secret, _) = Pairings::new().mint(T0, &Identity::LocalShell, false).unwrap();
        // A restarted daemon starts with an empty table: nothing was written anywhere.
        assert!(Pairings::new().redeem(secret.text(), T0 + 1).is_none());
    }

    #[test]
    fn waiting_links_are_bounded_and_the_oldest_goes_first() {
        let p = Pairings::new();
        let first = p.mint(T0, &Identity::LocalShell, false).unwrap().0;
        let rest: Vec<_> =
            (1..=MAX_WAITING as i64).map(|i| p.mint(T0 + i, &Identity::LocalShell, false).unwrap().0).collect();
        assert!(p.redeem(first.text(), T0 + 100).is_none(), "dropped for the newest");
        assert!(rest.iter().all(|s| p.redeem(s.text(), T0 + 100).is_some()));
    }

    #[test]
    fn device_names_come_from_the_browser_family() {
        let cases = [
            (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                "Chrome on Mac",
            ),
            (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
                "Safari on Mac",
            ),
            (
                "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
                "Safari on iPhone",
            ),
            (
                "Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36",
                "Chrome on Android",
            ),
            (
                "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Electron/33.0 Safari/537.36",
                "Desktop app on Linux",
            ),
            ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0", "Firefox on Mac"),
            (
                "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0",
                "Edge on Windows",
            ),
            ("curl/8.7.1", "Browser"),
        ];
        for (ua, family) in cases {
            assert_eq!(device_name(Some(ua)), family, "{ua}");
        }
        assert_eq!(device_name(None), "Browser");
    }
}
