//! Starting, stopping and restarting backends. Not built yet.

use std::sync::Arc;

use super::hub::Deps;
use super::ports::Hosts;

/// Not built yet: the port refuses.
pub fn build(_: &Deps) -> Arc<dyn Hosts> {
    Arc::new(super::fake::NotBuilt)
}
