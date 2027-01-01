import { trustedIssuers, trustedPairs } from './config.js';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { hasScope } from './auth.js';
import { tableRights, canRead } from './access.js';
import { conflict, forbidden, hidden, invalid, unauthenticated } from './errors.js';
import { defaultView } from './model.js';
import { describeBinding, validateRow } from './types/fields.js';
import { initializeRow, record } from './cells.js';
import { uuid, cellValues, tableIds } from './ids.js';
import { exportHistory, importHistory, manifestFormat } from './portable.js';
import { exportActions, restoreActions } from './actions/registry.js';

const ddl = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

// A table is one view resource. All presentations and all data paths resolve
// against this same set of live rules. No ranking by specificity or recency.
const owner = '(w.id = $1 AND w.owner_issuer = $2 AND w.owner_subject = $3)';
const visibility = `SELECT t.id, t.name, CASE WHEN ${owner} THEN 'owner'
    WHEN rights.can_write AND $6 THEN 'write' ELSE 'read' END AS access
  FROM pims_tables t JOIN pims_workspaces w ON w.id = t.workspace_id
  ${tableRights('$2','$3')}
  WHERE (${owner} OR ${canRead})
    AND ($4::uuid IS NULL OR t.id=$4)
    AND ($5::uuid IS NULL OR EXISTS (SELECT FROM pims_views v WHERE v.id=$5 AND v.table_id=t.id))`;

async function fields(db, id) {
  return (
    await db.query(
      `SELECT id, name, attributes, type_ref AS "typeRef" FROM pims_fields
    WHERE table_id = $1 ORDER BY position`,
      [id]
    )
  ).rows;
}

async function views(db, id) {
  return (
    await db.query('SELECT id, name, definition FROM pims_views WHERE table_id = $1 ORDER BY id', [id])
  ).rows;
}

async function rows(db, id) {
  return (
    await db.query('SELECT id, cells AS values FROM pims_rows WHERE table_id = $1 ORDER BY id', [id])
  ).rows.map(row => ({...row,values:cellValues(row.values)}));
}

async function insertField(db, tableId, field, position) {
  const { id, name, attributes, typeRef } = field;
  await db.query(
    `INSERT INTO pims_fields (id, table_id, name, position, attributes, type_ref)
    VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, tableId, name, position, attributes, typeRef]
  );
}

async function insertView(db, tableId, view) {
  await db.query('INSERT INTO pims_views (id, table_id, name, definition) VALUES ($1, $2, $3, $4)', [
    view.id,
    tableId,
    view.name,
    view.definition
  ]);
}

export class PostgresStore {
  constructor(config, types) {
    this.config = config;
    this.types = types;
    this.pool = new pg.Pool({ connectionString: config.databaseUrl, connectionTimeoutMillis: 5000 });
    this.pool.on('error', () => console.error('A PostgreSQL pool connection closed unexpectedly.'));
  }

  close() {
    return this.pool.end();
  }

  async transaction(fn, mode = '') {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN' + mode);
      const result = await fn(db);
      await db.query('COMMIT');
      return result;
    } catch (error) {
      await db.query('ROLLBACK');
      if (error.code === '23505') throw conflict('A name or ID already exists.');
      if (['22P05', '22021', '22001', '22P02'].includes(error.code)) {
        throw invalid('A value cannot be stored in this format.');
      }
      throw error;
    } finally {
      db.release();
    }
  }

  async bootstrap(subject, name = 'My workspace') {
    if (!subject?.trim() || subject.length > 255)
      throw invalid('Supply a verified owner subject of 1–255 characters.');
    if (!name?.trim() || name.length > 160)
      throw invalid('Supply a workspace name of 1–160 characters.');
    const { workspaceId, ownerIssuer } = this.config;
    const entries = trustedIssuers(this.config);
    const identity = entries.find(entry => entry.issuer === ownerIssuer) ??
      (ownerIssuer === undefined && entries.length === 1 ? entries[0] : undefined);
    if (!identity) throw invalid('Set ownerIssuer to the verified owner’s configured issuer.');
    await this.transaction(async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(1758386301)');
      await db.query(ddl);
      await this.checkVersion(db);
      await db.query(
        `INSERT INTO pims_workspaces (id, name, owner_issuer, owner_subject)
        VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`,
        [workspaceId, name, identity.issuer, subject]
      );
      const result = await db.query(
        'SELECT id FROM pims_workspaces WHERE id=$1 AND owner_issuer=$2 AND owner_subject=$3',
        [workspaceId, identity.issuer, subject]
      );
      if (!result.rowCount) throw conflict('This workspace already has a different owner.');
    });
  }

  async checkVersion(db) {
    const { rows } = await db.query('SELECT version FROM pims_format WHERE singleton');
    if (rows[0]?.version !== 8) throw new Error('Unsupported PIMS storage format.');
  }

  async ready() {
    await this.checkVersion(this.pool);
    const result = await this.pool.query('SELECT id FROM pims_workspaces WHERE id=$1', [
      this.config.workspaceId
    ]);
    if (!result.rowCount) throw new Error('Bootstrap the configured workspace first.');
    const bindings = await this.pool.query(
      `SELECT DISTINCT f.type_ref FROM pims_fields f JOIN pims_tables t ON t.id=f.table_id
       WHERE t.workspace_id=$1`, [this.config.workspaceId]
    );
    for (const { type_ref } of bindings.rows) describeBinding(this.types, type_ref);
  }

  async newSession({ digest, issuer, subject, scopes, tableId, viewId, expires }) {
    const { workspaceId } = this.config;
    const identity = trustedIssuers(this.config).find(entry => entry.issuer === issuer);
    if (!identity) throw unauthenticated();
    await this.transaction(async (db) => {
      await db.query('DELETE FROM pims_sessions WHERE expires_at <= now()');
      await db.query(
        `INSERT INTO pims_sessions
        (digest, workspace_id, audience, issuer, subject, scopes, table_id, view_id, expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [digest, workspaceId, identity.audience, issuer, subject, scopes, tableId, viewId, expires]
      );
    });
  }

  async session(digest, db = this.pool) {
    const { workspaceId } = this.config;
    const result = await db.query(
      `SELECT digest, issuer, subject, scopes, table_id AS "tableId", view_id AS "viewId",
        expires_at AS "expiresAt", statement_timestamp() AS "checkedAt"
      FROM pims_sessions WHERE digest=$1 AND workspace_id=$2 AND (issuer,audience) IN (SELECT * FROM unnest($3::text[], $4::text[]))
      AND expires_at > clock_timestamp()`,
      [digest, workspaceId, ...trustedPairs(this.config)]
    );
    return result.rows[0];
  }

  async endSession(digest) {
    const { workspaceId } = this.config;
    const result = await this.pool.query(
      `DELETE FROM pims_sessions
       WHERE digest=$1 AND workspace_id=$2 AND (issuer,audience) IN (SELECT * FROM unnest($3::text[], $4::text[]))
       AND expires_at > clock_timestamp()`,
      [digest, workspaceId, ...trustedPairs(this.config)]
    );
    if (!result.rowCount) throw unauthenticated();
  }

  principal(session) {
    return [this.config.workspaceId, session.issuer, session.subject];
  }

  async workspace(db, session, lock = false) {
    if (session.tableId || session.viewId) return null;
    const result = await db.query(
      `SELECT id, name FROM pims_workspaces
      WHERE id=$1 AND owner_issuer=$2 AND owner_subject=$3` + (lock ? ' FOR UPDATE' : ''),
      this.principal(session)
    );
    return result.rows[0] ?? null;
  }

  visibilityParams(session) {
    // A stored proposal author has no session. Recheck their live grant only.
    return [...this.principal(session),session.tableId,session.viewId,
      !session.scopes || hasScope(session,'write:view')];
  }

  async table(db, session, id, requireOwner = false, lock = requireOwner) {
    // All writes lock the home workspace first. Membership and workspace
    // changes take its exclusive lock. Re-evaluate after waiting for either.
    if (lock) {
      await db.query(`SELECT id FROM pims_workspaces WHERE id=(
        SELECT workspace_id FROM pims_tables WHERE id=$1) FOR SHARE`,[id]);
      await db.query('SELECT id FROM pims_tables WHERE id=$1 FOR UPDATE', [id]);
    }
    const result = await db.query(visibility + ' AND t.id=$7', [...this.visibilityParams(session),id]);
    const table = result.rows[0];
    if (!table) throw hidden();
    if (requireOwner && table.access !== 'owner') throw forbidden();
    return table;
  }

  async list(session) {
    return this.transaction(async (db) => {
      const tables = (
        await db.query(visibility + ' ORDER BY t.name, t.id', this.visibilityParams(session))
      ).rows;
      return { workspace: await this.workspace(db, session), tables };
    }, ' ISOLATION LEVEL REPEATABLE READ READ ONLY');
  }

  async listViews(session, id = null) {
    const result = await this.pool.query(
      `SELECT v.id, v.name, v.definition, a.id AS "tableId", a.access
       FROM (${visibility}) a JOIN pims_views v ON v.table_id=a.id
       WHERE ($5::uuid IS NULL OR v.id=$5) AND ($7::uuid IS NULL OR v.id=$7)
       ORDER BY a.name,v.id`, [...this.visibilityParams(session),id]);
    if (!id) return {views:result.rows};
    if (!result.rowCount) throw hidden();
    return result.rows[0];
  }

  async createTable(session, name) {
    return this.transaction(async (db) => {
      const workspace = await this.workspace(db, session, true);
      if (!workspace) throw forbidden();
      const id = randomUUID();
      const view = { id: randomUUID(), name: 'Table', definition: defaultView };
      await db.query('INSERT INTO pims_tables (id, workspace_id, name) VALUES ($1,$2,$3)', [
        id,
        workspace.id,
        name
      ]);
      await insertView(db, id, view);
      return { id, name, access: 'owner', fields: [], views: [view] };
    });
  }

  async describe(session, id) {
    return this.transaction(async (db) => {
      const table = await this.table(db, session, id);
      const definitions = await fields(db, id);
      for (const field of definitions) {
        field.valueSchema = describeBinding(this.types, field.typeRef);
      }
      const visible = (await views(db,id)).filter(v => !session.viewId || v.id===session.viewId);
      return { ...table, fields: definitions, views: visible };
    }, ' ISOLATION LEVEL REPEATABLE READ READ ONLY');
  }

  async addField(session, id, input) {
    return this.transaction(async (db) => {
      await this.table(db, session, id, true);
      const field = {
        id: randomUUID(),
        name: input.name,
        attributes: input.attributes ?? {},
        typeRef: input.binding,
        valueSchema: describeBinding(this.types, input.binding)
      };
      if (input.binding.required && (await db.query(
        'SELECT 1 FROM pims_rows WHERE table_id=$1 LIMIT 1', [id])).rowCount) {
        throw conflict('Existing rows need an explicit backfill before a required field can be added.');
      }
      const { rows } = await db.query(
        'SELECT COALESCE(MAX(position), -1)+1 AS next FROM pims_fields WHERE table_id=$1',
        [id]
      );
      await insertField(db, id, field, rows[0].next);
      await record(db, id, { kind: 'field', fieldId: field.id });
      return field;
    });
  }

  async editField(session, id, fieldId, input) {
    return this.transaction(async (db) => {
      await this.table(db, session, id, true);
      const result = await db.query(
        `UPDATE pims_fields SET name=COALESCE($3,name),
        attributes=COALESCE($4::jsonb,attributes) WHERE table_id=$1 AND id=$2
        RETURNING id, name, attributes, type_ref AS "typeRef"`,
        [id, fieldId, input.name, input.attributes]
      );
      if (!result.rowCount) throw hidden();
      await record(db, id, { kind: 'field', fieldId });
      const field = result.rows[0];
      return { ...field, valueSchema: describeBinding(this.types, field.typeRef) };
    });
  }

  async readRows(session, id) {
    return this.transaction(async (db) => {
      await this.table(db, session, id);
      for (const field of await fields(db, id)) describeBinding(this.types, field.typeRef);
      return { rows: await rows(db, id) };
    }, ' ISOLATION LEVEL REPEATABLE READ READ ONLY');
  }

  async addRow(session, id, values) {
    return this.transaction(async (db) => {
      if ((await this.table(db, session, id, false, true)).access === 'read') throw forbidden();
      const definitions = await fields(db, id);
      values = cellValues(values);
      validateRow(this.types, definitions, values);
      const rowId = randomUUID();
      await db.query('INSERT INTO pims_rows (id,table_id,cells) VALUES ($1,$2,$3)', [
        rowId,
        id,
        values
      ]);
      await initializeRow(db, rowId, definitions, values);
      await record(db, id, { kind: 'row', rowId });
      return { id: rowId, values };
    });
  }

  async exportWorkspace(session) {
    return this.transaction(async (db) => {
      const workspace = await this.workspace(db, session);
      if (!workspace) throw forbidden();
      const tables = (
        await db.query('SELECT id, name FROM pims_tables WHERE workspace_id=$1 ORDER BY id', [
          workspace.id
        ])
      ).rows;
      for (const table of tables) {
        table.fields = await fields(db, table.id);
        for (const field of table.fields) describeBinding(this.types, field.typeRef);
        table.views = await views(db, table.id);
        table.rows = await rows(db, table.id);
        await exportHistory(db,table);
      }
      return { format: manifestFormat, workspace, tables, ...await exportActions(db,workspace.id,tables) };
    }, ' ISOLATION LEVEL REPEATABLE READ READ ONLY');
  }

  async importWorkspace(session, manifest) {
    if (manifest.format !== manifestFormat) throw invalid('A complete workspace history is required.');
    return this.transaction(async (db) => {
      const workspace = await this.workspace(db, session, true);
      if (!workspace) throw forbidden();
      if (workspace.id !== uuid(manifest.workspace.id))
        throw invalid('Bootstrap a target workspace with the manifest workspace ID.');
      const existing = await db.query('SELECT 1 FROM pims_tables WHERE workspace_id=$1 LIMIT 1', [
        workspace.id
      ]);
      if (existing.rowCount || (await db.query('SELECT 1 FROM pims_action_packages WHERE workspace_id=$1 LIMIT 1',[workspace.id])).rowCount)
        throw conflict('Import requires an empty target workspace.');
      await db.query('UPDATE pims_workspaces SET name=$2 WHERE id=$1', [
        workspace.id,
        manifest.workspace.name
      ]);
      for (const t of manifest.tables) {
        tableIds(t);
        await db.query('INSERT INTO pims_tables (id,workspace_id,name) VALUES ($1,$2,$3)', [
          t.id,
          workspace.id,
          t.name
        ]);
        for (const [position, field] of t.fields.entries()) {
          describeBinding(this.types, field.typeRef);
          await insertField(db, t.id, field, position);
        }
        for (const view of t.views) await insertView(db, t.id, view);
        for (const row of t.rows) {
          validateRow(this.types, t.fields, row.values);
          await db.query('INSERT INTO pims_rows (id,table_id,cells) VALUES ($1,$2,$3)', [
            row.id,
            t.id,
            row.values
          ]);
        }
        await importHistory(db,this.types,t);
      }
      await restoreActions(db,workspace.id,manifest);
      return { tables: manifest.tables.length };
    });
  }
}
