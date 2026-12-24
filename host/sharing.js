import { randomUUID } from 'node:crypto';
import { approvalLink, requireApproval, verifyDecision } from './approval.js';
import { conflict, forbidden, hidden, invalid } from './errors.js';
import { uuid } from './ids.js';
import { record } from './cells.js';

function deadline(value, now) {
  if (value === null) return null;
  const date = new Date(value);
  if (!(date > now) || date.toISOString() !== value) {
    throw invalid('Use a future UTC timestamp with milliseconds, or null.');
  }
  return date;
}

function unique(values) {
  if (new Set(values).size !== values.length) throw invalid('Duplicate recipient or grant.');
}

async function resolveScope(db, tableId, session, input) {
  if (input.action === 'grant') {
    unique(input.grants.map(g => g.subject));
    for (const g of input.grants) {
      if (g.permission !== 'read') throw forbidden();
      if (g.subject === session.subject) throw invalid('The workspace owner already has access.');
      if (g.subject !== g.subject.trim() || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(g.subject)) {
        throw invalid('Use an unambiguous account identifier.');
      }
      deadline(g.expiresAt, session.checkedAt);
    }
    return input;
  }
  if (input.action !== 'revoke') throw forbidden();
  const ids = input.grantIds.map(uuid);
  unique(ids);
  const { rows } = await db.query(
    `SELECT id, issuer, subject, permission, expires_at AS "expiresAt" FROM pims_grants
     WHERE table_id=$1 AND issuer=$2 AND id=ANY($3::uuid[])
     AND (expires_at IS NULL OR expires_at > $4) ORDER BY array_position($3::uuid[],id)`,
    [tableId, session.issuer, ids, session.checkedAt]);
  if (rows.length !== ids.length) throw conflict('A selected grant is no longer available.');
  return { action:'revoke', grants:rows, useBefore:input.useBefore };
}

export function requestSharing(store, config, session, tableId, input) {
  requireApproval(config);
  return store.transaction(async db => {
    const table = await store.table(db, session, tableId, true);
    const until = deadline(input.useBefore, session.checkedAt) ?? session.expiresAt;
    if (until > session.expiresAt) throw invalid('Approval cannot outlive this session.');
    const scope = await resolveScope(db, tableId, session, input);
    const id = randomUUID();
    const link = approvalLink(config, id, table, scope, session, until, store.config.workspaceId);
    await db.query(
      `INSERT INTO pims_sharing_requests(id,table_id,session_digest,scope,request_digest,use_before)
       VALUES ($1,$2,$3,$4,$5,$6)`, [id, tableId, session.digest, scope, link.digest, until]);
    return { id, approvalUrl:link.url };
  });
}

function state(row, now) {
  if (['pending','approved'].includes(row.status) &&
      (now >= row.use_before || row.scope.grants.some(g => g.expiresAt && now >= new Date(g.expiresAt)))) {
    return 'expired';
  }
  return row.status;
}

async function load(db, tableId, id, session, lock = false) {
  const { rows } = await db.query(
    `SELECT * FROM pims_sharing_requests WHERE id=$1 AND table_id=$2 AND session_digest=$3` +
      (lock ? ' FOR UPDATE' : ''), [id, tableId, session.digest]);
  if (!rows.length) throw hidden();
  return rows[0];
}

export function sharingStatus(store, session, { tableId, requestId }) {
  return store.transaction(async db => {
    if ((await store.table(db,session,tableId)).access !== 'owner') throw forbidden();
    const row = await load(db,tableId,requestId,session);
    return { id:requestId, status:state(row,session.checkedAt) };
  });
}

// The receipt comes back through the browser. It is not a PIMS session and
// cannot change a grant. Recheck the initiating session and current owner.
export async function receiveDecision(store, config, receipt) {
  const decision = await verifyDecision(config, receipt);
  const { workspaceId, identity } = store.config;
  return store.transaction(async db => {
    const {rows:[row]} = await db.query(
      `SELECT r.*, s.issuer, s.subject, s.table_id AS "tableId", statement_timestamp() AS checked
       FROM pims_sharing_requests r JOIN pims_sessions s ON s.digest=r.session_digest
       WHERE r.id=$1 AND r.request_digest=$2 AND s.workspace_id=$3
       AND s.issuer=$4 AND s.audience=$5 AND s.expires_at > statement_timestamp()
       AND 'grants:manage'=ANY(s.scopes) FOR UPDATE OF r`,
      [decision.id, decision.digest, workspaceId, identity.issuer, identity.audience]);
    if (!row || row.issuer !== decision.issuer || row.subject !== decision.subject) throw forbidden();
    if (state(row,row.checked) !== 'pending') throw conflict('Request is no longer pending.');
    if ((await store.table(db,row,row.table_id)).access !== 'owner') throw forbidden();
    const status = decision.decision === 'approve' ? 'approved' : 'cancelled';
    await db.query('UPDATE pims_sharing_requests SET status=$2 WHERE id=$1',[decision.id,status]);
    return status;
  });
}

async function applyGrant(db, tableId, session, grant) {
  if (grant.permission !== 'read' || grant.subject === session.subject) throw forbidden();
  const values = [tableId, session.issuer, grant.subject, grant.expiresAt, session.checkedAt];
  const {rows:[existing]} = await db.query(
    `SELECT expires_at IS NOT DISTINCT FROM $4::timestamptz AS identical FROM pims_grants
     WHERE table_id=$1 AND issuer=$2 AND subject=$3 AND (expires_at IS NULL OR expires_at > $5)`, values);
  if (existing) {
    if (existing.identical) return false;
    throw conflict('Revoke the existing grant before changing its duration.');
  }
  await db.query(
    `INSERT INTO pims_grants(table_id,issuer,subject,expires_at,id) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (table_id,issuer,subject) DO UPDATE SET id=EXCLUDED.id,expires_at=EXCLUDED.expires_at`,
    [...values.slice(0,4),randomUUID()]);
  return true;
}

export function applySharing(store, config, session, { tableId, requestId }) {
  requireApproval(config);
  return store.transaction(async db => {
    await store.table(db,session,tableId,true);
    const row = await load(db,tableId,requestId,session,true);
    const status = state(row,session.checkedAt);
    if (status === 'pending') throw forbidden();
    if (status !== 'approved') throw conflict('Request is no longer usable.');
    const { action, grants } = row.scope;
    const affected = [];
    for (const g of grants) {
      if (action === 'grant') {
        if (!await applyGrant(db,tableId,session,g)) continue;
      } else if (action === 'revoke') {
        const result = await db.query(
          `DELETE FROM pims_grants WHERE id=$1 AND table_id=$2 AND issuer=$3 AND subject=$4
           AND permission='read' AND expires_at IS NOT DISTINCT FROM $5::timestamptz`,
          [g.id,tableId,session.issuer,g.subject,g.expiresAt]);
        if (!result.rowCount) throw conflict('The original grant has changed.');
      } else throw forbidden();
      affected.push(g.subject);
    }
    await db.query("UPDATE pims_sharing_requests SET status='applied' WHERE id=$1",[requestId]);
    if (affected.length) {
      // A second outstanding request must never restore freshly revoked access.
      await db.query(
        `UPDATE pims_sharing_requests SET status='stale' WHERE table_id=$1
         AND status IN ('pending','approved') AND EXISTS
           (SELECT 1 FROM jsonb_array_elements(scope->'grants') g WHERE g->>'subject'=ANY($2::text[]))`,
        [tableId,affected]);
      await record(db,tableId,{kind:'permissions'});
    }
    return {id:requestId,status:'applied'};
  });
}
