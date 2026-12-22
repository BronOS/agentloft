-- Schema 10: a view's send default (the terminal it was opened from, or a new tab of an agent), set by its backend and
-- kept with its placement, so it lives exactly as long as the placement does. JSON as the wire's `SendTo`; NULL when
-- the view has none.
ALTER TABLE views ADD COLUMN send_to_json TEXT;
