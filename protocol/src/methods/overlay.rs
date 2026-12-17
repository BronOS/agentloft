//! `overlay.*` and `frame.*`: programs over the window, and the header a frame shows (a split pane, a panel, an
//! overlay). Whoever opens a frame sets its title and buttons; the app draws its own ✕. A button does nothing by itself:
//! a press is an event to whoever set it.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::TerminalId;

/// The icons a frame's button may show: the core set only, never one an opener supplies.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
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
