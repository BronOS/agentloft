//! One act of the person's (a click, a key) in a plugin's page, or on its button: good for one file, or one question about
//! the Trash, however many messages the page posts for it. It belongs to the calls that carried it to the backend
//! ([`Hosts::click_of`](super::ports::Hosts::click_of)), so nothing is saved up: what a handler has not used is gone
//! when it returns. The window counts the acts (`client/src/plugins/gesture.ts`).

use std::sync::Mutex;

use agentloft_protocol::ProjectId;

use super::effects::GESTURE_MS;
use crate::ports::Time;

/// What a click was used for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Use {
    /// Opening this file. Again for the same one (a double click's second message) is still the one file.
    File(ProjectId, String),
    Other,
}

#[derive(Debug)]
pub struct Click(Mutex<Inner>);

#[derive(Debug)]
struct Inner {
    at: Time,
    used: Option<Use>,
}

impl Inner {
    fn is_good(&self, now: Time, what: &Use) -> bool {
        let free = match &self.used {
            None => true,
            Some(used) => used == what && matches!(what, Use::File(..)),
        };
        free && (now.0 - self.at.0).abs() <= GESTURE_MS
    }
}

impl Click {
    pub fn new(at: Time) -> Click {
        Click(Mutex::new(Inner { at, used: None }))
    }

    /// The person is still at it: another message of the same act, or of one the window cannot tell from it.
    pub fn again(&self, at: Time) {
        self.0.lock().expect("click lock").at = at;
    }

    /// Whether it may still be used for this.
    pub fn is_good(&self, now: Time, what: &Use) -> bool {
        self.0.lock().expect("click lock").is_good(now, what)
    }

    /// Uses it up. False: it is over [`GESTURE_MS`] old, or was used for something else.
    pub fn take(&self, now: Time, what: Use) -> bool {
        let mut inner = self.0.lock().expect("click lock");
        let good = inner.is_good(now, &what);
        if good {
            inner.used = Some(what);
        }
        good
    }

    /// Nothing came of what it was taken for.
    pub fn give_back(&self) {
        self.0.lock().expect("click lock").used = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(path: &str) -> Use {
        Use::File(ProjectId("p".into()), path.into())
    }

    #[test]
    fn it_is_good_for_one_thing() {
        let click = Click::new(Time(0));
        assert!(click.take(Time(5), file("a")));
        assert!(click.take(Time(9), file("a")), "a double click opens its one file twice");
        assert!(!click.take(Time(9), file("b")) && !click.take(Time(9), Use::Other));
        let asked = Click::new(Time(0));
        assert!(asked.take(Time(0), Use::Other));
        assert!(!asked.take(Time(0), Use::Other) && !asked.take(Time(0), file("a")));
        asked.give_back();
        assert!(asked.is_good(Time(0), &file("a")));
    }

    #[test]
    fn it_ends_two_seconds_after_the_person_was_last_seen_at_it() {
        let click = Click::new(Time(0));
        assert!(click.is_good(Time(GESTURE_MS), &Use::Other) && !click.is_good(Time(GESTURE_MS + 1), &Use::Other));
        click.again(Time(4_000));
        assert!(click.take(Time(5_000), Use::Other));
        click.again(Time(6_000));
        assert!(!click.take(Time(6_000), Use::Other), "used is used");
    }
}
