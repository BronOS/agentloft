-- Schema 8: agents are plugins. An agent's tab keeps the claim an adapter made on it, beside its terminal: which
-- adapter and agent, the person's model and effort, whose work started it (origin_json), whether it is isolated
-- (sticky for the tab's life), the latest session its agent reported, and its last run's number, session leader
-- (pid) and that process's start time, so a restart can end an earlier run still alive before resuming. Never the
-- adapter's argv or env: each start asks the adapter again.
--
-- terminals.kind gains 'agent' (argv_json NULL), so the table is rebuilt (SQLite changes a CHECK no other way). A tab
-- opened as an agent before this version (kind 'command', its argv built by an older daemon, the agent column set)
-- becomes an agent tab with no adapter and no session: it comes back stopped, and Run again starts a fresh session
-- through whichever adapter now offers that agent. Its stored argv goes.

CREATE TABLE terminals_v8 (
    id INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND 4294967295),
    project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('shell', 'command', 'agent')),
    argv_json TEXT,
    title TEXT,
    opened_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    frame_title TEXT,
    frame_by TEXT,
    agent TEXT,
    cwd TEXT,
    CHECK ((kind = 'command') = (argv_json IS NOT NULL))
) STRICT;

INSERT INTO terminals_v8 (id, project_id, kind, argv_json, title, opened_by, created_at, frame_title, frame_by, agent, cwd)
SELECT id, project_id,
       CASE WHEN agent IS NOT NULL THEN 'agent' ELSE kind END,
       CASE WHEN agent IS NOT NULL THEN NULL ELSE argv_json END,
       title, opened_by, created_at, frame_title, frame_by, agent, cwd
FROM terminals;

DROP TABLE terminals;
ALTER TABLE terminals_v8 RENAME TO terminals;

-- origin_json: {"kind": "owner" | "plugin" (plugin) | "agent" (terminal) | "guest" (guest, access) | "unknown"}.
-- adapter NULL: no adapter claims the tab yet. session: the agent's own session id, as its adapter reported it.
-- started_at: the run's session leader's start time, in microseconds since the Unix epoch, as the system reports it.
CREATE TABLE agents (
    terminal_id INTEGER PRIMARY KEY REFERENCES terminals (id) ON DELETE CASCADE,
    adapter TEXT,
    agent TEXT NOT NULL,
    model TEXT,
    effort TEXT,
    origin_json TEXT NOT NULL,
    isolated INTEGER NOT NULL CHECK (isolated IN (0, 1)),
    session TEXT,
    run INTEGER NOT NULL CHECK (run BETWEEN 1 AND 4294967295),
    pid INTEGER,
    started_at INTEGER
) STRICT;

-- The earlier agent tabs: their origin from who opened them; any opener but the owner, a plugin or an agent is
-- isolated, as their grant was.
INSERT INTO agents (terminal_id, adapter, agent, origin_json, isolated, run)
SELECT id, NULL, agent,
       CASE json_extract(opened_by, '$.kind')
           WHEN 'owner' THEN json_object('kind', 'owner')
           WHEN 'localShell' THEN json_object('kind', 'owner')
           WHEN 'plugin' THEN json_object('kind', 'plugin', 'plugin', json_extract(opened_by, '$.plugin'))
           WHEN 'pluginChild' THEN json_object('kind', 'plugin', 'plugin', json_extract(opened_by, '$.plugin'))
           WHEN 'agent' THEN json_object('kind', 'agent', 'terminal', json_extract(opened_by, '$.terminal'))
           ELSE json_object('kind', 'unknown')
       END,
       CASE WHEN json_extract(opened_by, '$.kind') IN ('owner', 'localShell', 'plugin', 'pluginChild', 'agent')
            THEN 0 ELSE 1 END,
       1
FROM terminals WHERE kind = 'agent';

-- Each adapter's last `detect` answer, as JSON, and when it came (milliseconds since the Unix epoch).
CREATE TABLE agent_detect (
    adapter TEXT PRIMARY KEY,
    detected_json TEXT NOT NULL,
    checked_at INTEGER NOT NULL
) STRICT;
