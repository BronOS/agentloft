//! `host.storage.*`: a plugin's stored values (`plugins/storage.rs`), per app and per project. A backend reaches
//! only its own plugin's values; a project's backend only its own project's (the app store is shared by all of
//! them). Values travel as JSON; a watch carries keys and revisions, never values.

use std::sync::Arc;

use agentloft_protocol::{
    Empty, ErrorCode, HostStorageDelete, HostStorageDeleteParams, HostStorageGet, HostStorageGetResult,
    HostStorageKeyParams, HostStorageList, HostStorageListParams, HostStorageListResult, HostStorageSet,
    HostStorageSetParams, HostStorageWatch, HostStorageWatchParams, ProjectId, RevisionResult, StorageChange,
    StorageKey, StorageSignal, Store, SubResult, WireError, reason,
};
use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use tokio::sync::broadcast::error::RecvError;

use super::files::{blocking, host_of};
use crate::plugins::ports::HostKey;
use crate::plugins::registry::Plugins;
use crate::plugins::storage::{Expect, MAX_PAGE, Scope, StorageError};
use crate::router::{Call, HandlerError, Limit, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add_later::<HostStorageGet>(Limit::DEFAULT, |s, call, p| later(s, call, move |m, key| get(&m, &key, p)));
    r.add_later::<HostStorageSet>(Limit::DEFAULT, |s, call, p| later(s, call, move |m, key| set(&m, &key, p)));
    r.add_later::<HostStorageDelete>(Limit::DEFAULT, |s, call, p| later(s, call, move |m, key| delete(&m, &key, p)));
    r.add_later::<HostStorageList>(Limit::DEFAULT, |s, call, p| later(s, call, move |m, key| list(&m, &key, p)));
    r.add_later::<HostStorageWatch>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move { watch(&s, &call, p).await.map_err(HandlerError) }.boxed()
    });
}

/// The plugin manager, or `unavailable` while the registry is not built.
pub(super) fn manager(s: &State) -> Result<Arc<Plugins>, WireError> {
    s.plugins
        .registry
        .manager()
        .ok_or_else(|| WireError::new(ErrorCode::Unavailable, "plugins are not built yet").because(reason::NOT_BUILT))
}

/// The project a backend's call is for: the one it names, else its own. A project's backend names only its own.
pub(super) fn project_for(key: &HostKey, named: Option<&ProjectId>) -> Result<Option<ProjectId>, WireError> {
    match (&key.project, named) {
        (Some(own), Some(p)) if own != p => {
            Err(WireError::new(ErrorCode::Refused, "a project's backend reaches only its own project"))
        }
        (own, named) => Ok(named.or(own.as_ref()).cloned()),
    }
}

/// The scope a `store` names.
fn scope_of(key: &HostKey, store: &Store) -> Result<Scope, WireError> {
    match store {
        Store::App => Ok(Scope::App),
        Store::Project { project } => match project_for(key, project.as_ref())? {
            Some(p) => Ok(Scope::Project(p.0)),
            None => Err(WireError::new(ErrorCode::BadParams, "an app plugin names the project").because("noProject")),
        },
    }
}

pub(super) fn wire(e: StorageError) -> WireError {
    match e {
        StorageError::Limited(what) => WireError::new(ErrorCode::Limited, format!("storage limit: {what}")),
        StorageError::Stale { .. } => WireError::new(ErrorCode::Failed, e.to_string()).because("stale"),
        StorageError::BadKey => WireError::new(ErrorCode::BadParams, e.to_string()),
        StorageError::Store(_) => WireError::new(ErrorCode::Failed, e.to_string()),
    }
}

/// Runs storage work for the calling backend off the async workers (the store is one connection).
fn later<R: Send + 'static>(
    s: &Arc<State>,
    call: Call,
    work: impl FnOnce(Arc<Plugins>, HostKey) -> Result<R, WireError> + Send + 'static,
) -> BoxFuture<'static, Result<R, HandlerError>> {
    let s = s.clone();
    async move {
        let key = host_of(&call.identity).map_err(HandlerError)?;
        let m = manager(&s).map_err(HandlerError)?;
        blocking(move || work(m, key)).await.map_err(HandlerError)
    }
    .boxed()
}

fn get(m: &Plugins, key: &HostKey, p: HostStorageKeyParams) -> Result<HostStorageGetResult, WireError> {
    let scope = scope_of(key, &p.store)?;
    match m.storage.get(&key.plugin.0, &scope, &p.key).map_err(wire)? {
        None => Ok(HostStorageGetResult { value: None, revision: None }),
        Some((json, revision)) => {
            let value = serde_json::from_str(&json)
                .map_err(|_| WireError::new(ErrorCode::Failed, "the stored value is unreadable"))?;
            Ok(HostStorageGetResult { value: Some(value), revision: Some(revision) })
        }
    }
}

fn set(m: &Plugins, key: &HostKey, p: HostStorageSetParams) -> Result<RevisionResult, WireError> {
    let scope = scope_of(key, &p.store)?;
    let expect = match p.if_revision {
        None => Expect::Any,
        Some(None) => Expect::Absent,
        Some(Some(r)) => Expect::Revision(r),
    };
    let json = serde_json::to_string(&p.value).map_err(|e| WireError::new(ErrorCode::BadParams, e.to_string()))?;
    let revision = m.storage.set(&key.plugin.0, &scope, &p.key, &json, &expect).map_err(wire)?;
    Ok(RevisionResult { revision })
}

fn delete(m: &Plugins, key: &HostKey, p: HostStorageDeleteParams) -> Result<Empty, WireError> {
    let scope = scope_of(key, &p.store)?;
    let expect = p.if_revision.map_or(Expect::Any, Expect::Revision);
    m.storage.delete(&key.plugin.0, &scope, &p.key, &expect).map_err(wire)?;
    Ok(Empty {})
}

fn list(m: &Plugins, key: &HostKey, p: HostStorageListParams) -> Result<HostStorageListResult, WireError> {
    let scope = scope_of(key, &p.store)?;
    let limit = p.limit.map_or(MAX_PAGE, |l| l as usize);
    let page = m
        .storage
        .list(&key.plugin.0, &scope, p.prefix.as_deref().unwrap_or(""), p.after.as_deref(), limit)
        .map_err(wire)?;
    let keys = page.keys.into_iter().map(|(key, revision)| StorageKey { key, revision }).collect();
    Ok(HostStorageListResult { keys, next: page.next })
}

/// Every key of `scope` under `prefix`, with its revision.
fn all_keys(m: &Plugins, plugin: &str, scope: &Scope, prefix: &str) -> Result<Vec<StorageKey>, WireError> {
    let mut out = Vec::new();
    let mut after: Option<String> = None;
    loop {
        let page = m.storage.list(plugin, scope, prefix, after.as_deref(), MAX_PAGE).map_err(wire)?;
        out.extend(page.keys.into_iter().map(|(key, revision)| StorageKey { key, revision }));
        match page.next {
            Some(n) => after = Some(n),
            None => return Ok(out),
        }
    }
}

fn signal(s: StorageSignal) -> serde_json::Value {
    serde_json::to_value(s).unwrap_or_default()
}

/// `host.storage.watch`: the keys first (once the answer is queued), then each change of one. A watcher that falls
/// behind gets the keys again.
async fn watch(s: &Arc<State>, call: &Call, p: HostStorageWatchParams) -> Result<SubResult, WireError> {
    let key = host_of(&call.identity)?;
    let m = manager(s)?;
    let scope = scope_of(&key, &p.store)?;
    let prefix = p.prefix.unwrap_or_default();
    let subs = s.plugins.hosts.subs(&key).ok_or_else(|| {
        WireError::new(ErrorCode::Unavailable, "the backend is not running").because(reason::BACKEND_DOWN)
    })?;
    // Subscribed before the snapshot is read, so no change falls between them.
    let mut rx = m.storage.changes();
    let (plugin, sc, pre, mm) = (key.plugin.0.clone(), scope.clone(), prefix.clone(), m.clone());
    let first = blocking(move || all_keys(&mm, &plugin, &sc, &pre)).await?;
    let (start, started) = tokio::sync::oneshot::channel::<agentloft_protocol::SubId>();
    let hosts = s.plugins.hosts.clone();
    let k = key.clone();
    let task = tokio::spawn(async move {
        let Ok(sub) = started.await else { return };
        let plugin = k.plugin.0.clone();
        let snapshot = |m: Arc<Plugins>, scope: Scope, prefix: String, plugin: String| {
            blocking(move || all_keys(&m, &plugin, &scope, &prefix))
        };
        hosts.signal(&k, sub, signal(StorageSignal::Snapshot(first)));
        loop {
            match rx.recv().await {
                Ok(c) if c.plugin == plugin && c.scope == scope && c.key.starts_with(&prefix) => {
                    let change = StorageChange { key: c.key, revision: c.revision };
                    hosts.signal(&k, sub, signal(StorageSignal::Change(change)));
                }
                Ok(_) => {}
                Err(RecvError::Lagged(_)) => {
                    let Ok(keys) = snapshot(m.clone(), scope.clone(), prefix.clone(), plugin.clone()).await else {
                        return;
                    };
                    hosts.signal(&k, sub, signal(StorageSignal::Snapshot(keys)));
                }
                Err(RecvError::Closed) => return,
            }
        }
    });
    let abort = task.abort_handle();
    let Some(sub) = subs.add(move || abort.abort()) else {
        task.abort();
        return Err(WireError::new(ErrorCode::Failed, "no more subscriptions for this backend"));
    };
    call.after_response(move || {
        let _ = start.send(sub);
    });
    Ok(SubResult { sub })
}

#[cfg(test)]
#[path = "data_tests.rs"]
pub(crate) mod tests;
