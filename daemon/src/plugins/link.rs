//! A backend's stdio link: its frames and byte streams. Not built yet.

use std::sync::Arc;

use super::hub::Deps;
use super::ports::Streams;

/// Not built yet: the port refuses.
pub fn build(_: &Deps) -> Arc<dyn Streams> {
    Arc::new(super::fake::NotBuilt)
}
