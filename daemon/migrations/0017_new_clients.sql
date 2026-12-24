-- A client let in from elsewhere is announced in the owner's other windows until one of them says it was seen.
ALTER TABLE devices ADD COLUMN announced INTEGER NOT NULL DEFAULT 0 CHECK (announced IN (0, 1));
