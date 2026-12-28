//! One act of the person's (a click, a key) in a plugin's page, or on its button: good for one file, or one question about
//! the Trash, however many messages the page posts for it. It belongs to the calls that carried it to the backend
//! ([`Hosts::click_of`](super::ports::Hosts::click_of)), so nothing is saved up: what a handler has not used is gone
//! when it returns. The window counts the acts (`client/src/plugins/gesture.ts`).

use std::sync::{Arc, Mutex};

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
    /// The act before this one in the same window.
    before: Option<Arc<Click>>,
}

impl Inner {
    /// The second half of a double click: the act before opened this very file a moment ago. That is still the one file, and
    /// uses up nothing: where the browser told the window of fewer presses than there were, this act is the next click's.
    fn is_twice(&self, now: Time, what: &Use) -> bool {
        self.before.as_ref().is_some_and(|before| {
            let before = before.0.lock().expect("click lock");
            before.used.as_ref() == Some(what) && before.is_good(now, what)
        })
    }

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
        Click(Mutex::new(Inner { at, used: None, before: None }))
    }

    /// The act after `before` in the same window.
    pub fn after(before: Arc<Click>, at: Time) -> Click {
        // Only the one before counts, so no more are kept.
        before.0.lock().expect("click lock").before = None;
        Click(Mutex::new(Inner { at, used: None, before: Some(before) }))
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
        if good && !inner.is_twice(now, &what) {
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
    fn the_second_half_of_a_double_click_uses_up_nothing() {
        let next = |used: Use| {
            let first = Arc::new(Click::new(Time(0)));
            assert!(first.take(Time(1), used));
            Click::after(first, Time(100))
        };
        let second = next(file("b"));
        assert!(second.take(Time(101), file("b")) && second.take(Time(102), file("b")));
        assert!(second.take(Time(200), file("c")), "the next click's file");
        assert!(!second.take(Time(201), file("d")), "one file more, and no other");
        // Another file, a question, or the same file a while later: the click is for that.
        let other = next(file("b"));
        assert!(other.take(Time(101), file("c")) && !other.take(Time(102), file("d")));
        let asked = next(Use::Other);
        assert!(asked.take(Time(101), Use::Other) && !asked.take(Time(102), file("c")));
        let late = next(file("b"));
        late.again(Time(GESTURE_MS + 1));
        assert!(late.take(Time(GESTURE_MS + 1), file("b")) && !late.take(Time(GESTURE_MS + 2), file("c")));
        // Nothing is saved up over several acts.
        let third = Click::after(Arc::new(next(file("b"))), Time(150));
        assert!(third.take(Time(151), file("b")) && !third.take(Time(152), file("c")));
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
