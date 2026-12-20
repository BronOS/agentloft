//! The skill folders of the plugins on in a project, for one adapter.

use std::io;
use std::path::{Path, PathBuf};

use agentloft_protocol::{PluginId, ProjectId};

/// `None` when isolated or when no plugin on there has skills.
pub fn build(
    _data: &Path,
    _reg: &dyn crate::plugins::ports::Registry,
    _adapter: &PluginId,
    _project: &ProjectId,
    _isolated: bool,
) -> io::Result<Option<PathBuf>> {
    Ok(None)
}
