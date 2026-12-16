-- Schema 2: who made each invite, and so each guest who redeemed it (the invite's maker). Removing a device revokes
-- the invites it left pending. The identity as JSON, as terminals.opened_by; NULL for rows made before this version.
ALTER TABLE invites ADD COLUMN created_by TEXT;
ALTER TABLE guests ADD COLUMN created_by TEXT;
