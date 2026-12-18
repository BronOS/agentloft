//! Typed overlays (§9): a view opened as an overlay of a type, with data the daemon checked and keeps, so other
//! plugins' toolbar actions can sit on it. Who may use a type: a core type (`file { path }`), anyone; a service's type
//! (`<service>/<name>`), the plugins that provide, use or collect that service; a plugin's own type
//! (`<pluginId>/<name>`, declared in its `overlayTypes`), only that plugin.

use agentloft_protocol::{ErrorCode, OverlayData, ViewDecl, ViewHost, WireError};

use crate::plugins::record::PluginRecord;

/// The core overlay types; core implements none of them, plugins show them.
pub const CORE_TYPES: &[&str] = &["file"];

/// Whether `record` may open an overlay of `kind`, or put an action on one.
pub fn may_use(record: &PluginRecord, kind: &str) -> bool {
    if CORE_TYPES.contains(&kind) {
        return true;
    }
    let Some((owner, name)) = kind.rsplit_once('/') else { return false };
    if name.is_empty() {
        return false;
    }
    let c = &record.manifest.contributes;
    // An owner with a '.' is a plugin id, never a service (service names have none): only that plugin's own (S19).
    if owner == record.id.0 || owner.contains('.') {
        return owner == record.id.0 && c.overlay_types.iter().any(|t| t.name == name);
    }
    c.services.as_ref().is_some_and(|s| {
        s.provides.contains_key(owner) || s.uses.contains_key(owner) || s.collects.iter().any(|n| n == owner)
    })
}

fn refused(why: impl Into<String>) -> WireError {
    WireError::new(ErrorCode::Refused, why.into())
}

fn bad(why: impl Into<String>) -> WireError {
    WireError::new(ErrorCode::BadParams, why.into())
}

/// The checks before a typed overlay opens: as an overlay, of the type its view shows, a type the plugin may use, with
/// data of the type's shape (`file`: `{ path }`, a string; any other: an object) within the message cap.
pub fn check_open(record: &PluginRecord, decl: &ViewDecl, host: ViewHost, data: &OverlayData) -> Result<(), WireError> {
    if host != ViewHost::Overlay {
        return Err(bad("a typed overlay opens as an overlay"));
    }
    if decl.overlay_type.as_deref() != Some(data.kind.as_str()) {
        return Err(bad(format!("the view {} does not show overlays of type {}", decl.id, data.kind)));
    }
    if !may_use(record, &data.kind) {
        return Err(refused(format!("{} may not open an overlay of type {}", record.id.0, data.kind)));
    }
    let fits = match data.kind.as_str() {
        "file" => data.data.as_object().is_some_and(|o| o.len() == 1 && o.get("path").is_some_and(|p| p.is_string())),
        _ => data.data.is_object(),
    };
    if !fits {
        return Err(bad(format!("the data does not fit the type {}", data.kind)));
    }
    crate::plugins::ports::within_message_cap(&data.data)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use agentloft_protocol::{ErrorCode, OverlayData, PluginScope, ViewHost};
    use serde_json::json;

    use super::*;
    use crate::plugins::record::test_record;

    /// Plugin `id` with a view "v" showing `shows`, its own type "item", and the service "feed" it uses.
    fn plugin(id: &str, shows: &str) -> PluginRecord {
        let mut r = test_record(id, PluginScope::App, &["p1"], Default::default());
        let mut m = serde_json::to_value(&*r.manifest).unwrap();
        m["contributes"] = json!({
            "views": [{ "id": "v", "page": "v/index.html", "hosts": ["overlay"], "title": "V", "overlayType": shows }],
            "overlayTypes": [{ "name": "item" }],
            "services": { "uses": { "feed": "^1.0" } }
        });
        r.manifest = Arc::new(serde_json::from_value(m).unwrap());
        r
    }

    fn open(r: &PluginRecord, kind: &str, data: serde_json::Value) -> Result<(), WireError> {
        let decl = r.manifest.contributes.views[0].clone();
        check_open(r, &decl, ViewHost::Overlay, &OverlayData { kind: kind.into(), data })
    }

    #[test]
    fn a_foreign_overlay_type_is_refused() {
        let mine = plugin("dev.a", "dev.a/item");
        assert!(open(&mine, "dev.a/item", json!({ "id": 1 })).is_ok(), "its own declared type");
        let theirs = plugin("dev.a", "dev.b/item");
        assert_eq!(open(&theirs, "dev.b/item", json!({})).unwrap_err().code, ErrorCode::Refused, "another plugin's");
        let undeclared = plugin("dev.a", "dev.a/other");
        assert_eq!(open(&undeclared, "dev.a/other", json!({})).unwrap_err().code, ErrorCode::Refused);
        assert!(open(&plugin("dev.a", "feed/entry"), "feed/entry", json!({})).is_ok(), "a service it uses");
        let unused = plugin("dev.a", "mail/entry");
        assert_eq!(
            open(&unused, "mail/entry", json!({})).unwrap_err().code,
            ErrorCode::Refused,
            "a service it does not"
        );
        assert_eq!(open(&plugin("dev.a", "nope"), "nope", json!({})).unwrap_err().code, ErrorCode::Refused);
    }

    /// S19: an owner shaped like a plugin id is only that plugin, even for a manifest that names it as a service.
    #[test]
    fn a_plugin_ids_type_is_never_a_services() {
        let mut r = plugin("dev.a", "dev.b/item");
        let mut m = serde_json::to_value(&*r.manifest).unwrap();
        m["contributes"]["services"] = json!({ "uses": { "dev.b": "^1.0" } });
        r.manifest = Arc::new(serde_json::from_value(m).unwrap());
        assert!(!may_use(&r, "dev.b/item"), "dev.b's own type");
    }

    #[test]
    fn a_typed_overlay_fits_its_view_and_its_type() {
        let file = plugin("dev.a", "file");
        assert!(open(&file, "file", json!({ "path": "src/main.rs" })).is_ok(), "anyone opens a core type");
        for data in [json!({}), json!({ "path": 3 }), json!({ "path": "a", "more": 1 }), json!("a")] {
            assert_eq!(open(&file, "file", data.clone()).unwrap_err().code, ErrorCode::BadParams, "{data}");
        }
        assert_eq!(open(&file, "dev.a/item", json!({})).unwrap_err().code, ErrorCode::BadParams, "not the view's type");
        let decl = file.manifest.contributes.views[0].clone();
        let data = OverlayData { kind: "file".into(), data: json!({ "path": "a" }) };
        assert_eq!(check_open(&file, &decl, ViewHost::Tab, &data).unwrap_err().code, ErrorCode::BadParams, "a tab");
        assert_eq!(
            open(&plugin("dev.a", "dev.a/item"), "dev.a/item", json!([1])).unwrap_err().code,
            ErrorCode::BadParams
        );
    }
}
