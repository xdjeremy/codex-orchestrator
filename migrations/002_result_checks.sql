CREATE TABLE rakazo_result_checks (
  project_id text NOT NULL REFERENCES rakazo_projects (id) ON DELETE CASCADE,
  ticket_id text NOT NULL,
  revision integer NOT NULL,
  checks text NOT NULL,
  PRIMARY KEY (project_id, ticket_id, revision),
  CHECK (octet_length(checks) <= 524288)
);

INSERT INTO rakazo_result_checks (project_id, ticket_id, revision, checks)
SELECT p.id, t.ticket->>'id', (r.result->>'revision')::int, r.result->>'checks'
FROM rakazo_projects p
CROSS JOIN LATERAL jsonb_array_elements(p.state->'tickets') AS t(ticket)
CROSS JOIN LATERAL jsonb_array_elements(t.ticket->'results') AS r(result)
WHERE r.result ? 'checks';

UPDATE rakazo_projects p
SET state = jsonb_set(p.state, '{tickets}', COALESCE((
  SELECT jsonb_agg(jsonb_set(t.ticket, '{results}', COALESCE((
    SELECT jsonb_agg(r.result - 'checks' ORDER BY r.position)
    FROM jsonb_array_elements(t.ticket->'results') WITH ORDINALITY AS r(result, position)
  ), '[]'::jsonb)) ORDER BY t.position)
  FROM jsonb_array_elements(p.state->'tickets') WITH ORDINALITY AS t(ticket, position)
), '[]'::jsonb));
