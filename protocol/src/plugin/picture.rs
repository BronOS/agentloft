//! A plugin's preview images (ADR 0074): `card.png` and `screenshot.png` at its root, for the owner's Settings.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::PluginId;
use crate::capability::Target;

/// Which of a plugin's two pictures.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum PictureKind {
    /// `card.png`: the small drawn picture that stands beside its name.
    Card,
    /// `screenshot.png`: the large one on its page.
    Screenshot,
}

/// A picture that can be shown: how large it is, so its place is there before it is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Picture {
    pub width: u32,
    pub height: u32,
    /// Changes with the picture's bytes.
    pub revision: String,
}

/// The pictures a plugin has; each absent when it has none that can be shown.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Pictures {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub card: Option<Picture>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub screenshot: Option<Picture>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct PluginPictureParams {
    /// An installed plugin, or one that comes with agentloft and waits for its approval.
    pub plugin: PluginId,
    pub kind: PictureKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct PluginPictureResult {
    /// For one `GET /d/<token>`, within 60 s, while this connection lives. Never shown, never kept.
    pub token: String,
}

method!(
    PluginPicture,
    "plugin.picture",
    "A token for the bytes of one of a plugin's pictures, checked again as they are sent.",
    PluginRead,
    PluginPictureParams => PluginPictureResult,
    // Not the plugin itself: one that waits for its approval is no target yet.
    |_p| Target::None
);
