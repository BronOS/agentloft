-- Schema 4: the local device was seeded as 'This Mac', which is wrong on Linux. It is 'This computer' now, unless the
-- person named it otherwise.
UPDATE devices SET name = 'This computer' WHERE id = 'local' AND name = 'This Mac';
