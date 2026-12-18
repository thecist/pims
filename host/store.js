import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { conflict, forbidden, hidden, invalid, unauthenticated } from './errors.js';
import { textType, defaultView } from './model.js';
import { describeType, validateRow } from './types/fields.js';
import { initializeRow, record } from './cells.js';

const ddl = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

// Parameters 1–3 describe the workspace and external principal for this host.
const owner = '(w.id = $1 AND w.owner_issuer = $2 AND w.owner_subject = $3)';
const shared = `EXISTS (SELECT 1 FROM pims_grants g WHERE g.table_id = t.id
                  AND g.issuer = $2 AND g.subject = $3)`;
const visibility = `SELECT t.id, t.name, CASE WHEN ${owner} THEN 'owner' ELSE
  (SELECT permission FROM pims_grants g WHERE g.table_id=t.id AND g.issuer=$2 AND g.subject=$3)
  END AS access
  FROM pims_tables t JOIN pims_workspaces w ON w.id = t.workspace_id
  WHERE (${owner} OR ${shared}) AND ($4::uuid IS NULL OR t.id = $4)`;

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
  ).rows;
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
    const { workspaceId, identity } = this.config;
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
    if (![1, 2].includes(rows[0]?.version)) throw new Error('Unsupported PIMS storage format.');
  }

  async ready() {
    await this.checkVersion(this.pool);
    const result = await this.pool.query('SELECT id FROM pims_workspaces WHERE id=$1', [
      this.config.workspaceId
    ]);
    if (!result.rowCount) throw new Error('Bootstrap the configured workspace first.');
    // A legacy store may still say format 1 until its first typed field. Ensure
    // the operator has applied the additive schema before accepting any clients.
    await this.pool.query(
      'SELECT g.permission FROM pims_grants g, pims_cell_versions, pims_proposals, pims_changes LIMIT 0'
    );
    const bindings = await this.pool.query(
      `SELECT DISTINCT f.type_ref FROM pims_fields f JOIN pims_tables t ON t.id=f.table_id
       WHERE t.workspace_id=$1 AND f.type_ref ? 'pin'`, [this.config.workspaceId]
    );
    for (const { type_ref } of bindings.rows) describeType(this.types, type_ref);
  }

  async newSession({ digest, issuer, subject, scopes, tableId, expires }) {
    const { workspaceId, identity } = this.config;
    await this.transaction(async (db) => {
      await db.query('DELETE FROM pims_sessions WHERE expires_at <= now()');
      await db.query(
        `INSERT INTO pims_sessions
        (digest, workspace_id, audience, issuer, subject, scopes, table_id, expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [digest, workspaceId, identity.audience, issuer, subject, scopes, tableId, expires]
      );
    });
  }

  async session(digest) {
    const { workspaceId, identity } = this.config;
    const result = await this.pool.query(
      `SELECT issuer, subject, scopes, table_id AS "tableId"
      FROM pims_sessions WHERE digest=$1 AND workspace_id=$2 AND issuer=$3 AND audience=$4
      AND expires_at > clock_timestamp()`,
      [digest, workspaceId, identity.issuer, identity.audience]
    );
    return result.rows[0];
  }

  async endSession(digest) {
    const { workspaceId, identity } = this.config;
    const result = await this.pool.query(
      `DELETE FROM pims_sessions
       WHERE digest=$1 AND workspace_id=$2 AND issuer=$3 AND audience=$4
       AND expires_at > clock_timestamp()`,
      [digest, workspaceId, identity.issuer, identity.audience]
    );
    if (!result.rowCount) throw unauthenticated();
  }

  principal(session) {
    return [this.config.workspaceId, session.issuer, session.subject];
  }

  async workspace(db, session, lock = false) {
    if (session.tableId) return null;
    const result = await db.query(
      `SELECT id, name FROM pims_workspaces
      WHERE id=$1 AND owner_issuer=$2 AND owner_subject=$3` + (lock ? ' FOR UPDATE' : ''),
      this.principal(session)
    );
    return result.rows[0] ?? null;
  }

  async table(db, session, id, write = false, lock = write) {
    // A grant may be revoked while we wait. Check it in a fresh statement after the lock.
    if (lock) await db.query('SELECT id FROM pims_tables WHERE id=$1 FOR UPDATE', [id]);
    const result = await db.query(visibility + ' AND t.id=$5', [
      ...this.principal(session),
      session.tableId,
      id
    ]);
    const table = result.rows[0];
    if (!table) throw hidden();
    if (write && table.access !== 'owner') throw forbidden();
    return table;
  }

  async list(session) {
    return this.transaction(async (db) => {
      const tables = (
        await db.query(visibility + ' ORDER BY t.name, t.id', [
          ...this.principal(session),
          session.tableId
        ])
      ).rows;
      return { workspace: await this.workspace(db, session), tables };
    }, ' ISOLATION LEVEL REPEATABLE READ READ ONLY');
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
        if (field.typeRef.pin) field.valueSchema = describeType(this.types, field.typeRef);
      }
      return { ...table, fields: definitions, views: await views(db, id) };
    }, ' ISOLATION LEVEL REPEATABLE READ READ ONLY');
  }

  async deleteTable(session, id) {
    await this.transaction(async (db) => {
      await this.table(db, session, id, true);
      await db.query('DELETE FROM pims_rows WHERE table_id=$1', [id]);
      await db.query('DELETE FROM pims_fields WHERE table_id=$1', [id]);
      await db.query('DELETE FROM pims_views WHERE table_id=$1', [id]);
      await db.query('DELETE FROM pims_grants WHERE table_id=$1', [id]);
      await db.query('DELETE FROM pims_sessions WHERE table_id=$1', [id]);
      await db.query('DELETE FROM pims_tables WHERE id=$1', [id]);
    });
  }

  async addField(session, id, input) {
    return this.transaction(async (db) => {
      await this.table(db, session, id, true);
      const field = {
        id: randomUUID(),
        name: input.name,
        attributes: input.attributes ?? {},
        typeRef: input.binding ?? textType
      };
      if (input.binding) {
        field.valueSchema = describeType(this.types, input.binding);
        if (input.binding.required && (await db.query(
          'SELECT 1 FROM pims_rows WHERE table_id=$1 LIMIT 1', [id])).rowCount) {
          throw conflict('Existing rows need an explicit backfill before a required field can be added.');
        }
        await db.query('UPDATE pims_format SET version=2 WHERE version=1');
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
      return result.rows[0];
    });
  }

  async readRows(session, id) {
    return this.transaction(async (db) => {
      await this.table(db, session, id);
      return { rows: await rows(db, id) };
    }, ' ISOLATION LEVEL REPEATABLE READ READ ONLY');
  }

  async writeRow(session, id, values, rowId) {
    return this.transaction(async (db) => {
      await this.table(db, session, id, true);
      const definitions = await fields(db, id);
      validateRow(this.types, definitions, values, !!rowId);
      if (!rowId) {
        const newId = randomUUID();
        await db.query('INSERT INTO pims_rows (id,table_id,cells) VALUES ($1,$2,$3)', [
          newId,
          id,
          values
        ]);
        await initializeRow(db, newId, definitions, values);
        await record(db, id, { kind: 'row', rowId: newId });
        return { id: newId, values };
      }
      const result = await db.query(
        `UPDATE pims_rows SET cells=cells || $3::jsonb WHERE id=$1 AND table_id=$2
        RETURNING id, cells AS values`,
        [rowId, id, values]
      );
      if (!result.rowCount) throw hidden();
      await record(db, id, { kind: 'row', rowId });
      return result.rows[0];
    });
  }

  async deleteRow(session, tableId, rowId) {
    await this.transaction(async (db) => {
      await this.table(db, session, tableId, true);
      const result = await db.query('DELETE FROM pims_rows WHERE table_id=$1 AND id=$2', [tableId, rowId]);
      if (!result.rowCount) throw hidden();
      await record(db, tableId, { kind: 'deleted', rowId });
    });
  }

  async grants(session, id) {
    return this.transaction(async (db) => {
      if ((await this.table(db, session, id)).access !== 'owner') throw forbidden();
      return {
        grants: (
          await db.query(
            'SELECT id, issuer, subject, permission FROM pims_grants WHERE table_id=$1 ORDER BY subject',
            [id]
          )
        ).rows
      };
    });
  }

  async grant(session, id, subject, permission = 'read') {
    return this.transaction(async (db) => {
      await this.table(db, session, id, true);
      if (subject === session.subject) throw invalid('The workspace owner already has access.');
      const result = await db.query(
        `INSERT INTO pims_grants (id,table_id,issuer,subject,permission) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (table_id,issuer,subject) DO UPDATE SET permission=EXCLUDED.permission
        RETURNING id, issuer, subject, permission`,
        [randomUUID(), id, this.config.identity.issuer, subject, permission]
      );
      await record(db, id, { kind: 'permissions' });
      return result.rows[0];
    });
  }

  async revoke(session, id, grantId) {
    await this.transaction(async (db) => {
      await this.table(db, session, id, true);
      await db.query('DELETE FROM pims_grants WHERE table_id=$1 AND id=$2', [id, grantId]);
      await record(db, id, { kind: 'permissions' });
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
        table.views = await views(db, table.id);
        table.rows = await rows(db, table.id);
      }
      const typed = tables.some(t => t.fields.some(f => f.typeRef.pin));
      return { format: typed ? 'pims.workspace.v2' : 'pims.workspace.v1', workspace, tables };
    }, ' ISOLATION LEVEL REPEATABLE READ READ ONLY');
  }

  async importWorkspace(session, manifest) {
    return this.transaction(async (db) => {
      const workspace = await this.workspace(db, session, true);
      if (!workspace) throw forbidden();
      if (workspace.id !== manifest.workspace.id)
        throw invalid('Bootstrap a target workspace with the manifest workspace ID.');
      const existing = await db.query('SELECT 1 FROM pims_tables WHERE workspace_id=$1 LIMIT 1', [
        workspace.id
      ]);
      if (existing.rowCount) throw conflict('Import requires an empty target workspace.');
      await db.query('UPDATE pims_workspaces SET name=$2 WHERE id=$1', [
        workspace.id,
        manifest.workspace.name
      ]);
      for (const t of manifest.tables) {
        await db.query('INSERT INTO pims_tables (id,workspace_id,name) VALUES ($1,$2,$3)', [
          t.id,
          workspace.id,
          t.name
        ]);
        for (const [position, field] of t.fields.entries()) {
          if (field.typeRef.pin) {
            if (manifest.format !== 'pims.workspace.v2') throw invalid('Typed snapshots require format v2.');
            describeType(this.types, field.typeRef);
            await db.query('UPDATE pims_format SET version=2 WHERE version=1');
          }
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
          await initializeRow(db, row.id, t.fields, row.values);
        }
      }
      return { tables: manifest.tables.length };
    });
  }
}
