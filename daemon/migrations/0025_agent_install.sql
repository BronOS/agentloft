-- Schema 25: a tab may run an agent's installer (ADR 0082): which agent's. Such a tab becomes the agent's own, or goes with
-- the daemon that started it.
ALTER TABLE terminals ADD COLUMN install TEXT;
-- 1: what its agent's last run showed may be a sign-in, so no guest sees the tab until a run that was signed in replaces it.
ALTER TABLE terminals ADD COLUMN sign_in INTEGER NOT NULL DEFAULT 0;
