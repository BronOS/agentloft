-- Schema 6: a typed overlay's type and data (D81), kept with its placement so it is still typed after a restart and
-- other plugins' toolbar actions still sit on it. JSON `{ "type": ..., "data": ... }`, as the daemon checked it when
-- the overlay opened; NULL for every other placement.
ALTER TABLE views ADD COLUMN overlay_json TEXT;
