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
INSERT INTO meta (key, value) VALUES ('next_file_id', '1');
