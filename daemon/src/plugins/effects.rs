//! What core does in a client for a plugin. Not built yet.

use std::sync::Arc;

use super::hub::Deps;
use super::ports::Effects;

/// Not built yet: the port refuses.
pub fn build(_: &Deps) -> Arc<dyn Effects> {
    Arc::new(super::fake::NotBuilt)
}
