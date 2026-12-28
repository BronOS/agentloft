-- Schema 20: a plugin that is on from the start (ADR 0059) comes on in a project added later, unless the person turned
-- it off everywhere. Which plugins those are is in the daemon's code.
ALTER TABLE plugins ADD COLUMN off_for_new INTEGER NOT NULL DEFAULT 0;
