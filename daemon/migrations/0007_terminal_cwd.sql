-- A terminal a plugin opened in a folder inside one of its grants (D86): that folder, resolved through the fence when
-- it was opened. NULL: the project's folder.
ALTER TABLE terminals ADD COLUMN cwd TEXT;
