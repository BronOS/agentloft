//! The generated, committed files: the TS protocol module for clients and plugin hosts, and the capability
//! table for review (foundations §2, "Review aid"). `cargo run -p agentloft-protocol --bin gen` writes them;
//! the tests below fail when the committed bytes differ, so a protocol change always shows up in a diff.

use std::fmt::Write as _;
use std::path::{Path, PathBuf};

use crate::methods::{all_events, all_methods, ts_declarations};

/// Where the generated files live, relative to the workspace root.
pub const TS_PATH: &str = "sdk/src/protocol.gen.ts";
pub const TABLE_PATH: &str = "protocol/capabilities.md";
pub const PLUGIN_TS_PATH: &str = "sdk/src/plugin.gen.ts";
pub const SINCE_PATH: &str = "sdk/plugin-api/since.json";
/// The manifest's JSON schema, for editors and for checking a `plugin.json` outside the daemon (the shapes only:
/// the rules beyond them are `Manifest::validate`'s).
pub const MANIFEST_SCHEMA_PATH: &str = "sdk/plugin-api/manifest.schema.json";

/// The methods a plugin's backend may call over its link (the router's structural rule says the same).
pub fn is_plugin_method(name: &str) -> bool {
    name.starts_with("host.") || name == "system.ping"
}

/// What each watch a plugin may start sends in its signals: a type reached only through a signal is no method's
/// params or result, so the plugin's module would miss it without this list. A new `host.*.watch` must be added
/// (`every_watch_names_its_signal_item`).
pub const PLUGIN_SIGNAL_ITEMS: &[(&str, &str)] = &[
    ("host.actions.watch", "ActionTarget"),
    ("host.agents.watch", "AgentSummary"),
    ("host.files.watch", "FilesSignal"),
    ("host.projects.watch", "ProjectSummary"),
    ("host.services.watch", "ServiceProvider"),
    ("host.settings.watch", "JsonValue"),
    ("host.storage.watch", "StorageSignal"),
    ("host.terminals.watch", "TerminalSummary"),
    ("host.views.watch", "ViewInstanceInfo"),
];

/// The methods `aloft` may call inside a program a plugin started.
pub fn is_plugin_child_method(name: &str) -> bool {
    matches!(name, "command.run" | "command.abort" | "command.list" | "system.ping")
}

/// The capitalised words a TS text uses as names, outside comments.
fn referenced(ts: &str) -> Vec<&str> {
    let mut words = Vec::new();
    for line in ts.lines().map(str::trim_start) {
        if line.starts_with("//") || line.starts_with("/**") || line.starts_with('*') {
            continue;
        }
        let code = line.split("/**").next().unwrap_or(line);
        // String literals ("TERM") are values, not names: every odd piece between quotes is one.
        for piece in code.split('"').step_by(2) {
            words.extend(
                piece
                    .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                    .filter(|w| w.starts_with(|c: char| c.is_ascii_uppercase())),
            );
        }
    }
    words
}

/// The plugin backend's TS module: the host methods by name, `plugin.call`'s data, the manifest, and every type
/// those use, so it stands alone (a plugin imports nothing of the client protocol).
pub fn plugin_typescript() -> String {
    let cfg = ts_rs::Config::new();
    let decls = ts_declarations(&cfg);
    let methods: Vec<_> = all_methods().into_iter().filter(|m| is_plugin_method(m.name)).collect();
    let mut want: std::collections::BTreeSet<String> = [
        "PluginCallData",
        "Manifest",
        "AgentloftError",
        "PluginErrorCode",
        "CallPayload",
        "ListSignal",
        "StorageSignal",
        "FilesSignal",
        "HandleOutcome",
        "CommandReply",
        "SendTextReply",
        "ItemTextReply",
        "OwnFile",
        "OwnFilePart",
        "OAuthReason",
        // What an adapter answers the daemon's `agent.*` calls with.
        "Detected",
        "AdapterLaunch",
        "HookAnswer",
        "LatestReply",
    ]
    .into_iter()
    .map(String::from)
    .collect();
    for m in &methods {
        want.insert(m.params_ts.clone());
        want.insert(m.result_ts.clone());
    }
    want.extend(PLUGIN_SIGNAL_ITEMS.iter().map(|(_, item)| (*item).to_string()));
    loop {
        let before = want.len();
        for (name, decl) in &decls {
            if want.contains(name) {
                let more: Vec<String> = referenced(decl).into_iter().map(String::from).collect();
                want.extend(more);
            }
        }
        if want.len() == before {
            break;
        }
    }
    let mut out = String::from(
        "// Generated from the Rust protocol types by `cargo run -p agentloft-protocol --bin gen`.\n\
         // Do not edit: change protocol/src and regenerate. A plugin's backend speaks this over its link.\n\n",
    );
    writeln!(out, "export const PROTOCOL_VERSION = {};", crate::PROTOCOL_VERSION).unwrap();
    writeln!(out, "/** The largest `data` a view message carries, serialised. */").unwrap();
    writeln!(out, "export const MAX_PLUGIN_MESSAGE = {};\n", crate::plugin::MAX_PLUGIN_MESSAGE).unwrap();
    for (name, decl) in &decls {
        if want.contains(name) {
            writeln!(out, "export {decl}\n").unwrap();
        }
    }
    out.push_str("export type HostMethods = {\n");
    for m in &methods {
        writeln!(out, "  /** {} */", m.doc).unwrap();
        writeln!(out, "  \"{}\": {{ params: {}; result: {} }};", m.name, m.params_ts, m.result_ts).unwrap();
    }
    out.push_str("};\n\nexport type HostEvents = {\n");
    for e in all_events().into_iter().filter(|e| e.topic == "plugin.call") {
        writeln!(out, "  /** {} */", e.doc).unwrap();
        writeln!(out, "  \"{}\": {};", e.topic, e.data_ts).unwrap();
    }
    out.push_str("};\n");
    out
}

pub fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().expect("protocol/ has a parent").to_path_buf()
}

/// The TS module: every type declaration, then `Methods`, mapping each method name to its params and result
/// so a client's `call` is typed by the name alone, and `Events`, mapping each topic to its data type.
pub fn typescript() -> String {
    let cfg = ts_rs::Config::new();
    let mut out = String::from(
        "// Generated from the Rust protocol types by `cargo run -p agentloft-protocol --bin gen`.\n\
         // Do not edit: change protocol/src and regenerate.\n\n",
    );
    writeln!(out, "export const PROTOCOL_VERSION = {};\n", crate::PROTOCOL_VERSION).unwrap();
    writeln!(
        out,
        "/** The most bytes of one piece of an upload, the most files of one, and the most dropped on a terminal. */"
    )
    .unwrap();
    writeln!(out, "export const UPLOAD_PIECE_MAX = {};", crate::UPLOAD_PIECE_MAX).unwrap();
    writeln!(out, "export const UPLOAD_FILES_MAX = {};", crate::UPLOAD_FILES_MAX).unwrap();
    writeln!(out, "export const DROP_FILES_MAX = {};\n", crate::DROP_FILES_MAX).unwrap();
    writeln!(
        out,
        "/** The line typed after an item of a view with `notes`: with the person's notes, and without. No other goes. */"
    )
    .unwrap();
    writeln!(out, "export const ITEM_NOTES_LINE = {:?};", crate::ITEM_NOTES_LINE).unwrap();
    writeln!(out, "export const ITEM_LINE = {:?};\n", crate::ITEM_LINE).unwrap();
    writeln!(
        out,
        "/** WebSocket close code: this connection's access ended (a guest or device removed). Do not reconnect. */"
    )
    .unwrap();
    writeln!(out, "export const CLOSE_ACCESS_REMOVED = {};", crate::close::ACCESS_REMOVED).unwrap();
    writeln!(out, "/** WebSocket close code: the daemon is exiting. Reconnect with backoff. */").unwrap();
    writeln!(out, "export const CLOSE_DAEMON_EXITING = {};", crate::close::DAEMON_EXITING).unwrap();
    writeln!(
        out,
        "/** WebSocket close code: the daemon stopped on request. Say so; retry quietly, never with a reconnect banner. */"
    )
    .unwrap();
    writeln!(out, "export const CLOSE_DAEMON_STOPPED = {};\n", crate::close::DAEMON_STOPPED).unwrap();
    for (_, decl) in ts_declarations(&cfg) {
        writeln!(out, "export {decl}\n").unwrap();
    }
    out.push_str("export type Methods = {\n");
    for m in all_methods() {
        writeln!(out, "  /** {} Requires `{}`. */", m.doc, m.capability.name()).unwrap();
        writeln!(out, "  \"{}\": {{ params: {}; result: {} }};", m.name, m.params_ts, m.result_ts).unwrap();
    }
    out.push_str("};\n\nexport type Events = {\n");
    for e in all_events() {
        writeln!(out, "  /** {} Requires `{}`. */", e.doc, e.capability.name()).unwrap();
        writeln!(out, "  \"{}\": {};", e.topic, e.data_ts).unwrap();
    }
    out.push_str("};\n");
    out
}

/// The review table: who may call what. A change in a method's capability is a one-line diff here.
pub fn capability_table() -> String {
    let mut out = String::from(
        "# Method → capability\n\n\
         Generated by `cargo run -p agentloft-protocol --bin gen`; do not edit. Which principal holds which\n\
         capability is the daemon's grant rule (`daemon/src/access.rs`).\n\n\
         | Method | Capability | What it does |\n|---|---|---|\n",
    );
    for m in all_methods() {
        writeln!(out, "| `{}` | `{}` | {} |", m.name, m.capability.name(), m.doc).unwrap();
    }
    out.push_str(
        "\n## Events\n\n\
         A connection receives an event only if its principal holds the capability on the event's target.\n\n\
         | Event | Capability | What it says |\n|---|---|---|\n",
    );
    for e in all_events() {
        writeln!(out, "| `{}` | `{}` | {} |", e.topic, e.capability.name(), e.doc).unwrap();
    }
    out.push_str(
        "\n## HTTP routes\n\n\
         Every route the daemon serves. `static` is public code with no data (ADR 0020), `redeem` is authenticated by\n\
         the one-time secret in its body, `socket` by the credential in `hello`, `ticket` by the view ticket in its path\n\
         (one holder, one plugin, checked at each request), `token` by the transfer token in its path (one file, once, while\n\
         the connection it was made on lives; ADR 0058).\n\n\
         | Route | Auth | What it serves |\n|---|---|---|\n",
    );
    for r in crate::routes::ROUTES {
        writeln!(out, "| `{} {}` | `{}` | {} |", r.method.name(), r.path, r.auth.name(), r.doc).unwrap();
    }
    out
}

/// Every generated file, by its path from the workspace root.
pub fn generated() -> Vec<(&'static str, String)> {
    vec![
        (TS_PATH, typescript()),
        (TABLE_PATH, capability_table()),
        (PLUGIN_TS_PATH, plugin_typescript()),
        (SINCE_PATH, crate::plugin::since::since_json()),
        (MANIFEST_SCHEMA_PATH, manifest_schema()),
    ]
}

/// The manifest's JSON schema, from the Rust type itself (every `deny_unknown_fields` is `additionalProperties:
/// false`).
pub fn manifest_schema() -> String {
    let schema = schemars::schema_for!(crate::plugin::Manifest);
    let mut text = serde_json::to_string_pretty(&schema).expect("a schema serializes");
    text.push('\n');
    text
}

/// Writes every generated file under `root`.
pub fn write_all(root: &Path) -> std::io::Result<()> {
    for (rel, text) in generated() {
        let path = root.join(rel);
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::write(path, text)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn committed(rel: &str) -> String {
        std::fs::read_to_string(workspace_root().join(rel)).unwrap_or_default()
    }

    #[test]
    fn committed_typescript_is_current() {
        assert!(
            committed(TS_PATH) == typescript(),
            "{TS_PATH} is stale: run `cargo run -p agentloft-protocol --bin gen` and commit it"
        );
    }

    #[test]
    fn committed_plugin_types_are_current() {
        assert!(
            committed(PLUGIN_TS_PATH) == plugin_typescript(),
            "{PLUGIN_TS_PATH} is stale: run `cargo run -p agentloft-protocol --bin gen` and commit it"
        );
    }

    #[test]
    fn committed_since_table_is_current() {
        assert!(
            committed(SINCE_PATH) == crate::plugin::since::since_json(),
            "{SINCE_PATH} is stale: run `cargo run -p agentloft-protocol --bin gen` and commit it"
        );
    }

    #[test]
    fn committed_manifest_schema_is_current() {
        assert!(
            committed(MANIFEST_SCHEMA_PATH) == manifest_schema(),
            "{MANIFEST_SCHEMA_PATH} is stale: run `cargo run -p agentloft-protocol --bin gen` and commit it"
        );
    }

    /// The schema refuses what the type refuses: an unknown field at the top and inside.
    #[test]
    fn the_schema_closes_every_object() {
        let schema: serde_json::Value = serde_json::from_str(&manifest_schema()).unwrap();
        assert_eq!(schema["additionalProperties"], false, "the top");
        let defs = schema["$defs"].as_object().expect("definitions");
        for (name, def) in defs {
            if def["type"] == "object" && def.get("properties").is_some() {
                assert_eq!(def["additionalProperties"], false, "{name}");
            }
        }
    }

    #[test]
    fn committed_capability_table_is_current() {
        assert!(
            committed(TABLE_PATH) == capability_table(),
            "{TABLE_PATH} is stale: run `cargo run -p agentloft-protocol --bin gen` and commit it"
        );
    }

    /// JSON numbers are doubles: a 64-bit integer would lose precision in a JS client, and ts-rs maps it to
    /// `bigint`, which `JSON.parse` never produces. Ids and counters use `u32` or a string.
    #[test]
    fn no_64_bit_integers_on_the_wire() {
        assert!(!typescript().contains("bigint"), "a protocol type uses a 64-bit integer");
        assert!(!plugin_typescript().contains("bigint"), "a plugin type uses a 64-bit integer");
    }

    /// Every type a plugin receives in a watch's signals is in the plugin's module, and every watch says what it sends.
    #[test]
    fn every_watch_names_its_signal_item() {
        let ts = plugin_typescript();
        for (watch, item) in PLUGIN_SIGNAL_ITEMS {
            assert!(ts.contains(&format!("export type {item} ")), "{PLUGIN_TS_PATH} lacks {item}, which {watch} sends");
        }
        for m in all_methods().into_iter().filter(|m| is_plugin_method(m.name) && m.name.ends_with(".watch")) {
            assert!(
                PLUGIN_SIGNAL_ITEMS.iter().any(|(w, _)| *w == m.name),
                "{} is a watch: name what its signals carry in PLUGIN_SIGNAL_ITEMS",
                m.name
            );
        }
    }

    #[test]
    fn every_method_type_is_declared() {
        let declared: Vec<String> = ts_declarations(&ts_rs::Config::new()).into_iter().map(|(n, _)| n).collect();
        for m in all_methods() {
            for t in [&m.params_ts, &m.result_ts] {
                assert!(declared.contains(t), "{} uses {t}, which the registry's `types` does not list", m.name);
            }
        }
    }

    /// Every capitalised name the TS file uses as a type is declared in it: ts-rs refers to nested types by
    /// name, so a type missing from the registry's `types` would leave the module failing to typecheck.
    #[test]
    fn every_referenced_type_is_declared() {
        for (path, ts) in [(TS_PATH, typescript()), (PLUGIN_TS_PATH, plugin_typescript())] {
            let declared: Vec<&str> = ts
                .lines()
                .filter_map(|l| l.strip_prefix("export type "))
                .filter_map(|l| l.split([' ', '<']).next())
                .collect();
            let builtin = [
                "Record",
                "Array",
                "PROTOCOL_VERSION",
                "UPLOAD_PIECE_MAX",
                "UPLOAD_FILES_MAX",
                "DROP_FILES_MAX",
                "ITEM_NOTES_LINE",
                "ITEM_LINE",
                "MAX_PLUGIN_MESSAGE",
                "CLOSE_ACCESS_REMOVED",
                "CLOSE_DAEMON_EXITING",
                "CLOSE_DAEMON_STOPPED",
                "WebSocket",
            ];
            for word in referenced(&ts) {
                assert!(
                    declared.contains(&word) || builtin.contains(&word),
                    "{path} uses `{word}` but never declares it"
                );
            }
        }
    }

    /// The plugin module's methods are the ones the router lets a plugin call, and none of the client's.
    #[test]
    fn the_plugin_module_has_only_host_methods() {
        let ts = plugin_typescript();
        for m in all_methods() {
            let listed = ts.contains(&format!("  \"{}\": {{ params", m.name));
            assert_eq!(listed, is_plugin_method(m.name), "{}", m.name);
        }
    }

    #[test]
    fn every_event_type_is_declared() {
        let declared: Vec<String> = ts_declarations(&ts_rs::Config::new()).into_iter().map(|(n, _)| n).collect();
        for e in all_events() {
            assert!(
                declared.contains(&e.data_ts),
                "{} uses {}, which the registry's `types` does not list",
                e.topic,
                e.data_ts
            );
        }
    }

    /// A topic and a method share one namespace in logs and docs, so neither repeats.
    #[test]
    fn event_topics_are_unique() {
        let mut names: Vec<_> = all_events().into_iter().map(|e| e.topic).collect();
        names.extend(all_methods().into_iter().map(|m| m.name));
        let n = names.len();
        names.sort();
        names.dedup();
        assert_eq!(n, names.len(), "two events, or an event and a method, share a name");
    }

    /// One list event: `layout.changed` carries the layout and its terminals together, and `terminal.changed` carries
    /// a program's end, so the topics they replaced are gone for good.
    #[test]
    fn the_folded_topics_are_gone() {
        let topics: Vec<_> = all_events().into_iter().map(|e| e.topic).collect();
        for gone in ["tabs.changed", "terminal.exit"] {
            assert!(!topics.contains(&gone), "{gone} is back");
            assert!(!typescript().contains(&format!("\"{gone}\"")), "the TS module still names {gone}");
        }
        assert!(topics.contains(&"layout.changed") && topics.contains(&"terminal.changed"));
    }

    #[test]
    fn method_names_are_unique() {
        let mut names: Vec<_> = all_methods().into_iter().map(|m| m.name).collect();
        let n = names.len();
        names.sort();
        names.dedup();
        assert_eq!(n, names.len(), "two methods share a name");
    }
}
