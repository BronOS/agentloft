//! The tokens of the byte routes (ADR 0058): each is random, for one file in one direction, made over a signed-in
//! socket and dead with that connection. In memory only, by their hash. One works once, within [`TTL`]; that of an
//! upload's file for each piece, [`TTL`] apart at most ([`Tokens::again`], [`Tokens::good_until`]).

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use agentloft_protocol::{ErrorCode, WireError};
use tokio::time::Instant;

use crate::auth::front_door::Place;
use crate::auth::{Secret, hash};
use crate::outbox::Outbox;
use crate::router::ConnectionId;

/// How long a token waits for its request.
pub const TTL: Duration = Duration::from_secs(60);
/// The most tokens of one connection waiting at once.
pub const PER_CONNECTION: usize = 64;

/// What a token was given for, and to whom.
#[derive(Clone)]
pub struct Held<T> {
    pub connection: ConnectionId,
    pub outbox: Outbox,
    pub of: T,
    until: Instant,
}

/// The tokens that are good for something yet.
pub struct Tokens<T> {
    held: Mutex<HashMap<[u8; 32], Held<T>>>,
    /// The most of one connection.
    most: usize,
}

impl<T> Default for Tokens<T> {
    fn default() -> Self {
        Tokens::at_most(PER_CONNECTION)
    }
}

fn place_of(outbox: &Outbox) -> Place {
    if outbox.is_elsewhere() { Place::Elsewhere } else { Place::Here }
}

impl<T> Tokens<T> {
    pub fn at_most(most: usize) -> Tokens<T> {
        Tokens { held: Mutex::default(), most }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<[u8; 32], Held<T>>> {
        self.held.lock().expect("tokens lock")
    }

    /// A new token for `of`, for the caller on `connection`.
    pub fn mint(&self, connection: ConnectionId, outbox: &Outbox, of: T, now: Instant) -> Result<String, WireError> {
        let mut held = self.lock();
        self.room_in(&mut held, connection, now)?;
        let secret = Secret::mint().map_err(|e| WireError::new(ErrorCode::Failed, e.to_string()))?;
        held.insert(secret.hash(), Held { connection, outbox: outbox.clone(), of, until: now + TTL });
        Ok(secret.text().to_string())
    }

    /// Whether `connection` may have one more now: asked before the work a token would be for.
    pub fn room(&self, connection: ConnectionId, now: Instant) -> Result<(), WireError> {
        self.room_in(&mut self.lock(), connection, now)
    }

    fn room_in(&self, held: &mut HashMap<[u8; 32], Held<T>>, at: ConnectionId, now: Instant) -> Result<(), WireError> {
        held.retain(|_, h| h.until > now && !h.outbox.is_closed());
        if held.values().filter(|h| h.connection == at).count() >= self.most {
            let mut e = WireError::new(ErrorCode::Limited, "too many files are being read or saved at once");
            e.retry_ms = Some(1000);
            return Err(e);
        }
        Ok(())
    }

    /// Spends a token: what it is for, once. `None` for an unknown, used or late one, for one whose connection ended,
    /// and for one brought through another door than its connection's, which stays unspent for its own window.
    pub fn take(&self, token: &str, place: Place, now: Instant) -> Option<Held<T>> {
        let key = hash(token);
        let mut held = self.lock();
        if place_of(&held.get(&key)?.outbox) != place {
            return None;
        }
        held.remove(&key).filter(|h| h.until > now && !h.outbox.is_closed())
    }

    /// What a token is for, as [`Tokens::take`], and it stays good for [`TTL`] more.
    pub fn again(&self, token: &str, place: Place, now: Instant) -> Option<Held<T>>
    where
        T: Clone,
    {
        let mut all = self.lock();
        let held = all.get_mut(&hash(token)).filter(|h| place_of(&h.outbox) == place)?;
        if held.until <= now || held.outbox.is_closed() {
            return None;
        }
        held.until = now + TTL;
        Some(held.clone())
    }

    /// `token`, if it is not dead, is good until then: longer while its request comes in, [`TTL`] again after it.
    pub fn good_until(&self, token: &str, until: Instant) {
        if let Some(held) = self.lock().get_mut(&hash(token)) {
            held.until = until;
        }
    }

    /// The tokens for `which` die.
    pub fn end(&self, which: impl Fn(&T) -> bool) {
        self.lock().retain(|_, h| !which(&h.of));
    }

    /// `connection` ended: its tokens die.
    pub fn forget(&self, connection: ConnectionId) {
        self.lock().retain(|_, h| h.connection != connection);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{fake_state, owner};
    use crate::terminal::fake::FakeScript;

    fn outbox() -> Outbox {
        let (s, _) = fake_state(&["p1"], FakeScript::default());
        Outbox::new(owner(), s, crate::outbox::Limits::default())
    }

    const ME: ConnectionId = ConnectionId(1);

    #[test]
    fn a_token_works_once_and_not_late() {
        let (tokens, out, now) = (Tokens::default(), outbox(), Instant::now());
        let one = tokens.mint(ME, &out, "a", now).unwrap();
        assert_eq!(one.len(), 43, "32 random bytes");
        assert!(tokens.take("made up", Place::Here, now).is_none());
        let last = now + TTL - Duration::from_millis(1);
        assert_eq!(tokens.take(&one, Place::Here, last).map(|h| h.of), Some("a"));
        assert!(tokens.take(&one, Place::Here, last).is_none(), "used");
        let late = tokens.mint(ME, &out, "b", now).unwrap();
        assert!(tokens.take(&late, Place::Here, now + TTL).is_none());
        assert!(tokens.take(&late, Place::Here, now).is_none(), "a late one is gone");
    }

    #[test]
    fn a_token_dies_with_its_connection() {
        let (tokens, now) = (Tokens::default(), Instant::now());
        let (mine, theirs) = (outbox(), outbox());
        let a = tokens.mint(ME, &mine, "a", now).unwrap();
        let b = tokens.mint(ConnectionId(2), &theirs, "b", now).unwrap();
        tokens.forget(ME);
        assert!(tokens.take(&a, Place::Here, now).is_none());
        // Closed (its device was removed), before anything else heard of it.
        theirs.close(4403.into(), "access removed");
        assert!(tokens.take(&b, Place::Here, now).is_none());
    }

    #[test]
    fn a_token_works_only_where_its_connection_is() {
        let (tokens, now) = (Tokens::default(), Instant::now());
        let here = tokens.mint(ME, &outbox(), "here", now).unwrap();
        let far = tokens.mint(ConnectionId(2), &outbox().from_elsewhere(), "far", now).unwrap();
        assert!(tokens.take(&here, Place::Elsewhere, now).is_none());
        assert!(tokens.take(&far, Place::Here, now).is_none());
        assert!(tokens.take(&here, Place::Here, now).is_some(), "not spent by the other");
        assert!(tokens.take(&far, Place::Elsewhere, now).is_some());
    }

    #[test]
    fn an_upload_s_token_lives_while_it_is_used() {
        let (tokens, out, now) = (Tokens::at_most(1), outbox(), Instant::now());
        let one = tokens.mint(ME, &out, 7, now).unwrap();
        let nearly = TTL - Duration::from_millis(1);
        assert!(tokens.again(&one, Place::Elsewhere, now).is_none());
        for n in 0..3 {
            assert_eq!(tokens.again(&one, Place::Here, now + nearly * n).map(|h| h.of), Some(7));
        }
        assert!(tokens.again(&one, Place::Here, now + nearly * 2 + TTL).is_none(), "late");
        let one = tokens.mint(ME, &out, 7, now + TTL * 9).unwrap();
        tokens.end(|of| *of == 7);
        assert!(tokens.again(&one, Place::Here, now + TTL * 9).is_none(), "ended");
    }

    #[test]
    fn a_connection_has_so_many_and_no_more() {
        let (tokens, out, now) = (Tokens::default(), outbox(), Instant::now());
        for _ in 0..PER_CONNECTION {
            tokens.mint(ME, &out, (), now).unwrap();
        }
        assert_eq!(tokens.mint(ME, &out, (), now).unwrap_err().code, ErrorCode::Limited);
        assert_eq!(tokens.room(ME, now).unwrap_err().code, ErrorCode::Limited);
        assert!(tokens.room(ConnectionId(2), now).is_ok() && tokens.room(ME, now + TTL).is_ok());
        assert!(tokens.mint(ConnectionId(2), &out, (), now).is_ok(), "another's are its own");
        assert!(tokens.mint(ME, &out, (), now + TTL).is_ok(), "late ones do not count");
    }
}
