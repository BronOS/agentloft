-- Schema 9: an agent tab keeps its agent's name and mark as its adapter last declared them, so a tab whose adapter
-- is gone (uninstalled, or not installed yet after a restore) still shows the agent's own name, not its id. NULL: no
-- adapter has started it yet (a tab from before agents were plugins).

ALTER TABLE agents ADD COLUMN label TEXT;
ALTER TABLE agents ADD COLUMN mark TEXT;
