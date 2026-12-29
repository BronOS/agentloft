//! `overlay.*` and `frame.*`: programs over the window, and the header a frame shows (a split pane, a panel, an
//! overlay). Whoever opens a frame sets its title and buttons; the app draws its own ✕. A button does nothing by itself:
//! a press is an event to whoever set it.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{Empty, Launch, ProjectId, TerminalId};
use crate::capability::{Capability, Target};
use crate::event::Event;
use crate::method::Method;

/// The icons a frame's button, a view or an action may show: the core set only, never one an opener supplies.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum CoreIcon {
    Check,
    Play,
    Refresh,
    External,
    Pen,
    Search,
    Trash,
    Info,
    Bubble,
    Files,
    FilePlus,
    FolderPlus,
    Eye,
    List,
    Gear,
    Spark,
    Term,
    Mail,
}

/// One button in a frame's header. Its label is drawn as text, cleaned of control, bidi and zero-width characters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Button {
    /// `[A-Za-z0-9._-]{1,40}`, unique in its frame.
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon: Option<CoreIcon>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pressed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub disabled: Option<bool>,
}

/// Who set a frame's title and buttons.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FrameBy {
    /// A person in a client.
    Person,
    /// `aloft` at a shell prompt on this machine.
    Shell,
    /// `aloft` inside a terminal: that terminal.
    Agent { terminal: TerminalId },
}

/// A terminal's frame header, as its opener set it. It belongs to the terminal, so it survives a move.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Frame {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    /// Live as long as the connection that set them.
    pub buttons: Vec<Button>,
    pub by: FrameBy,
}

/// What happened to a frame, for whoever set its buttons or opened it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FrameWhat {
    /// A person pressed one of its buttons. The program keeps running.
    Pressed { button: String },
    /// Its program ended; `code` is `null` when it was killed by a signal or its status is unknown.
    Ended { code: Option<i32> },
}

/// `frame.event`'s data.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FrameEventData {
    pub terminal: TerminalId,
    pub what: FrameWhat,
}

// ---- overlay.open, overlay.close ------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct OverlayOpenParams {
    pub project: ProjectId,
    pub launch: Launch,
    /// The frame's title.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    /// Percent of the window, 40 to 100; absent, the `overlaySize` setting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub size: Option<u8>,
    /// The frame's buttons; their presses come to this connection as `frame.event`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub buttons: Option<Vec<Button>>,
    /// The terminal's size; absent (a command line has no screen), the first owner window that attaches sizes it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cols: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub rows: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct OverlayOpenResult {
    pub terminal: TerminalId,
}

pub struct OverlayOpen;

impl Method for OverlayOpen {
    const NAME: &'static str = "overlay.open";
    const DOC: &'static str = "Open a program over a project's windows, on top of its stack of overlays.";
    const CAPABILITY: Capability = Capability::OverlayOpen;
    type Params = OverlayOpenParams;
    type Result = OverlayOpenResult;
    fn target(params: &OverlayOpenParams) -> Target {
        Target::Project(params.project.clone())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct OverlayCloseParams {
    pub terminal: TerminalId,
}

pub struct OverlayClose;

impl Method for OverlayClose {
    const NAME: &'static str = "overlay.close";
    const DOC: &'static str =
        "End an overlay's program and close it; refused for a terminal that is not an overlay now.";
    const CAPABILITY: Capability = Capability::FrameEdit;
    type Params = OverlayCloseParams;
    type Result = Empty;
    fn target(params: &OverlayCloseParams) -> Target {
        Target::Terminal(params.terminal)
    }
}

// ---- frame.set, frame.press ----------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FrameSetParams {
    pub terminal: TerminalId,
    /// The frame's title; absent leaves it, an empty one clears it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    /// The frame's buttons, all of them; absent leaves them. Their presses come to this connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub buttons: Option<Vec<Button>>,
}

pub struct FrameSet;

impl Method for FrameSet {
    const NAME: &'static str = "frame.set";
    const DOC: &'static str = "Set a frame's title or buttons; the buttons last as long as this connection.";
    const CAPABILITY: Capability = Capability::FrameEdit;
    type Params = FrameSetParams;
    type Result = Empty;
    fn target(params: &FrameSetParams) -> Target {
        Target::Terminal(params.terminal)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FramePressParams {
    pub terminal: TerminalId,
    pub button: String,
}

pub struct FramePress;

impl Method for FramePress {
    const NAME: &'static str = "frame.press";
    const DOC: &'static str = "A person pressed a frame's button: told to whoever set it, and nothing else.";
    const CAPABILITY: Capability = Capability::TerminalWrite;
    type Params = FramePressParams;
    type Result = Empty;
    fn target(params: &FramePressParams) -> Target {
        Target::Terminal(params.terminal)
    }
}

pub struct FrameEvent;

impl Event for FrameEvent {
    const TOPIC: &'static str = "frame.event";
    const DOC: &'static str =
        "A frame's button was pressed, or its program ended: sent to whoever set it or opened it.";
    const CAPABILITY: Capability = Capability::FrameEdit;
    type Data = FrameEventData;
    fn target(data: &FrameEventData) -> Target {
        Target::Terminal(data.terminal)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_frame_reads_and_writes_as_documented() {
        let frame = Frame {
            title: Some("Review".into()),
            buttons: vec![Button {
                id: "done".into(),
                label: "Done".into(),
                icon: Some(CoreIcon::Check),
                pressed: None,
                disabled: Some(true),
            }],
            by: FrameBy::Agent { terminal: TerminalId(3) },
        };
        let wire = json!({
            "title": "Review",
            "buttons": [{"id": "done", "label": "Done", "icon": "check", "disabled": true}],
            "by": {"kind": "agent", "terminal": 3}
        });
        assert_eq!(serde_json::to_value(&frame).unwrap(), wire);
        assert_eq!(serde_json::from_value::<Frame>(wire).unwrap(), frame);
        let ended = FrameEventData { terminal: TerminalId(3), what: FrameWhat::Ended { code: None } };
        assert_eq!(
            serde_json::to_value(&ended).unwrap(),
            json!({"terminal": 3, "what": {"kind": "ended", "code": null}})
        );
    }
}
