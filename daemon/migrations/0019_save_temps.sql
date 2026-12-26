-- Schema 19: the temporary files of saves under way (ADR 0056). Each is recorded before it is made, so that what a crash
-- leaves is found at the next start by its record, never by the look of its name.
-- root is the project's folder and folder the path in it. known is empty until the new text is whole on the disk: then a
-- JSON list of the digests this name may be deleted with, the new text's and the one it replaces. From there on the two
-- files change places in one step, and the name may hold somebody else's text.
CREATE TABLE save_temps (
    id INTEGER PRIMARY KEY,
    root TEXT NOT NULL,
    folder TEXT NOT NULL,
    name TEXT NOT NULL,
    known TEXT
) STRICT;
