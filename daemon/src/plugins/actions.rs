//! Plugin actions: buttons a plugin adds to core's places (§9). Core draws them from `ActionInfo`; the targets each
//! shows on follow from its place and what exists now (the plugin's projects, their terminals, its own views), and its
//! state per target is the backend's (`host.actions.update`). A press is accepted only for a button the daemon shows,
//! counts as the person's gesture, and goes to the backend with `From`, never to a page.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, Weak};
use std::time::Instant;

use agentloft_protocol::{
    ActionChanged, ActionDecl, ActionInfo, ActionPlace, ActionPressParams, ActionState, ActionTarget, ActionTargetKind,
    ActionTargetState, CallFrom, CallPayload, ErrorCode, HostActionsUpdateParams, HostChangedData, PluginId,
    PluginScope, ProjectId, WireError, reason,
};
use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use tokio::sync::watch;

use super::click::Click;
use super::ports::{Actions, Effects, HostKey, Hosts, PluginRecords};
use super::record::PluginRecord;
use crate::ports::{Clock, Fanout, Model, PlacementRecord, Placements, TerminalRecord, broadcast};
use crate::router::ConnectionId;

/// A label a backend sets, at most this many characters (cleaned of controls).
pub const LABEL_MAX: usize = 40;
/// A badge, at most this many characters.
pub const BADGE_MAX: usize = 12;

#[cfg(test)]
#[path = "actions_tests.rs"]
mod tests;

/// The kinds of target a place takes; a manifest's `targets` narrows them, never widens.
pub fn place_kinds(place: ActionPlace) -> &'static [ActionTargetKind] {
    use ActionTargetKind as K;
    match place {
        ActionPlace::TabMenu | ActionPlace::TabSwitch => &[K::Terminal, K::View],
        ActionPlace::TerminalHover => &[K::Terminal],
        ActionPlace::ViewFrame => &[K::View],
        ActionPlace::OverlayToolbar => &[K::Overlay],
        ActionPlace::Palette => &[K::Project],
    }
}

/// What exists now, as the targets are read from it: every terminal, every plugin's placements.
pub struct World<'a> {
    pub terminals: &'a [TerminalRecord],
    pub placements: &'a [PlacementRecord],
}

/// The targets one action shows on in one project (state not applied): every terminal of the project, the plugin's own
/// views there (of the declared view only, when it names one), the project itself, and the typed overlays of the
/// action's `overlayType` that any plugin opened there (a type the action's plugin may use; none without a type).
pub fn targets_in(record: &PluginRecord, decl: &ActionDecl, project: &ProjectId, w: &World) -> Vec<ActionTarget> {
    if !record.on.contains(project) {
        return Vec::new();
    }
    let kinds: Vec<ActionTargetKind> = place_kinds(decl.place)
        .iter()
        .copied()
        .filter(|k| decl.targets.is_empty() || decl.targets.contains(k))
        .collect();
    let mut out = Vec::new();
    for kind in kinds {
        match kind {
            ActionTargetKind::Terminal => {
                out.extend(w.terminals.iter().filter(|t| &t.project == project).map(|t| ActionTarget::Terminal(t.id)))
            }
            ActionTargetKind::View => {
                let mut own: Vec<_> = w
                    .placements
                    .iter()
                    .filter(|p| p.plugin == record.id && !p.settings && p.project.as_ref() == Some(project))
                    .filter(|p| decl.view.as_ref().is_none_or(|v| *v == p.view))
                    .map(|p| p.id)
                    .collect();
                own.sort();
                out.extend(own.into_iter().map(ActionTarget::View));
            }
            ActionTargetKind::Project => out.push(ActionTarget::Project(project.clone())),
            ActionTargetKind::Overlay => {
                let Some(kind) = decl.overlay_type.as_deref().filter(|k| super::views::typed::may_use(record, k))
                else {
                    continue;
                };
                let mut typed: Vec<_> = w
                    .placements
                    .iter()
                    .filter(|p| p.project.as_ref() == Some(project))
                    .filter_map(|p| p.overlay.as_ref().filter(|o| o.kind == kind).map(|o| (p.id, o.clone())))
                    .collect();
                typed.sort_by_key(|(id, _)| *id);
                for (_, data) in typed {
                    let target = ActionTarget::Overlay(data);
                    if !out.contains(&target) {
                        out.push(target);
                    }
                }
            }
        }
    }
    out
}

/// A backend's settings for one action: on every target (per project, or none: everywhere), and per target in one
/// project (a typed overlay's data can be the same in two) with the project of the backend that set it (none: the
/// app's backend).
#[derive(Debug, Clone, Default)]
struct Set {
    all: BTreeMap<Option<ProjectId>, ActionState>,
    per: Vec<PerTarget>,
}

#[derive(Debug, Clone)]
struct PerTarget {
    target: ActionTarget,
    at: ProjectId,
    by: Option<ProjectId>,
    state: ActionState,
}

/// `over`'s fields where it sets one, else `under`'s.
fn merged(under: &ActionState, over: &ActionState) -> ActionState {
    ActionState {
        hidden: over.hidden.or(under.hidden),
        disabled: over.disabled.or(under.disabled),
        pressed: over.pressed.or(under.pressed),
        busy: over.busy.or(under.busy),
        label: over.label.clone().or_else(|| under.label.clone()),
        badge: over.badge.clone().or_else(|| under.badge.clone()),
    }
}

impl Set {
    /// Drops what one backend set: the app's backend set all of it; a project's backend, its project's. True when
    /// anything went.
    fn forget(&mut self, backend: Option<&ProjectId>) -> bool {
        let before = (self.all.len(), self.per.len());
        match backend {
            None => {
                self.all.clear();
                self.per.clear();
            }
            Some(project) => {
                self.all.remove(&Some(project.clone()));
                self.per.retain(|t| t.by.as_ref() != Some(project));
            }
        }
        before != (self.all.len(), self.per.len())
    }

    /// The state on one target: everywhere, then the project's, then the target's own; an empty label or badge is
    /// none (the manifest's label).
    fn on(&self, project: &ProjectId, target: &ActionTarget) -> ActionState {
        let empty = ActionState::default();
        let mut s =
            merged(self.all.get(&None).unwrap_or(&empty), self.all.get(&Some(project.clone())).unwrap_or(&empty));
        if let Some(own) = self.per.iter().find(|t| &t.target == target && &t.at == project) {
            s = merged(&s, &own.state);
        }
        s.label = s.label.filter(|l| !l.is_empty());
        s.badge = s.badge.filter(|b| !b.is_empty());
        s
    }
}

/// Whether a person can press a button in this state.
fn pressable(s: &ActionState) -> bool {
    !s.hidden.unwrap_or(false) && !s.disabled.unwrap_or(false) && !s.busy.unwrap_or(false)
}

type Key = (PluginId, String);

#[derive(Default)]
struct Inner {
    sets: HashMap<Key, Set>,
    /// Each backend as last told: a run that ended unseen (a lag over a restart) is told apart from the one seen.
    seen: HashMap<HostKey, crate::plugins::views::Seen>,
    /// What clients were last told, by action (the snapshot reads it fresh; events say what changed).
    sent: BTreeMap<Key, ActionInfo>,
}

/// The actions runtime.
pub struct Live {
    records: Arc<dyn PluginRecords>,
    model: Arc<dyn Model>,
    placements: Arc<dyn Placements>,
    hosts: Arc<dyn Hosts>,
    fanout: Arc<dyn Fanout>,
    effects: Arc<dyn Effects>,
    clock: Arc<dyn Clock>,
    inner: Mutex<Inner>,
    /// One refresh at a time: its events go out in the order the states were read.
    emit: Mutex<()>,
    ticks: watch::Sender<u64>,
}

fn refused(why: &str) -> WireError {
    WireError::new(ErrorCode::Refused, why)
}

fn bad(why: impl Into<String>) -> WireError {
    WireError::new(ErrorCode::BadParams, why.into())
}

fn words(raw: &str, max: usize, what: &str) -> Result<String, WireError> {
    let clean = crate::label::clean(raw);
    if clean.chars().count() > max {
        return Err(bad(format!("{what} is longer than {max} characters")));
    }
    Ok(clean)
}

/// The backend an action's press goes to: the app host, or the project's.
fn host_key(record: &PluginRecord, project: &ProjectId) -> HostKey {
    let project = match record.scope() {
        PluginScope::App => None,
        PluginScope::Project => Some(project.clone()),
    };
    HostKey { plugin: record.id.clone(), project }
}

impl Live {
    pub fn new(
        records: Arc<dyn PluginRecords>,
        model: Arc<dyn Model>,
        placements: Arc<dyn Placements>,
        hosts: Arc<dyn Hosts>,
        fanout: Arc<dyn Fanout>,
        effects: Arc<dyn Effects>,
        clock: Arc<dyn Clock>,
    ) -> Live {
        Live {
            records,
            model,
            placements,
            hosts,
            fanout,
            effects,
            clock,
            inner: Mutex::default(),
            emit: Mutex::new(()),
            ticks: watch::channel(0).0,
        }
    }

    /// Refreshes on every change to the plugins, the projects and the layouts (terminals and views come and go), while
    /// the runtime lives.
    pub fn follow(self: &Arc<Self>, mut plugins: watch::Receiver<u64>) {
        let Ok(rt) = tokio::runtime::Handle::try_current() else { return };
        let me: Weak<Live> = Arc::downgrade(self);
        let (mut projects, mut layouts) = (self.model.project_changes(), self.model.layout_changes());
        rt.spawn(async move {
            loop {
                tokio::select! {
                    r = plugins.changed() => if r.is_err() { return },
                    r = projects.changed() => if r.is_err() { return },
                    r = layouts.changed() => if r.is_err() { return },
                }
                let Some(me) = me.upgrade() else { return };
                me.refresh();
            }
        });
    }

    /// Clears the state a backend set.
    pub fn ended(&self, key: &HostKey) {
        let cleared = {
            let mut inner = self.inner.lock().expect("actions lock");
            let mut cleared = false;
            for (_, set) in inner.sets.iter_mut().filter(|((p, _), _)| p == &key.plugin) {
                cleared |= set.forget(key.project.as_ref());
            }
            cleared
        };
        if cleared {
            self.refresh();
        }
    }

    /// Every backend's state as it is now, as if just told: what a follower that lagged missed.
    fn resync_hosts(&self) {
        for record in self.records.plugins() {
            for host in self.hosts.status(&record.id) {
                self.host_told(&record.id, &host);
            }
        }
    }

    /// A backend's state: the state its run set is cleared when the run ended, seen or not (row 24).
    fn host_told(&self, plugin: &PluginId, host: &agentloft_protocol::HostStatus) {
        let key = HostKey { plugin: plugin.clone(), project: host.project.clone() };
        let now = crate::plugins::views::Seen::of(host);
        let ended = {
            let mut inner = self.inner.lock().expect("actions lock");
            let missed = inner.seen.get(&key).is_some_and(|before| before.ended_unseen(&now));
            let ended = missed || !now.running();
            inner.seen.insert(key.clone(), now);
            ended
        };
        if ended {
            self.ended(&key);
        }
    }

    /// Clears a backend's state when it stops, crashes or is gone, while the runtime lives.
    pub fn follow_hosts(self: &Arc<Self>, mut changes: tokio::sync::broadcast::Receiver<HostChangedData>) {
        let Ok(rt) = tokio::runtime::Handle::try_current() else { return };
        let me: Weak<Live> = Arc::downgrade(self);
        rt.spawn(async move {
            loop {
                let change = match changes.recv().await {
                    Ok(change) => change,
                    // Some changes were missed: every backend's state now stands for them.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let Some(me) = me.upgrade() else { return };
                        me.resync_hosts();
                        continue;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                };
                let Some(me) = me.upgrade() else { return };
                me.host_told(&change.plugin, &change.host);
            }
        });
    }

    /// Every terminal and every plugin's placements, now.
    fn now(&self) -> (Vec<TerminalRecord>, Vec<PlacementRecord>) {
        let placements = self.records.plugins().iter().flat_map(|r| self.placements.placements_of(&r.id)).collect();
        (self.model.terminal_records(), placements)
    }

    fn world_infos(&self, sets: &HashMap<Key, Set>) -> BTreeMap<Key, (ActionInfo, Vec<ProjectId>)> {
        let (terminals, placements) = self.now();
        let w = World { terminals: &terminals, placements: &placements };
        let mut out = BTreeMap::new();
        for record in self.records.plugins() {
            for decl in &record.manifest.contributes.actions {
                let key = (record.id.clone(), decl.id.clone());
                let empty = Set::default();
                let set = sets.get(&key).unwrap_or(&empty);
                let mut targets = Vec::new();
                for project in &record.on {
                    for target in targets_in(&record, decl, project, &w) {
                        targets.push(ActionTargetState {
                            state: set.on(project, &target),
                            target,
                            project: Some(project.clone()),
                        });
                    }
                }
                let info = ActionInfo {
                    plugin: record.id.clone(),
                    action: decl.id.clone(),
                    place: decl.place,
                    label: decl.label.clone(),
                    icon: decl.icon,
                    targets,
                    only: decl.only,
                };
                out.insert(key, (info, record.on.iter().cloned().collect()));
            }
        }
        out
    }

    /// Reads every action again: `action.changed` for each that changed (an action gone is sent with no targets),
    /// and a tick for the backends' watches. A target that is gone takes its own state with it.
    pub fn refresh(&self) {
        let _one = self.emit.lock().expect("actions emit");
        let mut changed = Vec::new();
        {
            let mut inner = self.inner.lock().expect("actions lock");
            let now = self.world_infos(&inner.sets);
            for (key, set) in inner.sets.iter_mut() {
                let live = now.get(key).map(|(i, _)| &i.targets);
                set.per.retain(|t| {
                    live.is_some_and(|ts| ts.iter().any(|x| x.target == t.target && x.project.as_ref() == Some(&t.at)))
                });
            }
            inner.sets.retain(|key, _| now.contains_key(key));
            let gone: Vec<Key> = inner.sent.keys().filter(|k| !now.contains_key(*k)).cloned().collect();
            for key in gone {
                if let Some(mut info) = inner.sent.remove(&key) {
                    info.targets.clear();
                    changed.push(info);
                }
            }
            for (key, (info, _)) in now {
                if inner.sent.get(&key) != Some(&info) {
                    inner.sent.insert(key, info.clone());
                    changed.push(info);
                }
            }
        }
        if !changed.is_empty() {
            for info in &changed {
                broadcast::<ActionChanged>(self.fanout.as_ref(), info);
            }
            self.ticks.send_modify(|n| *n += 1);
        }
    }

    /// One action's targets in a project, each with its state now.
    fn shown_in(&self, record: &PluginRecord, decl: &ActionDecl, project: &ProjectId) -> Vec<ActionTargetState> {
        let (terminals, placements) = self.now();
        let w = World { terminals: &terminals, placements: &placements };
        let key = (record.id.clone(), decl.id.clone());
        let inner = self.inner.lock().expect("actions lock");
        let empty = Set::default();
        let set = inner.sets.get(&key).unwrap_or(&empty);
        targets_in(record, decl, project, &w)
            .into_iter()
            .map(|target| ActionTargetState { state: set.on(project, &target), target, project: Some(project.clone()) })
            .collect()
    }

    /// The plugin and its action, for a backend's call.
    fn declared(&self, plugin: &PluginId, action: &str) -> Result<(Arc<PluginRecord>, ActionDecl), WireError> {
        let record = self.records.plugin(plugin).ok_or_else(|| refused("no such plugin"))?;
        let decl = record
            .manifest
            .contributes
            .actions
            .iter()
            .find(|a| a.id == action)
            .cloned()
            .ok_or_else(|| bad("the plugin declares no such action"))?;
        Ok((record, decl))
    }

    /// The projects a backend reaches: a project plugin's own, else every one the app plugin is on in (or the one named).
    fn reach(record: &PluginRecord, by: &HostKey, named: Option<&ProjectId>) -> Result<Vec<ProjectId>, WireError> {
        match (&by.project, named) {
            (Some(mine), Some(n)) if mine != n => Err(refused("another project's action")),
            (Some(mine), _) => Ok(vec![mine.clone()]),
            (None, Some(n)) => Ok(vec![n.clone()]),
            (None, None) => Ok(record.on.iter().cloned().collect()),
        }
    }
}

impl Actions for Live {
    fn infos(&self) -> Vec<ActionInfo> {
        let inner = self.inner.lock().expect("actions lock");
        self.world_infos(&inner.sets).into_values().map(|(i, _)| i).collect()
    }

    fn press(
        &self,
        connection: ConnectionId,
        from: CallFrom,
        p: ActionPressParams,
        deadline: Instant,
    ) -> BoxFuture<'static, Result<(), WireError>> {
        let hidden = || refused("that button is not shown");
        let checked = (|| {
            let record = self.records.plugin(&p.plugin).ok_or_else(hidden)?;
            let decl = record.manifest.contributes.actions.iter().find(|a| a.id == p.action).ok_or_else(hidden)?;
            let shown = self.shown_in(&record, decl, &p.project);
            let here = shown.iter().find(|t| t.target == p.target).ok_or_else(hidden)?;
            if here.state.hidden.unwrap_or(false) {
                return Err(hidden());
            }
            if !pressable(&here.state) {
                return Err(refused("that button is disabled now").because(reason::DISABLED));
            }
            Ok(host_key(&record, &p.project))
        })();
        let key = match checked {
            Ok(key) => key,
            Err(e) => return std::future::ready(Err(e)).boxed(),
        };
        // A press is the person's click: a link or a focusing open the backend asks for next may act at once.
        let act = Arc::new(Click::new(self.clock.now()));
        self.effects.gesture(connection, &p.plugin, Some(&act));
        let what = CallPayload::Action { action: p.action, target: p.target };
        let call = self.hosts.call_with(key, what, Some(from), Some(act), deadline);
        async move { call.await.map(|_| ()) }.boxed()
    }

    fn update(&self, by: &HostKey, p: HostActionsUpdateParams) -> Result<(), WireError> {
        let (record, decl) = self.declared(&by.plugin, &p.action)?;
        let mut state = p.state;
        state.label = state.label.map(|l| words(&l, LABEL_MAX, "a label")).transpose()?;
        state.badge = state.badge.map(|b| words(&b, BADGE_MAX, "a badge")).transpose()?;
        let projects = Self::reach(&record, by, p.project.as_ref())?;
        {
            let key = (record.id.clone(), decl.id.clone());
            match p.target {
                Some(target) => {
                    let at: Vec<ProjectId> = projects
                        .iter()
                        .filter(|pr| self.shown_in(&record, &decl, pr).iter().any(|t| t.target == target))
                        .cloned()
                        .collect();
                    if at.is_empty() {
                        return Err(refused("the action does not show on that target"));
                    }
                    let mut inner = self.inner.lock().expect("actions lock");
                    let set = inner.sets.entry(key).or_default();
                    for at in at {
                        match set.per.iter_mut().find(|t| t.target == target && t.at == at) {
                            // A target in a project is that project's: the one backend that serves it set it before.
                            Some(t) => t.state = merged(&t.state, &state),
                            None => set.per.push(PerTarget {
                                target: target.clone(),
                                at,
                                by: by.project.clone(),
                                state: state.clone(),
                            }),
                        }
                    }
                }
                None => {
                    let scope = match (&by.project, p.project) {
                        (Some(mine), _) => Some(mine.clone()),
                        (None, named) => named,
                    };
                    let mut inner = self.inner.lock().expect("actions lock");
                    let all = inner.sets.entry(key).or_default().all.entry(scope).or_default();
                    *all = merged(all, &state);
                }
            }
        }
        self.refresh();
        Ok(())
    }

    fn targets(&self, by: &HostKey, action: &str) -> Result<Vec<ActionTarget>, WireError> {
        let (record, decl) = self.declared(&by.plugin, action)?;
        let projects = Self::reach(&record, by, None)?;
        Ok(projects.iter().flat_map(|pr| self.shown_in(&record, &decl, pr)).map(|t| t.target).collect())
    }

    fn changes(&self) -> watch::Receiver<u64> {
        self.ticks.subscribe()
    }
}

/// The daemon's actions, following its plugins, projects and layouts.
pub fn build(
    deps: &super::hub::Deps,
    registry: &Arc<dyn super::ports::Registry>,
    hosts: Arc<dyn Hosts>,
    effects: Arc<dyn Effects>,
) -> Arc<dyn Actions> {
    let changes = hosts.changes();
    let live = Arc::new(Live::new(
        deps.records.clone(),
        deps.model.clone(),
        deps.placements.clone(),
        hosts,
        deps.fanout.clone(),
        effects,
        deps.clock.clone(),
    ));
    live.follow(registry.changes());
    live.follow_hosts(changes);
    live
}
