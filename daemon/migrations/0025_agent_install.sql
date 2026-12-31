-- Schema 25: a tab may run an agent's installer (ADR 0082): which agent's. Such a tab becomes the agent's own, or goes with
-- the daemon that started it.
ALTER TABLE terminals ADD COLUMN install TEXT;
