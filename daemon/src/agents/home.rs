//! An adapter's home for one terminal, rebuilt before each start.

use std::path::{Path, PathBuf};

use agentloft_protocol::{HomeDecl, HomeFile, PluginId, TerminalId};
// A copied `.toml` and an adapter's file of the same name merge as TOML, keeping the person's comments.
use toml_edit as _;

/// The home built for an adapter's agent in one terminal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuiltHome {
    /// The variable the home's folder is set in.
    pub env: String,
    pub path: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HomeError {
    /// Not built yet, or a file it could not place.
    Unavailable(String),
}

pub fn path(data: &Path, adapter: &PluginId, terminal: TerminalId) -> PathBuf {
    data.join("agents").join(&adapter.0).join("home").join(terminal.0.to_string())
}

#[allow(clippy::too_many_arguments)]
pub fn build(
    _data: &Path,
    _adapter: &PluginId,
    _terminal: TerminalId,
    _decl: &HomeDecl,
    _isolated: bool,
    _home_dir: &Path,
    _files: &[HomeFile],
) -> Result<BuiltHome, HomeError> {
    Err(HomeError::Unavailable("an adapter's home is not built yet".into()))
}
