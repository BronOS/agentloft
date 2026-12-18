//! Services between plugins (`ctx.services`): a consumer calls only names in its `uses`, a provider answers only its
//! `provides`, resolved to the project's provider pick by the registry; `collect` lists every provider on in the
//! project; the caller is attested in `From`, with the `chain` of plugins the call passed through (at most 8).
//! 32 calls in flight a consumer and provider pair; 1 MiB a message; a provider's events, 50 a second, reach the
//! running backends that use the service and never start one. Blobs a call, result or event carries are shared with
//! its receiver.

use std::sync::{Arc, LazyLock};

use agentloft_protocol::{
    CallFrom, CallPayload, Empty, ErrorCode, FromPrincipal, HostServiceParams, HostServicesAvailable,
    HostServicesAvailableResult, HostServicesCall, HostServicesCallParams, HostServicesCallResult, HostServicesCollect,
    HostServicesCollectResult, HostServicesEmit, HostServicesEmitParams, HostServicesWatch, ProjectId, ServiceProvider,
    SubId, SubResult, WireError, reason,
};
use futures_util::FutureExt;

use super::files::host_of;
use crate::plugins::fetch::Slots;
use crate::plugins::ports::{HostKey, within_message_cap};
use crate::plugins::record::PluginRecord;
use crate::plugins::services::{self as rules, IN_FLIGHT_PER_PAIR};
use crate::router::{Call, Caller, HandlerError, Limit, Router};
use crate::state::State;

/// How long a service event's handler may run: its call stays pending, and `for` it, that long.
const EVENT_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

static IN_FLIGHT: LazyLock<Slots> = LazyLock::new(|| Slots::new(IN_FLIGHT_PER_PAIR));

pub fn register(r: &mut Router<State>) {
    r.add_later::<HostServicesCall>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move { call_service(&s, &call, p).await.map_err(HandlerError) }.boxed()
    });
    r.add::<HostServicesAvailable>(|s, c, p| available(s, c, &p).map_err(HandlerError));
    r.add::<HostServicesCollect>(|s, c, p| collect(s, c, &p).map_err(HandlerError));
    r.add::<HostServicesEmit>(|s, c, p| emit(s, c, p).map_err(HandlerError));
    r.add_later::<HostServicesWatch>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move { watch(&s, &call, p).map_err(HandlerError) }.boxed()
    });
}

/// The caller's backend, its record and the project the call is in (its own, or the one it names).
fn consumer(
    s: &State,
    who: &crate::access::Identity,
    project: Option<&ProjectId>,
) -> Result<(HostKey, Arc<PluginRecord>, ProjectId), WireError> {
    let key = host_of(who)?;
    let record = s.plugins.registry.record(&key.plugin).ok_or_else(|| refused("no such plugin"))?;
    let project = project
        .or(key.project.as_ref())
        .cloned()
        .ok_or_else(|| WireError::new(ErrorCode::BadParams, "an app plugin names the project").because("noProject"))?;
    if !record.on.contains(&project) {
        return Err(refused("the plugin is not on in this project"));
    }
    Ok((key, record, project))
}

fn refused(message: &str) -> WireError {
    WireError::new(ErrorCode::Refused, message)
}

fn undeclared(what: &str) -> WireError {
    refused(&format!("the manifest does not {what} this service")).because("undeclared")
}

fn provider_of(s: &State, project: &ProjectId, name: &str) -> Option<Arc<PluginRecord>> {
    let id = s.plugins.registry.provider(project, name)?;
    let record = s.plugins.registry.record(&id)?;
    (record.on.contains(project) && rules::provides(&record, name)).then_some(record)
}

fn summary(record: &PluginRecord, name: &str) -> ServiceProvider {
    ServiceProvider { plugin: record.id.clone(), version: rules::version(record, name) }
}

/// What a guest's cause leaves on the next call down a chain: its client and its access (the principal there is the
/// consumer plugin). Nothing for any other cause.
fn guest_cause(cause: Option<&CallFrom>) -> (Option<u32>, Option<agentloft_protocol::GuestAccess>) {
    match cause.and_then(CallFrom::guest_access) {
        Some(access) => (cause.and_then(|c| c.client), Some(access)),
        None => (None, None),
    }
}

/// A call a guest's act caused stays in that guest's project: never another project the plugin is on in, whose
/// providers the guest's closure never counted.
fn within_guest_project(cause: Option<&CallFrom>, project: &ProjectId) -> Result<(), WireError> {
    match cause {
        Some(from) if from.is_guest() && from.project.as_ref().is_some_and(|p| p != project) => {
            Err(refused("a guest's act stays in the guest's project").because("otherProject"))
        }
        _ => Ok(()),
    }
}

async fn call_service(
    s: &Arc<State>,
    call: &Call,
    p: HostServicesCallParams,
) -> Result<HostServicesCallResult, WireError> {
    let (_, me, project) = consumer(s, &call.identity, p.project.as_ref())?;
    within_guest_project(call.cause.as_ref(), &project)?;
    if !rules::uses(&me, &p.name) {
        return Err(undeclared("use"));
    }
    within_message_cap(&p.args)?;
    let provider = provider_of(s, &project, &p.name).ok_or_else(|| {
        WireError::new(ErrorCode::Unavailable, "no plugin provides this service here").because("noProvider")
    })?;
    let chain = rules::chain(call.cause.as_ref(), &me.id)?;
    let _slot =
        IN_FLIGHT.try_take(&format!("{}\u{0}{}\u{0}{}", scope_of(s), me.id.0, provider.id.0)).ok_or_else(|| {
            let mut e = WireError::new(
                ErrorCode::Limited,
                format!("{IN_FLIGHT_PER_PAIR} calls to this provider are in flight"),
            );
            e.retry_ms = Some(100);
            e.because("busy")
        })?;
    rules::share_all(s.plugins.blobs.as_ref(), &p.args, &me.id, &provider.id)?;
    let (client, guest) = guest_cause(call.cause.as_ref());
    let from = CallFrom {
        principal: FromPrincipal::Plugin { plugin: me.id.clone() },
        client,
        project: Some(project.clone()),
        chain,
        guest,
    };
    let what = CallPayload::Service { name: p.name, method: p.method, args: p.args };
    let deadline = std::time::Instant::now() + call.deadline.saturating_duration_since(tokio::time::Instant::now());
    let result = s.plugins.hosts.call(rules::key_in(&provider, &project), what, Some(from), deadline).await?;
    rules::share_all(s.plugins.blobs.as_ref(), &result, &provider.id, &me.id)
        .map_err(|_| WireError::new(ErrorCode::Failed, "the provider answered with a blob not its own"))?;
    Ok(HostServicesCallResult { result })
}

fn available(s: &State, c: &Caller, p: &HostServiceParams) -> Result<HostServicesAvailableResult, WireError> {
    let (_, me, project) = consumer(s, &c.identity, p.project.as_ref())?;
    within_guest_project(c.cause().as_ref(), &project)?;
    if !rules::uses(&me, &p.name) && !rules::collects(&me, &p.name) {
        return Err(undeclared("use"));
    }
    Ok(HostServicesAvailableResult { provider: provider_of(s, &project, &p.name).map(|r| summary(&r, &p.name)) })
}

fn collect(s: &State, c: &Caller, p: &HostServiceParams) -> Result<HostServicesCollectResult, WireError> {
    let (_, me, project) = consumer(s, &c.identity, p.project.as_ref())?;
    within_guest_project(c.cause().as_ref(), &project)?;
    if !rules::collects(&me, &p.name) {
        return Err(undeclared("collect"));
    }
    let registry = &s.plugins.registry;
    let mut providers: Vec<ServiceProvider> = registry
        .on_in(&project)
        .iter()
        .filter_map(|id| registry.record(id))
        .filter(|r| rules::provides(r, &p.name))
        .map(|r| summary(&r, &p.name))
        .collect();
    providers.sort_by(|a, b| a.plugin.0.cmp(&b.plugin.0));
    Ok(HostServicesCollectResult { providers })
}

fn emit(s: &State, c: &Caller, p: HostServicesEmitParams) -> Result<Empty, WireError> {
    let (_, me, project) = consumer(s, &c.identity, p.project.as_ref())?;
    if !rules::provides(&me, &p.name) {
        return Err(undeclared("provide"));
    }
    within_message_cap(&p.data)?;
    let cause = c.cause();
    within_guest_project(cause.as_ref(), &project)?;
    rules::may_emit(scope_of(s), &me.id)?;
    let chain = rules::chain(cause.as_ref(), &me.id)?;
    let (client, guest) = guest_cause(cause.as_ref());
    let registry = &s.plugins.registry;
    for id in registry.on_in(&project) {
        if id == me.id || p.to.as_ref().is_some_and(|to| *to != id) {
            continue;
        }
        let Some(user) = registry.record(&id) else { continue };
        if !rules::uses(&user, &p.name) && !rules::collects(&user, &p.name) {
            continue;
        }
        let key = rules::key_in(&user, &project);
        // Never starts a backend: one not running misses it.
        if s.plugins.hosts.subs(&key).is_none() {
            continue;
        }
        rules::share_all(s.plugins.blobs.as_ref(), &p.data, &me.id, &user.id)?;
        let from = CallFrom {
            principal: FromPrincipal::Plugin { plugin: me.id.clone() },
            client,
            project: Some(project.clone()),
            chain: chain.clone(),
            guest,
        };
        let what = CallPayload::ServiceEvent { name: p.name.clone(), event: p.event.clone(), data: p.data.clone() };
        // An answered call, pending while its handler runs: what the handler asks for, `for` it, is the emitter's act.
        let delivered = s.plugins.hosts.call_running(key, what, Some(from), std::time::Instant::now() + EVENT_WAIT);
        tokio::spawn(async move {
            let _ = delivered.await;
        });
    }
    Ok(Empty {})
}

/// The provider in a watch's signal: `{ provider }`, `null` when none.
fn watch(s: &Arc<State>, call: &Call, p: HostServiceParams) -> Result<SubResult, WireError> {
    let (key, me, project) = consumer(s, &call.identity, p.project.as_ref())?;
    within_guest_project(call.cause.as_ref(), &project)?;
    if !rules::uses(&me, &p.name) && !rules::collects(&me, &p.name) {
        return Err(undeclared("use"));
    }
    let subs = s.plugins.hosts.subs(&key).ok_or_else(|| {
        WireError::new(ErrorCode::Unavailable, "the backend is not running").because(reason::BACKEND_DOWN)
    })?;
    let (sub_tx, sub_rx) = tokio::sync::oneshot::channel::<SubId>();
    let state = s.clone();
    let mut changes = s.plugins.registry.changes();
    let task = tokio::spawn(async move {
        let Ok(sub) = sub_rx.await else { return };
        let mut last = None;
        loop {
            let now = provider_of(&state, &project, &p.name).map(|r| summary(&r, &p.name));
            if last.as_ref() != Some(&now) {
                let snapshot = agentloft_protocol::ListSignal::Snapshot(serde_json::json!({ "provider": now }));
                state.plugins.hosts.signal(&key, sub, serde_json::to_value(snapshot).unwrap_or_default());
                last = Some(now);
            }
            if changes.changed().await.is_err() {
                return;
            }
        }
    });
    let abort = task.abort_handle();
    let sub = subs
        .add(move || abort.abort())
        .ok_or_else(|| WireError::new(ErrorCode::Failed, "no more subscriptions for this backend"))?;
    // The snapshot follows the answer.
    call.after_response(move || {
        let _ = sub_tx.send(sub);
    });
    Ok(SubResult { sub })
}

/// The daemon a static limit counts for (tests run many in one process).
fn scope_of(s: &State) -> usize {
    std::ptr::from_ref(s) as usize
}

#[cfg(test)]
#[path = "services_tests.rs"]
mod tests;
