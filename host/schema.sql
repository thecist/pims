CREATE TABLE IF NOT EXISTS pims_format (
  singleton boolean PRIMARY KEY CHECK (singleton),
  version integer NOT NULL
);
INSERT INTO pims_format (singleton, version) VALUES (true, 1) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS pims_workspaces (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  owner_issuer text NOT NULL,
  owner_subject text NOT NULL
);

CREATE TABLE IF NOT EXISTS pims_tables (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES pims_workspaces(id),
  name text NOT NULL,
  UNIQUE (workspace_id, name)
);

CREATE TABLE IF NOT EXISTS pims_fields (
  id uuid PRIMARY KEY,
  table_id uuid NOT NULL REFERENCES pims_tables(id),
  name text NOT NULL,
  position integer NOT NULL,
  attributes jsonb NOT NULL,
  type_ref jsonb NOT NULL,
  UNIQUE (table_id, name),
  UNIQUE (table_id, position)
);

CREATE TABLE IF NOT EXISTS pims_views (
  id uuid PRIMARY KEY,
  table_id uuid NOT NULL REFERENCES pims_tables(id),
  name text NOT NULL,
  definition jsonb NOT NULL
);

CREATE TABLE IF NOT EXISTS pims_rows (
  id uuid PRIMARY KEY,
  table_id uuid NOT NULL REFERENCES pims_tables(id),
  cells jsonb NOT NULL CHECK (jsonb_typeof(cells) = 'object')
);
CREATE INDEX IF NOT EXISTS pims_rows_by_table ON pims_rows (table_id, id);

CREATE TABLE IF NOT EXISTS pims_grants (
  id uuid PRIMARY KEY,
  table_id uuid NOT NULL REFERENCES pims_tables(id),
  issuer text NOT NULL,
  subject text NOT NULL,
  UNIQUE (table_id, issuer, subject)
);

CREATE TABLE IF NOT EXISTS pims_sessions (
  digest bytea PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES pims_workspaces(id),
  audience text NOT NULL,
  issuer text NOT NULL,
  subject text NOT NULL,
  scopes text[] NOT NULL,
  table_id uuid,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS pims_session_expiry ON pims_sessions (expires_at);
