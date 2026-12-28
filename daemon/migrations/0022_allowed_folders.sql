-- Schema 22: the folders outside a project are core's (ADR 0060): the Browser shows files from them, and an open file
-- may be in one. change is 1 where the person also allowed changing files there. What was allowed before was asked for
-- showing alone, and stays so.
ALTER TABLE page_folders RENAME TO allowed_folders;
ALTER TABLE allowed_folders ADD COLUMN change INTEGER NOT NULL DEFAULT 0 CHECK (change IN (0, 1));
