//! `network.*`: the daemon's network settings, over [`crate::network`].

use std::sync::Arc;

use agentloft_protocol::{
    Approve, NetworkCheck, NetworkCheckResult, NetworkGet, NetworkInfo, NetworkReset, NetworkSet, NetworkSettings,
    NetworkTest,
};

use super::access::approved_as;
use crate::auth::Links;
use crate::network::listener::Listener;
use crate::network::{self, Checked};
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

fn listener(links: &Links) -> Result<Arc<Listener>, HandlerError> {
    links.listener.get().cloned().ok_or_else(|| HandlerError::failed("the daemon is not listening yet"))
}

fn good(links: &Links, settings: &NetworkSettings) -> Result<Checked, HandlerError> {
    let fixed = links.listener.get().and_then(|l| l.fixed());
    network::check(settings, fixed).map_err(|p| HandlerError::bad_params(p[0].message.clone()))
}

/// Runs a change to its end, whether or not the caller is still there: ports half changed serve nobody.
async fn whole<F>(l: Arc<Listener>, change: impl FnOnce(Arc<Listener>) -> F) -> Result<NetworkInfo, HandlerError>
where
    F: Future<Output = Result<NetworkInfo, String>> + Send + 'static,
{
    match tokio::spawn(change(l)).await {
        Ok(done) => done.map_err(HandlerError::failed),
        Err(_) => Err(HandlerError::failed("the network settings could not be changed")),
    }
}

pub fn register(r: &mut Router<State>, links: Arc<Links>) {
    let l = links.clone();
    r.add_later::<NetworkGet>(Limit::DEFAULT, move |_, _, _| {
        let l = l.clone();
        Box::pin(async move { Ok(listener(&l)?.info().await) })
    });
    let l = links.clone();
    r.add_later::<NetworkCheck>(Limit::DEFAULT, move |_, _, p| {
        let l = l.clone();
        Box::pin(async move {
            let listener = listener(&l)?;
            Ok(match network::check(&p.settings, listener.fixed()) {
                Ok(checked) => {
                    let command = network::command(&listener.info().await.settings, &checked.settings);
                    NetworkCheckResult { problems: Vec::new(), settings: checked.settings, command }
                }
                Err(problems) => NetworkCheckResult { problems, settings: p.settings, command: None },
            })
        })
    });
    let l = links.clone();
    r.add_later::<NetworkSet>(Limit::DEFAULT, move |s, call, p| {
        let (l, s) = (l.clone(), s.clone());
        Box::pin(async move {
            let checked = good(&l, &p.settings)?;
            // Without a listener nothing is approved either: the approval is asked for first.
            let was = match l.listener.get() {
                Some(on) => on.info().await.settings,
                None => checked.settings.clone(),
            };
            let what = Approve::Network { was: was.clone(), settings: checked.settings.clone() };
            approved_as::<NetworkSet>(&l, &s, &call.identity, call.is_by_ticket(), what, p.approval.as_deref())?;
            let info = whole(listener(&l)?, |l| async move { l.set(&was, checked).await }).await?;
            crate::audit::network(&call.identity, &info.settings);
            Ok(info)
        })
    });
    let l = links.clone();
    r.add_later::<NetworkTest>(Limit::taking(20), move |_, _, _| {
        let l = l.clone();
        Box::pin(async move {
            let public = l.doors().and_then(|d| d.public);
            let public = public.ok_or_else(|| HandlerError::bad_params("no public URL is set"))?;
            Ok(crate::network::test::run(&l.marks, &public).await)
        })
    });
    r.add_later::<NetworkReset>(Limit::DEFAULT, move |_, call, _| {
        let l = links.clone();
        Box::pin(async move {
            let info = whole(listener(&l)?, |l| async move { l.reset().await }).await?;
            crate::audit::network(&call.identity, &info.settings);
            Ok(info)
        })
    });
}
