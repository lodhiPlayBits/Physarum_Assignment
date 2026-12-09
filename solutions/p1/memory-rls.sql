-- P1: tenant isolation for the agentic platform's memory tables, enforced by Postgres.
--
-- Tables from agentic-platform/src/agentic_platform/service/memory_gateway/client/memory/pg_memory_client.py:42-70
-- (created by alembic/versions/ceb61c324258_create_memory_tables.py). Today they are scoped only by
-- user_id, in application code (caller_identity.py). This adds a tenant layer the database enforces, so a
-- query that forgets its WHERE clause still cannot read another tenant's rows.
--
-- The gateway sets the tenant per transaction from the verified JWT claim, never from the request body:
--   BEGIN; SET LOCAL app.tenant_id = '<tenant from token>'; ...; COMMIT;
-- SET LOCAL is reset at commit, so a pooled connection cannot carry one tenant's setting into the next request.

ALTER TABLE session_context ADD COLUMN tenant_id text;
ALTER TABLE memory          ADD COLUMN tenant_id text;
-- Backfill existing rows here (UPDATE ... SET tenant_id = ...), then:
ALTER TABLE session_context ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE memory          ALTER COLUMN tenant_id SET NOT NULL;

CREATE INDEX IF NOT EXISTS session_context_tenant_user_idx ON session_context (tenant_id, user_id);
CREATE INDEX IF NOT EXISTS memory_tenant_user_idx          ON memory (tenant_id, user_id);

ALTER TABLE session_context ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory          ENABLE ROW LEVEL SECURITY;
-- FORCE applies the policies to the table owner too; without it the owner bypasses them.
ALTER TABLE session_context FORCE ROW LEVEL SECURITY;
ALTER TABLE memory          FORCE ROW LEVEL SECURITY;

-- current_setting(..., true) returns NULL when unset, and NULL never equals a tenant: no setting, no rows.
-- WITH CHECK stops a request writing a row into another tenant.
CREATE POLICY tenant_isolation ON session_context
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON memory
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

-- The gateway connects as this role: not the owner, not superuser, and without BYPASSRLS.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memory_gateway') THEN
    CREATE ROLE memory_gateway LOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON session_context, memory TO memory_gateway;
