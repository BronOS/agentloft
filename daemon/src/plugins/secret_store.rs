//! The system's secret store. Not built yet.

use std::sync::Arc;

use super::hub::Deps;
use super::ports::SecretStore;

/// Not built yet: the port refuses.
pub fn build(_: &Deps) -> Arc<dyn SecretStore> {
    Arc::new(super::fake::NotBuilt)
}
