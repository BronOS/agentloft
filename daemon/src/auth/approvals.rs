//! Approvals: the daemon's half of the desktop app's native confirmation. A page signed in by a window ticket may
//! pair a device or invite a guest only with an approval, which only the app's main process can get, from the local
//! socket, after the person allowed it in a system dialog the page cannot see or answer. An approval lives in memory
//! only, works once, for the one purpose it was minted for, and expires 30 seconds after it was minted.
//!
//! It is not a boundary against a script that has taken over the page: the window may open and type into terminals,
//! and a program in one can reach the local socket as the local shell and widen access without any dialog. It stops a
//! page that only calls the API, and a bug in the client; settling the window's reach is for the access ADR.

use std::collections::HashMap;
use std::sync::Mutex;

use super::{MintError, Secret};

/// How long an approval works, in milliseconds.
pub const LIFETIME_MS: i64 = 30 * 1000;

/// At most this many approvals wait to be spent; minting past it drops the oldest.
pub const MAX_WAITING: usize = 16;

/// The approvals waiting to be spent: hash → expiry (wall time, ms since the epoch) and what it allows. `W` is what
/// an approval is for; the purpose is compared whole, so one for a project allows that project only.
pub struct Approvals<W> {
    waiting: Mutex<HashMap<[u8; 32], (i64, W)>>,
}

impl<W> Default for Approvals<W> {
    fn default() -> Self {
        Approvals { waiting: Mutex::new(HashMap::new()) }
    }
}

impl<W: PartialEq> Approvals<W> {
    pub fn new() -> Approvals<W> {
        Approvals::default()
    }

    /// Mints an approval for `what`, valid until `now + LIFETIME_MS`, and answers it with that expiry.
    pub fn mint(&self, what: W, now: i64) -> Result<(Secret, i64), MintError> {
        let secret = Secret::mint()?;
        let expires = now.saturating_add(LIFETIME_MS);
        let mut waiting = self.waiting.lock().expect("approvals lock");
        waiting.retain(|_, (until, _)| *until >= now);
        while waiting.len() >= MAX_WAITING {
            let oldest = *waiting.iter().min_by_key(|(_, (until, _))| *until).map(|(h, _)| h).expect("not empty");
            waiting.remove(&oldest);
        }
        waiting.insert(secret.hash(), (expires, what));
        Ok((secret, expires))
    }

    /// Spends `presented` on `what`: `true` once, for an approval this daemon minted for exactly `what` that has
    /// not expired. Every other case (unknown, used, expired, for another purpose) is the same `false`, and the
    /// approval is gone either way: one presented for the wrong thing is not kept for a second try.
    pub fn spend(&self, what: W, presented: &str, now: i64) -> bool {
        let mut waiting = self.waiting.lock().expect("approvals lock");
        waiting.remove(&super::hash(presented)).is_some_and(|(until, allowed)| now <= until && allowed == what)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: i64 = 1_765_000_000_000;

    #[derive(Debug, Clone, PartialEq)]
    enum What {
        Pair,
        Invite(&'static str),
    }

    #[test]
    fn an_approval_works_once_for_its_purpose() {
        let a = Approvals::new();
        let (ok, expires) = a.mint(What::Invite("p1"), T0).unwrap();
        assert_eq!(expires, T0 + LIFETIME_MS);
        assert!(a.spend(What::Invite("p1"), ok.text(), T0 + 1));
        assert!(!a.spend(What::Invite("p1"), ok.text(), T0 + 2), "a second spend");
        assert!(!a.spend(What::Pair, "not-an-approval", T0 + 2), "an unknown one");
    }

    #[test]
    fn another_purpose_refuses_and_uses_it_up() {
        let a = Approvals::new();
        let (for_p1, _) = a.mint(What::Invite("p1"), T0).unwrap();
        assert!(!a.spend(What::Invite("p2"), for_p1.text(), T0 + 1), "an invite to another project");
        assert!(!a.spend(What::Invite("p1"), for_p1.text(), T0 + 2), "gone after the wrong try");
        let (pair, _) = a.mint(What::Pair, T0).unwrap();
        assert!(!a.spend(What::Invite("p1"), pair.text(), T0 + 1), "a pairing approval does not invite");
    }

    #[test]
    fn an_approval_expires_after_30_seconds() {
        let a = Approvals::new();
        let (at_limit, _) = a.mint(What::Pair, T0).unwrap();
        assert!(a.spend(What::Pair, at_limit.text(), T0 + LIFETIME_MS));
        let (late, _) = a.mint(What::Pair, T0).unwrap();
        assert!(!a.spend(What::Pair, late.text(), T0 + LIFETIME_MS + 1));
    }

    #[test]
    fn at_most_16_wait_and_the_oldest_goes() {
        let a = Approvals::new();
        let first = a.mint(What::Pair, T0).unwrap().0;
        let rest: Vec<_> = (1..=MAX_WAITING as i64).map(|i| a.mint(What::Pair, T0 + i).unwrap().0).collect();
        assert!(!a.spend(What::Pair, first.text(), T0 + 100));
        assert!(rest.iter().all(|s| a.spend(What::Pair, s.text(), T0 + 100)));
    }

    #[test]
    fn a_restart_forgets_every_approval() {
        let (secret, _) = Approvals::new().mint(What::Pair, T0).unwrap();
        assert!(!Approvals::new().spend(What::Pair, secret.text(), T0 + 1));
    }
}
