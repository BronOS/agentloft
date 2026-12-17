//! Bringing tabs back after a daemon restart: shells reopen fresh in their folder, commands come back stopped with
//! "Run again" (a command may not be safe to repeat), and a tab whose project folder is gone stays, marked so.

use std::sync::Arc;

use tokio::sync::Semaphore;

use crate::ports::{Launch, TabState};
use crate::state::{RESTORE_AT_ONCE, RESTORED_SIZE, State};

/// What `State::restore` did with the stored tabs.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RestoreReport {
    /// Shells started fresh.
    pub started: u32,
    /// Commands left stopped (and shells that could not start).
    pub stopped: u32,
    /// Tabs whose project folder is gone.
    pub missing: u32,
}

impl State {
    /// Brings the stored tabs back after a daemon start, before it listens: shells start fresh in their project's
    /// folder (at most [`RESTORE_AT_ONCE`] at a time), commands wait stopped for "Run again", and a tab whose project
    /// folder is gone is shown as such. Nothing is written to the store.
    pub async fn restore(self: &Arc<Self>) -> RestoreReport {
        let mut report = RestoreReport::default();
        let gate = Arc::new(Semaphore::new(RESTORE_AT_ONCE));
        let mut starting = Vec::new();
        for record in self.model.terminal_records() {
            let dir = self.model.project(&record.project).map(|p| p.folder).filter(|d| d.is_dir());
            let dormant = match (dir, &record.launch) {
                (None, _) => {
                    report.missing += 1;
                    TabState::FolderMissing
                }
                (Some(_), Launch::Command { .. } | Launch::Agent { .. }) => {
                    report.stopped += 1;
                    TabState::Stopped
                }
                (Some(dir), Launch::Shell) => {
                    let (state, gate) = (self.clone(), gate.clone());
                    starting.push(tokio::spawn(async move {
                        let _turn = gate.acquire_owned().await.expect("the gate stays open");
                        let (id, project) = (record.id, record.project.clone());
                        let spawned = {
                            let state = state.clone();
                            tokio::task::spawn_blocking(move || {
                                state.spawn(
                                    id,
                                    &record.project,
                                    &record.launch,
                                    dir,
                                    (RESTORED_SIZE, Default::default()),
                                    1,
                                )
                            })
                            .await
                            .unwrap_or_else(|e| Err(format!("the start failed: {e}")))
                        };
                        let started = spawned.and_then(|live| state.register(live));
                        match &started {
                            // Its project was removed meanwhile: there is no tab left to show.
                            Err(e) if e == crate::state::CLOSED => {}
                            Err(e) => {
                                eprintln!("restore: terminal {} did not start: {e}", id.0);
                                state.set_dormant(id, &project, 1, TabState::Stopped);
                            }
                            Ok(()) => {}
                        }
                        started.is_ok()
                    }));
                    continue;
                }
            };
            self.set_dormant(record.id, &record.project, 1, dormant);
        }
        for task in starting {
            match task.await {
                Ok(true) => report.started += 1,
                _ => report.stopped += 1,
            }
        }
        report
    }
}

#[cfg(test)]
mod tests;
