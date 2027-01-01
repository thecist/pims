import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {conflict,invalid} from './errors.js';
import {uuid} from './ids.js';

export function checkName(value) {
  if (!value.trim() || value !== value.trim() || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) {
    throw invalid('Use an unambiguous account or group name.');
  }
}

export async function groupNames(db, workspaceId, ids) {
  const names = new Map();
  if (ids.length) {
    const {rows} = await db.query(
      'SELECT id,name FROM pims_groups WHERE workspace_id=$1 AND id=ANY($2::uuid[])',
      [workspaceId,ids]);
    for (const row of rows) names.set(row.id,row.name);
    if (names.size !== new Set(ids).size) throw invalid('Choose a group from this workspace.');
  }
  return names;
}

export async function groups(db, workspaceId, issuer) {
  return (await db.query(
    `SELECT g.id,g.name,ARRAY(SELECT m.subject FROM pims_group_members m
       WHERE m.group_id=g.id AND m.issuer=$2 ORDER BY m.subject) AS members
     FROM pims_groups g WHERE g.workspace_id=$1 ORDER BY g.name,g.id`,[workspaceId,issuer])).rows;
}

// Adding a member can confer access. Removing one can lift a deny. Show the
// affected rules in both directions and check the same snapshot at application.
async function affectedRules(db, groupId, issuer) {
  const result = await db.query(
    `SELECT g.id,g.permission,g.effect,g.expires_at AS "expiresAt",
            t.id AS "tableId",t.name AS "tableName", coalesce(a.name,d.name) AS "registrationName"
     FROM pims_grants g LEFT JOIN pims_tables t ON t.id=g.table_id
     LEFT JOIN pims_registrations a ON a.table_id=t.id AND g.permission='run:action:'||a.id::text
     LEFT JOIN pims_delivery_methods d ON d.table_id=t.id AND g.permission='deliver:method:'||d.id::text
     WHERE g.group_id=$1 AND g.issuer=$2 AND (g.expires_at IS NULL OR g.expires_at>statement_timestamp())
     ORDER BY g.id`,[groupId,issuer]);
  return result.rows.map(g=>({...g,expiresAt:g.expiresAt?.toISOString() ?? null}));
}

export async function groupChange(db,workspaceId,issuer,input) {
  const {action,members,useBefore} = input;
  members.forEach(checkName);
  if (new Set(members).size!==members.length) throw invalid('Duplicate group member.');
  if (action==='createGroup') {
    checkName(input.name);
    return {action,groupId:randomUUID(),name:input.name,members,useBefore,grants:[]};
  }
  const groupId = uuid(input.groupId);
  const names = await groupNames(db,workspaceId,[groupId]);
  const present = await db.query(
    'SELECT subject FROM pims_group_members WHERE group_id=$1 AND issuer=$2 AND subject=ANY($3::text[])',
    [groupId,issuer,members]);
  if (present.rowCount !== (action==='removeMembers'?members.length:0)) {
    throw conflict('Check the current group membership.');
  }
  return {action,groupId,name:names.get(groupId),members,useBefore,grants:await affectedRules(db,groupId,issuer)};
}

export async function applyGroup(db,workspaceId,issuer,scope) {
  const {action,groupId,members,name} = scope;
  if (action==='createGroup') {
    await db.query('INSERT INTO pims_groups(id,workspace_id,name) VALUES ($1,$2,$3)',[groupId,workspaceId,name]);
  } else {
    const current = await groupChange(db,workspaceId,issuer,scope);
    if (!isDeepStrictEqual(current,scope)) throw conflict('The group or its permissions changed. Request approval again.');
  }
  const args = [groupId,issuer,members];
  if (action==='removeMembers') {
    await db.query('DELETE FROM pims_group_members WHERE group_id=$1 AND issuer=$2 AND subject=ANY($3::text[])',args);
  } else {
    await db.query(`INSERT INTO pims_group_members(group_id,issuer,subject)
      SELECT $1,$2,unnest($3::text[])`,args);
  }
  await db.query(`UPDATE pims_sharing_requests SET status='stale'
    WHERE workspace_id=$1 AND scope->>'groupId'=$2 AND status IN ('pending','approved')`,[workspaceId,groupId]);
}
