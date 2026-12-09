#!/bin/sh
set -eu

psql --no-psqlrc --set=ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv app_password ORCHESTRATOR_DB_PASSWORD
BEGIN;
CREATE ROLE orchestrator WITH LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION PASSWORD :'app_password';
ALTER DATABASE orchestrator OWNER TO orchestrator;
REVOKE CONNECT ON DATABASE orchestrator FROM PUBLIC;
COMMIT;
SQL
