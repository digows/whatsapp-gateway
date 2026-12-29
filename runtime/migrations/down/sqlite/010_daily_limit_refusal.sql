-- Returns schema 11 to 10. A 4.5 gateway does not start on schema 11 and cannot read a refusal in its events or webhooks.
UPDATE public_event
  SET envelope=json_remove(json_set(envelope, '$.data.failure', 'EXECUTION_FAILED'), '$.data.retryAt')
  WHERE json_extract(envelope, '$.data.failure')='DAILY_LIMIT';
UPDATE webhook_delivery
  SET body=json_remove(json_set(body, '$.data.failure', 'EXECUTION_FAILED'), '$.data.retryAt')
  WHERE json_extract(body, '$.data.failure')='DAILY_LIMIT';
ALTER TABLE command DROP COLUMN retry_at;
UPDATE schema_version SET version=10;
