-- Schema 13: the Browser (ADRs 0041 to 0043). A page is a leaf of its project's layout document, which names it by id.
-- address is a URL, a path in the project (relative) or a file outside it (absolute); empty is a blank page. No row
-- holds a file server's key: keys live in memory.
CREATE TABLE pages (
    page INTEGER PRIMARY KEY CHECK (page BETWEEN 1 AND 4294967295),
    project TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    address TEXT NOT NULL,
    title TEXT NOT NULL,
    opened_by INTEGER
) STRICT;
CREATE INDEX pages_by_project ON pages (project);
INSERT INTO meta (key, value) VALUES ('next_page_id', '1');

-- The folders outside a project its pages may show: the person said yes to each.
CREATE TABLE page_folders (
    project TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    folder TEXT NOT NULL,
    PRIMARY KEY (project, folder)
) STRICT, WITHOUT ROWID;

-- The port a folder was last served on, taken again when it is free, so a page's own storage lasts.
CREATE TABLE page_ports (
    folder TEXT PRIMARY KEY,
    port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535)
) STRICT, WITHOUT ROWID;
