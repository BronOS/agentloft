-- Schema 24: a setting may hold a server's address (ADR 0076), so what a save grants may be a server. SQLite changes no CHECK
-- in place: the table is made anew with every row it had. Nothing refers to it.
CREATE TABLE plugin_setting_grants_new (
    plugin TEXT NOT NULL REFERENCES plugins (id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('folderRead', 'folderWrite', 'program', 'host', 'server')),
    value TEXT NOT NULL,
    PRIMARY KEY (plugin, scope, key, value)
) STRICT, WITHOUT ROWID;
INSERT INTO plugin_setting_grants_new SELECT plugin, scope, key, kind, value FROM plugin_setting_grants;
DROP TABLE plugin_setting_grants;
ALTER TABLE plugin_setting_grants_new RENAME TO plugin_setting_grants;
