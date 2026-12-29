//! One act of the person's (a click, a key) in a plugin's page, or on its button: good for one file, or one question about
//! the Trash, however many messages the page posts for it. It belongs to the calls that carried it to the backend
//! ([`Hosts::click_of`](super::ports::Hosts::click_of)), so nothing is saved up: what a handler has not used is gone
//! when it returns. The window counts the acts (`client/src/plugins/gesture.ts`).
//!
//! A plugin may hand its click on to another with a service call (ADR 0063): that uses it up here, and the call carries a
//! click of its own kind, as old as the press, good for one act there of the two that [`Use::Handed`] names. It cannot be
//! handed on again, and it is good for nothing that a click in the plugin's own page is. A press that opened a link is not
//! handed on, and where nothing comes of one that was, the window is told ([`Click::on_nothing`]).
//!
//! It brings one view of the plugin's to the front ([`Click::shows`]), beside the file or the link it may be good for.

use std::sync::{Arc, Mutex, MutexGuard};

use agentloft_protocol::{ErrorCode, PlacementId, ProjectId, WireError, reason};

use super::effects::GESTURE_MS;
use crate::ports::Time;

/// What a click was used for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Use {
    /// Opening this file. Again for the same one (a double click's second message) is still the one file.
    File(ProjectId, String),
    Other,
    /// Handing it on to another plugin.
    HandOn,
    /// What a click handed on is good for, and nothing else: the plugin's own sign-in, or its own view to the front.
    Handed,
}

#[derive(Debug)]
pub struct Click {
    inner: Mutex<Inner>,
    /// Another plugin handed it on.
    handed: bool,
}

#[derive(Debug)]
struct Inner {
    at: Time,
    used: Option<Use>,
    /// A link of the plugin's opened at once for it.
    linked: bool,
    /// The plugin's view that came to the front for it.
    shown: Option<PlacementId>,
    /// The act before this one in the same window.
    before: Option<Arc<Click>>,
    /// For a click handed on: the one it was made from, until the call that carries it is at the provider.
    origin: Option<Arc<Click>>,
    /// For a click handed on: what to do when it is gone and nothing came of it.
    nothing: Option<Nothing>,
}

struct Nothing(Box<dyn FnOnce() + Send>);

impl std::fmt::Debug for Nothing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Nothing")
    }
}

/// The refusal of what needs a click that is handed on, where there is no good one.
pub fn no_click() -> WireError {
    WireError::new(ErrorCode::Refused, "only right after the person's own click, and once for each click")
        .because(reason::NO_CLICK)
}

impl Inner {
    fn new(at: Time) -> Inner {
        Inner { at, used: None, linked: false, shown: None, before: None, origin: None, nothing: None }
    }

    /// The second half of a double click: the act before opened this very file a moment ago. That is still the one file, and
    /// uses up nothing: where the browser told the window of fewer presses than there were, this act is the next click's.
    fn is_twice(&self, now: Time, what: &Use) -> bool {
        self.before.as_ref().is_some_and(|before| {
            let before = before.lock();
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
        Click::of(Inner::new(at), false)
    }

    /// The act after `before` in the same window.
    pub fn after(before: Arc<Click>, at: Time) -> Click {
        // Only the one before counts, so no more are kept.
        before.lock().before = None;
        Click::of(Inner { before: Some(before), ..Inner::new(at) }, false)
    }

    fn of(inner: Inner, handed: bool) -> Click {
        Click { inner: Mutex::new(inner), handed }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().expect("click lock")
    }

    /// Uses it up, and answers the click that the call to another plugin carries, as old as this one was last seen. None:
    /// it is no good any more, opened a link, or was itself handed on. Dropped before it [`arrived`](Click::arrived), that
    /// click gives this one back.
    pub fn hand_on(self: &Arc<Click>, now: Time) -> Option<Arc<Click>> {
        let at = {
            let mut inner = self.lock();
            if self.handed || inner.linked || !inner.is_good(now, &Use::HandOn) {
                return None;
            }
            inner.used = Some(Use::HandOn);
            inner.at
        };
        let there = Inner { origin: Some(self.clone()), ..Inner::new(at) };
        Some(Arc::new(Click::of(there, true)))
    }

    /// For a click handed on: `tell` runs once the last call that could use it is over, when it had arrived and nothing came
    /// of it (the provider refused, or did something else).
    pub fn on_nothing(&self, tell: impl FnOnce() + Send + 'static) {
        self.lock().nothing = Some(Nothing(Box::new(tell)));
    }

    /// A link is about to open at once for it: from here on it goes to no other plugin. `None`: it went to one already, so
    /// the link has to ask. `Some(true)`: the first link.
    pub fn opens_a_link(&self) -> Option<bool> {
        let mut inner = self.lock();
        (inner.used != Some(Use::HandOn)).then(|| !std::mem::replace(&mut inner.linked, true))
    }

    /// The first link did not go out.
    pub fn opened_no_link(&self) {
        self.lock().linked = false;
    }

    /// A view of the plugin's is about to come to the front for it. `None`: another one did already, so this one has to ask.
    /// `Some(true)`: the first; again for the same one is still the one view.
    pub fn shows(&self, view: PlacementId) -> Option<bool> {
        let mut inner = self.lock();
        let first = inner.shown.is_none();
        (*inner.shown.get_or_insert(view) == view).then_some(first)
    }

    /// The first view did not come to the front.
    pub fn showed_none(&self) {
        self.lock().shown = None;
    }

    /// Whether the person's act went to another plugin: then nothing more comes of it here, a link neither.
    pub fn is_handed_on(&self) -> bool {
        self.lock().used == Some(Use::HandOn)
    }

    /// The call that carries it is at its backend: what it was made from stays used, whatever comes of it there.
    pub fn arrived(&self) {
        self.lock().origin = None;
    }

    /// The person is still at it: another message of the same act, or of one the window cannot tell from it. That may be a
    /// click on another item, after the first one's view came and was hidden: it may bring a view of its own.
    pub fn again(&self, at: Time) {
        let mut inner = self.lock();
        inner.at = at;
        inner.shown = None;
    }

    /// What it is at all for: a click handed on, only what one allows; any other, never that.
    fn is_for(&self, what: &Use) -> bool {
        self.handed == matches!(what, Use::Handed)
    }

    /// Whether it may still be used for this.
    pub fn is_good(&self, now: Time, what: &Use) -> bool {
        self.is_for(what) && self.lock().is_good(now, what)
    }

    /// Uses it up. False: it is over [`GESTURE_MS`] old, was used for something else, or is not for this at all.
    pub fn take(&self, now: Time, what: Use) -> bool {
        let mut inner = self.lock();
        let good = self.is_for(&what) && inner.is_good(now, &what);
        if good && !inner.is_twice(now, &what) {
            inner.used = Some(what);
        }
        good
    }

    /// Nothing came of what it was taken for.
    pub fn give_back(&self) {
        self.lock().used = None;
    }
}

impl Drop for Click {
    fn drop(&mut self) {
        let Ok(inner) = self.inner.get_mut() else { return };
        if let Some(origin) = inner.origin.take() {
            origin.give_back();
        } else if inner.used.is_none()
            && let Some(Nothing(tell)) = inner.nothing.take()
        {
            tell();
        }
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

    #[test]
    fn it_is_handed_on_once_and_no_further() {
        let click = Arc::new(Click::new(Time(0)));
        assert!(!click.take(Time(0), Use::Handed), "nobody handed this one on");
        click.again(Time(100));
        let there = click.hand_on(Time(500)).unwrap();
        assert!(click.hand_on(Time(500)).is_none() && !click.is_good(Time(500), &file("a")), "used up");
        assert!(there.hand_on(Time(500)).is_none() && !there.take(Time(500), Use::HandOn), "not a second time");
        assert!(!there.take(Time(500), file("a")) && !there.take(Time(500), Use::Other), "for nothing else");
        // As old as the press was last seen, not as the hand-over.
        assert!(there.is_good(Time(100 + GESTURE_MS), &Use::Handed));
        assert!(!there.is_good(Time(101 + GESTURE_MS), &Use::Handed));
        assert!(there.take(Time(600), Use::Handed) && !there.take(Time(600), Use::Handed), "one act");
        there.arrived();
        drop(there);
        assert!(!click.is_good(Time(600), &Use::Other), "it arrived: used is used");
    }

    #[test]
    fn a_click_that_did_not_arrive_is_given_back() {
        let click = Arc::new(Click::new(Time(0)));
        drop(click.hand_on(Time(0)).unwrap());
        assert!(click.is_good(Time(GESTURE_MS), &file("a")) && !click.is_good(Time(GESTURE_MS + 1), &file("a")));
        assert!(click.hand_on(Time(GESTURE_MS + 1)).is_none(), "too late to hand on");
        assert!(click.take(Time(1), file("a")) && click.hand_on(Time(1)).is_none(), "a file had it");
    }

    #[test]
    fn a_click_that_opened_a_link_goes_to_no_other_plugin() {
        let click = Arc::new(Click::new(Time(0)));
        assert_eq!((click.opens_a_link(), click.opens_a_link()), (Some(true), Some(false)));
        click.again(Time(100));
        assert!(click.hand_on(Time(100)).is_none() && !click.is_handed_on());
        assert!(click.is_good(Time(100), &file("a")), "a file of the plugin's own, as before");
        click.opened_no_link();
        let _there = click.hand_on(Time(100)).expect("the link was refused");
        assert_eq!(click.opens_a_link(), None, "and the other way round");
        let click = Arc::new(Click::new(Time(100)));
        click.opens_a_link();
        assert!(Arc::new(Click::after(click, Time(200))).hand_on(Time(200)).is_some(), "the next press is another");
    }

    #[test]
    fn it_brings_one_view_to_the_front() {
        let (a, b) = (PlacementId(1), PlacementId(2));
        let click = Click::new(Time(0));
        assert_eq!((click.shows(a), click.shows(a), click.shows(b)), (Some(true), Some(false), None));
        assert!(click.is_good(Time(0), &file("a")), "a file as well, as before");
        click.showed_none();
        assert_eq!(click.shows(b), Some(true), "the first one did not come");
        click.again(Time(100));
        assert_eq!((click.shows(a), click.shows(b)), (Some(true), None), "the person acted again");
    }

    #[test]
    fn a_click_handed_on_for_nothing_says_so_once() {
        let told = Arc::new(Mutex::new(0));
        let hand = || {
            let click = Arc::new(Click::new(Time(0)));
            let (there, told) = (click.hand_on(Time(0)).unwrap(), told.clone());
            there.on_nothing(move || *told.lock().unwrap() += 1);
            (click, there)
        };
        let (click, there) = hand();
        drop(there);
        assert!(click.is_good(Time(0), &Use::Other), "it never arrived: the click is there again, and nothing is said");
        assert_eq!(*told.lock().unwrap(), 0);
        let (_click, there) = hand();
        there.arrived();
        assert!(there.take(Time(0), Use::Handed));
        drop(there);
        assert_eq!(*told.lock().unwrap(), 0, "something came of it");
        let (click, there) = hand();
        there.arrived();
        let still_there = there.clone();
        drop(there);
        assert_eq!(*told.lock().unwrap(), 0, "a sign-in may still use it after the call was answered");
        drop(still_there);
        assert_eq!(*told.lock().unwrap(), 1);
        assert!(!click.is_good(Time(0), &Use::Other), "used is used");
    }
}
