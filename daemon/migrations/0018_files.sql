-- Schema 18: open files (ADR 0055). A file is a leaf of its project's layout document, which names it by id.
-- path is relative to the project, or absolute for a file outside it. opener is what shows it, as the wire's FileOpener
-- (JSON). generation grows each time the pane shows another file or opener.
CREATE TABLE files (
    file INTEGER PRIMARY KEY CHECK (file BETWEEN 1 AND 4294967295),
    project TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    path TEXT NOT NULL CHECK (path <> ''),
    opener TEXT NOT NULL,
    line INTEGER CHECK (line BETWEEN 1 AND 4294967295),
    preview INTEGER NOT NULL CHECK (preview IN (0, 1)),
    opened_by INTEGER,
    generation INTEGER NOT NULL CHECK (generation BETWEEN 0 AND 4294967295),
    -- The same file is open once.
    UNIQUE (project, path)
) STRICT;
-- A project has one preview.
CREATE UNIQUE INDEX files_one_preview ON files (project) WHERE preview = 1;
-- What opens which kind of file, for every project: a later row (a higher seq) wins over an earlier one.
-- kind is an ending (.svg) or a file's whole name, in lower case; * is every file no other row is for. opener is the
-- wire's FileOpener (JSON). place is empty where the opener says it itself. A row an update brought counts after every
-- other that names a kind of the file.
CREATE TABLE file_rules (
    seq INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind <> ''),
    opener TEXT NOT NULL,
    place TEXT CHECK (place IN ('tab', 'overlay')),
    set_by TEXT NOT NULL CHECK (set_by IN ('plugin', 'update', 'person'))
) STRICT;
-- The person has one choice for a kind.
CREATE UNIQUE INDEX file_rules_one_choice ON file_rules (kind) WHERE set_by = 'person';
INSERT INTO meta (key, value) VALUES ('next_file_id', '1');
