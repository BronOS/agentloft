-- Schema 16: where the daemon listens, who may call it and how links start (one row; none is the defaults).
CREATE TABLE network (
    one INTEGER PRIMARY KEY CHECK (one = 1),
    listen TEXT NOT NULL,
    port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
    allow TEXT NOT NULL,
    public_url TEXT NOT NULL
) STRICT;
