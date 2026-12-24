BEGIN;
-- A send refused by the day's limit keeps when it can be sent again. Only a failed command has it.
ALTER TABLE gateway.command
  ADD COLUMN retry_at timestamptz CHECK(retry_at IS NULL OR state='FAILED');
UPDATE gateway.schema_version SET version=11;
COMMIT;
