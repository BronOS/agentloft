-- Schema 3: a project's tabs become its layout document; terminals keep their frame's title and their agent.
-- The menu's changes (agents, the quick terminal) and the font's are made by the Rust step that follows this file
-- in the same transaction (`store::migrate::v3_settings`).

-- One document per project: JSON with its version inside, read back by `layout::repair`, which answers a valid
-- layout whatever the bytes.
CREATE TABLE layouts (
    project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
    doc_json TEXT NOT NULL
) STRICT;

-- Every project's tabs, in their order, as plain tabs of its main area.
INSERT INTO layouts (project_id, doc_json)
SELECT p.id, json_object(
    'v', 1,
    'layout', json_object(
        'main', (
            SELECT json_group_array(json_object('kind', 'pane', 'terminal', t.terminal_id) ORDER BY t.position)
            FROM tabs t WHERE t.project_id = p.id
        ),
        'left', json_array(),
        'right', json_array(),
        'bottom', json_array(),
        'overlays', json_array()
    )
)
FROM projects p;

DROP INDEX tabs_by_project;
DROP TABLE tabs;

-- frame_title: the title its opener gave its frame; frame_by: who (JSON, as the wire's FrameBy). Buttons are never
-- stored: they go with the connection that set them. agent: the agent's id when it was opened as one.
ALTER TABLE terminals ADD COLUMN frame_title TEXT;
ALTER TABLE terminals ADD COLUMN frame_by TEXT;
ALTER TABLE terminals ADD COLUMN agent TEXT;
