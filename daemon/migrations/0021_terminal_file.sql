-- Schema 21: the file a terminal runs the person's command for (ADR 0055), as `files.path` has it. Opening the file
-- again brings that terminal up.
ALTER TABLE terminals ADD COLUMN file TEXT CHECK (file <> '');
