//! A client's side of a view's placement: attach (an instance, its URL and nonce), detach, shown, dirty, and a
//! person's close (asking first where a page has unsaved changes, and the answer), a page's message (`post`) and
//! its link or copy (`act`).

use agentloft_protocol::{
    CallFrom, Empty, ErrorCode, FromPrincipal, GuestAccess, Target, ViewActCall, ViewAnswerClose, ViewAttach,
    ViewClose, ViewDetach, ViewDirty, ViewLeft, ViewPost, ViewShownSet, WireError,
};

use futures_util::FutureExt;

use crate::access::{Identity, Resolved};
use crate::plugins::ports::Attacher;
use crate::router::{Caller, HandlerError, Limit, Router};

/// `view.close`: how long a dirty view's question may wait for the person, by default and at most.
const PERSONS_CLOSE: Limit =
    Limit { default: std::time::Duration::from_secs(300), max: std::time::Duration::from_secs(300) };
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<ViewAttach>(|s, caller, p| {
        let who = attacher(s, caller, project_of(s, p.placement), p.look).map_err(HandlerError)?;
        s.plugins.views.attach(who, p.placement).map_err(HandlerError)
    });
    r.add::<ViewDetach>(|s, caller, p| {
        s.plugins.views.detach(caller.connection, p.placement, p.instance).map(|()| Empty {}).map_err(HandlerError)
    });
    // The frame loaded a second page: that instance is over, as with a detach.
    r.add::<ViewLeft>(|s, caller, p| {
        s.plugins.views.detach(caller.connection, p.placement, p.instance).map(|()| Empty {}).map_err(HandlerError)
    });
    r.add::<ViewShownSet>(|s, caller, p| {
        s.plugins.views.shown(caller.connection, &p).map(|()| Empty {}).map_err(HandlerError)
    });
    r.add::<ViewDirty>(|s, caller, p| {
        s.plugins.views.dirty(caller.connection, &p).map(|()| Empty {}).map_err(HandlerError)
    });
    // A placement some owner's client marks changed closes only when the person there says so (S80).
    // The question waits for a person, not a program: minutes, not the 10 s of a plain call.
    r.add_later::<ViewClose>(PERSONS_CLOSE, |s, call, p| {
        let s = s.clone();
        async move {
            if project_of(&s, p.placement).as_ref() != Some(&p.project) {
                return Err(HandlerError(WireError::new(ErrorCode::Refused, "no such placement")));
            }
            s.plugins.views.ask_close(p.placement, std_deadline(call.deadline)).await.map_err(HandlerError)?;
            s.plugins.views.close(p.placement, "person").map(|()| Empty {}).map_err(HandlerError)
        }
        .boxed()
    });
    r.add_later::<ViewPost>(crate::router::Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move {
            s.plugins
                .views
                .post(call.connection, p, std_deadline(call.deadline))
                .await
                .map(|()| Empty {})
                .map_err(HandlerError)
        }
        .boxed()
    });
    r.add::<ViewActCall>(|s, caller, p| {
        s.plugins.views.act(caller.connection, &p).map(|()| Empty {}).map_err(HandlerError)
    });
    r.add::<ViewAnswerClose>(|s, caller, p| {
        s.plugins.views.answer_close(caller.connection, &p).map(|()| Empty {}).map_err(HandlerError)
    });
}

/// A call's deadline as the ports take it.
pub fn std_deadline(deadline: tokio::time::Instant) -> std::time::Instant {
    std::time::Instant::now() + deadline.saturating_duration_since(tokio::time::Instant::now())
}

fn project_of(s: &State, placement: agentloft_protocol::PlacementId) -> Option<agentloft_protocol::ProjectId> {
    match s.model.resolve(&Target::View(placement)) {
        Some(Resolved::View { project, .. }) => project,
        _ => None,
    }
}

/// The connection as a view's `From`: a person on an owner device or this computer, or a guest (who reads only).
fn attacher(
    s: &State,
    caller: &Caller,
    project: Option<agentloft_protocol::ProjectId>,
    look: Option<agentloft_protocol::ViewLook>,
) -> Result<Attacher, WireError> {
    let (principal, guest) = match &caller.identity {
        Identity::Owner { .. } => (FromPrincipal::Owner, false),
        Identity::LocalShell => (FromPrincipal::LocalShell, false),
        Identity::Guest { .. } => (FromPrincipal::Guest { access: GuestAccess::Read }, true),
        _ => return Err(WireError::new(ErrorCode::Refused, "only a person's client shows a view")),
    };
    let word = |v: serde_json::Value| v.as_str().unwrap_or_default().to_string();
    // A client that names no look gets the one a new client starts with.
    let look = look
        .map(|l| (l.theme, l.scheme))
        .or_else(|| s.settings().map(|st| (st.theme, st.scheme)))
        .map(|(theme, scheme)| {
            (
                word(serde_json::to_value(theme).unwrap_or_default()),
                word(serde_json::to_value(scheme).unwrap_or_default()),
            )
        })
        .unwrap_or_default();
    Ok(Attacher {
        connection: caller.connection,
        identity: caller.identity.clone(),
        from: CallFrom {
            principal,
            client: Some(caller.connection.0),
            project,
            chain: Vec::new(),
            guest: None,
            handed: None,
            agent: None,
        },
        guest,
        look,
    })
}
