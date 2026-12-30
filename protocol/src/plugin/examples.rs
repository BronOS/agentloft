//! Example params for the plugin methods.

use serde_json::{Value, json};

/// Params that parse for each plugin method, on plugin `a`, project `p1`, terminal 1 and placement 1: tests in every
/// crate aim each method with them (a grant check, a structural rule) without restating its shape.
pub fn example_params(method: &str) -> Option<Value> {
    let root = json!({"kind": "project"});
    let store = json!({"scope": "app"});
    Some(match method {
        "plugin.list"
        | "plugin.bundled"
        | "plugin.index.list"
        | "command.list"
        | "host.projects.list"
        | "host.projects.watch"
        | "host.settings.get"
        | "host.settings.watch"
        | "host.views.list"
        | "host.views.watch"
        | "host.terminals.list"
        | "host.terminals.watch"
        | "host.agents.kinds"
        | "host.agents.list"
        | "host.agents.watch" => json!({}),
        "host.agents.open" => json!({"agent": "claude"}),
        "host.agents.send" => json!({"terminal": 1, "text": "x"}),
        "host.agents.cancel" => json!({"send": "s1"}),
        "host.agents.latestReply" => json!({"terminal": 1}),
        "host.rooms.create" => json!({"title": "x"}),
        "host.rooms.list" => json!({}),
        "host.rooms.open" => json!({"room": 1, "agent": "claude", "name": "x"}),
        "host.rooms.invite" | "host.rooms.remove" => json!({"room": 1, "name": "x"}),
        "host.rooms.send" => json!({"room": 1, "to": "all", "text": "x"}),
        "host.rooms.log" | "host.rooms.docs" | "host.rooms.end" | "host.rooms.delete" => json!({"room": 1}),
        "host.rooms.doc" => json!({"room": 1, "path": "shared/a"}),
        "host.rooms.putDoc" => json!({"room": 1, "path": "shared/a", "text": "x"}),
        "plugin.link" => json!({"path": "/x"}),
        "plugin.stage" => json!({"source": {"kind": "index", "id": "a"}}),
        "plugin.staged" | "plugin.approve" | "plugin.discard" => json!({"stage": "s1"}),
        "plugin.enable" => json!({"plugin": "a", "project": "p1", "on": true}),
        "plugin.panel.open" => json!({"plugin": "a", "project": "p1", "view": "v"}),
        "plugin.visibility" => json!({"plugin": "a", "project": "p1", "guests": true}),
        "plugin.pick" => json!({"project": "p1", "service": "x", "provider": null}),
        "plugin.uninstall" => json!({"plugin": "a", "deleteData": false}),
        "plugin.picture" => json!({"plugin": "a", "kind": "card"}),
        "plugin.restart" | "plugin.status" | "plugin.log" | "plugin.settings.get" | "plugin.check" => {
            json!({"plugin": "a"})
        }
        "plugin.settings.set" | "plugin.settings.grant" => json!({"plugin": "a", "key": "k", "value": 1}),
        "plugin.setup" => json!({"plugin": "a", "step": "s"}),
        "view.attach" => json!({"placement": 1}),
        "view.detach" | "view.left" => json!({"placement": 1, "instance": 1}),
        "view.shown" => json!({"placement": 1, "instance": 1, "shown": true}),
        "view.post" => json!({"placement": 1, "instance": 1, "data": {}, "gesture": false}),
        "view.dirty" => json!({"placement": 1, "instance": 1, "dirty": true}),
        "view.act" => {
            json!({"placement": 1, "instance": 1, "act": {"kind": "copy", "text": "x"}, "gesture": true})
        }
        "view.answerClose" => json!({"placement": 1, "ask": 1, "close": true}),
        "view.close" => json!({"project": "p1", "placement": 1}),
        "action.press" => json!({"project": "p1", "plugin": "a", "action": "x", "target": {"terminal": 1}}),
        "command.run" => json!({"run": 1, "name": "x", "argv": [], "cwd": "/", "project": "p1"}),
        "command.abort" => json!({"run": 1}),
        "host.actions.update" => json!({"action": "x", "state": {}}),
        "host.actions.watch" => json!({"action": "x"}),
        "host.views.open" => json!({"view": "v", "host": "tab"}),
        "host.views.close" | "host.views.raise" => json!({"placement": 1}),
        "host.views.reveal" => json!({"placement": 1, "client": 1}),
        "host.views.set" => json!({"placement": 1, "title": "x"}),
        "host.views.post" => json!({"placement": 1, "instance": 1, "data": {}}),
        "host.terminals.open" => json!({"launch": {"kind": "shell"}}),
        "host.terminals.close" => json!({"terminal": 1}),
        "host.terminals.reveal" => json!({"terminal": 1, "client": 1}),
        "host.links.open" => json!({"url": "https://example.dev", "client": 1}),
        "host.ready" => json!({"sdk": "1.0.0"}),
        "host.reply" => json!({"call": 1}),
        "host.cancel" => json!({"request": 1}),
        "host.hold" => json!({"reason": "x"}),
        "host.release" => json!({"hold": 1}),
        "host.unwatch" => json!({"sub": 1}),
        "host.timers.every" => json!({"name": "t", "seconds": 60}),
        "host.timers.cancel" => json!({"name": "t"}),
        "host.services.call" => json!({"name": "s", "method": "m", "args": {}}),
        "host.services.available" | "host.services.collect" | "host.services.watch" => json!({"name": "s"}),
        "host.services.emit" => json!({"name": "s", "event": "e", "data": {}}),
        "host.processes.spawn" => json!({"argv": ["x"]}),
        "host.processes.exec" => json!({"argv": ["x"]}),
        "host.processes.kill" => json!({"child": 1}),
        "host.processes.which" => json!({"name": "x"}),
        "host.storage.get" | "host.storage.delete" => json!({"store": store, "key": "k"}),
        "host.storage.set" => json!({"store": store, "key": "k", "value": 1}),
        "host.storage.list" | "host.storage.watch" => json!({"store": store}),
        "host.secrets.get" | "host.secrets.delete" | "host.settings.secret" => json!({"key": "k"}),
        "host.secrets.set" => json!({"key": "k", "value": "v"}),
        "host.notify" => json!({"text": "x"}),
        "host.files.openOwn" | "host.files.saveOwn" => json!({"project": "p1", "key": "k", "client": 1}),
        "host.files.ownChanged" => json!({"key": "k"}),
        "host.files.read" | "host.files.list" | "host.files.stat" | "host.files.watch" | "host.files.remove" => {
            json!({"root": root, "path": "x"})
        }
        "host.files.search" => json!({"root": root, "words": "x"}),
        "host.files.makeFolder" => json!({"root": root, "path": "x"}),
        "host.files.trash" => json!({"root": root, "path": "x", "client": 1}),
        "host.files.open" | "host.files.openWith" | "host.files.reveal" | "host.transfers.offer" => {
            json!({"path": "x", "client": 1})
        }
        "host.files.showTypes" => json!({"client": 1}),
        "host.files.write" => json!({"root": root, "path": "x", "bytes": ""}),
        "host.files.rename" => json!({"root": root, "from": "x", "to": "y"}),
        "host.files.readOutside" => json!({"path": "/x"}),
        "host.net.fetchPublic" => json!({"url": "https://example.dev"}),
        "host.net.server" => json!({"setting": "model", "method": "GET", "path": "models"}),
        "host.oauth.authorize" => {
            json!({"provider": {"authUrl": "https://a.example.dev", "tokenUrl": "https://a.example.dev", "clientId": "c", "scopes": []}})
        }
        "host.oauth.refresh" | "host.oauth.forget" => json!({"grant": "g"}),
        "host.blobs.put" => json!({"type": "text/plain", "size": 1, "stream": 1}),
        "host.blobs.get" => json!({"ref": {"id": "b", "size": 1, "type": "text/plain"}}),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_plugin_method_has_an_example() {
        for m in crate::all_methods() {
            let plugin = ["host.", "plugin.", "view.", "action.", "command."].iter().any(|p| m.name.starts_with(p));
            assert_eq!(example_params(m.name).is_some(), plugin, "{}", m.name);
        }
    }
}
