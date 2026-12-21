-- Schema 11: a project's own value for the "ask before closing a tab" setting, as the wire names it. NULL: the
-- project follows the setting.
ALTER TABLE projects ADD COLUMN ask_before_close TEXT
    CHECK (ask_before_close IS NULL OR ask_before_close IN ('never', 'whenRunning', 'always'));
