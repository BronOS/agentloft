//! The data of a `signal` call (a watch's change, a handle's outcome) and the replies the daemon reads back, as
//! the backend's SDK sends and reads them. `CallPayload::Signal` carries them as JSON; these name their shapes.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{FileEntry, StorageKey};

/// A watch of a whole list (projects, terminals, settings, actions, services): the snapshot first and again on each
/// change.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ListSignal {
    Snapshot(serde_json::Value),
}

/// `host.storage.watch`: the keys first, then one key at a time. Values are never sent: read one with `get`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum StorageSignal {
    Snapshot(Vec<StorageKey>),
    Change(StorageChange),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct StorageChange {
    pub key: String,
    /// Absent: the key was deleted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub revision: Option<String>,
}

/// `host.files.watch`: `ready` once watching, then each change; `overflow` when the system dropped changes; `gone`
/// when the folder was removed or moved away, and the watch ends.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum FilesSignal {
    Ready(bool),
    Change(FileChange),
    Gone(bool),
    /// The system dropped changes: list the folder again. The watch stays open.
    Overflow(bool),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FileChange {
    pub name: String,
    /// Absent: the name is gone from the folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub entry: Option<FileEntry>,
}

/// A handle's outcome, on the `sub` its open answered: a view or terminal closed, a terminal's program ended, a
/// child exited.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum HandleOutcome {
    Closed {
        /// `person`, `plugin`, `project` (its project was removed) or another word.
        how: String,
    },
    Ended {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        code: Option<i32>,
    },
    Exit {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        code: Option<i32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        signal: Option<String>,
    },
}

/// The reply to a `command` call.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
pub struct CommandReply {
    /// Base64.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub stdout: Option<String>,
    /// Base64.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub stderr: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub code: Option<i32>,
}

/// The reply to a `sendText` call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SendTextReply {
    pub text: String,
}

/// The reply to an `itemText` call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ItemTextReply {
    pub text: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_setting_field_is_its_declaration_and_its_value() {
        let wire = json!({"key": "dir", "type": "folder", "label": "Folder", "access": "read", "value": "/x"});
        let f: crate::plugin::SettingField = serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(f.value, Some(json!("/x")));
        let back = serde_json::to_value(&f).unwrap();
        assert_eq!(back["key"], "dir");
        assert_eq!(back["value"], "/x");
        assert!(back.get("set").is_none());
        let unknown = json!({"key": "dir", "type": "folder", "label": "Folder", "help": "x"});
        assert!(serde_json::from_value::<crate::plugin::SettingField>(unknown).is_err(), "the declaration's own rule");
    }

    #[test]
    fn the_shapes_are_the_sdk_s() {
        assert_eq!(serde_json::to_value(FilesSignal::Overflow(true)).unwrap(), json!({"overflow": true}));
        let gone = serde_json::to_value(FilesSignal::Gone(true)).unwrap();
        assert_eq!(gone, json!({"gone": true}));
        let exit = HandleOutcome::Exit { code: Some(1), signal: None };
        assert_eq!(serde_json::to_value(exit).unwrap(), json!({"exit": {"code": 1}}));
        let closed = HandleOutcome::Closed { how: "person".into() };
        assert_eq!(serde_json::to_value(closed).unwrap(), json!({"closed": {"how": "person"}}));
        let change = StorageSignal::Change(StorageChange { key: "k".into(), revision: None });
        assert_eq!(serde_json::to_value(change).unwrap(), json!({"change": {"key": "k"}}));
    }
}
