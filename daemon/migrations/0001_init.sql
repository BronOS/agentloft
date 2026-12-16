-- Schema 1: everything agentloft keeps across a restart. Times are milliseconds since the Unix epoch; tokens are
-- kept only as SHA-256 hashes (32 bytes). A child row goes with its project or terminal (ON DELETE CASCADE).

CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
) STRICT;

-- install_id names this install; next_terminal_id is the next terminal id to hand out (ids are never reused).
INSERT INTO meta (key, value) VALUES ('install_id', lower(hex(randomblob(16))));
INSERT INTO meta (key, value) VALUES ('next_terminal_id', '1');

CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    folder TEXT NOT NULL UNIQUE,
    color TEXT NOT NULL CHECK (color IN ('red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'grey')),
    open INTEGER NOT NULL CHECK (open IN (0, 1)),
    position INTEGER NOT NULL,
    created_at INTEGER NOT NULL
) STRICT;

-- A terminal record outlives its process: a restart reopens it under the same id. title is a person's title only
-- (a program's title is never stored); argv_json is the command's argv, and NULL for a shell.
CREATE TABLE terminals (
    id INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND 4294967295),
    project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('shell', 'command')),
    argv_json TEXT,
    title TEXT,
    opened_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    CHECK ((kind = 'shell') = (argv_json IS NULL))
) STRICT;

-- A tab is a terminal's place in its project's order.
CREATE TABLE tabs (
    project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    terminal_id INTEGER NOT NULL UNIQUE REFERENCES terminals (id) ON DELETE CASCADE,
    position INTEGER NOT NULL
) STRICT;
CREATE INDEX tabs_by_project ON tabs (project_id, position);

CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
) STRICT;

-- Owner devices. The row 'local' is this machine: its credential is the token file, whose hash lives only in the
-- daemon's memory, so its token_hash stays NULL; every other device has a hash.
CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash BLOB UNIQUE CHECK (token_hash IS NULL OR length(token_hash) = 32),
    trusted INTEGER NOT NULL CHECK (trusted IN (0, 1)),
    created_at INTEGER NOT NULL,
    last_seen INTEGER,
    ended_at INTEGER,
    CHECK (id = 'local' OR token_hash IS NOT NULL)
) STRICT;
INSERT INTO devices (id, name, token_hash, trusted, created_at)
    VALUES ('local', 'This Mac', NULL, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER));

-- Guest invites: redeemed at most once (used_at), until expires_at, unless revoked. tabs_json lists the terminal ids
-- of an 'only' scope.
CREATE TABLE invites (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('all', 'only')),
    tabs_json TEXT NOT NULL DEFAULT '[]',
    token_hash BLOB NOT NULL UNIQUE CHECK (length(token_hash) = 32),
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    revoked_at INTEGER
) STRICT;

-- Guests are read-only in this version: a guest who can type is refused by the store itself (write = 0).
CREATE TABLE guests (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('all', 'only')),
    write INTEGER NOT NULL DEFAULT 0 CHECK (write = 0),
    token_hash BLOB NOT NULL UNIQUE CHECK (length(token_hash) = 32),
    invite_id TEXT REFERENCES invites (id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    ended_at INTEGER
) STRICT;

-- The terminals an 'only' guest may watch.
CREATE TABLE guest_tabs (
    guest_id TEXT NOT NULL REFERENCES guests (id) ON DELETE CASCADE,
    terminal_id INTEGER NOT NULL REFERENCES terminals (id) ON DELETE CASCADE,
    PRIMARY KEY (guest_id, terminal_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX guest_tabs_by_terminal ON guest_tabs (terminal_id);

-- "Recent" in the Open a project dialog.
CREATE TABLE recent_folders (
    folder TEXT PRIMARY KEY,
    used_at INTEGER NOT NULL
) STRICT;
