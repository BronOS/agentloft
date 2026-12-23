-- Schema 15: whether a member's tab was opened for its room. Only such a tab is offered to close with the room; one that
-- joined by an invite (and every member from before this) stays.
ALTER TABLE room_members ADD COLUMN opened INTEGER NOT NULL DEFAULT 0 CHECK (opened IN (0, 1));
