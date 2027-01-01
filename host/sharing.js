import { trustedPairs } from './config.js';
import { randomUUID } from 'node:crypto';
import { approvalLink, requireApproval, verifyDecision } from './approval.js';
import { hasScope } from './auth.js';
import { conflict, forbidden, hidden, invalid } from './errors.js';
import { uuid } from './ids.js';
import { record } from './cells.js';
import { pruneDeliveries } from './delivery-queue.js';
import { applyGroup, checkName, groupChange, groupNames, groups } from './groups.js';

function deadline(value, now) {
  if (value === null) return null;
  const date = new Date(value);
  if (!(date > now) || date.toISOString() !== value) {
    throw invalid('Use a future UTC timestamp with milliseconds, or null.');
  }
  return date;
}

function unique(values) {
  if (new Set(values).size !== values.length) throw invalid('Duplicate rule or grant.');
}

// The view and table APIs address the same permission boundary. The database
// stores one target, either a single table view or its whole workspace.
async function target(store, db, session, {tableId,viewId}, lock = false) {
  if (viewId) {
    if (session.viewId && session.viewId!==viewId) throw hidden();
    const {rows:[view]} = await db.query('SELECT table_id FROM pims_views WHERE id=$1',[viewId]);
    if (!view) throw hidden();
    tableId = view.table_id;
  }
  if (tableId) {
    const table = await store.table(db,session,tableId,lock,lock);
    if (table.access!=='owner') throw forbidden();
    return {id:table.id,name:table.name,tableId,workspaceId:null};
  }
  const workspace = await store.workspace(db,session,lock);
  if (!workspace) throw forbidden();
  return {...workspace,tableId:null,workspaceId:workspace.id};
}

const address = resource => [resource.tableId,resource.workspaceId];
const matches = 'table_id IS NOT DISTINCT FROM $1 AND workspace_id IS NOT DISTINCT FROM $2';
const live = '(expires_at IS NULL OR expires_at>statement_timestamp())';

async function readGrants(db,resource,issuer,ids=null) {
  const {rows} = await db.query(
    `SELECT id, issuer, subject, group_id AS "groupId", permission, effect, expires_at AS "expiresAt"
     FROM pims_grants WHERE ${matches} AND issuer=$3 AND ${live}
     AND ($4::uuid[] IS NULL OR id=ANY($4))
     ORDER BY array_position($4::uuid[],id),subject,group_id,permission,effect`,
    [...address(resource),issuer,ids]);
  return rows.map(({subject,groupId,...rule})=>({...rule,...(groupId?{groupId}:{subject})}));
}

export function listGroups(store,session) {
  return store.transaction(async db=>{
    const workspace = await target(store,db,session,{});
    return {groups:await groups(db,workspace.id,session.issuer)};
  });
}

export function listGrants(store,session,params) {
  return store.transaction(async db=>{
    const resource = await target(store,db,session,params);
    return {grants:await readGrants(db,resource,session.issuer)};
  });
}

async function resolveScope(db,resource,workspaceId,session,input) {
  const {action,useBefore} = input;
  let grants;
  if (action==='grant') {
    grants = input.grants.map(g=>{
      if (g.groupId) g.groupId=uuid(g.groupId);
      else {
        if (g.subject===session.subject) throw invalid('The workspace owner already has access.');
        checkName(g.subject);
      }
      deadline(g.expiresAt,session.checkedAt);
      return g.permission==='read'?{...g,permission:'read:view',effect:'allow'}:g;
    });
    unique(grants.map(g=>JSON.stringify([g.subject,g.groupId,g.permission,g.effect])));
  } else if (action==='revoke') {
    const ids = input.grantIds.map(uuid);
    unique(ids);
    grants = await readGrants(db,resource,session.issuer,ids);
    if (grants.length!==ids.length) throw conflict('A selected grant is no longer available.');
  } else {
    if (resource.tableId) throw forbidden();
    return groupChange(db,workspaceId,session.issuer,input);
  }
  const names = await groupNames(db,workspaceId,grants.map(g=>g.groupId).filter(Boolean));
  for (const g of grants) if (g.groupId) g.groupName = names.get(g.groupId);
  // One immutable registration, never a wildcard over future installations.
  for (const g of grants) if (g.permission.startsWith('run:action:')) {
    if (!resource.tableId) throw invalid('Grant execution on one view registration.');
    const {rows:[reg]}=await db.query('SELECT name FROM pims_registrations WHERE table_id=$1 AND id=$2',
      [resource.tableId,uuid(g.permission.slice(11))]);
    if (!reg) throw invalid('Choose a registration on this view.');
    g.registrationName=reg.name;
  }
  for (const g of grants) if (g.permission.startsWith('deliver:method:')) {
    if (!resource.tableId || (g.groupId && g.effect==='allow'))
      throw invalid('Authorize one provider identity for a delivery method on this view.');
    const {rows:[method]}=await db.query('SELECT name FROM pims_delivery_methods WHERE table_id=$1 AND id=$2',
      [resource.tableId,uuid(g.permission.slice('deliver:method:'.length))]);
    if (!method) throw invalid('Choose a delivery method on this view.');
    g.registrationName=method.name;
  }
  return {action,grants,useBefore};
}

export function requestSharing(store,config,session,params,input) {
  requireApproval(config);
  return store.transaction(async db=>{
    const resource = await target(store,db,session,params,true);
    const until = deadline(input.useBefore,session.checkedAt) ?? session.expiresAt;
    if (until>session.expiresAt) throw invalid('Approval cannot outlive this session.');
    const scope = await resolveScope(db,resource,store.config.workspaceId,session,input);
    const id = randomUUID();
    const link = approvalLink(config,id,resource,scope,session,until,store.config.workspaceId);
    await db.query(
      `INSERT INTO pims_sharing_requests(table_id,workspace_id,id,session_digest,scope,request_digest,use_before)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,[...address(resource),id,session.digest,scope,link.digest,until]);
    return {id,approvalUrl:link.url};
  });
}

function state(row,now) {
  if (['pending','approved'].includes(row.status) &&
      (now>=row.use_before || row.scope.grants.some(g=>g.expiresAt && now>=new Date(g.expiresAt)))) {
    return 'expired';
  }
  return row.status;
}

async function load(db,resource,id,session,lock=false) {
  const {rows} = await db.query(
    `SELECT * FROM pims_sharing_requests WHERE ${matches} AND id=$3 AND session_digest=$4`+
      (lock?' FOR UPDATE':''),[...address(resource),id,session.digest]);
  if (!rows.length) throw hidden();
  return rows[0];
}

export function sharingStatus(store,session,params) {
  return store.transaction(async db=>{
    const resource = await target(store,db,session,params);
    const row = await load(db,resource,params.requestId,session);
    return {id:params.requestId,status:state(row,session.checkedAt)};
  });
}

// The signed receipt records a decision. Only the initiating session can apply it.
export async function receiveDecision(store,config,receipt) {
  const decision = await verifyDecision(config,receipt);
  const {workspaceId} = store.config;
  return store.transaction(async db=>{
    const {rows:[row]} = await db.query(
      `SELECT r.*,s.issuer,s.subject,s.scopes,s.table_id AS "tableId",s.view_id AS "viewId",
              statement_timestamp() AS checked
       FROM pims_sharing_requests r JOIN pims_sessions s ON s.digest=r.session_digest
       WHERE r.id=$1 AND r.request_digest=$2 AND s.workspace_id=$3
       AND (s.issuer,s.audience) IN (SELECT * FROM unnest($4::text[], $5::text[])) AND s.expires_at>statement_timestamp() FOR UPDATE OF r`,
      [decision.id,decision.digest,workspaceId,...trustedPairs(store.config)]);
    if (!row || !hasScope(row,'manage:grants') ||
        row.issuer!==decision.issuer || row.subject!==decision.subject) throw forbidden();
    if (state(row,row.checked)!=='pending') throw conflict('Request is no longer pending.');
    await target(store,db,row,{tableId:row.table_id});
    const status = decision.decision==='approve'?'approved':'cancelled';
    await db.query('UPDATE pims_sharing_requests SET status=$2 WHERE id=$1',[decision.id,status]);
    return status;
  });
}

// A live allow and a live deny are separate rules. Re-granting cannot remove
// a deny, change an end time or re-use the ID of an expired record.
async function changeRule(db,resource,session,action,g) {
  if (g.subject===session.subject) throw forbidden();
  const args = [...address(resource),session.issuer,g.subject,g.groupId,g.permission,g.effect,g.expiresAt];
  const key = `${matches} AND issuer=$3 AND subject IS NOT DISTINCT FROM $4
    AND group_id IS NOT DISTINCT FROM $5 AND permission=$6 AND effect=$7`;
  if (action==='revoke') {
    const result = await db.query(
      `DELETE FROM pims_grants WHERE ${key} AND expires_at IS NOT DISTINCT FROM $8::timestamptz AND id=$9 AND ${live}`,
      [...args,g.id]);
    if (!result.rowCount) throw conflict('The original grant has changed.');
    return true;
  }
  const {rows:[existing]} = await db.query(
    `SELECT id, ${live} AS active, expires_at IS NOT DISTINCT FROM $8::timestamptz AS identical
     FROM pims_grants WHERE ${key}`,args);
  if (existing?.active) {
    if (existing.identical) return false;
    throw conflict('Revoke the existing rule before changing its duration.');
  }
  if (existing) await db.query('DELETE FROM pims_grants WHERE id=$1',[existing.id]);
  await db.query(
    `INSERT INTO pims_grants(table_id,workspace_id,issuer,subject,group_id,permission,effect,expires_at,id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[...args,randomUUID()]);
  return true;
}

async function applyRules(db,resource,session,{action,grants}) {
  const people = [], groupIds = [];
  for (const g of grants) {
    if (!await changeRule(db,resource,session,action,g)) continue;
    if (g.groupId) groupIds.push(g.groupId);
    else people.push(g.subject);
  }
  if (!people.length && !groupIds.length) return false;
  // Outstanding requests cannot restore freshly revoked access.
  await db.query(
    `UPDATE pims_sharing_requests SET status='stale' WHERE ${matches}
     AND status IN ('pending','approved') AND EXISTS
       (SELECT 1 FROM jsonb_array_elements(scope->'grants') g
        WHERE g->>'subject'=ANY($3::text[]) OR g->>'groupId'=ANY($4::text[]))`,
    [...address(resource),people,groupIds]);
  return true;
}

export function applySharing(store,config,session,params) {
  requireApproval(config);
  return store.transaction(async db=>{
    const resource = await target(store,db,session,params,true);
    const row = await load(db,resource,params.requestId,session,true);
    const status = state(row,session.checkedAt);
    if (status==='pending') throw forbidden();
    if (status!=='approved') throw conflict('Request is no longer usable.');
    await db.query("UPDATE pims_sharing_requests SET status='applied' WHERE id=$1",[row.id]);
    const {action,grants} = row.scope;
    // Drop pending work on either side of the change, including expired rights
    // about to be replaced. A later regrant must not revive suppressed jobs.
    await pruneDeliveries(db,store.config.workspaceId,resource.tableId);
    if (['grant','revoke'].includes(action)) {
      if (await applyRules(db,resource,session,row.scope)) {
        if (resource.tableId) await record(db,resource.tableId,{kind:'permissions'});
        else await notifyWorkspace(db,resource.id);
      }
    } else if (!resource.tableId && ['createGroup','addMembers','removeMembers'].includes(action)) {
      await applyGroup(db,resource.id,session.issuer,row.scope);
      if (grants.some(g=>!g.tableId)) await notifyWorkspace(db,resource.id);
      else for (const id of new Set(grants.map(g=>g.tableId))) await record(db,id,{kind:'permissions'});
    } else throw forbidden();
    await pruneDeliveries(db,store.config.workspaceId,resource.tableId);
    return {id:row.id,status:'applied'};
  });
}

// Workspace changes already hold the exclusive lock used by all view writers.
// Keep the cursor notification free of private subjects and group information.
async function notifyWorkspace(db,id) {
  await db.query(`INSERT INTO pims_changes(table_id,event)
    SELECT id,'{"kind":"permissions"}'::jsonb FROM pims_tables WHERE workspace_id=$1`,[id]);
}
