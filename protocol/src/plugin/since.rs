//! The SDK minor version each manifest field and value first appeared in. `validate` refuses a manifest that uses one
//! newer than its own `sdk` lower bound ("`viewFrame` needs `sdk: ^1.2`"); `gen` writes the same table to
//! `sdk/plugin-api/since.json` for authors. A path is the field's place, `[]` for a list's items, and `=value` for one
//! value of an enumerated field. A field not listed here is as old as API 1.0.

/// `(path, "M.m")`, sorted by path.
pub const SINCE: &[(&str, &str)] = &[
    ("api", "1.0"),
    ("author", "1.0"),
    ("capabilities.files", "1.0"),
    ("capabilities.files[].also", "1.0"),
    ("capabilities.net", "1.0"),
    ("capabilities.net[]=public", "1.0"),
    ("capabilities.oauth", "1.0"),
    ("capabilities.protocol", "1.0"),
    ("capabilities.protocol[]=agents.open", "1.0"),
    ("capabilities.protocol[]=agents.read", "1.0"),
    ("capabilities.protocol[]=agents.send", "1.0"),
    ("capabilities.protocol[]=files.open", "1.0"),
    ("capabilities.protocol[]=files.outside", "1.0"),
    ("capabilities.protocol[]=links.open", "1.0"),
    ("capabilities.protocol[]=notify", "1.0"),
    ("capabilities.protocol[]=rooms", "1.0"),
    ("capabilities.protocol[]=terminals.open", "1.0"),
    ("capabilities.protocol[]=terminals.read", "1.0"),
    ("capabilities.protocol[]=transfers.offer", "1.0"),
    ("capabilities.run", "1.0"),
    ("contributes.actions", "1.0"),
    ("contributes.actions[].only=agentReplies", "1.0"),
    ("contributes.actions[].overlayType", "1.0"),
    ("contributes.actions[].place=overlayToolbar", "1.0"),
    ("contributes.actions[].place=palette", "1.0"),
    ("contributes.actions[].place=tabMenu", "1.0"),
    ("contributes.actions[].place=tabSwitch", "1.0"),
    ("contributes.actions[].place=terminalHover", "1.0"),
    ("contributes.actions[].place=viewFrame", "1.0"),
    ("contributes.actions[].targets", "1.0"),
    ("contributes.agent", "1.0"),
    ("contributes.agent.home", "1.0"),
    ("contributes.agent.home.allows", "1.0"),
    ("contributes.agent.home.skills", "1.0"),
    ("contributes.commands", "1.0"),
    ("contributes.commands[].callers", "1.0"),
    ("contributes.openers", "1.0"),
    ("contributes.overlayTypes", "1.0"),
    ("contributes.services", "1.0"),
    ("contributes.settings", "1.0"),
    ("contributes.settings.fields[].type=argv", "1.0"),
    ("contributes.settings.fields[].type=boolean", "1.0"),
    ("contributes.settings.fields[].type=choice", "1.0"),
    ("contributes.settings.fields[].type=folder", "1.0"),
    ("contributes.settings.fields[].type=host", "1.0"),
    ("contributes.settings.fields[].type=integer", "1.0"),
    ("contributes.settings.fields[].type=list", "1.0"),
    ("contributes.settings.fields[].type=number", "1.0"),
    ("contributes.settings.fields[].type=program", "1.0"),
    ("contributes.settings.fields[].type=secret", "1.0"),
    ("contributes.settings.fields[].type=server", "1.0"),
    ("contributes.settings.fields[].type=string", "1.0"),
    ("contributes.skills", "1.0"),
    ("contributes.views", "1.0"),
    ("contributes.views[].hosts[]=file", "1.0"),
    ("contributes.views[].hosts[]=overlay", "1.0"),
    ("contributes.views[].hosts[]=settings", "1.0"),
    ("contributes.views[].hosts[]=slot", "1.0"),
    ("contributes.views[].hosts[]=tab", "1.0"),
    ("contributes.views[].hosts[]=zone", "1.0"),
    ("contributes.views[].keys", "1.0"),
    ("contributes.views[].notes", "1.0"),
    ("contributes.views[].overlayType", "1.0"),
    ("contributes.views[].zone", "1.0"),
    ("description", "1.0"),
    ("guests", "1.0"),
    ("guests.aware", "1.0"),
    ("homepage", "1.0"),
    ("icon", "1.0"),
    ("id", "1.0"),
    ("keepRunning", "1.0"),
    ("main", "1.0"),
    ("name", "1.0"),
    ("scope", "1.0"),
    ("sdk", "1.0"),
    ("setup", "1.0"),
    ("setup.check", "1.0"),
    ("setup.steps", "1.0"),
    ("version", "1.0"),
];

/// The minor a path first appeared in, as `(major, minor)`; `None` for a path the table does not list (API 1.0).
pub fn since(path: &str) -> Option<(u32, u32)> {
    let (_, v) = SINCE.iter().find(|(p, _)| *p == path)?;
    let (major, minor) = v.split_once('.')?;
    Some((major.parse().ok()?, minor.parse().ok()?))
}

/// `since.json`'s text: `{ "manifest": { "<path>": "M.m" } }`, sorted, two-space indented, a newline at the end.
pub fn since_json() -> String {
    let manifest: serde_json::Map<String, serde_json::Value> =
        SINCE.iter().map(|(p, v)| ((*p).to_string(), serde_json::Value::String((*v).to_string()))).collect();
    let mut out = serde_json::to_string_pretty(&serde_json::json!({ "manifest": manifest })).expect("a map serialises");
    out.push('\n');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_table_is_sorted_and_unique() {
        let paths: Vec<&str> = SINCE.iter().map(|(p, _)| *p).collect();
        let mut sorted = paths.clone();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(paths, sorted);
        for (p, v) in SINCE {
            assert!(since(p).is_some(), "{p}: {v} is not M.m");
        }
    }
}
