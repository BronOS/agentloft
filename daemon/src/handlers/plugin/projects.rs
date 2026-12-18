//! The projects a plugin is on in, as it sees them: name, folder, open, shown. A project backend sees its own project
//! only. `watch` signals the whole list first, then again whenever it changes (enablement, presence, a project
//! renamed, opened or closed), each as `ListSignal::Snapshot`.

use std::sync::Arc;

use agentloft_protocol::{
    Empty, ErrorCode, HostProjectsList, HostProjectsListResult, HostProjectsWatch, ListSignal, ProjectSummary, SubId,
    SubResult, WireError, reason,
};
use futures_util::FutureExt;

use super::files::host_of;
use crate::plugins::ports::HostKey;
use crate::plugins::presence;
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<HostProjectsList>(|s, c, _: Empty| {
        let key = host_of(&c.identity).map_err(HandlerError)?;
        Ok(HostProjectsListResult { projects: projects(s, &key) })
    });
    r.add_later::<HostProjectsWatch>(Limit::DEFAULT, |s, call, _: Empty| {
        let s = s.clone();
        async move { watch(&s, &call).map_err(HandlerError) }.boxed()
    });
}

/// The projects `key`'s plugin is on in (a project backend's own only), by name.
fn projects(s: &State, key: &HostKey) -> Vec<ProjectSummary> {
    let Some(record) = s.plugins.registry.record(&key.plugin) else { return Vec::new() };
    let shown = presence::shown(s);
    let mut list: Vec<ProjectSummary> = record
        .on
        .iter()
        .filter(|p| key.project.as_ref().is_none_or(|own| own == *p))
        .filter_map(|p| s.model.project(p))
        .map(|p| ProjectSummary {
            shown: shown.contains(&p.id),
            folder: Some(p.folder.to_string_lossy().into_owned()),
            open: p.open,
            name: p.name,
            id: p.id,
        })
        .collect();
    list.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.0.cmp(&b.id.0)));
    list
}

fn watch(s: &Arc<State>, call: &crate::router::Call) -> Result<SubResult, WireError> {
    let key = host_of(&call.identity)?;
    let subs = s.plugins.hosts.subs(&key).ok_or_else(|| {
        WireError::new(ErrorCode::Unavailable, "the backend is not running").because(reason::BACKEND_DOWN)
    })?;
    let (sub_tx, sub_rx) = tokio::sync::oneshot::channel::<SubId>();
    let state = s.clone();
    let (mut records, mut presence, mut model) =
        (s.plugins.registry.changes(), s.presence(), s.model.project_changes());
    let task = tokio::spawn(async move {
        let Ok(sub) = sub_rx.await else { return };
        let mut last = None;
        loop {
            let now = projects(&state, &key);
            if last.as_ref() != Some(&now) {
                let snapshot = ListSignal::Snapshot(serde_json::to_value(&now).unwrap_or_default());
                state.plugins.hosts.signal(&key, sub, serde_json::to_value(snapshot).unwrap_or_default());
                last = Some(now);
            }
            tokio::select! {
                r = records.changed() => if r.is_err() { return },
                r = presence.changed() => if r.is_err() { return },
                // A rename, an open or a close.
                r = model.changed() => if r.is_err() { return },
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

#[cfg(test)]
#[path = "projects_tests.rs"]
mod tests;
