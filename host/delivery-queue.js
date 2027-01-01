import {randomUUID} from 'node:crypto';
import {tableRights,canRead} from './access.js';
import {trustedIssuers} from './config.js';
import {conflict,hidden,unauthenticated} from './errors.js';
import {uuid} from './ids.js';

// A saved subscription follows the subscriber's live table rights, independently
// of the session used to create it. All writers lock the workspace then table.
const subscriptions=`pims_subscriptions s
  JOIN pims_delivery_methods d ON d.id=s.method_id
  JOIN pims_tables t ON t.id=d.table_id JOIN pims_workspaces w ON w.id=t.workspace_id
  ${tableRights('s.issuer','s.subject')}`;
const eligible=`((w.owner_issuer=s.issuer AND w.owner_subject=s.subject) OR ${canRead})`;

export async function enqueue(db,tableId,fieldId,cursor){
  await db.query(`INSERT INTO pims_deliveries(subscription_id,cursor)
    SELECT s.id,$3 FROM ${subscriptions}
    WHERE t.id=$1 AND (s.field_id IS NULL OR s.field_id=$2) AND ${eligible}`,
    [tableId,fieldId,cursor]);
}

export async function pruneDeliveries(db,workspaceId,tableId){
  await db.query(`DELETE FROM pims_deliveries j USING ${subscriptions}
    WHERE j.subscription_id=s.id AND w.id=$1 AND ($2::uuid IS NULL OR t.id=$2)
      AND ${eligible} IS NOT TRUE`,[workspaceId,tableId]);
}

// A signed allow names a single provider subject. A matching group, workspace
// or direct denial still wins. Discovery and actual use share this predicate.
export const workerGrants=`SELECT g.id FROM pims_grants g
  WHERE g.table_id=d.table_id AND g.permission='deliver:method:'||d.id::text
    AND g.effect='allow' AND g.subject IS NOT NULL
    AND (g.expires_at IS NULL OR g.expires_at>statement_timestamp())
    AND NOT EXISTS (SELECT FROM pims_grants b
      WHERE (b.table_id=d.table_id OR b.workspace_id=t.workspace_id) AND b.issuer=g.issuer
        AND b.effect='deny' AND b.permission IN ('read:view',g.permission)
        AND (b.expires_at IS NULL OR b.expires_at>statement_timestamp())
        AND (b.subject=g.subject OR b.group_id IN
          (SELECT group_id FROM pims_group_members WHERE issuer=g.issuer AND subject=g.subject)))`;
export const issuers=store=>trustedIssuers(store.config).map(i=>i.issuer);

async function authority(db,store,session,methodId){
  const {workspaceId}=store.config;
  await db.query('SELECT id FROM pims_workspaces WHERE id=$1 FOR SHARE',[workspaceId]);
  const {rows:[table]}=await db.query(`SELECT t.id FROM pims_delivery_methods d
    JOIN pims_tables t ON t.id=d.table_id WHERE d.id=$1 AND t.workspace_id=$2
      AND ($3::uuid IS NULL OR t.id=$3) AND ($4::uuid IS NULL OR EXISTS
        (SELECT FROM pims_views WHERE id=$4 AND table_id=t.id)) FOR SHARE OF t`,
    [methodId,workspaceId,session.tableId,session.viewId]);
  if(!table)throw hidden();
  // Recheck after the locks. A revoke or sign-out may have completed while waiting.
  if(!await store.session(session.digest,db))throw unauthenticated();
  const {rows:[grant]}=await db.query(`SELECT allowed.id FROM pims_delivery_methods d
    JOIN pims_tables t ON t.id=d.table_id CROSS JOIN LATERAL
    (${workerGrants} AND g.issuer=$2 AND g.subject=$3) allowed WHERE d.id=$1`,
    [methodId,session.issuer,session.subject]);
  if(!grant)throw hidden();
  return {tableId:table.id,grantId:grant.id};
}

async function claim(db,methodId,grantId,trusted){
  const {rows:[job]}=await db.query(`WITH candidate AS (
      SELECT j.id FROM ${subscriptions} JOIN pims_deliveries j ON j.subscription_id=s.id
       WHERE d.id=$1 AND s.issuer=ANY($2::text[]) AND ${eligible}
         AND j.ready_at<=statement_timestamp()
         AND (j.lease_expires IS NULL OR j.lease_expires<=statement_timestamp())
       ORDER BY j.cursor,j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED
    )
    UPDATE pims_deliveries j SET lease_id=$3,lease_grant=$4,opened=false,
      lease_expires=statement_timestamp()+interval '30 seconds',attempts=attempts+1
      FROM candidate c WHERE j.id=c.id RETURNING j.id AS "deliveryId", j.lease_id AS "leaseId"`,
    [methodId,trusted,randomUUID(),grantId]);
  return {job:job??null};
}

const lease=`j.subscription_id=s.id AND s.method_id=$1 AND j.id=$2 AND j.lease_id=$3
  AND j.lease_grant=$4 AND j.lease_expires>statement_timestamp()`;

async function open(db,params,trusted){
  // One use per lease. Joining the public record to the home table also keeps
  // any unrelated feed records or private proposal events out of the payload.
  const {rows:[row]}=await db.query(`UPDATE pims_deliveries j SET opened=true
    FROM ${subscriptions},pims_changes c
    WHERE ${lease} AND NOT j.opened AND s.issuer=ANY($5::text[]) AND ${eligible}
      AND c.cursor=j.cursor AND c.table_id=t.id AND c.author IS NULL AND c.event->>'kind'='cell'
    RETURNING t.id,s.destination,c.event`,[...params,trusted]);
  if(!row)return {delivery:null};
  const [methodId,deliveryId]=params;
  const {rowId,fieldId,version}=row.event;
  return {delivery:{methodId,deliveryId,destination:row.destination,
    event:{type:'cell.changed',tableId:row.id,rowId,fieldId,version}}};
}

async function settle(db,params,result){
  const update=result==='ack'?'DELETE FROM pims_deliveries j USING':
    `UPDATE pims_deliveries j SET lease_id=NULL,lease_grant=NULL,lease_expires=NULL,opened=false,
       ready_at=statement_timestamp()+interval '1 second'*least(300,1<<least(attempts,9)) FROM`;
  const {rowCount}=await db.query(`${update} pims_subscriptions s WHERE ${lease} AND j.opened`,params);
  if(!rowCount)throw conflict('Delivery lease unavailable.');
  return {accepted:true};
}

export function dispatch(store,{principal,params:{methodId,deliveryId},body}){
  return store.transaction(async db=>{
    const {tableId,grantId}=await authority(db,store,principal,methodId);
    if(!deliveryId || !body.result)await pruneDeliveries(db,store.config.workspaceId,tableId);
    if(!deliveryId)return claim(db,methodId,grantId,issuers(store));
    const params=[methodId,deliveryId,uuid(body.leaseId),grantId];
    return body.result?settle(db,params,body.result):open(db,params,issuers(store));
  });
}
