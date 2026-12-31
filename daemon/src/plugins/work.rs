//! The runtime's own work, beside the ports: what the work handlers (`plugin.log`, `command.list`, processes,
//! kept timers) reach that no other area owns. [`Work::none`] is the stand-in: no data folder, nothing recorded.

use std::path::PathBuf;
use std::sync::Arc;

use agentloft_protocol::{PluginId, WireError};

use super::hub::Deps;
use super::ports::{Hosts, PluginRecords, Registry, not_built};
use super::procs::children::Children;
use super::procs::env::{BaseEnv, LOGIN_SHELL_WAIT, login_path, own_bin};
use super::record::PluginRecord;
use crate::auth::AgentTokens;

pub struct Work {
    /// The data folder; none in the stand-in.
    data: Option<PathBuf>,
    records: Option<Arc<dyn PluginRecords>>,
    timers: Option<Arc<timers::Timers>>,
    children: Option<Arc<Children>>,
    /// The run tokens a program's `AGENTLOFT_TOKEN` comes from; none: no program starts.
    tokens: Option<Arc<AgentTokens>>,
    /// What every program's environment starts from, kept once read (the login shell's PATH).
    base: tokio::sync::Mutex<Option<Arc<BaseEnv>>>,
    /// A test daemon's PATH in place of the login shell's, so a test never finds the person's own programs.
    login_path: Option<std::ffi::OsString>,
}

pub mod timers;

/// The PATH programs are found on: a test daemon's knob when given (the login shell is never asked), else `ask`.
fn base_path(knob: Option<std::ffi::OsString>, ask: impl FnOnce() -> std::ffi::OsString) -> std::ffi::OsString {
    knob.unwrap_or_else(ask)
}

impl Work {
    /// The daemon's.
    pub fn build(
        deps: &Deps,
        registry: Arc<dyn Registry>,
        hosts: Arc<dyn Hosts>,
        children: Option<Arc<Children>>,
    ) -> Arc<Work> {
        let timers =
            timers::Timers::new(deps.store.clone(), deps.clock.clone(), registry, hosts, deps.knobs.timer_min_seconds);
        // The kept timers run for the daemon's life (a hub built outside a runtime, in a test, runs none), from when
        // the daemon serves the backends' links: a timer missed while it was down is due at once.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let (timers, daemon) = (timers.clone(), deps.daemon.clone());
            runtime.spawn(async move {
                while daemon.get().is_none() {
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                timers.run().await;
            });
        }
        Arc::new(Work {
            data: Some(deps.data.clone()),
            records: Some(deps.records.clone()),
            timers: Some(timers),
            children,
            tokens: Some(deps.tokens.clone()),
            base: tokio::sync::Mutex::default(),
            login_path: deps.knobs.login_path.clone().map(Into::into),
        })
    }

    /// The stand-in: no data folder, no plugins.
    pub fn none() -> Work {
        Work::empty()
    }

    fn empty() -> Work {
        Work {
            data: None,
            records: None,
            timers: None,
            children: None,
            tokens: None,
            base: tokio::sync::Mutex::default(),
            login_path: None,
        }
    }

    /// A test's: this data folder and these records.
    #[cfg(test)]
    pub fn at(data: PathBuf, records: Arc<dyn PluginRecords>) -> Work {
        Work { data: Some(data), records: Some(records), ..Work::empty() }
    }

    /// A test's: these kept timers (not running: the test runs them).
    #[cfg(test)]
    pub fn with_timers(timers: Arc<timers::Timers>) -> Work {
        Work { timers: Some(timers), ..Work::empty() }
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

    /// The daemon's data folder: a program's `AGENTLOFT_DATA_DIR`, so that `aloft` in it finds the daemon's own socket
    /// (`<data>/run/aloft.sock`, which fits a socket address or the daemon would not have started).
    pub fn data_dir(&self) -> Result<&std::path::Path, WireError> {
        self.data.as_deref().ok_or_else(not_built)
    }

    /// A test's: this data folder, these programs and tokens, and this base environment.
    #[cfg(test)]
    pub fn with_children(data: PathBuf, children: Arc<Children>, tokens: Arc<AgentTokens>, base: BaseEnv) -> Work {
        Work {
            data: Some(data),
            children: Some(children),
            tokens: Some(tokens),
            base: tokio::sync::Mutex::new(Some(Arc::new(base))),
            ..Work::empty()
        }
    }

    /// The programs and the tokens they get; refused while either is missing (a program without its token would
    /// reach the socket as the local shell).
    pub fn programs(&self) -> Result<(&Arc<Children>, &Arc<AgentTokens>), WireError> {
        match (&self.children, &self.tokens) {
            (Some(c), Some(t)) => Ok((c, t)),
            _ => Err(not_built()),
        }
    }

    /// What every program's environment starts from: the daemon's passed variables and the login shell's PATH (the
    /// daemon's own when the shell fails), and that with `~/.local/bin` for the agents. Kept once read.
    pub async fn base_env(&self) -> Arc<BaseEnv> {
        let mut kept = self.base.lock().await;
        if let Some(base) = kept.as_ref() {
            return base.clone();
        }
        kept.insert(self.read_base_env().await.0).clone()
    }

    /// [`Work::base_env`], the login shell asked again: an installer may have changed what it sets. A shell that does not
    /// answer changes nothing.
    pub async fn base_env_again(&self) -> Arc<BaseEnv> {
        let (fresh, said) = self.read_base_env().await;
        kept_or(&mut *self.base.lock().await, fresh, said)
    }

    /// And whether the PATH in it is the login shell's word, not the daemon's own for want of it.
    async fn read_base_env(&self) -> (Arc<BaseEnv>, bool) {
        let knob = self.login_path.clone();
        let read = tokio::task::spawn_blocking(move || {
            let vars: Vec<_> = std::env::vars_os().collect();
            let own_path = std::env::var_os("PATH").unwrap_or_else(|| "/usr/bin:/bin".into());
            let probe = BaseEnv::new(vars.clone(), own_path.clone());
            let mut said = true;
            let path = base_path(knob, || {
                let shell = std::env::var_os("SHELL").map_or_else(|| PathBuf::from("/bin/sh"), PathBuf::from);
                login_path(&shell, &probe.passed, LOGIN_SHELL_WAIT).unwrap_or_else(|| {
                    said = false;
                    own_path
                })
            });
            (BaseEnv::new(vars, path).and_last(own_bin()), said)
        });
        let (base, said) = read.await.unwrap_or_else(|_| (BaseEnv::new(Vec::new(), "/usr/bin:/bin".into()), false));
        (Arc::new(base), said)
    }

    /// Every installed plugin's record.
    pub fn records(&self) -> Vec<Arc<PluginRecord>> {
        self.records.as_ref().map(|r| r.plugins()).unwrap_or_default()
    }
}

/// The base environment from now on: `fresh`, unless the shell did not say its PATH and one is kept already.
fn kept_or(kept: &mut Option<Arc<BaseEnv>>, fresh: Arc<BaseEnv>, said: bool) -> Arc<BaseEnv> {
    match kept {
        Some(old) if !said => old.clone(),
        _ => kept.insert(fresh).clone(),
    }
}

#[cfg(test)]
mod tests {
    /// A login shell that is slow this once does not take away the PATH it said before.
    #[test]
    fn a_shell_that_does_not_answer_changes_no_path() {
        let env = |path: &str| std::sync::Arc::new(super::BaseEnv::new(Vec::new(), path.into()));
        let mut kept = None;
        assert_eq!(super::kept_or(&mut kept, env("/daemon"), false).path, "/daemon", "better than none");
        assert_eq!(super::kept_or(&mut kept, env("/shell"), true).path, "/shell");
        assert_eq!(super::kept_or(&mut kept, env("/daemon"), false).path, "/shell");
        assert_eq!(kept.unwrap().path, "/shell");
    }

    /// A test daemon's `loginPath` is the programs' PATH, and the login shell (whose profile may put the person's own
    /// `claude` first) is not asked.
    #[test]
    fn a_login_path_knob_replaces_the_login_shell() {
        let asked = std::cell::Cell::new(false);
        let path = super::base_path(Some("/shims:/usr/bin".into()), || {
            asked.set(true);
            "/opt/homebrew/bin".into()
        });
        assert_eq!(path, "/shims:/usr/bin");
        assert!(!asked.get(), "the login shell was not asked");
        assert_eq!(super::base_path(None, || "/from/shell".into()), "/from/shell");
    }
}
