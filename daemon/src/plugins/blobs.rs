//! Blobs: bytes for pages and services, each its plugin's. Not built yet.

use std::sync::Arc;

use super::hub::Deps;
use super::ports::Blobs;

/// Not built yet: the port refuses.
pub fn build(_: &Deps) -> Arc<dyn Blobs> {
    Arc::new(super::fake::NotBuilt)
}
