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
  CHECK (permission = 'read');

-- A row remains the authoritative current value. These immutable records let
-- reviewers reconstruct the exact base and replay the intervening transitions.
CREATE TABLE IF NOT EXISTS pims_cell_versions (
  row_id uuid REFERENCES pims_rows,
  field_id uuid REFERENCES pims_fields,
  version integer CHECK (version > 0),
  transition jsonb NOT NULL,
  PRIMARY KEY (row_id, field_id, version)
);
CREATE TABLE IF NOT EXISTS pims_proposals (
  table_id uuid REFERENCES pims_tables,
  row_id uuid NOT NULL REFERENCES pims_rows,
  field_id uuid NOT NULL REFERENCES pims_fields,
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
  table_id uuid NOT NULL REFERENCES pims_tables,
  event jsonb NOT NULL,
  author jsonb
);
CREATE INDEX IF NOT EXISTS pims_changes_by_table ON pims_changes(table_id, cursor);

-- Upgrade the old schema once. Leave earlier typed versions and receipts intact.
-- Removing cascading FKs keeps a mistaken future DELETE from erasing history.
DO $migration$
DECLARE
  prior integer;
BEGIN
  SELECT version INTO prior FROM pims_format WHERE singleton;
  IF prior IN (1,2) THEN
    ALTER TABLE pims_cell_versions
      DROP CONSTRAINT pims_cell_versions_row_id_fkey,
      DROP CONSTRAINT pims_cell_versions_field_id_fkey,
      ADD FOREIGN KEY (row_id) REFERENCES pims_rows,
      ADD FOREIGN KEY (field_id) REFERENCES pims_fields;
    ALTER TABLE pims_proposals
      DROP CONSTRAINT pims_proposals_row_id_fkey,
      DROP CONSTRAINT pims_proposals_field_id_fkey,
      DROP CONSTRAINT pims_proposals_table_id_fkey,
      ADD FOREIGN KEY (row_id) REFERENCES pims_rows,
      ADD FOREIGN KEY (field_id) REFERENCES pims_fields,
      ADD FOREIGN KEY (table_id) REFERENCES pims_tables;
    ALTER TABLE pims_changes
      DROP CONSTRAINT pims_changes_table_id_fkey,
      ADD FOREIGN KEY (table_id) REFERENCES pims_tables;

    -- Never revive a former proposal/review grant, even with an older client.
    UPDATE pims_grants SET permission='read' WHERE permission <> 'read';
    ALTER TABLE pims_grants DROP CONSTRAINT IF EXISTS pims_grants_permission_check,
      ADD CONSTRAINT pims_grants_permission_check CHECK (permission='read');

    UPDATE pims_format SET version=3 WHERE singleton;
  END IF;

  -- PostgreSQL canonicalizes uuid columns, while legacy JSON object keys
  -- kept their input spelling. Never choose between two keys for one cell.
  IF EXISTS (
    SELECT 1 FROM pims_rows r CROSS JOIN LATERAL jsonb_object_keys(r.cells) AS c(key)
    GROUP BY r.id, regexp_replace(lower(c.key), '^urn:uuid:', '') HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Ambiguous field IDs in a stored row. No migration was applied.';
  END IF;

  -- Also cover mixed-case text keys missed by an earlier format 3 upgrade.
  -- Never reset a canonical format 3 cell or infer earlier values.
  INSERT INTO pims_cell_versions(row_id,field_id,version,transition)
    SELECT r.id, f.id, 1, jsonb_build_object('kind','baseline','effectiveEdits','[]'::jsonb,
      'state',jsonb_build_object('present',true,'value',r.cells->c.key))
    FROM pims_rows r CROSS JOIN LATERAL jsonb_object_keys(r.cells) AS c(key)
    JOIN pims_fields f ON f.table_id=r.table_id
      AND f.id::text=regexp_replace(lower(c.key), '^urn:uuid:', '')
    WHERE f.type_ref->>'id'='pims.text'
      AND (prior IN (1,2) OR (prior=3 AND c.key<>f.id::text))
      AND NOT EXISTS (SELECT 1 FROM pims_cell_versions WHERE row_id=r.id AND field_id=f.id);
END
$migration$;
