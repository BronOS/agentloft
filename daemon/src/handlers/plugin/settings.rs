//! A plugin's settings: the owner's side (`plugin.settings.*`: the fields and values, set, and a granting field saved
//! only through `plugin.settings.grant`, its words first and, from a desktop window, the person's approval) and the
//! backend's (`host.settings.*`: the merged values, a secret field's value, a watch). A secret field lives in the
//! secret store under `setting:`, never in the store or in `get`.

use std::sync::Arc;

use agentloft_protocol::{
    Approve, Empty, ErrorCode, Field, FieldType, HostProjectParams, HostSecretValueResult, HostSettingsGet,
    HostSettingsGetResult, HostSettingsSecret, HostSettingsWatch, ListSignal, Manifest, PluginId, PluginProjectParams,
    PluginSettingsGet, PluginSettingsGetResult, PluginSettingsGrant, PluginSettingsGrantParams,
    PluginSettingsGrantResult, PluginSettingsSet, PluginSettingsSetParams, ProjectId, SettingField, StopReason,
    SubResult, WireError, reason,
};
use futures_util::FutureExt;
use tokio::sync::broadcast::error::RecvError;

use super::files::{blocking, host_of};
use super::storage::{manager, project_for};
use crate::auth::Links;
use crate::plugins::ports::{HostKey, SecretKey};
use crate::plugins::settings::{GrantKind, SettingError};
use crate::plugins::storage::Scope;
use crate::router::{Call, Caller, HandlerError, Limit, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>, links: Arc<Links>) {
    r.add::<PluginSettingsGet>(|s, _, p| owner_get(s, p).map_err(HandlerError));
    r.add::<PluginSettingsSet>(|s, _, p| {
        let plugin = p.plugin.clone();
        let saved = owner_set(s, p).map_err(HandlerError)?;
        crate::agents::detect::ask(s, &plugin);
        Ok(saved)
    });
    r.add::<PluginSettingsGrant>(move |s, caller, p| owner_grant(&links, s, caller, p));
    r.add::<HostSettingsGet>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        Ok(HostSettingsGetResult { values: values(s, &key, p.project.as_ref()).map_err(HandlerError)? })
    });
    r.add::<HostSettingsSecret>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        let manifest = manifest(s, &key.plugin).map_err(HandlerError)?;
        let field = field(&manifest, &p.key).map_err(HandlerError)?;
        if field.kind != FieldType::Secret {
            return Err(HandlerError::bad_params("not a secret setting: read it with host.settings.get"));
        }
        Ok(HostSecretValueResult { value: secret_value(s, &key, field, p.project.as_ref()).map_err(HandlerError)? })
    });
    r.add_later::<HostSettingsWatch>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move { watch(&s, &call, p).await.map_err(HandlerError) }.boxed()
    });
}

pub(super) use crate::handlers::access::{approved, approved_as};

/// The manifest in force of an installed plugin (not removed, not revoked).
pub(super) fn manifest(s: &State, id: &PluginId) -> Result<Arc<Manifest>, WireError> {
    s.plugins
        .registry
        .record(id)
        .map(|r| r.manifest.clone())
        .ok_or_else(|| WireError::new(ErrorCode::BadParams, format!("no plugin {} is installed", id.0)))
}

fn fields(m: &Manifest) -> &[Field] {
    m.contributes.settings.as_ref().map_or(&[], |d| d.fields.as_slice())
}

pub(super) fn field<'a>(m: &'a Manifest, key: &str) -> Result<&'a Field, WireError> {
    fields(m).iter().find(|f| f.key == key).ok_or_else(|| wire(SettingError::NoField))
}

pub(super) fn wire(e: SettingError) -> WireError {
    match e {
        SettingError::Store(_) => WireError::new(ErrorCode::Failed, e.to_string()),
        _ => WireError::new(ErrorCode::BadParams, e.to_string()),
    }
}

fn project_str(p: Option<&ProjectId>) -> Option<&str> {
    p.map(|p| p.0.as_str())
}

/// A secret field's value for a backend; a project's backend still names only its own project.
pub(super) fn secret_value(
    s: &State,
    key: &HostKey,
    field: &Field,
    named: Option<&ProjectId>,
) -> Result<Option<String>, WireError> {
    let project = project_for(key, named)?;
    s.plugins.secrets.get(&setting_secret(&key.plugin, field, project.as_ref()))
}

/// The address the person saved in a `server` setting and that is granted: never a default.
pub(super) fn saved_server(
    s: &State,
    key: &HostKey,
    named: Option<&ProjectId>,
    setting: &str,
) -> Result<Option<crate::plugins::server::Address>, WireError> {
    let m = manager(s)?;
    let manifest = manifest(s, &key.plugin)?;
    let project = project_for(key, named)?;
    let at = project_str(project.as_ref());
    let saved = m.settings.saved_and_granted(&key.plugin.0, field(&manifest, setting)?, at).map_err(wire)?;
    let Some((value, granted)) = saved else { return Ok(None) };
    let Some(address) = value.as_str().and_then(|v| crate::plugins::server::address(v).ok()) else { return Ok(None) };
    let ok = granted.iter().any(|g| g.kind == GrantKind::Server && g.value == address.origin());
    Ok(ok.then_some(address))
}

/// A secret field's place in the secret store: per project only on a `perProject` field.
fn setting_secret(plugin: &PluginId, field: &Field, project: Option<&ProjectId>) -> SecretKey {
    let project = project.filter(|_| field.per_project).cloned();
    SecretKey { plugin: plugin.clone(), project, name: format!("setting:{}", field.key) }
}

fn owner_get(s: &State, p: PluginProjectParams) -> Result<PluginSettingsGetResult, WireError> {
    let m = manager(s)?;
    let manifest = manifest(s, &p.plugin)?;
    let mut out = Vec::new();
    for f in fields(&manifest) {
        let (value, set) = if f.kind == FieldType::Secret {
            let at = setting_secret(&p.plugin, f, p.project.as_ref());
            // A locked store cannot say: shown as not set, never as an error for the whole page.
            (None, Some(s.plugins.secrets.get(&at).ok().flatten().is_some()))
        } else {
            (m.settings.saved(&p.plugin.0, f, project_str(p.project.as_ref())).map_err(wire)?, None)
        };
        out.push(SettingField { field: f.clone(), value, set });
    }
    Ok(PluginSettingsGetResult { fields: out })
}

fn owner_set(s: &State, p: PluginSettingsSetParams) -> Result<Empty, WireError> {
    let m = manager(s)?;
    let manifest = manifest(s, &p.plugin)?;
    let f = field(&manifest, &p.key)?;
    let value = (!p.value.is_null()).then_some(&p.value);
    if f.kind == FieldType::Secret {
        if p.project.is_some() && !f.per_project {
            return Err(wire(SettingError::NotPerProject));
        }
        let at = setting_secret(&p.plugin, f, p.project.as_ref());
        match value {
            None => s.plugins.secrets.delete(&at).map(|_| ())?,
            Some(serde_json::Value::String(text)) if !text.is_empty() => {
                s.plugins.secrets.set(&at, text).map(|_| ())?
            }
            Some(_) => return Err(WireError::new(ErrorCode::BadParams, "a secret is a text")),
        }
        // Its watchers hear that something changed, and nothing of the secret: they read it themselves.
        m.settings.secret_changed(&p.plugin.0, project_str(at.project.as_ref()), &p.key);
        return Ok(Empty {});
    }
    m.settings.set(&p.plugin.0, fields(&manifest), project_str(p.project.as_ref()), &p.key, value).map_err(wire)?;
    Ok(Empty {})
}

fn owner_grant(
    links: &Links,
    s: &State,
    caller: &Caller,
    p: PluginSettingsGrantParams,
) -> Result<PluginSettingsGrantResult, HandlerError> {
    let m = manager(s).map_err(HandlerError)?;
    let manifest = manifest(s, &p.plugin).map_err(HandlerError)?;
    let fields = fields(&manifest);
    let project = project_str(p.project.as_ref());
    if p.preview == Some(true) {
        let (_, grants) = m.settings.preview(fields, project, &p.key, &p.value).map_err(|e| HandlerError(wire(e)))?;
        return Ok(PluginSettingsGrantResult { permission: crate::plugins::words::for_grants(&p.key, &grants) });
    }
    let what = Approve::SettingsGrant {
        plugin: p.plugin.clone(),
        project: p.project.clone(),
        key: p.key.clone(),
        value: p.value.clone(),
    };
    approved::<PluginSettingsGrant>(links, s, caller, what, p.approval.as_deref())?;
    let value = (!p.value.is_null()).then_some(&p.value);
    let grants = m.settings.grant(&p.plugin.0, fields, project, &p.key, value).map_err(|e| HandlerError(wire(e)))?;
    let kinds: Vec<serde_json::Value> = grants.iter().map(|g| g.kind.as_str().into()).collect();
    crate::audit::plugin(
        Some(&caller.identity),
        crate::audit::PluginEvent::Grant,
        &p.plugin,
        vec![("key", p.key.clone().into()), ("project", project.into()), ("kinds", kinds.into())],
    );
    // What a backend may reach (folders, programs, hosts) is fixed in Deno's flags at its start: a saved grant, or
    // one taken away, restarts the backends it serves at once (one project's, or all of them).
    let restart = s.plugins.hosts.restart_where(&p.plugin, p.project.as_ref(), StopReason::Restart);
    if let Ok(rt) = tokio::runtime::Handle::try_current() {
        rt.spawn(restart);
    }
    super::manage::changed(s, &m, &p.plugin);
    Ok(PluginSettingsGrantResult { permission: crate::plugins::words::for_grants(&p.key, &grants) })
}

/// The values a backend sees: its project's, merged over the ones for every project; never a secret.
fn values(s: &State, key: &HostKey, named: Option<&ProjectId>) -> Result<serde_json::Value, WireError> {
    let m = manager(s)?;
    let manifest = manifest(s, &key.plugin)?;
    let project = project_for(key, named)?;
    let values = m.settings.values(&key.plugin.0, fields(&manifest), project_str(project.as_ref())).map_err(wire)?;
    Ok(serde_json::Value::Object(values))
}

/// `host.settings.watch`: the values first (once the answer is queued), then again after each change that reaches
/// them.
async fn watch(s: &Arc<State>, call: &Call, p: HostProjectParams) -> Result<SubResult, WireError> {
    let key = host_of(&call.identity)?;
    let m = manager(s)?;
    let project = project_for(&key, p.project.as_ref())?;
    let subs = s.plugins.hosts.subs(&key).ok_or_else(|| {
        WireError::new(ErrorCode::Unavailable, "the backend is not running").because(reason::BACKEND_DOWN)
    })?;
    let mut rx = m.settings.changes();
    let read = {
        let (s, key, project) = (s.clone(), key.clone(), project.clone());
        move || {
            let (s, key, project) = (s.clone(), key.clone(), project.clone());
            blocking(move || values(&s, &key, project.as_ref()))
        }
    };
    let first = read().await?;
    let (start, started) = tokio::sync::oneshot::channel::<agentloft_protocol::SubId>();
    let hosts = s.plugins.hosts.clone();
    let k = key.clone();
    let task = tokio::spawn(async move {
        let Ok(sub) = started.await else { return };
        let snapshot = |v| serde_json::to_value(ListSignal::Snapshot(v)).unwrap_or_default();
        hosts.signal(&k, sub, snapshot(first));
        loop {
            let reaches = match rx.recv().await {
                Ok(c) => {
                    c.plugin == k.plugin.0
                        && match (&c.scope, &project) {
                            (Scope::App, _) => true,
                            (Scope::Project(p), Some(q)) => *p == q.0,
                            (Scope::Project(_), None) => false,
                        }
                }
                Err(RecvError::Lagged(_)) => true,
                Err(RecvError::Closed) => return,
            };
            if reaches {
                let Ok(v) = read().await else { return };
                hosts.signal(&k, sub, snapshot(v));
            }
        }
    });
    let abort = task.abort_handle();
    let Some(sub) = subs.add(move || abort.abort()) else {
        task.abort();
        return Err(crate::plugins::ports::subs_full());
    };
    call.after_response(move || {
        let _ = start.send(sub);
    });
    Ok(SubResult { sub })
}
