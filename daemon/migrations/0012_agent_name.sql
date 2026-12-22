-- Schema 12: an agent tab keeps the name its opener gave the agent (a plugin that opened it), apart from its adapter's
-- label and from the person's title. NULL: no name was given.

ALTER TABLE agents ADD COLUMN name TEXT;
