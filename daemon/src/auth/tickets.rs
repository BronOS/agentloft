//! Window tickets (the desktop app's sign-in): main asks the daemon for a one-time ticket and hands it to one window's
//! page, which presents it in its `hello`. A ticket lives in memory only, works once, over TCP only, and expires 30
//! seconds after it was minted; a restart forgets every one. The page never holds a lasting credential.

use std::collections::HashMap;
use std::sync::Mutex;

use super::{MintError, Secret};

/// How long a ticket works, in milliseconds.
pub const LIFETIME_MS: i64 = 30 * 1000;

/// At most this many tickets wait to be used; minting past it drops the oldest. Only the local shell can mint, so this
/// bounds memory rather than defending against a caller.
pub const MAX_WAITING: usize = 16;

/// The tickets waiting to be used: hash → expiry (wall time, ms since the epoch).
#[derive(Default)]
pub struct Tickets {
    waiting: Mutex<HashMap<[u8; 32], i64>>,
}

impl Tickets {
    pub fn new() -> Tickets {
        Tickets::default()
    }

    /// Mints a ticket valid until `now + LIFETIME_MS`, and answers it with that expiry. Its text goes to the window
    /// that asked and nowhere else.
    pub fn mint(&self, now: i64) -> Result<(Secret, i64), MintError> {
        let secret = Secret::mint()?;
        let expires = now.saturating_add(LIFETIME_MS);
        let mut waiting = self.waiting.lock().expect("tickets lock");
        waiting.retain(|_, until| *until >= now);
        while waiting.len() >= MAX_WAITING {
            let oldest = *waiting.iter().min_by_key(|(_, until)| **until).map(|(h, _)| h).expect("not empty");
            waiting.remove(&oldest);
        }
        waiting.insert(secret.hash(), expires);
        Ok((secret, expires))
    }

    /// Uses `presented` up: `true` once, for a ticket this daemon minted that has not expired. Every other case
    /// (unknown, used, expired) is the same `false`, and the ticket is gone either way.
    pub fn redeem(&self, presented: &str, now: i64) -> bool {
        let mut waiting = self.waiting.lock().expect("tickets lock");
        waiting.remove(&super::hash(presented)).is_some_and(|until| now <= until)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: i64 = 1_765_000_000_000;

    #[test]
    fn a_ticket_works_once_and_briefly() {
        let t = Tickets::new();
        let (ticket, expires) = t.mint(T0).unwrap();
        assert_eq!(expires, T0 + LIFETIME_MS);
        assert!(t.redeem(ticket.text(), T0 + 1));
        assert!(!t.redeem(ticket.text(), T0 + 2), "a second use");
        assert!(!t.redeem("not-a-ticket", T0 + 2), "an unknown ticket");

        let (at_limit, _) = t.mint(T0).unwrap();
        assert!(t.redeem(at_limit.text(), T0 + LIFETIME_MS), "still good at exactly 30 s");
        let (late, _) = t.mint(T0).unwrap();
        assert!(!t.redeem(late.text(), T0 + LIFETIME_MS + 1), "30 s and 1 ms");
        assert!(!t.redeem(late.text(), T0), "a late use used it up");
    }

    #[test]
    fn a_restart_forgets_every_ticket() {
        let (ticket, _) = Tickets::new().mint(T0).unwrap();
        assert!(!Tickets::new().redeem(ticket.text(), T0 + 1));
    }

    #[test]
    fn at_most_16_wait_and_the_oldest_goes() {
        let t = Tickets::new();
        let first = t.mint(T0).unwrap().0;
        let rest: Vec<_> = (1..=MAX_WAITING as i64).map(|i| t.mint(T0 + i).unwrap().0).collect();
        assert!(!t.redeem(first.text(), T0 + 100), "dropped for the newest");
        assert!(rest.iter().all(|s| t.redeem(s.text(), T0 + 100)));
    }

    #[test]
    fn expired_tickets_make_room() {
        let t = Tickets::new();
        for i in 0..MAX_WAITING as i64 {
            t.mint(T0 + i).unwrap();
        }
        // All of those have expired: a new one drops them, not a live one.
        let later = T0 + LIFETIME_MS + 100;
        let live: Vec<_> = (0..MAX_WAITING as i64).map(|i| t.mint(later + i).unwrap().0).collect();
        assert!(live.iter().all(|s| t.redeem(s.text(), later + 100)));
    }
}
