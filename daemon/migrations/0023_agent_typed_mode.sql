-- Schema 23: whether the person ever typed in an agent's tab (or sent it a text), kept for the tab's life: a plugin closes
-- no such tab (ADR 0069). Of a tab from before this version nobody can tell, so it counts as typed in. mode: the named
-- mode of its adapter the agent was opened with, for every run.
ALTER TABLE agents ADD COLUMN typed INTEGER NOT NULL DEFAULT 1 CHECK (typed IN (0, 1));
ALTER TABLE agents ADD COLUMN mode TEXT;
