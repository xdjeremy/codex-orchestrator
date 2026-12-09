#!/bin/sh
# Use only a disposable database: this script applies the orchestrator migrations.
set -eu
: "${PG_TEST_URL:?Set PG_TEST_URL to a dedicated disposable PostgreSQL database}"
cd "$(dirname "$0")/.."
npm run build
npm test
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s test -p 'cloud_worker_test.py'
