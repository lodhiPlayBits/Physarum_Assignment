-- P1 RLS test. Runs against a real Postgres (scripts/run-all.sh uses postgres:16-alpine).
-- The tables mirror the alembic migration minus the pgvector `embedding` column, which plain Postgres lacks.
\set ON_ERROR_STOP on

CREATE TABLE session_context (
  session_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text, agent_id text, system_prompt text,
  messages jsonb NOT NULL DEFAULT '[]', session_metadata jsonb,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
);
CREATE TABLE memory (
  memory_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid, user_id text, agent_id uuid,
  memory_type text NOT NULL DEFAULT 'general', content text NOT NULL, embedding_model text NOT NULL DEFAULT 'x',
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
);

\i /sql/memory-rls.sql

-- Seed as the owner: FORCE RLS applies to it too, so it must set the tenant for each insert.
BEGIN; SET LOCAL app.tenant_id = 't-a';
INSERT INTO memory (user_id, content, tenant_id) VALUES ('u-1', 'tenant A fact 1', 't-a'), ('u-2', 'tenant A fact 2', 't-a');
INSERT INTO session_context (user_id, tenant_id) VALUES ('u-1', 't-a');
COMMIT;
BEGIN; SET LOCAL app.tenant_id = 't-b';
INSERT INTO memory (user_id, content, tenant_id) VALUES ('u-9', 'tenant B secret', 't-b');
INSERT INTO session_context (user_id, tenant_id) VALUES ('u-9', 't-b');
COMMIT;

SET ROLE memory_gateway;

-- 1. A query with no WHERE clause sees only the current tenant's rows.
BEGIN; SET LOCAL app.tenant_id = 't-a';
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM memory) = 2, 'tenant A must see exactly its 2 memory rows';
  ASSERT (SELECT count(*) FROM memory WHERE content LIKE '%tenant B%') = 0, 'tenant A must not see tenant B';
  ASSERT (SELECT count(*) FROM session_context) = 1, 'tenant A must see exactly its 1 session';
END $$;
COMMIT;

-- 2. No tenant set: no rows at all (fails closed).
BEGIN;
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM memory) = 0, 'no tenant setting must mean no rows';
END $$;
COMMIT;

-- 3. Writing a row into another tenant is refused (WITH CHECK).
BEGIN; SET LOCAL app.tenant_id = 't-a';
DO $$ BEGIN
  BEGIN
    INSERT INTO memory (user_id, content, tenant_id) VALUES ('u-1', 'smuggled', 't-b');
    RAISE EXCEPTION 'cross-tenant insert was allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL; -- new row violates row-level security policy
  END;
END $$;
COMMIT;

-- 4. Updating or deleting another tenant's rows touches nothing.
BEGIN; SET LOCAL app.tenant_id = 't-a';
UPDATE memory SET content = 'overwritten' WHERE tenant_id = 't-b';
DELETE FROM memory WHERE tenant_id = 't-b';
COMMIT;
BEGIN; SET LOCAL app.tenant_id = 't-b';
DO $$ BEGIN
  ASSERT (SELECT content FROM memory) = 'tenant B secret', 'tenant B row must be unchanged';
END $$;
COMMIT;

-- 5. SET LOCAL does not leak past the transaction (pooled connections).
DO $$ BEGIN
  ASSERT current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '',
    'tenant setting must not survive the transaction';
END $$;

RESET ROLE;
\echo 'RLS: all 5 checks passed'
