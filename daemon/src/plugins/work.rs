//! The runtime's own work, beside the ports: what the work handlers (`plugin.log`, `command.list`, processes,
//! kept timers) reach that no other area owns. [`Work::none`] is the stand-in: no data folder, nothing recorded.

use std::path::PathBuf;
use std::sync::Arc;

use agentloft_protocol::{PluginId, WireError};

use super::hub::Deps;
use super::ports::{Hosts, PluginRecords, Registry, not_built};
use super::record::PluginRecord;

pub struct Work {
    /// The data folder; none in the stand-in.
    data: Option<PathBuf>,
    records: Option<Arc<dyn PluginRecords>>,
    timers: Option<Arc<timers::Timers>>,
}

pub mod timers;

impl Work {
    /// The daemon's.
    pub fn build(deps: &Deps, registry: Arc<dyn Registry>, hosts: Arc<dyn Hosts>) -> Arc<Work> {
        let timers =
            timers::Timers::new(deps.store.clone(), deps.clock.clone(), registry, hosts, deps.knobs.timer_min_seconds);
        // The kept timers run for the daemon's life (a hub built outside a runtime, in a test, runs none).
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(timers.clone().run());
        }
        Arc::new(Work { data: Some(deps.data.clone()), records: Some(deps.records.clone()), timers: Some(timers) })
    }

    /// The stand-in: no data folder, no plugins.
    pub fn none() -> Work {
        Work { data: None, records: None, timers: None }
    }

    /// A test's: this data folder and these records.
    #[cfg(test)]
    pub fn at(data: PathBuf, records: Arc<dyn PluginRecords>) -> Work {
        Work { data: Some(data), records: Some(records), timers: None }
    }

    /// A test's: these kept timers (not running: the test runs them).
    #[cfg(test)]
    pub fn with_timers(timers: Arc<timers::Timers>) -> Work {
        Work { data: None, records: None, timers: Some(timers) }
    }

    /// The last `lines` lines of a plugin's log, oldest first; none when it has no log.
    pub fn log_tail(&self, plugin: &PluginId, lines: usize) -> Vec<String> {
        let Some(data) = &self.data else { return Vec::new() };
        if !super::log::is_plugin_id(&plugin.0) {
            return Vec::new();
        }
        let path = agentloft_protocol::paths::plugin_dirs(data).logs.join(format!("{}.log", plugin.0));
        super::log::tail(&path, lines)
    }

    /// The kept timers; the stand-in has none.
    pub fn timers(&self) -> Result<&Arc<timers::Timers>, WireError> {
        self.timers.as_ref().ok_or_else(not_built)
    }

    /// Every installed plugin's record.
    pub fn records(&self) -> Vec<Arc<PluginRecord>> {
        self.records.as_ref().map(|r| r.plugins()).unwrap_or_default()
    }
}
