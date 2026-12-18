-- The owner runs this after migrations. psql reads the generated password from the one-shot container.
\getenv password LIVE_PASSWORD
BEGIN;
SELECT 'CREATE ROLE school_live LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'school_live') \gexec
ALTER ROLE school_live LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'password';
GRANT CONNECT ON DATABASE school TO school_live;
GRANT USAGE ON SCHEMA public TO school_live;
GRANT SELECT (name, timestamp) ON kysely_migration TO school_live;
GRANT SELECT (id, status, live_anonymous, ai_name, ai_type, avatar_background, avatar_border) ON students TO school_live;
GRANT SELECT, INSERT, UPDATE, DELETE ON live_anon_ids TO school_live;
COMMIT;
