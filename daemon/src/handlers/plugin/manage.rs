//! Installing and managing plugins: list, link, stage, approve, enable, guests, picks, uninstall, check, setup, the
//! index. Each change is announced to the owner's clients (`plugin.changed`, `plugin.removed`) and every install,
//! grant, removal and revocation leaves a kept line in `access.log`.

use std::sync::Arc;
use std::time::{Duration, Instant};

use agentloft_protocol::{
    Approve, CallPayload, DataInfo, Empty, ErrorCode, GrantInfo, HiddenEntry, IndexEntry, InstalledVersion, Manifest,
    OldData, OldDataChoice, PanelInfo, PluginApprove, PluginApproveParams, PluginApproveResult, PluginChanged,
    PluginChangedData, PluginCheck, PluginCheckResult, PluginDiscard, PluginEnable, PluginId, PluginIndexList,
    PluginIndexListResult, PluginInfo, PluginLink, PluginList, PluginListResult, PluginPanelOpen,
    PluginPanelOpenResult, PluginPick, PluginRemoved, PluginRemovedData, PluginScope, PluginSetup, PluginSource,
    PluginStage, PluginStaged, PluginState, PluginUninstall, PluginVisibility, ProjectId, SecretBackend, SecretState,
    SecretsChanged, SecretsInfo, SecretsMigrate, SecretsUnlock, SecretsWhy, SetupInfo, StageId, StageSource, Staged,
    StagedPlugin, StopReason, TagMoved, UpdateInfo, ViewHost, WireError,
};
use futures_util::FutureExt;

use super::files::blocking;
use super::settings::approved;
use super::storage::manager;
use crate::access::Identity;
use crate::auth::Links;
use crate::domain::plugins::{PluginRow, RowState};
use crate::plugins::git::SourceUrl;
use crate::plugins::home;
use crate::plugins::index::{self, SDK_RELEASES, Version, sdk_verdict};
use crate::plugins::install::{self, MAX_STAGES, StageError};
use crate::plugins::ports::HostKey;
use crate::plugins::ports::{Registry as _, Reloaded};
use crate::plugins::registry::Plugins;
use crate::plugins::registry::{Approving, IndexCache, Install, Staging, describe, manifest_of, read_manifest};
use crate::plugins::storage::Scope;
use crate::plugins::words;
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

/// How long a backend has to answer `check` and `setup`.
const ANSWER: Duration = Duration::from_secs(10);

/// A move of the secrets' key, with the person's answer to the system's question.
const MIGRATE_SECS: u64 = 120;

pub fn register(r: &mut Router<State>, links: Arc<Links>) {
    // The bundled plugins not approved yet, for the Plugins page's offer.
    r.add::<agentloft_protocol::PluginBundled>(|s, _, _| {
        let m = manager(s).map_err(HandlerError)?;
        let plugins = m
            .bundled_waiting()
            .into_iter()
            .map(|b| agentloft_protocol::BundledPlugin {
                id: b.id.clone(),
                name: b.manifest.name.clone(),
                version: b.manifest.version.clone(),
                icon: b.manifest.icon,
                pictures: m.pictures.of(&b.id, &b.path, false),
            })
            .collect();
        Ok(agentloft_protocol::PluginBundledResult { plugins })
    });
    r.add::<SecretsUnlock>(|s, _, _| {
        let m = manager(s).map_err(HandlerError)?;
        m.secrets.unlock();
        Ok(secrets_info(&m))
    });
    // On its own thread and to its end: the keychain may ask the person first.
    r.add_later::<SecretsMigrate>(Limit::taking(MIGRATE_SECS), |s, call, p| {
        let s = s.clone();
        Box::pin(async move {
            let m = manager(&s).map_err(HandlerError)?;
            let (to, by) = (p.to == SecretBackend::Keychain, call.identity.clone());
            let moved = tokio::task::spawn_blocking(move || {
                m.secrets.migrate(to).map(|()| {
                    let info = secrets_info(&m);
                    // Said here: a move goes on when its caller no longer waits.
                    crate::audit::secrets_moved(&by, info.backend);
                    info
                })
            });
            let info = moved
                .await
                .map_err(|_| HandlerError::failed("the secrets could not be moved"))?
                .map_err(|e| HandlerError(crate::plugins::secret_store::wire(e)))?;
            Ok(info)
        })
    });
    r.add::<PluginList>(|s, _, p| {
        // The project only picks settings views; an unknown one is refused, as an unknown target is.
        if p.project.as_ref().is_some_and(|id| s.model.project(id).is_none()) {
            return Err(HandlerError::refused::<PluginList>());
        }
        let m = manager(s).map_err(HandlerError)?;
        let plugins = m.installed().iter().filter_map(|row| info(s, &m, row, p.project.as_ref())).collect();
        Ok(PluginListResult { plugins, secrets: secrets_info(&m) })
    });
    // Off stops first and waits (up to the stop grace): the backend's stop hook still holds the plugin's grants, so
    // what its deactivate saves is kept. Only then is the plugin recorded off.
    r.add_later::<PluginEnable>(Limit::taking(STAGE_SECS), |s, _call, p| {
        let s = s.clone();
        // The change runs on its own: a caller that goes away mid-stop (its window closed) never leaves the plugin
        // stopped but still recorded on.
        let change = tokio::spawn(async move {
            let m = manager(&s).map_err(HandlerError)?;
            // Until the plugin is recorded off, nothing starts the backends it stops.
            let _off = if p.on { Vec::new() } else { stop_going(&s, &m, &p.plugin, p.project.as_ref()).await };
            let changed = m.enable(&p.plugin, p.project.as_ref(), p.on).map_err(HandlerError)?;
            // Off in a project: its views there close (design §Placement); those where it is still on stay.
            if !p.on && !changed.is_empty() {
                s.plugins.views.removed(&p.plugin);
                if let Some(left) = app_left_projects(&s, &m, &p.plugin) {
                    left.await;
                }
            }
            if p.on {
                place_panels(&s, &p.plugin, &changed);
            }
            changed_info(&s, &m, &p.plugin);
            crate::agents::detect::ask(&s, &p.plugin);
            Ok(Empty {})
        });
        async move {
            change.await.unwrap_or_else(|_| Err(HandlerError(WireError::new(ErrorCode::Failed, "the change stopped"))))
        }
        .boxed()
    });
    r.add::<PluginPanelOpen>(|s, _, p| {
        let placement = s.plugins.views.panel(&p.plugin, &p.project, &p.view).map_err(HandlerError)?;
        // Its backend may have opened it as an overlay, which can lie under another; anywhere else this does nothing.
        let _ = s.plugins.views.raise(placement);
        Ok(PluginPanelOpenResult { placement })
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
    // The backends stop first and are waited for (up to the stop grace), so the stop hook still has the plugin's
    // grants to save what it keeps; then the removal is recorded and its placements close.
    r.add_later::<PluginUninstall>(Limit::taking(STAGE_SECS), |s, call, p| {
        let s = s.clone();
        // Its own task, as enable's is: a caller that goes away mid-stop never leaves the plugin stopped but still
        // installed. Until the removal is recorded, nothing starts its backends again.
        let change = tokio::spawn(async move {
            let m = manager(&s).map_err(HandlerError)?;
            let _off = s.plugins.hosts.turning_off(&p.plugin, None);
            if m.row(&p.plugin).is_some_and(|r| r.state != RowState::Removed) {
                s.plugins.hosts.stop(&p.plugin, None, StopReason::Uninstall).await;
            }
            // Off the async workers: the package, the data folder and the secrets go under the registry's lock.
            let (mm, id, delete_data) = (m.clone(), p.plugin.clone(), p.delete_data);
            blocking(move || mm.uninstall(&id, delete_data)).await.map_err(HandlerError)?;
            // A backend a call started while the stop ran ends too: nothing of the plugin is recorded any more.
            spawn(s.plugins.hosts.stop(&p.plugin, None, StopReason::Uninstall));
            // Its blobs are not data a person keeps: they go either way, so a later install under the id reads none.
            let (blobs, id) = (s.plugins.blobs.clone(), p.plugin.clone());
            let _ = blocking(move || {
                blobs.remove_plugin(&id);
                Ok(())
            })
            .await;
            s.plugins.views.removed(&p.plugin);
            crate::audit::plugin(
                Some(&call.identity),
                crate::audit::PluginEvent::Removed,
                &p.plugin,
                vec![("deleteData", p.delete_data.into())],
            );
            marked_others(&s, &m, &p.plugin);
            crate::ports::broadcast::<PluginRemoved>(s.fanout.as_ref(), &PluginRemovedData { plugin: p.plugin });
            Ok(Empty {})
        });
        async move { change.await.unwrap_or_else(|_| Err(HandlerError::failed("the uninstall stopped"))) }.boxed()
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
    r.add_later::<PluginLink>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move {
            let m = manager(&s).map_err(HandlerError)?;
            let (manifest, hash, source) = {
                let (data, roots) = (m.daemon_data().to_path_buf(), m.bundled_roots().to_vec());
                blocking(move || read_folder(&p.path, home::home().as_deref(), &data, &roots))
                    .await
                    .map_err(HandlerError)?
            };
            let approving = match m.pending(&manifest.id) {
                Some((_, h)) if h == hash && m.row(&manifest.id).is_some_and(|r| r.source == source) => {
                    Approving::Pending { plugin: manifest.id.clone(), hash: hash.clone() }
                }
                _ => Approving::Install(Box::new(Install {
                    manifest: manifest.clone(),
                    hash: hash.clone(),
                    source: source.clone(),
                    package: None,
                    enable_in: None,
                    delete_old_data: false,
                    open_types: true,
                })),
            };
            stage(&m, &call.identity, &manifest, hash, source, approving).map_err(HandlerError)
        }
        .boxed()
    });
    r.add_later::<PluginStage>(Limit::taking(STAGE_SECS), |s, call, p| {
        let s = s.clone();
        async move { stage_source(&s, &call.identity, p.source).await.map_err(HandlerError) }.boxed()
    });
    r.add::<PluginStaged>(|s, caller, p| {
        let m = manager(s).map_err(HandlerError)?;
        let mut stages = m.stages.lock().expect("stages");
        let st = stages.get_by(reach(&caller.identity), &p.stage.0, Instant::now());
        Ok(st.map_err(|e| HandlerError(stage_error(e)))?.staged.clone())
    });
    r.add::<PluginDiscard>(|s, caller, p| {
        let m = manager(s).map_err(HandlerError)?;
        let st = m.stages.lock().expect("stages").take_by(reach(&caller.identity), &p.stage.0, Instant::now());
        let st = st.map_err(|e| HandlerError(stage_error(e)))?;
        if let Approving::Install(install) = st.approving
            && let Some(fetched) = install.package
        {
            let _ = std::fs::remove_dir_all(&fetched.stage);
        }
        Ok(Empty {})
    });
    let l = links.clone();
    // Deferred: an update stops the old version and waits for it before the new one is recorded.
    r.add_later::<PluginApprove>(Limit::taking(STAGE_SECS), move |s, call, p| {
        let (l, s) = (l.clone(), s.clone());
        // Its own task, as enable's is: a caller that goes away mid-stop never leaves an update stopped but not
        // recorded.
        let change = tokio::spawn(async move {
            let approved = approve(&l, &s, &call, p).await;
            if let Ok(done) = &approved {
                crate::agents::detect::ask(&s, &done.plugin.id);
            }
            approved
        });
        async move { change.await.unwrap_or_else(|_| Err(HandlerError::failed("the approval stopped"))) }.boxed()
    });
    r.add_later::<PluginIndexList>(Limit::taking(STAGE_SECS), |s, _call, p| {
        let s = s.clone();
        async move { index_list(&s, p.refresh == Some(true)).await.map_err(HandlerError) }.boxed()
    });
}

/// How long a call that fetches or stops (a stage, an approval, the index, an uninstall) may take in all.
const STAGE_SECS: u64 = 90;
/// How long one fetch (a stage's checkout, the index) may run: the install limit the messages name.
const FETCH_LIMIT: Duration = crate::plugins::git::INSTALL_LIMITS.time;
/// How often the index is fetched again on its own.
const INDEX_EVERY_MS: i64 = 24 * 60 * 60 * 1000;

fn stage_error(e: StageError) -> WireError {
    match e {
        StageError::Limited => WireError::new(ErrorCode::Limited, format!("{MAX_STAGES} installs wait already")),
        // Refused, as any missing target is; the reason lets the access log say "not found", not a refusal.
        StageError::Unknown => WireError::new(ErrorCode::Refused, "no such stage: stage it again")
            .because(agentloft_protocol::reason::NOT_FOUND),
    }
}

/// Whether `who` may act on a folder on this machine (link one, approve its change): the trusted device and the
/// local shell, as `plugin.link`'s grant says.
fn may_link(s: &State, who: &Identity) -> bool {
    let link = agentloft_protocol::Capability::PluginLink;
    s.model.grant(who).is_some_and(|g| crate::access::allows(&g, link, &crate::access::Resolved::None))
}

/// Whose stages a caller reaches: its own, but the local shell (this computer's person, the desktop app's main
/// process, which shows the system dialog for a window's install: ADR 0023) reaches any owner device's.
fn reach(who: &Identity) -> Option<&Identity> {
    (!matches!(who, Identity::LocalShell)).then_some(who)
}

/// A folder to link: absolute, read in place; an `agentloft.*` id only from the bundled root (by real path).
/// A linked plugin's folder as typed: `~/` expanded to `home`, then made real.
fn read_folder(
    path: &str,
    home: Option<&std::path::Path>,
    data: &std::path::Path,
    roots: &[std::path::PathBuf],
) -> Result<(Manifest, String, PluginSource), WireError> {
    let path = home::expand(path, home).map_err(|why| WireError::new(ErrorCode::BadParams, why))?;
    let given = std::path::Path::new(&path);
    let real = given.canonicalize().map_err(|_| WireError::new(ErrorCode::BadParams, "no such folder"))?;
    if !real.is_dir() {
        return Err(WireError::new(ErrorCode::BadParams, "not a folder"));
    }
    // A backend reads its package folder: never the home folder, one holding it, or one holding the data folder.
    crate::plugins::registry::too_wide(&real, home, data)?;
    let bundled = install::is_bundled(&real, roots);
    let (manifest, hash) = read_manifest(&real, bundled)?;
    let text = real.to_str().ok_or_else(|| WireError::new(ErrorCode::BadParams, "the folder's path is not UTF-8"))?;
    Ok((manifest, hash, PluginSource::Linked { path: text.to_string() }))
}

/// Keeps a stage for `owner` and answers its words.
fn stage(
    m: &Plugins,
    owner: &Identity,
    manifest: &Manifest,
    hash: String,
    source: PluginSource,
    approving: Approving,
) -> Result<Staged, WireError> {
    let judgment = m.judgment(manifest, &source)?;
    let (downgrade, old_data) = (judgment.downgrade, judgment.old_data.clone());
    let takes = Some(m.takes(manifest)?).filter(|lines| !lines.is_empty());
    let installed = m.row(&manifest.id).filter(|r| r.state != RowState::Removed);
    let before = installed.as_ref().and_then(|r| r.manifest.as_ref().map(|(old, _)| (r, old.clone())));
    let (permissions, kept, installed) = match before {
        Some((r, old)) => (
            words::widening(&old, manifest),
            Some(words::kept(&old, manifest)),
            Some(InstalledVersion { version: r.version.clone(), source: r.source.clone() }),
        ),
        None => (words::permissions(manifest), None, None),
    };
    let plugin = StagedPlugin {
        id: manifest.id.clone(),
        name: manifest.name.clone(),
        version: manifest.version.clone(),
        author: manifest.author.clone(),
        icon: manifest.icon,
        description: manifest.description.clone(),
    };
    let staged = |id: &str| Staged {
        stage: StageId(id.to_string()),
        plugin,
        source: source.clone(),
        manifest_hash: hash.clone(),
        permissions,
        kept,
        installed,
        downgrade,
        guest_aware: manifest.guests.as_ref().is_some_and(|g| g.aware),
        old_data: old_data.map(|source| OldData { source }),
        takes,
    };
    let mut stages = m.stages.lock().expect("stages");
    let id = stages
        .add_with(owner.clone(), Instant::now(), |id| Staging { staged: staged(id), approving, judged: Some(judgment) })
        .map_err(stage_error)?;
    let answer = stages.get(owner, &id, Instant::now()).map_err(stage_error)?.staged.clone();
    drop(stages);
    crate::audit::plugin(
        Some(owner),
        crate::audit::PluginEvent::Staged,
        &manifest.id,
        vec![("version", manifest.version.clone().into()), ("hash", hash.into()), ("source", describe(&source).into())],
    );
    Ok(answer)
}

/// `plugin.stage`: a git tag, an index entry, or an installed plugin's update.
async fn stage_source(s: &Arc<State>, owner: &Identity, source: StageSource) -> Result<Staged, WireError> {
    let m = manager(s)?;
    // A stage's place first: no fetch starts that could not be staged, so the cap bounds fetches too.
    let _slot = m.reserve_stage().map_err(stage_error)?;
    let deadline = Instant::now() + FETCH_LIMIT;
    let (url, tag, index_id) = match source {
        StageSource::Git { url, tag } => (url, tag, None),
        // Bundled plugins are staged from the folder shipped beside the daemon, not fetched.
        StageSource::Bundled { id } => {
            let install = m.bundled_install(&id)?;
            let (manifest, hash, source) = (install.manifest.clone(), install.hash.clone(), install.source.clone());
            return stage(&m, owner, &manifest, hash, source, Approving::Install(Box::new(install)));
        }
        StageSource::Index { id } => {
            let cache = index(s, &m, false).await?;
            let entry = cache.index.entries.iter().find(|e| e.id == id.0).cloned();
            let entry = entry.ok_or_else(|| WireError::new(ErrorCode::BadParams, "the index has no such plugin"))?;
            (entry.repo, entry.tag, Some(id))
        }
        StageSource::Update { plugin } => {
            let row = m.row(&plugin).filter(|r| r.state != RowState::Removed);
            let row = row.ok_or_else(|| WireError::new(ErrorCode::BadParams, "no such plugin is installed"))?;
            match row.source {
                PluginSource::Linked { .. } => {
                    // A folder on this machine: only where a folder may be linked (the trusted device, the local
                    // shell), as at its install.
                    if !may_link(s, owner) {
                        return Err(WireError::new(
                            ErrorCode::Refused,
                            "a linked folder's change is approved on this computer's own device or with aloft",
                        ));
                    }
                    let (mm, id) = (m.clone(), plugin.clone());
                    let reloaded = blocking(move || mm.reload_linked(&id)).await?;
                    if reloaded == Reloaded::Current {
                        return Err(WireError::new(ErrorCode::Refused, "nothing new to approve: it runs its folder"));
                    }
                    let (manifest, hash) = m.pending(&plugin).ok_or_else(|| {
                        WireError::new(ErrorCode::Refused, "nothing new to approve: it runs its folder")
                    })?;
                    let approving = Approving::Pending { plugin: plugin.clone(), hash: hash.clone() };
                    return stage(&m, owner, &manifest, hash, row.source.clone(), approving);
                }
                PluginSource::Bundled { .. } => {
                    return Err(WireError::new(ErrorCode::Refused, "a bundled plugin updates with agentloft"));
                }
                PluginSource::Index { url, .. } | PluginSource::Git { url, .. } => {
                    let cache = index(s, &m, false).await?;
                    let entry = cache.index.listed(&plugin.0, &url).cloned().ok_or_else(|| {
                        WireError::new(ErrorCode::Refused, "the index does not list this plugin from its repository")
                    })?;
                    (entry.repo, entry.tag, Some(plugin))
                }
            }
        }
    };
    let git = m.git()?;
    let staging = m.dirs().staging.clone();
    let parsed = SourceUrl::parse(&url, cfg!(debug_assertions))
        .map_err(|e| WireError::new(ErrorCode::BadParams, e.to_string()))?;
    let tag2 = tag.clone();
    let fetched = blocking(move || {
        std::fs::create_dir_all(&staging).map_err(|e| WireError::new(ErrorCode::Failed, e.to_string()))?;
        install::fetch_package(git.as_ref(), &parsed, &tag2, None, &staging, deadline)
            .map_err(|e| WireError::new(ErrorCode::Refused, e.to_string()))
    })
    .await?;
    let checked = manifest_of(&fetched.manifest, false);
    let (manifest, hash) = match checked {
        Ok(ok) => ok,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&fetched.stage);
            return Err(e);
        }
    };
    if index_id.as_ref().is_some_and(|id| *id != manifest.id) {
        let _ = std::fs::remove_dir_all(&fetched.stage);
        return Err(WireError::new(ErrorCode::Refused, "the package's plugin.json names another id than the index"));
    }
    let commit = fetched.commit.clone();
    let source = match index_id {
        Some(id) => PluginSource::Index { id: id.0, url, tag, commit },
        None => PluginSource::Git { url, tag, commit },
    };
    let stage_dir = fetched.stage.clone();
    let install = Install {
        manifest: manifest.clone(),
        hash: hash.clone(),
        source: source.clone(),
        package: Some(fetched),
        enable_in: None,
        delete_old_data: false,
        open_types: true,
    };
    stage(&m, owner, &manifest, hash, source, Approving::Install(Box::new(install))).inspect_err(|_| {
        let _ = std::fs::remove_dir_all(&stage_dir);
    })
}

async fn approve(
    links: &Links,
    s: &State,
    call: &crate::router::Call,
    p: PluginApproveParams,
) -> Result<PluginApproveResult, HandlerError> {
    // A window without an approval never installs, whatever else the call says.
    if call.is_by_ticket() && p.approval.is_none() {
        return Err(HandlerError::refused::<PluginApprove>());
    }
    let m = manager(s).map_err(HandlerError)?;
    let now = Instant::now();
    // Read first and checked whole, so a call with bad params keeps its stage and its approval.
    let staged = {
        let mut stages = m.stages.lock().expect("stages");
        let st = stages.get_by(reach(&call.identity), &p.stage.0, now).map_err(|e| HandlerError(stage_error(e)))?;
        st.staged.clone()
    };
    if staged.downgrade && p.downgrade != Some(true) {
        return Err(HandlerError::bad_params("this is an older version: approve it with downgrade"));
    }
    if staged.old_data.is_some() && p.old_data.is_none() {
        return Err(HandlerError::bad_params("data from another source is kept: say whether to keep or delete it"));
    }
    if let Some(project) = &p.enable_in
        && s.model.project(project).is_none()
    {
        return Err(HandlerError::bad_params("no such project"));
    }
    let what = Approve::Install {
        stage: p.stage.clone(),
        manifest_hash: staged.manifest_hash.clone(),
        old_data: p.old_data,
        enable_in: p.enable_in.clone(),
        open_types: p.open_types,
    };
    super::settings::approved_as::<PluginApprove>(
        links,
        s,
        &call.identity,
        call.is_by_ticket(),
        what,
        p.approval.as_deref(),
    )?;
    let st = m.stages.lock().expect("stages").take_by(reach(&call.identity), &p.stage.0, now);
    let st = st.map_err(|e| HandlerError(stage_error(e)))?;
    // A folder is read in place: what is approved must still be what was staged.
    if let Approving::Install(install) = &st.approving
        && let PluginSource::Linked { path } = &install.source
    {
        // Off the async workers: the folder's walk can take a while.
        let (path, bundled) = (path.clone(), install.manifest.id.0.starts_with("agentloft."));
        let now_hash = blocking(move || read_manifest(std::path::Path::new(&path), bundled).map(|(_, h)| h)).await;
        if now_hash.as_deref().ok() != Some(install.hash.as_str()) {
            return Err(HandlerError(WireError::new(
                ErrorCode::Refused,
                "the manifest changed since it was staged: stage it again",
            )));
        }
    }
    // Judged again before anything stops (and once more under the registry's lock as it installs): another origin, a
    // command or a version installed since the stage refuses it.
    if let (Approving::Install(install), Some(judged)) = (&st.approving, &st.judged)
        && m.judgment(&install.manifest, &install.source).map_err(HandlerError)? != *judged
    {
        return Err(HandlerError(WireError::new(
            ErrorCode::Refused,
            "what is installed changed since this was staged: stage it again",
        )));
    }
    let was = m.row(&staged.plugin.id).filter(|r| r.state != RowState::Removed);
    // An update stops the old version first and waits for it (up to the stop grace): its stop hook runs under the
    // grants it was given, and no package is swapped under a running backend.
    // Until the new version is recorded, nothing starts the old one again.
    let _off = was.as_ref().map(|_| s.plugins.hosts.turning_off(&staged.plugin.id, None));
    if was.is_some() {
        s.plugins.hosts.stop(&staged.plugin.id, None, StopReason::Update).await;
    }
    let (row, came_on) = match st.approving {
        Approving::Install(mut install) => {
            install.enable_in = p.enable_in.clone();
            install.delete_old_data = p.old_data == Some(OldDataChoice::Delete);
            install.open_types = p.open_types;
            // Off the async workers, as all the registry's file work under its lock is (the package kept, old data
            // deleted).
            let (mm, judged) = (m.clone(), st.judged.clone());
            blocking(move || mm.install_judged(*install, judged.as_ref())).await.map_err(HandlerError)?
        }
        Approving::Pending { plugin, hash } => {
            // What is approved is the folder as it is now, not the change read at the stage.
            let mm = m.clone();
            blocking(move || {
                let now_hash = match mm.row(&plugin).map(|r| r.source) {
                    Some(PluginSource::Linked { path }) => {
                        let bundled = plugin.0.starts_with("agentloft.");
                        read_manifest(std::path::Path::new(&path), bundled).map(|(_, h)| h).ok()
                    }
                    _ => None,
                };
                if now_hash.as_deref() != Some(hash.as_str()) {
                    return Err(WireError::new(
                        ErrorCode::Refused,
                        "the manifest changed since it was staged: stage it again",
                    ));
                }
                // It turns the plugin on nowhere.
                mm.approve_pending(&plugin, &hash).map(|row| (row, Vec::new()))
            })
            .await
            .map_err(HandlerError)?
        }
    };
    if was.is_some() {
        // A backend a call started while the stop ran runs the old code: it ends too, and before `_off` is let go: a
        // plugin that keeps running starts then, with the new code. Every placement of the old version closes, in every
        // project it is still on in, but its panels: the new code's views start afresh.
        s.plugins.hosts.stop(&row.id, None, StopReason::Update).await;
        s.plugins.views.updated(&row.id);
    }
    place_panels(s, &row.id, &came_on);
    crate::audit::plugin(
        Some(&call.identity),
        crate::audit::PluginEvent::Approved,
        &row.id,
        vec![
            ("version", row.version.clone().into()),
            ("commit", row.commit.clone().into()),
            ("hash", staged.manifest_hash.into()),
            ("source", describe(&row.source).into()),
        ],
    );
    let info = info(s, &m, &row, None).ok_or_else(|| HandlerError::failed("the plugin was not kept"))?;
    crate::ports::broadcast::<PluginChanged>(s.fanout.as_ref(), &PluginChangedData { plugin: info.clone() });
    marked_others(s, &m, &row.id);
    Ok(PluginApproveResult { plugin: info })
}

/// The index, fetched when asked, when never fetched, or a day after the last fetch; a revocation it lists stops
/// that plugin.
/// The index's address: a test daemon's knob, else the owner's setting (by default the public index).
fn index_url(s: &State) -> Result<String, WireError> {
    s.plugins
        .knobs
        .index_url
        .clone()
        .or_else(|| s.settings().map(|x| x.plugin_index))
        .filter(|u| !u.is_empty())
        .ok_or_else(|| WireError::new(ErrorCode::Unavailable, "no plugin index is set"))
}

/// How often [`keep_index_fresh`] looks whether the index is due.
const INDEX_CHECK_SECS: u64 = 3600;
/// Its first look after the start, when nothing is fetched yet.
const INDEX_FIRST_SECS: u64 = 5 * 60;

/// Keeps the index fresh while an owner client is connected, so a revocation acts and an update shows without anyone
/// opening Discover: soon after the start and every hour it fetches when the last fetch is a day old. Ends with the daemon.
pub async fn keep_index_fresh(s: std::sync::Weak<State>) {
    let mut wait = INDEX_FIRST_SECS;
    loop {
        tokio::time::sleep(Duration::from_secs(wait)).await;
        wait = INDEX_CHECK_SECS;
        let Some(s) = s.upgrade() else { return };
        index_tick(&s).await;
    }
}

/// One look: a fetch when an owner client is connected and the index is due; whether it fetched. A failed fetch
/// is tried again at the next look.
pub(crate) async fn index_tick(s: &Arc<State>) -> bool {
    let Ok(m) = manager(s) else { return false };
    // Stages left unapproved expire, and their checkouts go with them, even when nobody stages again.
    m.stages.lock().expect("stages").expire(Instant::now());
    let now = s.clock.now().0;
    let due = !m.index.lock().expect("index").as_ref().is_some_and(|c| now - c.at < INDEX_EVERY_MS);
    if !due || !owner_connected(s) {
        return false;
    }
    index(s, &m, false).await.is_ok()
}

/// Whether a client of the owner's (a browser, a window) is connected; `aloft` and the backends are not clients.
fn owner_connected(s: &State) -> bool {
    let mut any = false;
    s.fanout.each(&mut |o| any |= matches!(o.identity(), Identity::Owner { .. }) && !o.is_closed());
    any
}

async fn index(s: &Arc<State>, m: &Arc<Plugins>, refresh: bool) -> Result<IndexSnapshot, WireError> {
    let now = s.clock.now().0;
    let url = index_url(s)?;
    let fresh = m.index.lock().expect("index").as_ref().is_some_and(|c| c.url == url && now - c.at < INDEX_EVERY_MS);
    if refresh || !fresh {
        let parsed = SourceUrl::parse(&url, cfg!(debug_assertions))
            .map_err(|e| WireError::new(ErrorCode::Failed, e.to_string()))?;
        let git = m.git()?;
        let staging = m.dirs().staging.clone();
        let deadline = Instant::now() + FETCH_LIMIT;
        let at = url.clone();
        let (idx, commit) = blocking(move || {
            std::fs::create_dir_all(&staging).map_err(|e| WireError::new(ErrorCode::Failed, e.to_string()))?;
            let releases: Vec<_> = SDK_RELEASES.iter().filter_map(|v| Version::parse(v)).collect();
            let serves = |range: &str| sdk_verdict(range, &releases);
            index::fetch(git.as_ref(), &parsed, &staging, deadline, &serves, cfg!(debug_assertions))
                .map_err(|e| index_error(&at, e))
        })
        .await?;
        // Its own task: a caller that goes away mid-stop never leaves a plugin stopped but not recorded revoked.
        let (rs, rm, ri) = (s.clone(), m.clone(), idx.clone());
        let _ = tokio::spawn(async move { revoke_listed(&rs, &rm, &ri).await }).await;
        let old = m.index.lock().expect("index").replace(IndexCache { index: idx, commit, url, at: now });
        for row in m.installed() {
            let was = old.as_ref().and_then(|c| update_in(&c.index, &row));
            if was != update_of(m, &row) {
                changed_info(s, m, &row.id);
            }
        }
    }
    let cache = m.index.lock().expect("index");
    let c = cache.as_ref().ok_or_else(|| WireError::new(ErrorCode::Failed, "the index is not fetched"))?;
    Ok(IndexSnapshot { index: c.index.clone(), url: c.url.clone(), at: c.at })
}

/// An index that could not be read, in the daemon's words with its address. What git said (it reads like a sign-in
/// problem: "could not read Username … terminal prompts disabled") goes to the daemon's log only.
fn index_error(url: &str, e: index::FetchIndexError) -> WireError {
    use crate::plugins::git::GitError;
    use index::FetchIndexError as F;
    let words = match &e {
        F::Git(GitError::Failed(_)) => {
            format!("The index at {url} could not be read: it may not exist or may be private.")
        }
        F::Git(GitError::Timeout) => format!("The index at {url} did not answer in time."),
        F::Git(GitError::NotInstalled) => e.to_string(),
        F::Git(other) => format!("The index at {url} could not be read: {other}."),
        F::Index(why) => format!("The index at {url} is not a plugin index: {why}."),
        F::Io(_) => format!("The index at {url} could not be read: this computer could not write it down."),
    };
    eprintln!("agentloft-daemon: plugin index {url}: {e}");
    WireError::new(ErrorCode::Failed, words)
}

/// The newer version of an installed plugin that the index last read lists.
fn update_of(m: &Plugins, row: &PluginRow) -> Option<UpdateInfo> {
    update_in(&m.index.lock().expect("index").as_ref()?.index, row)
}

fn update_in(idx: &index::Index, row: &PluginRow) -> Option<UpdateInfo> {
    idx.update(&row.id.0, &row.version, &row.source).map(|e| UpdateInfo { version: e.version.clone() })
}

/// What one `index.list` answers from.
struct IndexSnapshot {
    index: index::Index,
    url: String,
    at: i64,
}

/// Every installed plugin the index revokes stops (waited for, while it still has its grants), stays off and says
/// why.
async fn revoke_listed(s: &State, m: &Plugins, idx: &index::Index) {
    for row in m.installed() {
        if matches!(row.state, RowState::Revoked | RowState::Removed) {
            continue;
        }
        let Some(reason) = idx.revokes(&row.id.0, &row.source) else { continue };
        let reason = reason.to_string();
        // Until it is recorded revoked, nothing starts it again.
        let _off = s.plugins.hosts.turning_off(&row.id, None);
        s.plugins.hosts.stop(&row.id, None, StopReason::Disabled).await;
        if m.revoke(&row.id, &reason).is_err() {
            continue;
        }
        // A backend a call started while the stop ran ends too.
        spawn(s.plugins.hosts.stop(&row.id, None, StopReason::Disabled));
        s.plugins.views.removed(&row.id);
        crate::audit::plugin(None, crate::audit::PluginEvent::Revoked, &row.id, vec![("reason", reason.into())]);
        changed_info(s, m, &row.id);
    }
}

async fn index_list(s: &Arc<State>, refresh: bool) -> Result<PluginIndexListResult, WireError> {
    let m = manager(s)?;
    let snap = index(s, &m, refresh).await?;
    let entries = snap
        .index
        .entries
        .iter()
        .map(|e| IndexEntry {
            id: PluginId(e.id.clone()),
            name: e.name.clone(),
            description: e.description.clone(),
            repo: e.repo.clone(),
            tag: e.tag.clone(),
            version: e.version.clone(),
            sdk: e.sdk.clone(),
            author: e.author.clone(),
            icon: e.icon.as_ref().and_then(|i| serde_json::from_value(serde_json::Value::String(i.clone())).ok()),
        })
        .collect();
    let hidden = snap
        .index
        .hidden
        .iter()
        .map(|h| HiddenEntry {
            id: PluginId(h.id.clone()),
            name: h.name.clone(),
            needs: format!("agentloft >= {}", h.needs.trim_start_matches('^')),
        })
        .collect();
    Ok(PluginIndexListResult {
        entries,
        hidden,
        fetched: Some(crate::ports::Time(snap.at).rfc3339()),
        source: snap.url,
    })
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

/// Stops, and waits for, the backends that turning `plugin` off in `project` (or everywhere) ends: a project
/// plugin's in each project it leaves, an app plugin's one backend when it is left on nowhere.
/// The one path for "this app plugin no longer reaches a project it still served, while it is on in others" (turned
/// off there, or the project removed): its one backend restarts, so whatever it held for that project (watches,
/// children, a cwd there) ends, and it starts again with grants that no longer name it. `None` when the plugin is not
/// an app plugin on somewhere (a project plugin's backend there, or the last one, is stopped instead).
fn app_left_projects(
    s: &State,
    m: &Plugins,
    plugin: &PluginId,
) -> Option<futures_util::future::BoxFuture<'static, ()>> {
    let row = m.row(plugin)?;
    let app = row.manifest.as_ref().is_some_and(|(mf, _)| mf.scope == PluginScope::App);
    (app && !row.on.is_empty()).then(|| s.plugins.hosts.restart_where(plugin, None, StopReason::Restart))
}

/// What it answers keeps those backends from starting again until it is dropped (after the plugin is recorded off).
async fn stop_going(
    s: &State,
    m: &Plugins,
    plugin: &PluginId,
    project: Option<&ProjectId>,
) -> Vec<crate::plugins::ports::HoldGuard> {
    let Some(row) = m.row(plugin) else { return Vec::new() };
    let going: Vec<ProjectId> = match project {
        Some(p) => row.on.iter().filter(|on| *on == p).cloned().collect(),
        None => row.on.iter().cloned().collect(),
    };
    if going.is_empty() {
        return Vec::new();
    }
    let scope = row.manifest.as_ref().map(|(mf, _)| mf.scope);
    let ending: Vec<Option<ProjectId>> = match scope {
        Some(PluginScope::Project) => going.into_iter().map(Some).collect(),
        _ if going.len() == row.on.len() => vec![None],
        _ => Vec::new(),
    };
    let off = ending.iter().map(|p| s.plugins.hosts.turning_off(plugin, p.as_ref())).collect();
    let stops = ending.iter().map(|p| s.plugins.hosts.stop(plugin, p.as_ref(), StopReason::Disabled));
    futures_util::future::join_all(stops).await;
    off
}

/// Every installed plugin as plugin.list gives it with no project: what `state.sync` carries for the owner. Empty
/// when the registry is not built.
pub(crate) fn infos(s: &State) -> Vec<PluginInfo> {
    let Ok(m) = manager(s) else { return Vec::new() };
    m.installed().iter().filter_map(|row| info(s, &m, row, None)).collect()
}

/// `plugin.restart` of a linked plugin: its folder is read again with the install's checks (the manifest, a link out,
/// the id, the commands; a wider manifest waits for approval) whether or not a backend runs, and the owner's clients
/// hear `plugin.changed`. Nothing for a plugin from git or the index, or when the registry is not built.
pub(crate) async fn reread_linked(s: &State, plugin: &PluginId) -> Result<(), WireError> {
    let Ok(m) = manager(s) else { return Ok(()) };
    let linked =
        m.row(plugin).is_some_and(|r| r.state != RowState::Removed && matches!(r.source, PluginSource::Linked { .. }));
    if !linked {
        return Ok(());
    }
    let (mm, id) = (m.clone(), plugin.clone());
    let reread = blocking(move || mm.reload_linked(&id)).await;
    changed_info(s, &m, plugin);
    reread.map(|_| ())
}

/// The backends a project's removal ends, stopping: a turn-off held for each until the plugins are taken off it.
pub(crate) struct RemovalStops {
    off: Vec<crate::plugins::ports::HoldGuard>,
    stops: Vec<futures_util::future::BoxFuture<'static, ()>>,
}

impl RemovalStops {
    /// Nothing to wait for: the removal can go on at once.
    pub(crate) fn none(&self) -> bool {
        self.stops.is_empty()
    }

    /// Waits for every stop (each up to its stop grace); the turn-offs stay held.
    pub(crate) async fn wait(mut self) -> Self {
        futures_util::future::join_all(std::mem::take(&mut self.stops)).await;
        self
    }
}

/// What [`project_added`] is told of: the projects there are before one is added.
pub(crate) fn projects_before(s: &State) -> Vec<ProjectId> {
    manager(s).map(|m| m.projects_now()).unwrap_or_default()
}

/// A project was added (called by `project.add`): the plugins on from the start come on in it. One that was there
/// already stays as it is.
pub(crate) fn project_added(s: &State, project: &ProjectId, before: &[ProjectId]) {
    let Ok(m) = manager(s) else { return };
    if before.contains(project) {
        return;
    }
    for plugin in m.project_added(project) {
        place_panels(s, &plugin, std::slice::from_ref(project));
        changed_info(s, &m, &plugin);
    }
}

/// The daemon started: the plugins on from the start that this agentloft is the first to have get their panels in the
/// projects there are. Later starts place nothing, so a panel the person moved or closed stays so.
pub(crate) fn place_fresh(s: &State) {
    let Ok(m) = manager(s) else { return };
    for plugin in m.take_fresh() {
        let on: Vec<ProjectId> = m.row(&plugin).map(|r| r.on.into_iter().collect()).unwrap_or_default();
        place_panels(s, &plugin, &on);
    }
}

/// A plugin puts its panels where it comes on (ADR 0072): who switches one on need not know that it has a panel. Its
/// backend does not run before a page of one is seen. `projects`: only those it was off in, so a panel the person closed
/// or moved where the plugin is on stays so.
fn place_panels(s: &State, plugin: &PluginId, projects: &[ProjectId]) {
    for project in projects {
        s.plugins.views.place_panels(plugin, project);
    }
}

/// A project is about to be removed (called by `project.remove` before it is retired, so the project is all still
/// there): its views close while its layout is there, and the backends that served it start stopping, a project
/// plugin's there and an app plugin's when it is on nowhere else, with a turn-off held for each (D77's order: a stop
/// hook still has the project, its files and storage). The caller waits for them, then retires the project and calls
/// [`project_removed`]. Nothing when the registry is not built.
pub(crate) fn project_removing(s: &State, project: &ProjectId) -> RemovalStops {
    s.plugins.views.project_removed(project);
    let mut ending = RemovalStops { off: Vec::new(), stops: Vec::new() };
    let Ok(m) = manager(s) else { return ending };
    for row in m.installed().into_iter().filter(|row| row.on.contains(project)) {
        let scope = row.manifest.as_ref().map(|(mf, _)| mf.scope);
        let at = match scope {
            Some(PluginScope::Project) => Some(project),
            _ if row.on.len() == 1 => None,
            // An app plugin still on elsewhere: its one backend restarts once the project is gone from its grants.
            _ => continue,
        };
        ending.off.push(s.plugins.hosts.turning_off(&row.id, at));
        ending.stops.push(s.plugins.hosts.stop(&row.id, at, StopReason::Disabled));
    }
    ending
}

/// The project is retired (nothing new lands in it) and its backends stopped: no plugin is on in it or shown to its
/// guests any more, then the turn-offs are let go and an app plugin still on elsewhere restarts without it.
pub(crate) fn project_removed(s: &State, project: &ProjectId, stopped: RemovalStops) {
    let Ok(m) = manager(s) else { return };
    let was_on = m.project_removed(project);
    drop(stopped);
    let was_on = match was_on {
        Ok(was_on) => was_on,
        Err(e) => {
            eprintln!("project.remove: taking the plugins off {}: {}", project.0, e.message);
            return;
        }
    };
    for (plugin, still_on) in was_on {
        if still_on && let Some(left) = app_left_projects(s, &m, &plugin) {
            spawn(left);
        }
        changed_info(s, &m, &plugin);
    }
}

/// Tells the owner's clients a plugin changed.
pub(super) fn changed(s: &State, m: &Plugins, plugin: &PluginId) {
    changed_info(s, m, plugin);
}

fn changed_info(s: &State, m: &Plugins, plugin: &PluginId) {
    if let Some(info) = m.row(plugin).as_ref().and_then(|row| info(s, m, row, None)) {
        crate::ports::broadcast::<PluginChanged>(s.fanout.as_ref(), &PluginChangedData { plugin: info });
    }
    marked_others(s, m, plugin);
}

/// A change to one plugin can move what holds another back from guests (`guestsHeldBy`): every other plugin marked
/// visible somewhere is sent again.
fn marked_others(s: &State, m: &Plugins, except: &PluginId) {
    for row in m.installed().iter().filter(|row| &row.id != except && !row.guests.is_empty()) {
        if let Some(info) = info(s, m, row, None) {
            crate::ports::broadcast::<PluginChanged>(s.fanout.as_ref(), &PluginChangedData { plugin: info });
        }
    }
}

/// Tells the owner's clients when the secret store opens, locks or moves.
pub async fn follow_secrets(state: std::sync::Weak<State>) {
    let changes = state.upgrade().and_then(|s| manager(&s).ok()).map(|m| m.secrets.changes());
    let Some(mut changes) = changes else { return };
    while changes.changed().await.is_ok() {
        let Some(s) = state.upgrade() else { return };
        let Ok(m) = manager(&s) else { return };
        crate::ports::broadcast::<SecretsChanged>(s.fanout.as_ref(), &secrets_info(&m));
    }
}

fn secrets_info(m: &Plugins) -> SecretsInfo {
    use crate::plugins::secret_store::{Place, Why};
    let why = m.secrets.why().map(|why| match why {
        Why::Asking => SecretsWhy::Asking,
        Why::Refused => SecretsWhy::Refused,
        Why::Missing => SecretsWhy::Missing,
        Why::Damaged => SecretsWhy::Damaged,
    });
    let backend = match m.secrets.place() {
        Place::File => SecretBackend::Keyfile,
        Place::Keychain(_) => SecretBackend::Keychain,
    };
    SecretsInfo { backend, state: if why.is_some() { SecretState::Locked } else { SecretState::Ready }, why }
}

/// An installed plugin as the owner sees it; none for a removed one.
/// A plugin as a client draws it; its settings view is `project`'s for a project plugin, absent without one.
pub(super) fn info(s: &State, m: &Plugins, row: &PluginRow, project: Option<&ProjectId>) -> Option<PluginInfo> {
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
    let panels: Vec<PanelInfo> = crate::plugins::views::live::panels(manifest)
        .map(|d| PanelInfo { view: d.id.clone(), title: d.title.clone() })
        .collect();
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
    let mut permissions = crate::plugins::words::permissions(manifest);
    let widened = m.widened(row);
    for p in permissions.iter_mut().filter(|p| widened.contains(&p.key)) {
        p.new = Some(true);
    }
    let data = DataInfo {
        bytes: m.storage.used(&row.id.0).unwrap_or(0) as f64,
        secrets: u32::try_from(m.secrets.count(&row.id.0).unwrap_or(0)).unwrap_or(u32::MAX),
        sign_ins: u32::try_from(m.secrets.count_sign_ins(&row.id.0).unwrap_or(0)).unwrap_or(u32::MAX),
    };
    Some(PluginInfo {
        id: row.id.clone(),
        name: manifest.name.clone(),
        version: row.version.clone(),
        author: manifest.author.clone(),
        icon: manifest.icon,
        pictures: m
            .package_dir(&row.id)
            .and_then(|dir| m.pictures.of(&row.id, &dir, matches!(row.source, PluginSource::Linked { .. }))),
        description: manifest.description.clone(),
        scope: manifest.scope,
        source: row.source.clone(),
        approved_at: row.approved_at.map(|t| crate::ports::Time(t).rfc3339()).unwrap_or_default(),
        on: row.on.iter().cloned().collect(),
        guests: row.guests.iter().cloned().collect(),
        new_projects: m.on_in_new_projects(row),
        guests_held_by: Some(m.guests_held_by(&row.id)).filter(|held| !held.is_empty()),
        state,
        revoked_reason: row.revoked_reason.clone(),
        update: update_of(m, row),
        tag_moved: row.tag_moved.clone().map(|commit| TagMoved { commit }),
        guest_aware: manifest.guests.as_ref().is_some_and(|g| g.aware),
        hosts,
        panels: Some(panels).filter(|p| !p.is_empty()),
        permissions,
        update_types: Some(m.brought(&row.id, manifest)).filter(|kinds| !kinds.is_empty()),
        grants,
        settings_view: match manifest.scope {
            PluginScope::App => s.plugins.views.settings_view(&row.id, None),
            PluginScope::Project => project.and_then(|p| s.plugins.views.settings_view(&row.id, Some(p))),
        },
        setup,
        setup_check: manifest.setup.as_ref().is_some_and(|s| s.check).then_some(true),
        data: Some(data),
    })
}

#[cfg(test)]
#[path = "manage_tests.rs"]
mod tests;
