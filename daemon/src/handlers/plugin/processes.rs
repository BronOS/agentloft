//! A plugin's programs (`ctx.processes`): `spawn` with byte streams, `exec` to the end with its output capped,
//! `kill` (the program's whole tree) and `which`. A program runs only from the plugin's approved run list: a name is
//! found on the login shell's PATH, an absolute entry as it is, and neither inside a project, the plugin's data or a
//! writable grant. Its environment is an allowlist plus its child token (`AGENTLOFT_TOKEN`: `aloft` inside it acts as
//! that plugin's child), its `cwd` a folder of a grant (the plugin's data folder by default). A live program holds its
//! backend up; the backend's end kills it. A guest's cause starts none: the router refuses it (`process.spawn`).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use agentloft_protocol::{
    Access, ChildId, Empty, ErrorCode, FileRoot, HandleOutcome, HostProcessesExec, HostProcessesExecParams,
    HostProcessesExecResult, HostProcessesKill, HostProcessesSpawn, HostProcessesSpawnParams, HostProcessesSpawnResult,
    HostProcessesWhich, HostProcessesWhichResult, KillSignal, ProjectId, RootPath, SubId, WireError, reason,
};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use futures_util::FutureExt;
use tokio::io::AsyncWriteExt;

use super::files::host_of;
use crate::access::Identity;
use crate::plugins::ports::{HoldGuard, HoldKind, HostKey};
use crate::plugins::procs::children::{EXEC_MAX, Program};
use crate::plugins::procs::env::{BaseEnv, absolute, child_env, entries, which};
use crate::plugins::record::PluginRecord;
use crate::router::{Call, HandlerError, Limit, Router};
use crate::state::State;

/// After a spawned program exits, how long its output may still drain (a child of its own may hold it open).
const DRAIN_AFTER_EXIT: std::time::Duration = std::time::Duration::from_secs(5);

pub fn register(r: &mut Router<State>) {
    r.add_later::<HostProcessesSpawn>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move { spawn(&s, &call, p).await.map_err(HandlerError) }.boxed()
    });
    r.add_later::<HostProcessesExec>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move { exec(&s, &call, p).await.map_err(HandlerError) }.boxed()
    });
    r.add::<HostProcessesKill>(|s, c, p| {
        let key = host_of(&c.identity).map_err(HandlerError)?;
        let (children, _) = s.plugins.work.programs().map_err(HandlerError)?;
        children.kill(&key, p.child, p.signal.unwrap_or(KillSignal::Term)).map_err(HandlerError)?;
        Ok(Empty {})
    });
    r.add_later::<HostProcessesWhich>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move {
            let key = host_of(&call.identity).map_err(HandlerError)?;
            let record = record_of(&s, &key).map_err(HandlerError)?;
            let base = base_of(&s, &record).await;
            let fenced = fenced(&s, &record);
            let granted = setting_programs(&s, &key, None);
            let path = match resolve(&record, &granted, &p.name, &base, &fenced) {
                Ok(path) => Some(path.to_string_lossy().into_owned()),
                Err(e) if e.reason.as_deref() == Some("notFound") => None,
                Err(e) => return Err(HandlerError(e)),
            };
            Ok(HostProcessesWhichResult { path })
        }
        .boxed()
    });
}

fn refused(message: &str) -> WireError {
    WireError::new(ErrorCode::Refused, message)
}

fn record_of(s: &State, key: &HostKey) -> Result<Arc<PluginRecord>, WireError> {
    s.plugins.registry.record(&key.plugin).ok_or_else(|| refused("no such plugin"))
}

/// What `record`'s programs start from. `~/.local/bin` is on the PATH of the bundled adapters alone, which find the agents
/// there; any other plugin finds what the person's shell does.
pub(crate) async fn base_of(s: &State, record: &PluginRecord) -> Arc<BaseEnv> {
    let base = s.plugins.work.base_env().await;
    match crate::agents::install::of_plugin(&record.id) {
        Some(_) => Arc::new(base.for_agents()),
        None => base,
    }
}

/// Where no program may run from: every project's folder, the plugin's data folders and every folder a setting lets
/// it write (ADR 0026: never a folder the plugin may write).
pub(crate) fn fenced(s: &State, record: &PluginRecord) -> Vec<PathBuf> {
    let registry = &s.plugins.registry;
    // A project that is the home folder itself, or holds it, has the person's shell files in it: fencing it keeps nothing
    // out that these could not bring, and it would hide the agents in `~/.local/bin` from their own bundled adapters.
    let home = crate::agents::install::of_plugin(&record.id).and_then(|_| std::env::var_os("HOME")).map(PathBuf::from);
    let mut out: Vec<PathBuf> = s
        .model
        .snapshot(s.live_status().as_ref(), &mut || 0)
        .projects
        .iter()
        .filter_map(|p| s.model.project(&p.id))
        .map(|p| p.folder)
        .filter(|folder| !home.as_ref().is_some_and(|h| h.starts_with(folder)))
        .collect();
    out.extend(registry.data_dir(&record.id, None));
    out.extend(record.on.iter().filter_map(|p| registry.data_dir(&record.id, Some(p))));
    let writable = record.manifest.capabilities.files.iter().filter(|f| f.access == Access::Write);
    for key in writable.filter_map(|f| f.root.strip_prefix("$setting:")) {
        let scopes = std::iter::once(None).chain(record.on.iter().map(Some));
        out.extend(
            scopes.filter_map(|p| registry.setting_root(&record.id, p, key)).filter(|g| g.write).map(|g| g.path),
        );
    }
    out
}

/// The programs a plugin's `program` and `argv` settings grant in `project` (its own value, else the app's), by key:
/// what the owner saved with `plugin.settings.grant`. None while the registry has no manager.
pub(crate) fn setting_programs(s: &State, key: &HostKey, project: Option<&ProjectId>) -> Vec<(String, String)> {
    let Some(manager) = s.plugins.registry.manager() else { return Vec::new() };
    let project = project.or(key.project.as_ref()).map(|p| p.0.as_str());
    manager
        .settings
        .granted(&key.plugin.0, project)
        .unwrap_or_default()
        .into_iter()
        .filter(|(_, g)| g.kind == crate::plugins::settings::GrantKind::Program)
        .map(|(k, g)| (k, g.value))
        .collect()
}

/// The program `name` (`argv[0]`) names, if the run list has it: a name on the login PATH, an absolute entry as it is.
/// A `$setting:<key>` entry covers the programs that key's saved value grants (`granted`: key and program).
fn resolve(
    record: &PluginRecord,
    granted: &[(String, String)],
    name: &str,
    base: &BaseEnv,
    fenced: &[PathBuf],
) -> Result<PathBuf, WireError> {
    let listed = record.manifest.capabilities.run.iter().any(|e| match e.strip_prefix("$setting:") {
        Some(key) => granted.iter().any(|(k, program)| k == key && program == name),
        None => e == name,
    });
    if !listed {
        return Err(refused("the program is not on the plugin's run list").because("notListed"));
    }
    let found = if Path::new(name).is_absolute() {
        absolute(Path::new(name), fenced)
    } else {
        which(name, &entries(&base.path, fenced), fenced)
    };
    found.ok_or_else(|| refused("the program is not found where it may run from").because("notFound"))
}

/// The folder a `cwd` names, through the fence; none: the backend's data folder.
pub(crate) fn cwd_of(
    s: &State,
    key: &HostKey,
    project: Option<&ProjectId>,
    cwd: Option<&RootPath>,
) -> Result<PathBuf, WireError> {
    let registry = &s.plugins.registry;
    let Some(cwd) = cwd else {
        let data = registry.data_dir(&key.plugin, key.project.as_ref()).ok_or_else(|| refused("no data folder"))?;
        std::fs::create_dir_all(&data)
            .map_err(|e| WireError::new(ErrorCode::Failed, format!("the data folder: {e}")))?;
        return Ok(data);
    };
    // The root's project is reached as a call's `project` is: the backend's own, and one the plugin is on in.
    let record = record_of(s, key)?;
    let reached = |p: &ProjectId| key.project.as_ref().is_none_or(|mine| mine == p) && record.on.contains(p);
    let granted = match &cwd.root {
        FileRoot::Project { project: named } => {
            let p = named.as_ref().or(project).or(key.project.as_ref()).ok_or_else(|| {
                WireError::new(ErrorCode::BadParams, "an app plugin names the project").because("noProject")
            })?;
            registry.project_root(&key.plugin, p).filter(|_| reached(p))
        }
        FileRoot::Setting { key: setting, project: named } => {
            let p = named.as_ref().or(project).or(key.project.as_ref());
            registry.setting_root(&key.plugin, p, setting).filter(|_| p.is_none_or(reached))
        }
    };
    let granted = granted.ok_or_else(|| refused("no folder is granted there").because("noRoot"))?;
    s.plugins.fence.dir(&granted, Path::new(&cwd.path))
}

/// What a start needs, checked: the backend, the program, its folder, the plugin's variables.
struct Ready {
    key: HostKey,
    program: Program,
    base: Arc<BaseEnv>,
    env: BTreeMap<String, String>,
}

async fn ready(
    s: &Arc<State>,
    call: &Call,
    argv: &[String],
    cwd: Option<&RootPath>,
    env: Option<BTreeMap<String, String>>,
    project: Option<&ProjectId>,
) -> Result<Ready, WireError> {
    let key = host_of(&call.identity)?;
    let record = record_of(s, &key)?;
    let name = argv.first().ok_or_else(|| WireError::new(ErrorCode::BadParams, "argv names the program"))?;
    let base = base_of(s, &record).await;
    let granted = setting_programs(s, &key, project);
    let path = resolve(&record, &granted, name, &base, &fenced(s, &record))?;
    let cwd = cwd_of(s, &key, project, cwd)?;
    let program = Program { path, args: argv[1..].to_vec(), cwd, env: Vec::new(), stdin: false };
    Ok(Ready { key, program, base, env: env.unwrap_or_default() })
}

fn child_identity(key: &HostKey, child: ChildId) -> Identity {
    Identity::PluginChild { id: key.plugin.clone(), project: key.project.clone(), child }
}

/// The program's whole environment, its token minted for it.
fn env_for(s: &State, r: &Ready, child: ChildId) -> Result<Vec<(std::ffi::OsString, std::ffi::OsString)>, WireError> {
    let (_, tokens) = s.plugins.work.programs()?;
    let token =
        tokens.mint_for(child_identity(&r.key, child), child.0).map_err(|e| WireError::new(ErrorCode::Failed, e))?;
    // The daemon's data folder, not the plugin's: `aloft` in the program reaches the daemon's socket under it.
    let data = s.plugins.work.data_dir()?;
    child_env(&r.base, &r.env, &token, data).map_err(|e| WireError::new(ErrorCode::BadParams, e.to_string()))
}

async fn spawn(
    s: &Arc<State>,
    call: &Call,
    p: HostProcessesSpawnParams,
) -> Result<HostProcessesSpawnResult, WireError> {
    let (children, tokens) = s.plugins.work.programs()?;
    let (children, tokens) = (children.clone(), tokens.clone());
    let mut r = ready(s, call, &p.argv, p.cwd.as_ref(), p.env, p.project.as_ref()).await?;
    r.program.stdin = p.stdin.is_some();
    let started = children.spawn_with(&r.key, &r.program, |child| env_for(s, &r, child))?;
    let (key, child) = (r.key.clone(), started.child);
    // From here a failure kills it.
    let kill = |e: WireError| {
        let _ = children.kill(&key, child, KillSignal::Kill);
        tokens.forget_for(&child_identity(&key, child), child.0);
        e
    };
    let hosts = s.plugins.hosts.clone();
    let hold: HoldGuard = hosts.hold(&key, HoldKind::Process(child)).map_err(kill)?;
    let subs = hosts.subs(&key).ok_or_else(|| {
        kill(WireError::new(ErrorCode::Unavailable, "the backend is not running").because(reason::BACKEND_DOWN))
    })?;
    let streams = &s.plugins.streams;
    let (out_id, mut out) = streams.send(&key).map_err(kill)?;
    let (err_id, mut err) = streams.send(&key).map_err(kill)?;
    let input = match p.stdin {
        Some(id) => Some(streams.receive(&key, id).map_err(kill)?),
        None => None,
    };
    let crate::plugins::procs::children::Started { stdin, mut stdout, mut stderr, mut exit, .. } = started;
    let (sub_tx, sub_rx) = tokio::sync::oneshot::channel::<SubId>();
    let (k2, c2, t2) = (key.clone(), children.clone(), tokens.clone());
    // The run that opens the exit's subscription: a later run's are never this one's to signal or end.
    let run_subs = subs.clone();
    tokio::spawn(async move {
        // The plugin's stdin feed ends when the program exits: a writer it keeps open never holds the exit back.
        let feed = tokio::spawn(async move {
            if let (Some(mut from), Some(mut to)) = (input, stdin) {
                let _ = tokio::io::copy(&mut from, &mut to).await;
                let _ = to.shutdown().await;
            }
        });
        let pump_out = async {
            let _ = tokio::io::copy(&mut stdout, &mut out).await;
            let _ = out.shutdown().await;
        };
        let pump_err = async {
            let _ = tokio::io::copy(&mut stderr, &mut err).await;
            let _ = err.shutdown().await;
        };
        let drain = async {
            tokio::join!(pump_out, pump_err);
        };
        tokio::pin!(drain);
        let mut drained = false;
        let mut exited = std::pin::pin!(async { exit.wait_for(Option::is_some).await.ok().and_then(|e| *e) });
        let ended = tokio::select! {
            e = &mut exited => e,
            () = &mut drain => {
                drained = true;
                exited.await
            }
        };
        let ended = ended.unwrap_or_default();
        feed.abort();
        // What it wrote before it exited goes first; a program that left its output open (a child of its own)
        // gets a bounded drain.
        if !drained {
            let _ = tokio::time::timeout(DRAIN_AFTER_EXIT, &mut drain).await;
        }
        t2.forget_for(&child_identity(&k2, child), child.0);
        if let Ok(sub) = sub_rx.await
            && hosts.subs(&k2).is_some_and(|now| Arc::ptr_eq(&now, &run_subs))
        {
            let signal = ended.signal.map(crate::plugins::supervisor::signal_name);
            let outcome = HandleOutcome::Exit { code: ended.code, signal };
            hosts.signal(&k2, sub, serde_json::to_value(outcome).unwrap_or_default());
            run_subs.remove(sub);
        }
        drop(hold);
        drop(c2);
    });
    // The exit's subscription: removed when the backend ends, which kills the program.
    let (k3, c3) = (key.clone(), children.clone());
    let sub = subs.add(move || {
        let _ = c3.kill(&k3, child, KillSignal::Kill);
    });
    let sub = sub.ok_or_else(|| kill(crate::plugins::ports::subs_full()))?;
    call.after_response(move || {
        let _ = sub_tx.send(sub);
    });
    Ok(HostProcessesSpawnResult { child, stdout: out_id, stderr: err_id, sub })
}

async fn exec(s: &Arc<State>, call: &Call, p: HostProcessesExecParams) -> Result<HostProcessesExecResult, WireError> {
    let (children, tokens) = s.plugins.work.programs()?;
    let (children, tokens) = (children.clone(), tokens.clone());
    let input = match &p.input {
        Some(text) => STANDARD.decode(text).map_err(|_| WireError::new(ErrorCode::BadParams, "input is base64"))?,
        None => Vec::new(),
    };
    let max = p.max_output_bytes.map_or(EXEC_MAX, |n| n as usize);
    if max > EXEC_MAX {
        return Err(WireError::new(ErrorCode::BadParams, format!("maxOutputBytes is at most {EXEC_MAX}")));
    }
    let r = ready(s, call, &p.argv, p.cwd.as_ref(), p.env, p.project.as_ref()).await?;
    // A running program holds its backend up (a backend not taking work runs none); its token goes with it.
    let held: Mutex<Option<(ChildId, HoldGuard)>> = Mutex::new(None);
    let output = children
        .exec_with(&r.key, &r.program, input, max, |child| {
            let hold = s
                .plugins
                .hosts
                .hold(&r.key, HoldKind::Process(child))
                .map_err(|e| WireError::new(ErrorCode::Unavailable, e.message).because(reason::BACKEND_DOWN))?;
            *held.lock().expect("held lock") = Some((child, hold));
            env_for(s, &r, child)
        })
        .await;
    if let Some((child, _)) = held.lock().expect("held lock").take() {
        tokens.forget_for(&child_identity(&r.key, child), child.0);
    }
    let out = output?;
    Ok(HostProcessesExecResult {
        code: out.exit.code,
        signal: out.exit.signal.map(crate::plugins::supervisor::signal_name),
        stdout: STANDARD.encode(&out.stdout),
        stderr: STANDARD.encode(&out.stderr),
        truncated: out.truncated,
    })
}

#[cfg(test)]
#[path = "processes_tests.rs"]
mod tests;
