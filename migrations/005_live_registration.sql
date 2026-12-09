ALTER TABLE rakazo_projects
  ADD COLUMN registration jsonb,
  ADD COLUMN enrollment_challenge uuid,
  ADD COLUMN enrollment_packet text,
  ADD COLUMN webhook_ciphertext text,
  ADD COLUMN registration_error text,
  ADD COLUMN next_registration_check timestamptz,
  ADD COLUMN registration_check_token uuid;

CREATE INDEX rakazo_pending_registrations ON rakazo_projects (next_registration_check)
  WHERE registration IS NOT NULL AND binding IS NULL AND enrollment_packet IS NOT NULL;

CREATE TABLE rakazo_connection_keys (
  digest text PRIMARY KEY CHECK (digest ~ '^[a-f0-9]{64}$'),
  project_id text NOT NULL REFERENCES rakazo_projects (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('lead', 'worker')),
  UNIQUE (project_id, role)
);
