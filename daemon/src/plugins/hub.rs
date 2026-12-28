//! The hub: one of each plugin-runtime port, held by the state. [`Hub::real`] builds each from its area's own
//! `build` (an area not built yet answers with [`super::fake::NotBuilt`]); [`Hub::fake`] is every port refusing,
//! for tests to replace what they need.

use std::path::PathBuf;
use std::sync::Arc;

use super::knobs::Knobs;
use super::ports::*;
use crate::ports::{Clock, Fanout, Model, Placements};
use crate::store::Store;

/// What the areas are built from.
#[derive(Clone)]
pub struct Deps {
    /// The data folder (the plugin folders are under it: `agentloft_protocol::paths::plugin_dirs`).
    pub data: PathBuf,
    pub clock: Arc<dyn Clock>,
    pub knobs: Arc<Knobs>,
    /// The records in the domain's memory.
    pub records: Arc<dyn PluginRecords>,
    /// The domain's store (one connection): plugin rows, storage and settings.
    pub store: Arc<Store>,
    /// The live projects and their folders.
    pub model: Arc<dyn Model>,
    /// The view placements (the domain's).
    pub placements: Arc<dyn Placements>,
    /// Every connection, for the views' events.
    pub fanout: Arc<dyn Fanout>,
    /// The daemon, set once it is built (after the hub): a backend's link is served by it. Empty: a start answers
    /// `unavailable`.
    pub daemon: Arc<std::sync::OnceLock<std::sync::Weak<crate::server::Daemon<crate::state::State>>>>,
    /// The daemon's own loopback port: a backend may never reach it (0: none bound, as in tests).
    pub port: u16,
    /// The run tokens: a plugin's program gets one (`AGENTLOFT_TOKEN`), so `aloft` inside it is that plugin's child.
    pub tokens: Arc<crate::auth::AgentTokens>,
}

#[derive(Clone)]
pub struct Hub {
    pub registry: Arc<dyn Registry>,
    pub hosts: Arc<dyn Hosts>,
    pub streams: Arc<dyn Streams>,
    pub fence: Arc<dyn Fence>,
    pub blobs: Arc<dyn Blobs>,
    pub effects: Arc<dyn Effects>,
    pub trash: super::trash::Trash,
    pub views: Arc<dyn Views>,
    pub actions: Arc<dyn Actions>,
    pub secrets: Arc<dyn SecretStore>,
    pub clock: Arc<dyn Clock>,
    pub knobs: Arc<Knobs>,
    /// The runtime's own work: logs, children, kept timers.
    pub work: Arc<super::work::Work>,
    /// The terminal each plugin's `key` opened, per project, while it lives (`host.terminals.open`).
    pub terminal_keys: Arc<TerminalKeys>,
    /// Work fed by a backend's stream on a blocking thread (a file write, a blob put), for the daemon at once: the
    /// blocking pool also serves terminals and every file call, so the backends together never hold it all.
    pub stream_fed: Arc<tokio::sync::Semaphore>,
}

/// The most stream-fed blocking work the daemon runs at once ([`Hub::stream_fed`]).
pub const STREAM_FED_MAX: usize = 128;
/// The most of those one plugin holds at once.
pub const STREAM_FED_PER_PLUGIN: usize = 32;

/// A plugin's open keys: the same key answers the terminal it opened.
pub type TerminalKeys = std::sync::Mutex<
    std::collections::HashMap<
        (agentloft_protocol::PluginId, agentloft_protocol::ProjectId, String),
        agentloft_protocol::TerminalId,
    >,
>;

impl Hub {
    /// The daemon's hub: each area's own build.
    pub fn real(deps: &Deps) -> Hub {
        // The supervisor reads the registry; its links are the streams port's. The views talk to its backends.
        let registry = super::registry::build(deps);
        let links = Arc::new(super::link::Links::default());
        // The plugins' programs, one table for the daemon (none when the lifeline cannot be made: spawns refuse).
        let children = super::procs::children::Shim::daemon()
            .and_then(super::procs::children::Children::new)
            .map(Arc::new)
            .map_err(|e| eprintln!("agentloft: plugin programs cannot start: {e}"))
            .ok();
        let hosts = super::supervisor::build(deps, registry.clone(), links.clone(), children.clone());
        let effects = super::effects::build(deps);
        Hub {
            views: super::views::build(deps, &registry, hosts.clone(), effects.clone()),
            actions: super::actions::build(deps, &registry, hosts.clone(), effects.clone()),
            work: super::work::Work::build(deps, registry.clone(), hosts.clone(), children),
            terminal_keys: Arc::default(),
            stream_fed: Arc::new(tokio::sync::Semaphore::new(STREAM_FED_MAX)),
            hosts,
            registry,
            streams: links,
            fence: super::fence::build(deps),
            blobs: super::blobs::build(deps),
            effects,
            trash: super::trash::Trash::build(deps),
            secrets: super::secret_store::build(deps),
            clock: deps.clock.clone(),
            knobs: deps.knobs.clone(),
        }
    }

    /// Every port refusing (no plugin is installed, nothing runs).
    pub fn fake() -> Hub {
        let no = Arc::new(super::fake::NotBuilt);
        Hub {
            registry: no.clone(),
            hosts: no.clone(),
            streams: no.clone(),
            fence: no.clone(),
            blobs: no.clone(),
            effects: no.clone(),
            trash: super::trash::Trash::new(super::trash::Bin::None, no.clone()),
            views: no.clone(),
            actions: no.clone(),
            secrets: no,
            clock: Arc::new(crate::ports::SystemClock),
            knobs: Arc::default(),
            work: Arc::new(super::work::Work::none()),
            terminal_keys: Arc::default(),
            stream_fed: Arc::new(tokio::sync::Semaphore::new(STREAM_FED_MAX)),
        }
    }
}
