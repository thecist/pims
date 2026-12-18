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

ALTER TABLE pims_grants ADD COLUMN IF NOT EXISTS permission text NOT NULL DEFAULT 'read'
  CHECK (permission IN ('read','propose','review'));

-- A row remains the authoritative current value. These immutable records let
-- reviewers reconstruct the exact base and replay the intervening transitions.
CREATE TABLE IF NOT EXISTS pims_cell_versions (
  row_id uuid REFERENCES pims_rows ON DELETE CASCADE,
  field_id uuid REFERENCES pims_fields ON DELETE CASCADE,
  version integer CHECK (version > 0),
  transition jsonb NOT NULL,
  PRIMARY KEY (row_id, field_id, version)
);
CREATE TABLE IF NOT EXISTS pims_proposals (
  table_id uuid REFERENCES pims_tables ON DELETE CASCADE,
  row_id uuid NOT NULL REFERENCES pims_rows ON DELETE CASCADE,
  field_id uuid NOT NULL REFERENCES pims_fields ON DELETE CASCADE,
  proposal_id uuid,
  revision integer CHECK (revision > 0),
  author jsonb NOT NULL,
  submission jsonb NOT NULL,
  decision jsonb,
  PRIMARY KEY (table_id, proposal_id, revision)
);
CREATE INDEX IF NOT EXISTS pims_proposals_by_cell ON pims_proposals(row_id, field_id);
CREATE TABLE IF NOT EXISTS pims_changes (
  cursor bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  table_id uuid NOT NULL REFERENCES pims_tables ON DELETE CASCADE,
  event jsonb NOT NULL,
  author jsonb
);
CREATE INDEX IF NOT EXISTS pims_changes_by_table ON pims_changes(table_id, cursor);
