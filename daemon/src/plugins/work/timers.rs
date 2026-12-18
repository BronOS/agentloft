//! Kept timers (`ctx.timers.every`): rows in `plugin_timers` (the store keeps them across restarts), and the task
//! that starts a backend when one is due (a `timer` call, 60 s). At least 60 s apart, 16 a plugin. A timer missed while
//! the daemon was down fires once, at start (the scheduler starts once the daemon serves links). Whatever a timer's
//! call answers, it is due again a period later.

use std::sync::Arc;
use std::time::Duration;

use agentloft_protocol::{CallPayload, ErrorCode, PluginId, PluginScope, ProjectId, WireError};
use rusqlite::{OptionalExtension, params};
use tokio::sync::Notify;

use crate::plugins::ports::{HostKey, Hosts, Registry};
use crate::ports::Clock;
use crate::store::Store;

/// Kept timers a plugin may have.
pub const TIMERS_PER_PLUGIN: usize = 16;
/// The shortest period, unless the test knob says less.
pub const MIN_SECONDS: u32 = 60;
/// How long a due timer's call may take.
pub const TIMER_CALL: Duration = Duration::from_secs(60);
/// A timer's name: 1 to 64 characters.
pub const NAME_MAX: usize = 64;
/// The scheduler looks again at least this often.
const IDLE_WAKE: Duration = Duration::from_secs(3600);

/// One kept timer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Kept {
    pub plugin: PluginId,
    /// The project it was kept for; none: the app's.
    pub project: Option<ProjectId>,
    pub name: String,
    pub seconds: u32,
    /// When it next fires, in the clock's milliseconds.
    pub due: i64,
}

pub struct Timers {
    store: Arc<Store>,
    clock: Arc<dyn Clock>,
    registry: Arc<dyn Registry>,
    hosts: Arc<dyn Hosts>,
    min_seconds: u32,
    wake: Notify,
}

fn scope(project: Option<&ProjectId>) -> &str {
    project.map_or("app", |p| p.0.as_str())
}

fn failed(e: impl std::fmt::Display) -> WireError {
    WireError::new(ErrorCode::Failed, format!("the kept timers: {e}"))
}

impl Timers {
    pub fn new(
        store: Arc<Store>,
        clock: Arc<dyn Clock>,
        registry: Arc<dyn Registry>,
        hosts: Arc<dyn Hosts>,
        min_seconds: Option<u32>,
    ) -> Arc<Timers> {
        let min_seconds = min_seconds.unwrap_or(MIN_SECONDS);
        Arc::new(Timers { store, clock, registry, hosts, min_seconds, wake: Notify::new() })
    }

    /// Keeps a timer. The same name again with the same period keeps its due time (a backend calls `every` at each
    /// start); a new period starts from now.
    pub fn every(
        &self,
        plugin: &PluginId,
        project: Option<&ProjectId>,
        name: &str,
        seconds: u32,
    ) -> Result<(), WireError> {
        if name.is_empty() || name.chars().count() > NAME_MAX {
            return Err(WireError::new(ErrorCode::BadParams, format!("a timer's name is 1 to {NAME_MAX} characters")));
        }
        if seconds < self.min_seconds {
            return Err(WireError::new(
                ErrorCode::BadParams,
                format!("a timer is at least {} seconds", self.min_seconds),
            ));
        }
        let due = self.clock.now().0.saturating_add(i64::from(seconds) * 1000);
        let scope = scope(project);
        let outcome = self
            .store
            .write(|tx| -> rusqlite::Result<Result<(), WireError>> {
                let current: Option<u32> = tx
                    .query_row(
                        "SELECT seconds FROM plugin_timers WHERE plugin = ?1 AND scope = ?2 AND name = ?3",
                        params![plugin.0, scope, name],
                        |r| r.get(0),
                    )
                    .optional()?;
                match current {
                    Some(s) if s == seconds => return Ok(Ok(())),
                    Some(_) => {}
                    None => {
                        let n: i64 = tx.query_row(
                            "SELECT COUNT(*) FROM plugin_timers WHERE plugin = ?1",
                            params![plugin.0],
                            |r| r.get(0),
                        )?;
                        if n >= TIMERS_PER_PLUGIN as i64 {
                            return Ok(Err(WireError::new(
                                ErrorCode::Limited,
                                format!("at most {TIMERS_PER_PLUGIN} timers a plugin"),
                            )
                            .because("tooMany")));
                        }
                    }
                }
                tx.execute(
                    "INSERT INTO plugin_timers (plugin, scope, name, seconds, due) VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT (plugin, scope, name) DO UPDATE SET seconds = ?4, due = ?5",
                    params![plugin.0, scope, name, seconds, due],
                )?;
                Ok(Ok(()))
            })
            .map_err(failed)?;
        outcome?;
        self.wake.notify_one();
        Ok(())
    }

    /// Drops a kept timer; one not kept needs nothing.
    pub fn cancel(&self, plugin: &PluginId, project: Option<&ProjectId>, name: &str) -> Result<(), WireError> {
        self.store
            .write(|tx| {
                tx.execute(
                    "DELETE FROM plugin_timers WHERE plugin = ?1 AND scope = ?2 AND name = ?3",
                    params![plugin.0, scope(project), name],
                )
            })
            .map_err(failed)?;
        self.wake.notify_one();
        Ok(())
    }

    /// Every kept timer, soonest first.
    pub fn all(&self) -> Vec<Kept> {
        let rows = self.store.read(|c| {
            let mut q = c.prepare(
                "SELECT plugin, scope, name, seconds, due FROM plugin_timers ORDER BY due, plugin, scope, name",
            )?;
            let rows = q.query_map([], |r| {
                let scope: String = r.get(1)?;
                Ok(Kept {
                    plugin: PluginId(r.get(0)?),
                    project: (scope != "app").then_some(ProjectId(scope)),
                    name: r.get(2)?,
                    seconds: r.get(3)?,
                    due: r.get(4)?,
                })
            })?;
            rows.collect::<Result<Vec<_>, _>>()
        });
        rows.unwrap_or_default()
    }

    fn set_due(&self, k: &Kept, due: i64) {
        let _ = self.store.write(|tx| {
            tx.execute(
                "UPDATE plugin_timers SET due = ?4 WHERE plugin = ?1 AND scope = ?2 AND name = ?3",
                params![k.plugin.0, scope(k.project.as_ref()), k.name, due],
            )
        });
    }

    /// Fires every due timer, then waits for the next or a change. Runs for the daemon's life.
    pub async fn run(self: Arc<Self>) {
        loop {
            let now = self.clock.now().0;
            let mut next: Option<i64> = None;
            for k in self.all() {
                let due = if k.due <= now {
                    let due = now.saturating_add(i64::from(k.seconds) * 1000);
                    self.set_due(&k, due);
                    self.fire(&k);
                    due
                } else {
                    k.due
                };
                next = Some(next.map_or(due, |n| n.min(due)));
            }
            let wait =
                next.map_or(IDLE_WAKE, |n| Duration::from_millis(u64::try_from(n - now).unwrap_or(0)).min(IDLE_WAKE));
            tokio::select! {
                () = tokio::time::sleep(wait) => {}
                () = self.wake.notified() => {}
            }
        }
    }

    /// Starts the timer's backend with a `timer` call, unless its plugin is gone or off where it was kept.
    fn fire(self: &Arc<Self>, k: &Kept) {
        let Some(record) = self.registry.record(&k.plugin) else { return };
        let on = match &k.project {
            Some(p) => record.on.contains(p),
            None => !record.on.is_empty(),
        };
        if !on {
            return;
        }
        let project = if record.manifest.scope == PluginScope::Project { k.project.clone() } else { None };
        if record.manifest.scope == PluginScope::Project && project.is_none() {
            return;
        }
        let key = HostKey { plugin: k.plugin.clone(), project };
        let call = self.hosts.call(
            key,
            CallPayload::Timer { name: k.name.clone() },
            None,
            std::time::Instant::now() + TIMER_CALL,
        );
        // Its answer, whatever it is (a plugin's own `unavailable` included), is the timer's: it is due a period
        // later. A timer due before the daemon serves links waits for it (the scheduler starts once it does).
        tokio::spawn(async move {
            let _ = call.await;
        });
    }
}
