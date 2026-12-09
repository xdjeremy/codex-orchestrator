ALTER TABLE rakazo_projects ADD COLUMN binding jsonb;

CREATE TABLE rakazo_cloud_threads (
  thread_id uuid PRIMARY KEY,
  project_id text NOT NULL REFERENCES rakazo_projects (id) ON DELETE CASCADE,
  ticket_id text NOT NULL,
  UNIQUE (project_id, ticket_id)
);

INSERT INTO rakazo_cloud_threads (thread_id, project_id, ticket_id)
SELECT (ticket->>'threadId')::uuid, project.id, ticket->>'id'
FROM rakazo_projects project
CROSS JOIN LATERAL jsonb_array_elements(project.state->'tickets') AS t(ticket)
WHERE ticket ? 'threadId';
