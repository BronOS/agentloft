//! The installed plugins. Not built yet.

use std::sync::Arc;

use super::hub::Deps;
use super::ports::Registry;

/// Not built yet: the port refuses.
pub fn build(_: &Deps) -> Arc<dyn Registry> {
    Arc::new(super::fake::NotBuilt)
}
