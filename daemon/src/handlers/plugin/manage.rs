//! Installing and managing plugins: list, link, stage, approve, enable, guests, picks, uninstall, check, setup, the
//! index. Each change is announced to the owner's clients (`plugin.changed`, `plugin.removed`) and every install,
//! grant, removal and revocation leaves a kept line in `access.log`.

use std::sync::Arc;
use std::time::{Duration, Instant};

use agentloft_protocol::{
    Approve, CallPayload, DataInfo, Empty, ErrorCode, GrantInfo, PluginApprove, PluginChanged, PluginChangedData,
    PluginCheck, PluginCheckResult, PluginDiscard, PluginEnable, PluginId, PluginIndexList, PluginInfo, PluginLink,
    PluginList, PluginListResult, PluginPick, PluginRemoved, PluginRemovedData, PluginScope, PluginSetup, PluginStage,
    PluginStaged, PluginState, PluginUninstall, PluginVisibility, ProjectId, SecretBackend, SecretState, SecretsInfo,
    SetupInfo, StopReason, TagMoved, ViewHost, WireError,
};
use futures_util::FutureExt;

use super::settings::approved;
use super::storage::manager;
use crate::auth::Links;
use crate::domain::plugins::{PluginRow, RowState};
use crate::plugins::ports::HostKey;
use crate::plugins::registry::Plugins;
use crate::plugins::storage::Scope;
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

/// How long a backend has to answer `check` and `setup`.
const ANSWER: Duration = Duration::from_secs(10);

pub fn register(r: &mut Router<State>, links: Arc<Links>) {
    r.add::<PluginList>(|s, _, _| {
        let m = manager(s).map_err(HandlerError)?;
        let plugins = m.installed().iter().filter_map(|row| info(&m, row)).collect();
        Ok(PluginListResult { plugins, secrets: secrets_info(&m) })
    });
    r.add::<PluginEnable>(|s, caller, p| {
        let m = manager(s).map_err(HandlerError)?;
        let changed = m.enable(&p.plugin, p.project.as_ref(), p.on).map_err(HandlerError)?;
        if !p.on && !changed.is_empty() {
            stop_in(s, &m, &p.plugin, &changed, StopReason::Disabled);
        }
        let _ = caller;
        changed_info(s, &m, &p.plugin);
        Ok(Empty {})
    });
    let l = links.clone();
    r.add::<PluginVisibility>(move |s, caller, p| {
        // Only letting guests see widens; stopping them never asks.
        if p.guests {
            let what = Approve::Visibility { plugin: p.plugin.clone(), project: p.project.clone() };
            approved::<PluginVisibility>(&l, s, caller, what, p.approval.as_deref())?;
        }
        let m = manager(s).map_err(HandlerError)?;
        m.visibility(&p.plugin, &p.project, p.guests).map_err(HandlerError)?;
        changed_info(s, &m, &p.plugin);
        Ok(Empty {})
    });
    r.add::<PluginPick>(|s, _, p| {
        let m = manager(s).map_err(HandlerError)?;
        m.pick(&p.project, &p.service, p.provider.as_ref()).map_err(HandlerError)?;
        Ok(Empty {})
    });
    r.add::<PluginUninstall>(|s, caller, p| {
        let m = manager(s).map_err(HandlerError)?;
        m.uninstall(&p.plugin, p.delete_data).map_err(HandlerError)?;
        let stop = s.plugins.hosts.stop(&p.plugin, None, StopReason::Uninstall);
        spawn(stop);
        s.plugins.views.removed(&p.plugin);
        crate::audit::plugin(
            Some(&caller.identity),
            crate::audit::PluginEvent::Removed,
            &p.plugin,
            vec![("deleteData", p.delete_data.into())],
        );
        crate::ports::broadcast::<PluginRemoved>(s.fanout.as_ref(), &PluginRemovedData { plugin: p.plugin });
        Ok(Empty {})
    });
    r.add_later::<PluginCheck>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move {
            let key = host_key(&s, &p.plugin, p.project.as_ref()).map_err(HandlerError)?;
            let answer = s
                .plugins
                .hosts
                .call(key, CallPayload::Check {}, call.cause.clone(), Instant::now() + ANSWER)
                .await
                .map_err(HandlerError)?;
            let ok = answer.get("ok").and_then(serde_json::Value::as_bool).unwrap_or(false);
            let message = answer.get("message").and_then(serde_json::Value::as_str).unwrap_or("");
            Ok(PluginCheckResult { ok, message: crate::label::clean(message).chars().take(300).collect() })
        }
        .boxed()
    });
    r.add_later::<PluginSetup>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move {
            let key = host_key(&s, &p.plugin, p.project.as_ref()).map_err(HandlerError)?;
            let manifest = super::settings::manifest(&s, &p.plugin).map_err(HandlerError)?;
            let known = manifest.setup.as_ref().is_some_and(|st| st.steps.iter().any(|step| step.id == p.step));
            if !known {
                return Err(HandlerError::bad_params("the plugin has no such setup step"));
            }
            let what = CallPayload::Setup { step: p.step };
            s.plugins.hosts.call(key, what, call.cause.clone(), Instant::now() + ANSWER).await.map_err(HandlerError)?;
            Ok(Empty {})
        }
        .boxed()
    });
    super::stub::<PluginLink>(r);
    super::stub::<PluginStage>(r);
    super::stub::<PluginStaged>(r);
    super::stub::<PluginApprove>(r);
    super::stub::<PluginDiscard>(r);
    super::stub::<PluginIndexList>(r);
    let _ = links;
}

fn spawn(f: futures_util::future::BoxFuture<'static, ()>) {
    if let Ok(rt) = tokio::runtime::Handle::try_current() {
        rt.spawn(f);
    }
}

/// The backend a `check` or `setup` goes to: the app's, or the named project's (where the plugin is on).
fn host_key(s: &State, plugin: &PluginId, project: Option<&ProjectId>) -> Result<HostKey, WireError> {
    let record = s
        .plugins
        .registry
        .record(plugin)
        .ok_or_else(|| WireError::new(ErrorCode::BadParams, format!("no plugin {} is installed", plugin.0)))?;
    match (record.scope(), project) {
        (PluginScope::App, _) => Ok(HostKey { plugin: plugin.clone(), project: None }),
        (PluginScope::Project, Some(p)) if record.on.contains(p) => {
            Ok(HostKey { plugin: plugin.clone(), project: Some(p.clone()) })
        }
        (PluginScope::Project, Some(_)) => Err(WireError::new(ErrorCode::Refused, "the plugin is off in this project")),
        (PluginScope::Project, None) => Err(WireError::new(ErrorCode::BadParams, "a project plugin names the project")),
    }
}

/// Stops a plugin's backends in these projects (an app plugin's one backend when it is off everywhere).
fn stop_in(s: &State, m: &Plugins, plugin: &PluginId, projects: &[ProjectId], why: StopReason) {
    let Some(row) = m.row(plugin) else { return };
    let scope = row.manifest.as_ref().map(|(mf, _)| mf.scope);
    match scope {
        Some(PluginScope::Project) => {
            for p in projects {
                spawn(s.plugins.hosts.stop(plugin, Some(p), why));
            }
        }
        _ if row.on.is_empty() => spawn(s.plugins.hosts.stop(plugin, None, why)),
        _ => {}
    }
}

/// Tells the owner's clients a plugin changed.
pub(super) fn changed(s: &State, m: &Plugins, plugin: &PluginId) {
    changed_info(s, m, plugin);
}

fn changed_info(s: &State, m: &Plugins, plugin: &PluginId) {
    if let Some(info) = m.row(plugin).as_ref().and_then(|row| info(m, row)) {
        crate::ports::broadcast::<PluginChanged>(s.fanout.as_ref(), &PluginChangedData { plugin: info });
    }
}

fn secrets_info(m: &Plugins) -> SecretsInfo {
    let state = match m.secrets.state() {
        crate::plugins::secret_store::State::Locked => SecretState::Locked,
        _ => SecretState::Ready,
    };
    SecretsInfo { backend: SecretBackend::Keyfile, state }
}

/// An installed plugin as the owner sees it; none for a removed one.
pub(super) fn info(m: &Plugins, row: &PluginRow) -> Option<PluginInfo> {
    let (manifest, _) = row.manifest.as_ref()?;
    let state = match row.state {
        RowState::Ok => PluginState::Ok,
        RowState::NeedsApproval => PluginState::NeedsApproval,
        RowState::Revoked => PluginState::Revoked,
        RowState::Removed => return None,
    };
    let mut hosts: Vec<ViewHost> = manifest.contributes.views.iter().flat_map(|v| v.hosts.iter().copied()).collect();
    hosts.sort();
    hosts.dedup();
    let fields = manifest.contributes.settings.as_ref().map_or(&[][..], |d| d.fields.as_slice());
    let mut grants: Vec<GrantInfo> = Vec::new();
    for (scope, key, _) in m.settings.all_granted(&row.id.0).unwrap_or_default() {
        let project = match &scope {
            Scope::App => None,
            Scope::Project(p) => Some(ProjectId(p.clone())),
        };
        if grants.iter().any(|g| g.key == key && g.project == project) {
            continue;
        }
        let Some(field) = fields.iter().find(|f| f.key == key) else { continue };
        let value = m.settings.saved(&row.id.0, field, project.as_ref().map(|p| p.0.as_str())).ok().flatten();
        grants.push(GrantInfo { key, project, value: value.unwrap_or_default() });
    }
    let setup = manifest.setup.as_ref().filter(|s| !s.steps.is_empty()).map(|s| {
        s.steps
            .iter()
            .map(|st| SetupInfo {
                id: st.id.clone(),
                title: st.title.clone(),
                text: st.text.clone(),
                button: st.button.clone(),
            })
            .collect()
    });
    let data = DataInfo {
        bytes: m.storage.used(&row.id.0).unwrap_or(0) as f64,
        secrets: u32::try_from(m.secrets.count(&row.id.0).unwrap_or(0)).unwrap_or(u32::MAX),
    };
    Some(PluginInfo {
        id: row.id.clone(),
        name: manifest.name.clone(),
        version: row.version.clone(),
        author: manifest.author.clone(),
        icon: manifest.icon,
        description: manifest.description.clone(),
        scope: manifest.scope,
        source: row.source.clone(),
        approved_at: row.approved_at.map(|t| crate::ports::Time(t).rfc3339()).unwrap_or_default(),
        on: row.on.iter().cloned().collect(),
        guests: row.guests.iter().cloned().collect(),
        state,
        revoked_reason: row.revoked_reason.clone(),
        update: None,
        tag_moved: row.tag_moved.clone().map(|commit| TagMoved { commit }),
        guest_aware: manifest.guests.as_ref().is_some_and(|g| g.aware),
        hosts,
        permissions: crate::plugins::words::permissions(manifest),
        grants,
        settings_view: None,
        setup,
        data: Some(data),
    })
}
