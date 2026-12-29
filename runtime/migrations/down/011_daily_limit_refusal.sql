BEGIN;
-- Returns schema 11 to 10. A 4.5 gateway does not start on schema 11 and cannot read a refusal in its events or webhooks.
-- The migrations set FORCE on these tables. FORCE would hide every row from an owner that is not a superuser. It returns in this same transaction.
ALTER TABLE gateway.public_event NO FORCE ROW LEVEL SECURITY;
UPDATE gateway.public_event
  SET envelope=jsonb_set(envelope #- '{data,retryAt}', '{data,failure}', '"EXECUTION_FAILED"')
  WHERE envelope #>> '{data,failure}'='DAILY_LIMIT';
ALTER TABLE gateway.public_event FORCE ROW LEVEL SECURITY;
ALTER TABLE gateway.webhook_delivery NO FORCE ROW LEVEL SECURITY;
UPDATE gateway.webhook_delivery
  SET body=jsonb_set(body::jsonb #- '{data,retryAt}', '{data,failure}', '"EXECUTION_FAILED"')::text
  WHERE body::jsonb #>> '{data,failure}'='DAILY_LIMIT';
ALTER TABLE gateway.webhook_delivery FORCE ROW LEVEL SECURITY;
ALTER TABLE gateway.command DROP COLUMN retry_at;
UPDATE gateway.schema_version SET version=10;
COMMIT;
