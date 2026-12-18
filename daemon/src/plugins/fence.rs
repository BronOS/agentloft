//! Opening a path under a grant, never outside it. Not built yet.

use std::sync::Arc;

use super::hub::Deps;
use super::ports::Fence;

/// Not built yet: the port refuses.
pub fn build(_: &Deps) -> Arc<dyn Fence> {
    Arc::new(super::fake::NotBuilt)
}
