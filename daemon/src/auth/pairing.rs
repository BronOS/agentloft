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

/// The pairing secrets waiting to be redeemed: hash → expiry (wall time, ms since the epoch) and who minted it (for
/// the access log).
#[derive(Default)]
pub struct Pairings {
    waiting: Mutex<HashMap<[u8; 32], (i64, Identity)>>,
}

impl Pairings {
    pub fn new() -> Pairings {
        Pairings::default()
    }

    /// Mints a secret valid until `now + LIFETIME_MS`, and answers it with that expiry. The secret's text goes into
    /// the link and nowhere else.
    pub fn mint(&self, now: i64, by: &Identity) -> Result<(Secret, i64), MintError> {
        self.mint_for(now, by, LIFETIME_MS)
    }

    /// [`Pairings::mint`], valid for `lifetime` milliseconds.
    pub fn mint_for(&self, now: i64, by: &Identity, lifetime: i64) -> Result<(Secret, i64), MintError> {
        let secret = Secret::mint()?;
        let expires = now.saturating_add(lifetime);
        let mut waiting = self.waiting.lock().expect("pairings lock");
        waiting.retain(|_, (until, _)| *until >= now);
        while waiting.len() >= MAX_WAITING {
            let oldest = *waiting.iter().min_by_key(|(_, (until, _))| *until).map(|(h, _)| h).expect("not empty");
            waiting.remove(&oldest);
        }
        waiting.insert(secret.hash(), (expires, by.clone()));
        Ok((secret, expires))
    }

    /// Redeems `presented`: who minted it, once, for a secret this daemon minted that has not expired. Every other
    /// case (unknown, used, expired) is the same `None`, and the secret is gone either way.
    pub fn redeem(&self, presented: &str, now: i64) -> Option<Identity> {
        let mut waiting = self.waiting.lock().expect("pairings lock");
        waiting.remove(&super::hash(presented)).filter(|(until, _)| now <= *until).map(|(_, by)| by)
    }
}

/// The name a paired browser gets in the device list: its family from `User-Agent`, by plain substring checks (no
/// regex in the listener). Order matters: Chrome's and Edge's agents also say "Safari". No day: the daemon's day is
/// not the browser's; the list shows `pairedAt` in the browser's own time.
pub fn device_name(user_agent: Option<&str>) -> String {
    let ua = user_agent.unwrap_or("");
    let family = if ua.contains("Firefox/") {
        "Firefox"
    } else if ua.contains("Edg/") {
        "Edge"
    } else if ua.contains("Chrome/") || ua.contains("Chromium/") {
        "Chrome"
    } else if ua.contains("Safari/") {
        "Safari"
    } else {
        "Browser"
    };
    family.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: i64 = 1_765_000_000_000;

    #[test]
    fn a_pair_secret_works_once() {
        let p = Pairings::new();
        let (secret, expires) = p.mint(T0, &Identity::LocalShell).unwrap();
        assert_eq!(expires, T0 + LIFETIME_MS);
        assert_eq!(p.redeem(secret.text(), T0 + 1), Some(Identity::LocalShell));
        assert!(p.redeem(secret.text(), T0 + 2).is_none(), "a second redeem");
        assert!(p.redeem("not-a-secret", T0 + 2).is_none(), "an unknown secret");
    }

    #[test]
    fn expires_after_two_minutes() {
        let p = Pairings::new();
        let (at_limit, _) = p.mint(T0, &Identity::LocalShell).unwrap();
        assert!(p.redeem(at_limit.text(), T0 + LIFETIME_MS).is_some(), "still good at exactly two minutes");
        let (late, _) = p.mint(T0, &Identity::LocalShell).unwrap();
        assert!(p.redeem(late.text(), T0 + LIFETIME_MS + 1000).is_none(), "2 min + 1 s");
        assert!(p.redeem(late.text(), T0).is_none(), "an expired redeem used it up");
    }

    #[test]
    fn does_not_survive_a_restart() {
        let (secret, _) = Pairings::new().mint(T0, &Identity::LocalShell).unwrap();
        // A restarted daemon starts with an empty table: nothing was written anywhere.
        assert!(Pairings::new().redeem(secret.text(), T0 + 1).is_none());
    }

    #[test]
    fn waiting_links_are_bounded_and_the_oldest_goes_first() {
        let p = Pairings::new();
        let first = p.mint(T0, &Identity::LocalShell).unwrap().0;
        let rest: Vec<_> = (1..=MAX_WAITING as i64).map(|i| p.mint(T0 + i, &Identity::LocalShell).unwrap().0).collect();
        assert!(p.redeem(first.text(), T0 + 100).is_none(), "dropped for the newest");
        assert!(rest.iter().all(|s| p.redeem(s.text(), T0 + 100).is_some()));
    }

    #[test]
    fn device_names_come_from_the_browser_family() {
        let cases = [
            (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                "Chrome",
            ),
            (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
                "Safari",
            ),
            ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0", "Firefox"),
            ("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0", "Edge"),
            ("curl/8.7.1", "Browser"),
        ];
        for (ua, family) in cases {
            assert_eq!(device_name(Some(ua)), family, "{ua}");
        }
        assert_eq!(device_name(None), "Browser");
    }
}
