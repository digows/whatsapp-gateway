-- An account registered at runtime pairs only with its expected number, as WhatsApp resolves it; the pairing code
-- lives only while the account awaits pairing.
ALTER TABLE account ADD COLUMN expected_address text CHECK(
  expected_address IS NULL OR (length(expected_address) BETWEEN 8 AND 15 AND substr(expected_address,1,1) BETWEEN '1' AND '9'
    AND expected_address NOT GLOB '*[^0-9]*')
);
ALTER TABLE account ADD COLUMN pairing_code text CHECK(pairing_code IS NULL OR length(pairing_code)>0);
UPDATE schema_version SET version=10;
