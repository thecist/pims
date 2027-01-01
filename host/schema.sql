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

CREATE TABLE IF NOT EXISTS pims_groups (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES pims_workspaces,
  name text NOT NULL,
  UNIQUE (workspace_id, name)
);
CREATE TABLE IF NOT EXISTS pims_group_members (
  group_id uuid NOT NULL REFERENCES pims_groups,
  issuer text NOT NULL,
  subject text NOT NULL,
  PRIMARY KEY (group_id,issuer,subject)
);
CREATE INDEX IF NOT EXISTS pims_member_groups ON pims_group_members(issuer,subject,group_id);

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
ALTER TABLE pims_grants ADD COLUMN IF NOT EXISTS expires_at timestamptz;

-- These requests confer no permission by themselves. End their lifetime with
-- the originating session. Durable grants and version history are independent.
CREATE TABLE IF NOT EXISTS pims_sharing_requests (
  id uuid PRIMARY KEY,
  table_id uuid NOT NULL REFERENCES pims_tables,
  session_digest bytea NOT NULL REFERENCES pims_sessions(digest) ON DELETE CASCADE,
  scope jsonb NOT NULL,
  request_digest text NOT NULL,
  use_before timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','cancelled','applied','stale'))
);
CREATE INDEX IF NOT EXISTS pims_request_session ON pims_sharing_requests (session_digest);
CREATE INDEX IF NOT EXISTS pims_request_table ON pims_sharing_requests (table_id);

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

  -- Older hosts do not enforce grant expiry or sharing approval.
  UPDATE pims_format SET version=4 WHERE singleton AND version=3;

  IF prior <= 4 THEN
    -- Keep the IDs and end times of existing read grants. A v4 receipt was
    -- signed for a different contract and must never create a v5 rule.
    UPDATE pims_sharing_requests SET status='stale' WHERE status IN ('pending','approved');
    ALTER TABLE pims_sessions ADD COLUMN IF NOT EXISTS view_id uuid;
    ALTER TABLE pims_grants
      DROP CONSTRAINT IF EXISTS pims_grants_table_id_issuer_subject_key,
      DROP CONSTRAINT IF EXISTS pims_grants_permission_check,
      ALTER COLUMN table_id DROP NOT NULL,
      ALTER COLUMN subject DROP NOT NULL,
      ADD COLUMN IF NOT EXISTS group_id uuid REFERENCES pims_groups,
      ADD COLUMN IF NOT EXISTS workspace_id uuid REFERENCES pims_workspaces,
      ADD COLUMN IF NOT EXISTS effect text NOT NULL DEFAULT 'allow' CHECK (effect IN ('allow','deny'));
    UPDATE pims_grants SET permission='read:view' WHERE permission='read';
    ALTER TABLE pims_grants
      ALTER COLUMN permission SET DEFAULT 'read:view',
      ADD CONSTRAINT pims_grants_permission_check CHECK (
        permission IN ('read:view','write:view') AND num_nonnulls(workspace_id,table_id)=1
        AND num_nonnulls(subject,group_id)=1
      );
    CREATE UNIQUE INDEX IF NOT EXISTS pims_table_rules ON pims_grants(table_id,issuer,subject,permission,effect);
    CREATE UNIQUE INDEX IF NOT EXISTS pims_workspace_rules ON pims_grants(workspace_id,issuer,subject,permission,effect);
    CREATE UNIQUE INDEX IF NOT EXISTS pims_table_group_rules ON pims_grants(table_id,issuer,group_id,permission,effect);
    CREATE UNIQUE INDEX IF NOT EXISTS pims_workspace_group_rules ON pims_grants(workspace_id,issuer,group_id,permission,effect);
    ALTER TABLE pims_sharing_requests
      ALTER COLUMN table_id DROP NOT NULL,
      ADD COLUMN IF NOT EXISTS workspace_id uuid REFERENCES pims_workspaces,
      DROP CONSTRAINT IF EXISTS pims_request_target,
      ADD CONSTRAINT pims_request_target CHECK (num_nonnulls(workspace_id,table_id)=1);
    UPDATE pims_format SET version=5 WHERE singleton;
  END IF;
  -- A format 5 host interprets every allow as table visibility. It must
  -- never serve a store with independent execution rights.
  IF prior <= 5 THEN
    ALTER TABLE pims_grants DROP CONSTRAINT pims_grants_permission_check,
      ADD CONSTRAINT pims_grants_permission_check CHECK (
        (permission IN ('read:view','write:view') OR
          (table_id IS NOT NULL AND permission ~ '^run:action:[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'))
        AND num_nonnulls(workspace_id,table_id)=1 AND num_nonnulls(subject,group_id)=1
      );
    UPDATE pims_format SET version=6 WHERE singleton;
  END IF;
  -- Format 6 would ignore a registration that narrows automatic approval.
  UPDATE pims_format SET version=7 WHERE singleton AND version=6;
  -- Older writers cannot enqueue alongside a commit. Require coordinated upgrade.
  IF prior <= 7 THEN
    ALTER TABLE pims_grants DROP CONSTRAINT pims_grants_permission_check,
      ADD CONSTRAINT pims_grants_permission_check CHECK (
        (permission IN ('read:view','write:view') OR
         (table_id IS NOT NULL AND permission ~ '^run:action:[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$') OR
         (table_id IS NOT NULL AND (subject IS NOT NULL OR effect='deny') AND
          permission ~ '^deliver:method:[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'))
        AND num_nonnulls(workspace_id,table_id)=1 AND num_nonnulls(subject,group_id)=1
      );
    UPDATE pims_format SET version=8 WHERE singleton;
  END IF;
END
$migration$;

CREATE TABLE IF NOT EXISTS pims_action_packages (
  workspace_id uuid REFERENCES pims_workspaces, id uuid PRIMARY KEY, package jsonb NOT NULL,
  digest text NOT NULL, UNIQUE (workspace_id,digest)
);
CREATE TABLE IF NOT EXISTS pims_registrations (
  id uuid PRIMARY KEY, table_id uuid NOT NULL REFERENCES pims_tables,
  package_id uuid NOT NULL REFERENCES pims_action_packages, name text NOT NULL,
  config jsonb NOT NULL, UNIQUE(table_id,name)
);
ALTER TABLE pims_proposals ADD COLUMN IF NOT EXISTS execution jsonb;
-- Never infer local invocation authority from a client-supplied proposal or archive.
ALTER TABLE pims_proposals ADD COLUMN IF NOT EXISTS local_execution boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS pims_run_once ON pims_proposals
 (table_id, (execution->>'id'), (execution->>'invocationId'), (author->>'issuer'), (author->>'subject'))
 WHERE execution IS NOT NULL;

-- Local delivery state. Only a reference to the immutable change is queued.
CREATE TABLE IF NOT EXISTS pims_delivery_methods (
  id uuid PRIMARY KEY, table_id uuid NOT NULL REFERENCES pims_tables,
  name text NOT NULL, config jsonb NOT NULL, UNIQUE(table_id,name)
);
CREATE TABLE IF NOT EXISTS pims_subscriptions (
  id uuid PRIMARY KEY, method_id uuid NOT NULL REFERENCES pims_delivery_methods,
  issuer text NOT NULL, subject text NOT NULL, field_id uuid REFERENCES pims_fields,
  destination jsonb NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS pims_subscription_once ON pims_subscriptions
  (method_id,issuer,subject,field_id,destination) NULLS NOT DISTINCT;
CREATE TABLE IF NOT EXISTS pims_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES pims_subscriptions ON DELETE CASCADE,
  cursor bigint NOT NULL REFERENCES pims_changes, UNIQUE(subscription_id,cursor),
  ready_at timestamptz NOT NULL DEFAULT now(), attempts integer NOT NULL DEFAULT 0,
  lease_grant uuid, lease_id uuid, lease_expires timestamptz, opened boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS pims_delivery_queue ON pims_deliveries(cursor);
