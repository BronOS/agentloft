//! The plugin rows (migration 0005): loading them into records at start and writing what the registry changes.
//! The registry is their one writer; the records it keeps in memory are the domain's (`PluginRecords`).

use std::sync::Arc;

use super::SqlDomains;
use crate::store::Store;

impl SqlDomains {
    /// The store, shared with the plugin runtime (it is one connection: the plugin rows, storage and settings go
    /// through the same one).
    pub fn plugin_store(&self) -> Arc<Store> {
        self.store.clone()
    }
}
