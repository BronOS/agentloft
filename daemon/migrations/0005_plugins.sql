-- Schema 5: plugins. The approved record of each installed plugin, where it is on, what guests may see of it, the
-- service picks, its storage and settings, the grants its settings gave, its kept timers and its view placements.
-- No secret is in any column: secrets live in the secret store, sealed, outside this file.
--
-- A scope is 'app' or a project's id. Rows scoped to a project are not tied to it by a reference (the value 'app' is
-- no project); the domain drops those of a project that is gone when it loads.

-- next_placement_id is the next view placement id to hand out (ids are never reused).
INSERT INTO meta (key, value) VALUES ('next_placement_id', '1');

-- One row per plugin id ever installed and not deleted with its data. manifest_json and grants_json are the approved
-- ones: an edited or newer manifest waiting for approval is never here. A plugin uninstalled with its data kept stays
-- as 'removed' (no package, manifest or grants), so its first source is remembered for a later install of the same id.
-- source_json: {kind: 'linked', path} | {kind: 'git', url, tag, commit} | {kind: 'index', id, url, tag, commit};
-- first_source: the source of the first install, as JSON. git_commit is NULL for a linked folder. storage_rev numbers
-- the plugin's storage writes (a revision is never reused, even across a delete). tag_moved: the commit a refetch of
-- the pinned tag found instead of the pin.
CREATE TABLE plugins (
    id TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    git_commit TEXT,
    source_json TEXT NOT NULL,
    first_source TEXT NOT NULL,
    manifest_json TEXT,
    manifest_hash TEXT,
    grants_json TEXT,
    state TEXT NOT NULL CHECK (state IN ('ok', 'needsApproval', 'revoked', 'removed')),
    revoked_reason TEXT,
    tag_moved TEXT,
    approved_at INTEGER,
    storage_rev INTEGER NOT NULL DEFAULT 0,
    CHECK ((state = 'removed') = (manifest_json IS NULL)),
    CHECK ((manifest_json IS NULL) = (manifest_hash IS NULL) AND (manifest_json IS NULL) = (grants_json IS NULL)),
    CHECK ((state = 'revoked') = (revoked_reason IS NOT NULL))
) STRICT;

-- Where a plugin is on: one row per project (a new project starts with none).
CREATE TABLE plugin_on (
    plugin TEXT NOT NULL REFERENCES plugins (id) ON DELETE CASCADE,
    project TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    PRIMARY KEY (plugin, project)
) STRICT, WITHOUT ROWID;
CREATE INDEX plugin_on_by_project ON plugin_on (project);

-- The owner's mark that a guest-aware plugin may be shown to the project's guests.
CREATE TABLE plugin_guests (
    plugin TEXT NOT NULL REFERENCES plugins (id) ON DELETE CASCADE,
    project TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    PRIMARY KEY (plugin, project)
) STRICT, WITHOUT ROWID;

-- The project's pick of a provider for a service.
CREATE TABLE plugin_picks (
    project TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    service TEXT NOT NULL,
    provider TEXT NOT NULL REFERENCES plugins (id) ON DELETE CASCADE,
    PRIMARY KEY (project, service)
) STRICT, WITHOUT ROWID;

-- ctx.storage: a JSON value per key and scope. revision comes from plugins.storage_rev. Kept when the plugin is
-- uninstalled with its data, deleted with its row.
CREATE TABLE plugin_storage (
    plugin TEXT NOT NULL REFERENCES plugins (id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY (plugin, scope, key)
) STRICT, WITHOUT ROWID;

-- A plugin's setting values ('app', or a project's own value over it). A secret field's value is never here.
CREATE TABLE plugin_settings (
    plugin TEXT NOT NULL REFERENCES plugins (id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    PRIMARY KEY (plugin, scope, key)
) STRICT, WITHOUT ROWID;

-- What an owner's save of a folder, program or host setting granted: one row per value (a list gives several).
CREATE TABLE plugin_setting_grants (
    plugin TEXT NOT NULL REFERENCES plugins (id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('folderRead', 'folderWrite', 'program', 'host')),
    value TEXT NOT NULL,
    PRIMARY KEY (plugin, scope, key, value)
) STRICT, WITHOUT ROWID;

-- Kept timers (ctx.timers.every): due is when it next fires, in milliseconds since the epoch.
CREATE TABLE plugin_timers (
    plugin TEXT NOT NULL REFERENCES plugins (id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    name TEXT NOT NULL,
    seconds INTEGER NOT NULL CHECK (seconds BETWEEN 1 AND 4294967295),
    due INTEGER NOT NULL,
    PRIMARY KEY (plugin, scope, name)
) STRICT, WITHOUT ROWID;

-- A view placement: one of a plugin's views placed in a project's layout (the layout document names it by
-- placement). params_json is the owner-only data it was opened with; title and meta_json are what the backend set.
CREATE TABLE views (
    placement INTEGER PRIMARY KEY CHECK (placement BETWEEN 1 AND 4294967295),
    project TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    plugin TEXT NOT NULL REFERENCES plugins (id) ON DELETE CASCADE,
    view TEXT NOT NULL,
    key TEXT,
    params_json TEXT,
    title TEXT,
    meta_json TEXT
) STRICT;
CREATE INDEX views_by_project ON views (project);
CREATE UNIQUE INDEX views_by_key ON views (project, plugin, view, key) WHERE key IS NOT NULL;
