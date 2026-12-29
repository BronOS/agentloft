//! Plugin commands: `aloft <name>` runs a plugin's command in its backend, for the caller the daemon attests (`From`).
//! The caller is an agent (its terminal's project), the local shell (`--project`, or the project whose folder holds
//! `cwd`), a plugin's child (its own project) or an owner connection (which names the project). 30 s, 4 at once a
//! plugin; stdin, stdout and stderr 1 MiB each, refused above it, never cut. `command.abort` (Ctrl+C) gives a run up:
//! the backend hears `abort`.

use std::collections::{BTreeSet, HashMap};
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};

use agentloft_protocol::{
    CallFrom, CallPayload, CommandAbort, CommandCaller, CommandInfo, CommandList, CommandListResult, CommandRun,
    CommandRunParams, CommandRunResult, Empty, ErrorCode, FromPrincipal, GuestAccess, PluginId, PluginScope, ProjectId,
    WireError,
};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use futures_util::FutureExt;
use tokio::sync::oneshot;

use crate::access::{AgentOrigin, Grant, Identity};
use crate::plugins::fetch::Slots;
use crate::plugins::ports::HostKey;
use crate::router::{Call, ConnectionId, HandlerError, Limit, Router};
use crate::state::State;

/// A command's time, start to answer.
pub const COMMAND_LIMIT: Limit = Limit::taking(30);
/// Runs of one plugin's commands at once.
pub const COMMANDS_AT_ONCE: usize = 4;
/// The most of stdin, stdout or stderr, in bytes.
pub const COMMAND_IO_MAX: usize = 1 << 20;

static AT_ONCE: LazyLock<Slots> = LazyLock::new(|| Slots::new(COMMANDS_AT_ONCE));

/// A run, as `command.abort` names it: the daemon's state, the caller's connection, the caller's run id.
type RunKey = (usize, ConnectionId, u32);

/// The runs that may still be given up.
static RUNS: LazyLock<Mutex<HashMap<RunKey, oneshot::Sender<()>>>> = LazyLock::new(Mutex::default);

pub fn register(r: &mut Router<State>) {
    r.add_later::<CommandRun>(COMMAND_LIMIT, |s, call, p| {
        let s = s.clone();
        async move { run(&s, call, p).await.map_err(HandlerError) }.boxed()
    });
    // A run already answered (or never started) needs nothing.
    r.add::<CommandAbort>(|s, c, p| {
        let tx = RUNS.lock().expect("runs lock").remove(&(state_key(s), c.connection, p.run));
        if let Some(tx) = tx {
            let _ = tx.send(());
        }
        Ok(Empty {})
    });
    // An agent acting for a guest lists only the commands of plugins that guest may see.
    r.add::<CommandList>(|s, c, _| {
        let only = acting_for(s, &c.identity).map_err(HandlerError)?.map(|g| g.plugins);
        let mut commands: Vec<CommandInfo> = s
            .plugins
            .work
            .records()
            .iter()
            .filter(|r| only.as_ref().is_none_or(|seen| seen.contains(&r.id)))
            .flat_map(|r| {
                r.manifest.contributes.commands.iter().map(|c| CommandInfo {
                    name: c.name.clone(),
                    plugin: r.id.clone(),
                    description: Some(c.summary.clone()),
                })
            })
            .collect();
        commands.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(CommandListResult { commands })
    });
}

fn state_key(s: &State) -> usize {
    std::ptr::from_ref(s) as usize
}

/// Ends a run's entry in [`RUNS`] however the run ends.
struct Registered(RunKey);

impl Drop for Registered {
    fn drop(&mut self) {
        RUNS.lock().expect("runs lock").remove(&self.0);
    }
}

async fn run(s: &Arc<State>, call: Call, p: CommandRunParams) -> Result<CommandRunResult, WireError> {
    let registry = &s.plugins.registry;
    let plugin = registry.command(&p.name).ok_or_else(no_such_command)?;
    let record = registry.record(&plugin).ok_or_else(no_such_command)?;
    let decl = record.manifest.contributes.commands.iter().find(|c| c.name == p.name).ok_or_else(no_such_command)?;
    if !Path::new(&p.cwd).is_absolute() {
        return Err(bad_params("cwd is an absolute folder"));
    }
    let (principal, kind, project) = caller(s, &call.identity, &p)?;
    let guest = for_a_guest(s, &call.identity, &plugin)?;
    if !decl.callers.is_empty() && !decl.callers.contains(&kind) {
        return Err(refused("this command is not for this caller"));
    }
    if !record.on.contains(&project) {
        return Err(refused("the plugin is not on in this project").because("notOn"));
    }
    if let Some(stdin) = &p.stdin {
        let bytes = STANDARD.decode(stdin).map_err(|_| bad_params("stdin is base64"))?;
        if bytes.len() > COMMAND_IO_MAX {
            return Err(too_big("stdin is over 1 MiB"));
        }
    }
    // Per daemon (a test runs many side by side), per plugin.
    let _slot = AT_ONCE.try_take(&format!("{}\u{0}{}", state_key(s), plugin.0)).ok_or_else(|| {
        let mut e =
            WireError::new(ErrorCode::Limited, format!("{COMMANDS_AT_ONCE} of this plugin's commands are running"));
        e.retry_ms = Some(1000);
        e.because("busy")
    })?;
    let (abort_tx, abort_rx) = oneshot::channel();
    let run_key = (state_key(s), call.connection, p.run);
    {
        let mut runs = RUNS.lock().expect("runs lock");
        if runs.contains_key(&run_key) {
            return Err(bad_params("this run id is in use"));
        }
        runs.insert(run_key, abort_tx);
    }
    let _registered = Registered(run_key);
    let key = HostKey {
        plugin: plugin.clone(),
        project: (record.manifest.scope == PluginScope::Project).then(|| project.clone()),
    };
    let client = matches!(call.identity, Identity::Owner { .. }).then_some(call.connection.0);
    // Only `aloft` can go on with a command, in its caller's own place: any other caller would only be handed the values.
    let goes_on = matches!(kind, CommandCaller::Agent | CommandCaller::LocalShell).then(|| p.argv.clone());
    let from =
        CallFrom { principal, client, project: Some(project), chain: Vec::new(), guest, handed: None, agent: None };
    let what = CallPayload::Command { run: p.run, name: p.name, argv: p.argv, stdin: p.stdin, cwd: p.cwd };
    let deadline = std::time::Instant::now() + call.deadline.saturating_duration_since(tokio::time::Instant::now());
    let answer = tokio::select! {
        answer = s.plugins.hosts.call(key, what, Some(from), deadline) => answer?,
        // Dropping the call above tells the backend `abort`.
        _ = abort_rx => return Err(WireError::new(ErrorCode::Cancelled, "the command was aborted")),
    };
    let result: CommandRunResult = serde_json::from_value(answer)
        .map_err(|_| WireError::new(ErrorCode::Failed, "the command answered no { stdout, stderr, code }"))?;
    if let Some(on) = &result.run {
        let argv = goes_on.ok_or_else(|| refused("only an agent or a shell can go on with a command of its own"))?;
        on.check(&argv).map_err(|why| WireError::new(ErrorCode::Failed, format!("the plugin's answer: {why}")))?;
    }
    for out in [&result.stdout, &result.stderr] {
        let bytes = STANDARD
            .decode(out)
            .map_err(|_| WireError::new(ErrorCode::Failed, "the command's output is not base64"))?;
        if bytes.len() > COMMAND_IO_MAX {
            return Err(WireError::new(ErrorCode::Failed, "the command's output is over 1 MiB").because("tooBig"));
        }
    }
    Ok(result)
}

/// Who runs the command, as the daemon attests it, and in which project.
fn caller(
    s: &State,
    who: &Identity,
    p: &CommandRunParams,
) -> Result<(FromPrincipal, CommandCaller, ProjectId), WireError> {
    let by_cwd = || {
        p.project.clone().or_else(|| project_holding(s, Path::new(&p.cwd))).ok_or_else(|| {
            refused("no project's folder holds this folder: name one with --project").because("noProject")
        })
    };
    match who {
        Identity::Owner { .. } => {
            let project = p.project.clone().ok_or_else(|| bad_params("an owner's run names the project"))?;
            Ok((FromPrincipal::Owner, CommandCaller::Owner, project))
        }
        Identity::LocalShell => Ok((FromPrincipal::LocalShell, CommandCaller::LocalShell, by_cwd()?)),
        Identity::Agent { terminal } => {
            let record = s.model.terminal_records().into_iter().find(|t| t.id == *terminal);
            let project = record.map(|t| t.project).ok_or_else(|| refused("the terminal is gone"))?;
            Ok((FromPrincipal::Agent { terminal: *terminal }, CommandCaller::Agent, project))
        }
        Identity::PluginChild { id, project, .. } => {
            let project = match project {
                Some(own) => own.clone(),
                // An app plugin's program reaches only a project its own plugin is on in.
                None => {
                    let named = by_cwd()?;
                    let on = s.plugins.registry.record(id).is_some_and(|r| r.on.contains(&named));
                    if !on {
                        return Err(refused("the calling plugin is not on in this project").because("notOn"));
                    }
                    named
                }
            };
            Ok((FromPrincipal::Plugin { plugin: id.clone() }, CommandCaller::Plugin, project))
        }
        Identity::Guest { .. } | Identity::Plugin { .. } => {
            Err(refused("only a person, an agent or a plugin's program runs a command"))
        }
    }
}

/// The guest an agent acts for, when a guest's work started it: what that guest may reach now (read at each call,
/// never kept), or refused once the guest is gone. Any other caller acts for itself (`None`).
fn acting_for(s: &State, who: &Identity) -> Result<Option<ForAGuest>, WireError> {
    let Identity::Agent { .. } = who else { return Ok(None) };
    match s.model.grant(who) {
        Some(Grant::Agent { origin: AgentOrigin::Guest { guest, access }, project, .. }) => {
            match s.model.grant(&Identity::Guest { id: guest }) {
                Some(Grant::Guest { project: theirs, plugins, .. }) if theirs == project => {
                    Ok(Some(ForAGuest { access, plugins }))
                }
                _ => Err(refused("the guest this agent acts for is gone").because("revoked")),
            }
        }
        // The grant already refuses an agent of no known origin; this never lets one through either.
        Some(Grant::Agent { origin: AgentOrigin::Unknown, .. }) | None => {
            Err(refused("this agent's origin is not known"))
        }
        Some(_) => Ok(None),
    }
}

/// A guest an agent acts for: how it was let in, and the plugins in its closure.
struct ForAGuest {
    access: GuestAccess,
    plugins: BTreeSet<PluginId>,
}

/// An agent a guest's work started runs only a plugin in that guest's closure, and the backend is told the guest.
fn for_a_guest(s: &State, who: &Identity, plugin: &PluginId) -> Result<Option<GuestAccess>, WireError> {
    match acting_for(s, who)? {
        None => Ok(None),
        Some(g) if g.plugins.contains(plugin) => Ok(Some(g.access)),
        Some(_) => Err(refused("this agent acts for a guest, who may not use this plugin").because("notVisible")),
    }
}

/// The project whose folder holds `cwd`: the deepest one when folders nest.
/// A folder named through a link (macOS: `/var` → `/private/var`) is looked up as it resolves too, since a project's
/// folder is stored resolved; the caller names `cwd` itself either way, so this widens nothing.
fn project_holding(s: &State, cwd: &Path) -> Option<ProjectId> {
    let projects: Vec<_> = s
        .model
        .snapshot(s.live_status().as_ref(), &mut || 0)
        .projects
        .into_iter()
        .filter_map(|p| s.model.project(&p.id))
        .collect();
    let holding = |cwd: &Path| {
        projects
            .iter()
            .filter(|p| cwd.starts_with(&p.folder))
            .max_by_key(|p| p.folder.components().count())
            .map(|p| p.id.clone())
    };
    holding(cwd).or_else(|| holding(&std::fs::canonicalize(cwd).ok()?))
}

fn refused(message: &str) -> WireError {
    WireError::new(ErrorCode::Refused, message)
}

/// A name no installed plugin's command has: a missing target, told apart from a refused grant by its reason.
fn no_such_command() -> WireError {
    refused("no such command").because("notFound")
}

fn bad_params(message: &str) -> WireError {
    WireError::new(ErrorCode::BadParams, message)
}

fn too_big(message: &str) -> WireError {
    WireError::new(ErrorCode::Limited, message).because("tooBig")
}

#[cfg(test)]
#[path = "commands_tests.rs"]
mod tests;
