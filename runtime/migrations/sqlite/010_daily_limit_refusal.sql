-- A send refused by the day's limit keeps when it can be sent again. Only a failed command has it.
ALTER TABLE command ADD COLUMN retry_at text CHECK(retry_at IS NULL OR state='FAILED');
UPDATE schema_version SET version=11;
