CREATE TABLE rakazo_projects (
  id text PRIMARY KEY,
  state jsonb NOT NULL DEFAULT '{"tickets":[],"receipts":[],"outbox":[]}'::jsonb
);

CREATE TABLE rakazo_grants (
  nonce_digest text PRIMARY KEY,
  project_id text NOT NULL REFERENCES rakazo_projects (id) ON DELETE CASCADE,
  ticket_id text NOT NULL,
  job_id uuid NOT NULL,
  lease_token uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  token_digest text UNIQUE
);
CREATE INDEX rakazo_grants_project_job ON rakazo_grants (project_id, job_id);
