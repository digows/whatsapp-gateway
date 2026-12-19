BEGIN;
-- An account registered at runtime pairs only with its expected number, as WhatsApp resolves it; the pairing code
-- lives only while the account awaits pairing. Both columns stay under the account table's forced workspace RLS.
ALTER TABLE gateway.account
  ADD COLUMN expected_address text CHECK(expected_address ~ '^[1-9][0-9]{7,14}$'),
  ADD COLUMN pairing_code text CHECK(length(pairing_code)>0);
UPDATE gateway.schema_version SET version=10;
COMMIT;
