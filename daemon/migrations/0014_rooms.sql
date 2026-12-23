-- Schema 14: rooms (docs/design/016-rooms). Messages and documents are kept here in full, so a room survives a restart;
-- an invite never is (memory only).
CREATE TABLE rooms (
    room INTEGER PRIMARY KEY CHECK (room BETWEEN 1 AND 4294967295),
    project TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    plugin TEXT NOT NULL,
    title TEXT NOT NULL,
    ended INTEGER NOT NULL DEFAULT 0 CHECK (ended IN (0, 1)),
    -- The number of its latest message. Older messages go, their numbers never come back.
    last INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX rooms_by_project ON rooms (project);
INSERT INTO meta (key, value) VALUES ('next_room_id', '1');

-- A terminal is in at most one room.
CREATE TABLE room_members (
    terminal INTEGER PRIMARY KEY,
    room INTEGER NOT NULL REFERENCES rooms (room) ON DELETE CASCADE,
    name TEXT NOT NULL,
    coordinator INTEGER NOT NULL CHECK (coordinator IN (0, 1)),
    auto INTEGER NOT NULL DEFAULT 1 CHECK (auto IN (0, 1)),
    -- The order they joined in.
    joined INTEGER NOT NULL,
    UNIQUE (room, name)
) STRICT;

-- sender and recipient are a party as JSON: a member by its name, everyone, the plugin or agentloft.
CREATE TABLE room_messages (
    room INTEGER NOT NULL REFERENCES rooms (room) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    sender TEXT NOT NULL,
    recipient TEXT NOT NULL,
    text TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (room, seq)
) STRICT, WITHOUT ROWID;

-- What a member has not confirmed it read. The row goes when it does.
CREATE TABLE room_unread (
    terminal INTEGER NOT NULL REFERENCES room_members (terminal) ON DELETE CASCADE,
    room INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY (terminal, seq),
    FOREIGN KEY (room, seq) REFERENCES room_messages (room, seq) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE INDEX room_unread_by_message ON room_unread (room, seq);

CREATE TABLE room_docs (
    room INTEGER NOT NULL REFERENCES rooms (room) ON DELETE CASCADE,
    path TEXT NOT NULL,
    text TEXT NOT NULL,
    PRIMARY KEY (room, path)
) STRICT, WITHOUT ROWID;
