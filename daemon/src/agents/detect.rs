//! What each adapter's agent offers: its last `detect` answer, kept in the store, and the check that a start names
//! only what that answer listed.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use agentloft_protocol::{
    AgentDecl, AgentId, AgentInfo, AgentModel, AgentState, AgentsChanged, AgentsListResult, CallPayload, Choice,
    Detected, PluginId,
};

use crate::agents::start::{Adapter, adapter_of, adapters};
use crate::ports::{Records, Time};
use crate::state::State;

/// How long an adapter has to say what its agent offers.
pub const DETECT_WAIT: Duration = Duration::from_millis(agentloft_protocol::AGENT_DETECT_MS as u64);

/// The checks running now and the last one that failed, by adapter: in memory only (a restart checks again). A
/// handler that cannot wait asks for a check here ([`ask`]); [`serve`] runs them.
pub struct Checks {
    inner: Mutex<Inner>,
    asks: tokio::sync::mpsc::UnboundedSender<PluginId>,
    asked: Mutex<Option<tokio::sync::mpsc::UnboundedReceiver<PluginId>>>,
}

impl Default for Checks {
    fn default() -> Checks {
        let (asks, asked) = tokio::sync::mpsc::unbounded_channel();
        Checks { inner: Mutex::default(), asks, asked: Mutex::new(Some(asked)) }
    }
}

#[derive(Default)]
struct Inner {
    running: HashSet<PluginId>,
    failed: HashMap<PluginId, String>,
    asked: HashMap<PluginId, Asked>,
}

impl Checks {
    /// Why the last check of `id` failed, until one answers.
    pub fn failed(&self, id: &PluginId) -> Option<String> {
        self.lock().failed.get(id).cloned()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// An agent as the + menu and Settings › Agents show it: from its adapter's manifest, its last `detect` and whether
/// a check runs now. Every list starts with "Default", which passes nothing.
pub fn info(adapter: &Adapter, kept: Option<&(Detected, i64)>, running: bool, failed: Option<&str>) -> AgentInfo {
    let detected = kept.map(|(d, _)| d);
    let (state, note) = match (running, failed, detected) {
        (true, _, _) => (AgentState::Checking, None),
        (_, Some(why), _) => (AgentState::Failed, Some(why.to_string())),
        (_, None, None) => (AgentState::Checking, None),
        (_, None, Some(d)) if !d.installed => (AgentState::NotInstalled, d.note.clone()),
        // The adapter's own gate (a CLI too old for a flag it needs): its words.
        (_, None, Some(d)) if d.unusable.is_some() => (AgentState::Failed, d.unusable.clone()),
        (_, None, Some(d)) if d.signed_in == Some(false) => (AgentState::NotSignedIn, d.note.clone()),
        (_, None, Some(d)) => (AgentState::Ready, d.note.clone()),
    };
    let mut out = declared(&adapter.decl, adapter.id(), state);
    out.models.extend(detected.map(|d| d.models.clone()).unwrap_or_default().into_iter().filter(|m| m.id != DEFAULT));
    out.efforts.extend(detected.map(|d| d.efforts.clone()).unwrap_or_default().into_iter().filter(|e| e.id != DEFAULT));
    out.version = detected.and_then(|d| d.version.clone());
    out.note = note;
    out.checked_at = kept.map(|(_, at)| Time(*at).rfc3339());
    out
}

/// An agent as its manifest declares it, in `state`, offering only "Default": nothing asked its adapter yet.
fn declared(decl: &AgentDecl, plugin: &PluginId, state: AgentState) -> AgentInfo {
    let default = || Choice { id: DEFAULT.into(), label: "Default".into() };
    AgentInfo {
        id: AgentId(decl.id.clone()),
        plugin: plugin.clone(),
        label: decl.label.clone(),
        mark: decl.mark.clone(),
        state,
        version: None,
        note: None,
        checked_at: None,
        refuses: decl.refuses.clone(),
        isolated: decl.isolated,
        replies: decl.replies,
        models: vec![AgentModel { id: DEFAULT.into(), label: "Default".into(), efforts: Vec::new() }],
        efforts: vec![default()],
        installer: None,
        found: None,
        installing: None,
        path_line: None,
        advice: None,
    }
}

/// Every agent an installed adapter that is on somewhere offers, and every agent a bundled adapter not approved yet
/// would offer, from its manifest alone (its backend never runs before the approval), unless an adapter that is on
/// offers that agent already. An agent whose install is under way stays, though its adapter was turned off everywhere.
pub fn list(state: &State) -> Vec<AgentInfo> {
    let checks = state.detect.lock();
    let mut out: Vec<AgentInfo> = adapters(state)
        .iter()
        .filter(|a| !a.record.on.is_empty() || state.installs.has(a.id()))
        .map(|a| {
            let kept = state.records.detected(a.id());
            info(a, kept.as_ref(), checks.running.contains(a.id()), checks.failed.get(a.id()).map(String::as_str))
        })
        .collect();
    // No plugin manager (a test's core alone): nothing is bundled.
    let bundled = state.plugins.registry.manager().map(|m| m.bundled_waiting()).unwrap_or_default();
    let waiting = bundled.iter().filter_map(|b| {
        b.manifest.contributes.agent.as_ref().map(|decl| declared(decl, &b.id, AgentState::NotApproved))
    });
    for w in waiting {
        if !out.iter().any(|a| a.id == w.id) {
            out.push(w);
        }
    }
    drop(checks);
    let stand_in = state.plugins.knobs.installer.as_ref();
    out.iter_mut().for_each(|a| state.installs.tell(a, stand_in));
    out.sort_by(|a, b| a.label.cmp(&b.label).then_with(|| a.id.cmp(&b.id)));
    out
}

/// [`list`], and whether the person put the question which agents they want off.
pub fn listed(state: &State) -> AgentsListResult {
    AgentsListResult { agents: list(state), not_now: crate::agents::install::not_now(state) }
}

/// Tells the owner's windows the whole list again.
pub fn changed(state: &State) {
    crate::ports::broadcast::<AgentsChanged>(state.fanout.as_ref(), &listed(state));
}

/// Asks adapter `id` what its agent offers and keeps the answer (a failure is kept in memory and shown as `failed`).
/// Only an installed adapter that is on somewhere is asked: a bundled one never runs before it is approved.
pub async fn refresh(state: &State, id: &PluginId) {
    // An installed agent may wait for just this adapter to come on.
    state.installs.ticked();
    let Some(adapter) = adapter_of(state, id) else { return };
    if adapter.record.on.is_empty() {
        // Off everywhere: it leaves the list.
        changed(state);
        return;
    }
    if !state.detect.lock().running.insert(id.clone()) {
        return;
    }
    changed(state);
    let failed = match detect(state, &adapter).await {
        Ok(detected) => {
            state.records.set_detected(id, &detected, state.clock.now().0).err().map(|e| format!("not kept: {e:?}"))
        }
        Err(why) => Some(why),
    };
    {
        let mut checks = state.detect.lock();
        checks.running.remove(id);
        match failed {
            Some(why) => checks.failed.insert(id.clone(), why),
            None => checks.failed.remove(id),
        };
    }
    changed(state);
}

async fn detect(state: &State, adapter: &Adapter) -> Result<Detected, String> {
    let wait = DETECT_WAIT;
    let call =
        state.plugins.hosts.call(adapter.key(), CallPayload::AgentDetect {}, None, std::time::Instant::now() + wait);
    match tokio::time::timeout(wait, call).await {
        Ok(Ok(v)) => serde_json::from_value::<Detected>(v).map_err(|e| format!("an answer core cannot read: {e}")),
        Ok(Err(e)) => Err(e.message),
        Err(_) => Err("no answer in time".into()),
    }
}

/// The last quiet check of each adapter: when it began and what it said (none: it failed).
type Asked = Arc<tokio::sync::Mutex<Option<(Instant, Option<Detected>)>>>;

/// [`refresh`] without "checking" in the windows, for a check nobody asked for: they hear only of another answer. A check that
/// began at most `age` ago answers for this one, also one that still runs.
async fn ask_quietly(state: &State, adapter: &Adapter, age: Duration) -> Option<Detected> {
    let called = Instant::now();
    let asked: Asked = state.detect.lock().asked.entry(adapter.id().clone()).or_default().clone();
    let mut last = asked.lock().await;
    if let Some((_, said)) = last.as_ref().filter(|(began, _)| *began + age >= called) {
        return said.clone();
    }
    let began = Instant::now();
    let said = detect(state, adapter).await.ok();
    if let Some(now) = &said {
        let before = cached(state.records.as_ref(), adapter.id());
        if state.records.set_detected(adapter.id(), now, state.clock.now().0).is_ok() && before.as_ref() != Some(now) {
            changed(state);
        }
    }
    *last = Some((began, said.clone()));
    said
}

/// How often an agent whose person has not signed in is asked about again, and for how long that often.
const SIGN_IN_EVERY: Duration = Duration::from_secs(5);
const SIGN_IN_SOON: u32 = 120;
/// Nobody signs in on a new tab's screen, in a browser and back, faster than this.
const SIGN_IN_TAKES: Duration = Duration::from_secs(3);

/// The check made for one run of an agent (ADR 0082), begun with the run: how long after that its answer came, and the
/// answer.
pub struct RunCheck(tokio::task::JoinHandle<(Duration, Option<Detected>)>);

impl RunCheck {
    pub fn begin(state: &Arc<State>, adapter: &Adapter) -> RunCheck {
        let (s, a, started) = (state.clone(), adapter.clone(), Instant::now());
        RunCheck(tokio::spawn(async move {
            let said = ask_quietly(&s, &a, Duration::ZERO).await;
            (started.elapsed(), said)
        }))
    }
}

/// Whether a guest may see a run, by the answer of its own check, which came `after` its start. Only a yes that came before
/// anybody can have signed in on that screen counts, whatever the agent said earlier: a check that asks before the sign-in
/// may still answer after it.
fn may_be_shown(adapter: &PluginId, after: Duration, said: Option<&Detected>) -> bool {
    after < SIGN_IN_TAKES && said.is_some_and(|d| is_signed_in(adapter, d))
}

/// Whether `d` says that the agent is signed in. An adapter may not know: for the agents agentloft installs that is no yes;
/// for another plugin's it is, or no tab of it could ever be shared.
fn is_signed_in(adapter: &PluginId, d: &Detected) -> bool {
    d.signed_in.unwrap_or_else(|| crate::agents::install::of_plugin(adapter).is_none())
}

/// Follows run `run` of `id`, which no guest sees yet: they do if its own `check` allows it, and else never. An agent that is
/// not signed in is asked about until it is or the run ends, for the person's windows alone: they show it as ready as soon as
/// it is. Only the adapter's yes or no is read, never the screen.
pub async fn follow_sign_in(
    state: std::sync::Weak<State>,
    adapter: Adapter,
    id: agentloft_protocol::TerminalId,
    run: u32,
    check: RunCheck,
) {
    let Ok((after, mut said)) = check.0.await else { return };
    if may_be_shown(adapter.id(), after, said.as_ref()) {
        let Some(s) = state.upgrade() else { return };
        s.records.show_run(id, run, true);
    }
    for n in 1.. {
        if said.is_some_and(|d| is_signed_in(adapter.id(), &d)) {
            return;
        }
        tokio::time::sleep(if n < SIGN_IN_SOON { SIGN_IN_EVERY } else { SIGN_IN_EVERY * 12 }).await;
        let Some(s) = state.upgrade() else { return };
        if !s.terminal(id).is_some_and(|l| l.run == run && l.exited().is_none()) {
            return;
        }
        // One check for all the tabs that wait: a plugin may start only so many programs a minute, and a start needs one.
        said = ask_quietly(&s, &adapter, SIGN_IN_EVERY).await;
    }
}

/// Refreshes every adapter that is on somewhere, side by side.
pub async fn refresh_all(state: &State) {
    let ids: Vec<PluginId> =
        adapters(state).iter().filter(|a| !a.record.on.is_empty()).map(|a| a.id().clone()).collect();
    futures_util::future::join_all(ids.iter().map(|id| refresh(state, id))).await;
}

/// Asks for [`refresh`] of `id` without waiting for it: an approval, an enable or a setting saved changes what an
/// adapter's agent offers. Run by [`serve`]; nothing runs before it starts.
pub fn ask(state: &State, id: &PluginId) {
    let _ = state.detect.asks.send(id.clone());
}

/// Checks every adapter that is on, then each one asked for, while the daemon lives. Started once the daemon serves
/// the backends' links (a check starts an adapter's backend).
pub async fn serve(state: std::sync::Weak<State>) {
    let Some(mut asked) = state.upgrade().and_then(|s| s.detect.asked.lock().ok()?.take()) else { return };
    if let Some(s) = state.upgrade() {
        recheck_when_ready(&s);
        tokio::spawn(async move { tokio::join!(crate::agents::install::look(&s), refresh_all(&s)) });
    }
    while let Some(id) = asked.recv().await {
        let Some(s) = state.upgrade() else { return };
        tokio::spawn(async move { refresh(&s, &id).await });
    }
}

/// Checks again an adapter whose last check failed once one of its backends is ready: a check made while it was
/// stopping or restarting (a granted setting restarts it) is not left failed. Subscribed before it returns.
pub fn recheck_when_ready(state: &std::sync::Arc<State>) -> tokio::task::JoinHandle<()> {
    let mut changes = state.plugins.hosts.changes();
    let state = std::sync::Arc::downgrade(state);
    tokio::spawn(async move {
        loop {
            let changed = match changes.recv().await {
                Ok(changed) => changed,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
            };
            let Some(s) = state.upgrade() else { return };
            let failed = s.detect.failed(&changed.plugin).is_some();
            let checking = s.detect.lock().running.contains(&changed.plugin);
            if changed.host.state == agentloft_protocol::HostState::Ready && failed && !checking {
                tokio::spawn(async move { refresh(&s, &changed.plugin).await });
            }
        }
    })
}

/// The id every list starts with: it passes nothing to the agent (its own choice).
pub const DEFAULT: &str = "default";

/// Why a choice was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NotListed {
    Model(String),
    Effort(String),
    Mode(String),
}

/// The named mode to open with, which must be in the adapter's list.
pub fn mode(detected: Option<&Detected>, asked: Option<String>) -> Result<Option<String>, NotListed> {
    let Some(m) = asked else { return Ok(None) };
    match detected.is_some_and(|d| d.modes.iter().any(|x| x.id == m)) {
        true => Ok(Some(m)),
        false => Err(NotListed::Mode(m)),
    }
}

/// The model and effort to start with, from the adapter's last `detect`: none (or `default`) is always allowed
/// and passes nothing; a named one must be in its lists (an effort in its model's own list when that model has one),
/// and with no `detect` kept yet nothing named is.
pub fn choice(
    detected: Option<&Detected>,
    model: Option<&str>,
    effort: Option<&str>,
) -> Result<(Option<String>, Option<String>), NotListed> {
    let named = |v: Option<&str>| v.filter(|v| *v != DEFAULT).map(str::to_string);
    let (model, effort) = (named(model), named(effort));
    let listed_model = match &model {
        Some(m) => Some(
            detected.and_then(|d| d.models.iter().find(|x| &x.id == m)).ok_or_else(|| NotListed::Model(m.clone()))?,
        ),
        None => None,
    };
    if let Some(e) = &effort {
        let offered = match listed_model {
            Some(m) if !m.efforts.is_empty() => &m.efforts,
            _ => match detected {
                Some(d) => &d.efforts,
                None => return Err(NotListed::Effort(e.clone())),
            },
        };
        if !offered.iter().any(|x| &x.id == e) {
            return Err(NotListed::Effort(e.clone()));
        }
    }
    Ok((model, effort))
}

/// An adapter's kept `detect` answer.
pub fn cached(records: &dyn Records, adapter: &PluginId) -> Option<Detected> {
    records.detected(adapter).map(|(d, _)| d)
}

#[cfg(test)]
mod tests {
    use agentloft_protocol::{AgentModel, Choice};

    use super::*;

    fn c(id: &str) -> Choice {
        Choice { id: id.into(), label: id.into() }
    }

    fn detected() -> Detected {
        Detected {
            installed: true,
            version: None,
            signed_in: Some(true),
            models: vec![
                AgentModel { id: "opus".into(), label: "Opus".into(), efforts: vec![c("high"), c("max")] },
                AgentModel { id: "plain".into(), label: "Plain".into(), efforts: vec![] },
            ],
            efforts: vec![c("low"), c("high")],
            modes: vec![c("code")],
            note: None,
            unusable: None,
        }
    }

    /// A yes counts for a run when it came before anybody can have signed in on its screen; no answer is no yes.
    #[test]
    fn a_run_shows_only_by_a_yes_that_is_not_its_own_doing() {
        let (bundled, other) = (PluginId("agentloft.claude".into()), PluginId("some.agent".into()));
        let said = |signed_in| Some(Detected { signed_in, ..detected() });
        let shows = |plugin, after, said: Option<Detected>| may_be_shown(plugin, after, said.as_ref());
        let late = SIGN_IN_TAKES;
        assert!(shows(&bundled, Duration::ZERO, said(Some(true))), "signed in as it began");
        assert!(!shows(&bundled, late, said(Some(true))), "signed in since, for all that is known");
        assert!(!shows(&bundled, Duration::ZERO, said(Some(false))));
        assert!(!shows(&bundled, Duration::ZERO, None), "it failed, or did not answer");
        assert!(!shows(&bundled, Duration::ZERO, said(None)), "not known");
        assert!(shows(&other, Duration::ZERO, said(None)), "or no tab of it could ever be shared");
        assert!(!shows(&other, late, said(None)));
    }

    #[test]
    fn an_unlisted_mode_is_refused() {
        let d = detected();
        assert_eq!(mode(Some(&d), None), Ok(None));
        assert_eq!(mode(Some(&d), Some("code".into())), Ok(Some("code".into())));
        assert_eq!(mode(Some(&d), Some("CLAUDE_X=1".into())), Err(NotListed::Mode("CLAUDE_X=1".into())));
        assert_eq!(mode(None, Some("code".into())), Err(NotListed::Mode("code".into())), "none without a detect");
    }

    /// Only what `detect` listed reaches an adapter; none and `default` always pass, as nothing.
    #[test]
    fn an_unlisted_model_is_refused() {
        let d = detected();
        assert_eq!(choice(Some(&d), None, None), Ok((None, None)));
        assert_eq!(choice(None, Some(DEFAULT), Some(DEFAULT)), Ok((None, None)), "no detect yet: the agent's own");
        assert_eq!(choice(Some(&d), Some("opus"), Some("max")), Ok((Some("opus".into()), Some("max".into()))));
        assert_eq!(choice(Some(&d), Some("plain"), Some("low")), Ok((Some("plain".into()), Some("low".into()))));
        assert_eq!(choice(Some(&d), None, Some("high")), Ok((None, Some("high".into()))));
        assert_eq!(choice(Some(&d), Some("gpt-4"), None), Err(NotListed::Model("gpt-4".into())));
        assert_eq!(choice(Some(&d), Some("opus"), Some("low")), Err(NotListed::Effort("low".into())), "not opus's");
        assert_eq!(choice(Some(&d), None, Some("max")), Err(NotListed::Effort("max".into())));
        assert_eq!(choice(None, Some("opus"), None), Err(NotListed::Model("opus".into())), "nothing named without one");
        for bad in ["--model", "opus --effort max", "", " opus"] {
            assert!(choice(Some(&d), Some(bad), None).is_err(), "{bad:?}");
            assert!(choice(Some(&d), None, Some(bad)).is_err(), "{bad:?}");
        }
    }
}
