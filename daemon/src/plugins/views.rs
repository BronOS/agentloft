//! View placements. Not built yet.

use std::sync::Arc;

use super::hub::Deps;
use super::ports::Views;

/// Not built yet: the port refuses.
pub fn build(_: &Deps) -> Arc<dyn Views> {
    Arc::new(super::fake::NotBuilt)
}
