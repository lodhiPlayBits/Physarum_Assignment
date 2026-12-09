#!/usr/bin/env bash
# Runs every test in this folder. Needs only Docker: Node, Python, DynamoDB Local and Postgres run in containers.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
NET=takehome-solutions-net
uid="$(id -u):$(id -g)"

cleanup() { docker rm -f ts-ddb ts-pg >/dev/null 2>&1 || true; docker network rm "$NET" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
docker network create "$NET" >/dev/null
docker run -d --name ts-ddb --network "$NET" amazon/dynamodb-local:latest -jar DynamoDBLocal.jar -inMemory >/dev/null
docker run -d --name ts-pg -e POSTGRES_PASSWORD=local -v "$ROOT/p1":/sql:ro postgres:16-alpine >/dev/null

echo "== TypeScript: type check + Jest (E1, J1, P1 budgets, E5), emulator suites included"
docker run --rm --network "$NET" --user "$uid" -e HOME=/tmp -e DYNAMODB_ENDPOINT=http://ts-ddb:8000 \
  -v "$ROOT":/work -w /work node:22-slim \
  sh -c "npm ci --no-audit --no-fund --loglevel=error && npx tsc --noEmit && npx jest"

echo "== Python: pytest (J2, E5 hash, E6 MCP server)"
for dir in j2 e5; do
  docker run --rm --user "$uid" -e HOME=/tmp -v "$ROOT/$dir":/work -w /work python:3.12-slim \
    sh -c "pip install -q --user pytest==8.3.4 && python -m pytest -q -p no:cacheprovider"
done
docker run --rm --user "$uid" -e HOME=/tmp -v "$ROOT":/work -w /work/e6 python:3.12-slim \
  sh -c "pip install -q --user -r requirements-dev.txt && python -m pytest -q -p no:cacheprovider -W ignore::DeprecationWarning"

echo "== Postgres: row-level security (P1)"
for _ in $(seq 1 30); do docker exec ts-pg pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done
sleep 2
docker exec ts-pg psql -U postgres -q -f /sql/memory-rls.test.sql
