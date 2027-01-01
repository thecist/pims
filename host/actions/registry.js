import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {uuid} from '../ids.js';
import {invalid,forbidden,hidden,conflict,ApiError,unauthenticated} from '../errors.js';
import {actionTarget,proposeAction} from '../cells.js';
import {object,keys,identifier,text,requireShape,digest,validatePackage,inputSchema,checkInputs,runFunction,runRegistered} from './runtime.js';

const actionError=()=>invalid('This action could not be applied. Check the input or contact the owner.');
async function packages(db,workspace){
  return (await db.query('SELECT id,digest,package FROM pims_action_packages WHERE workspace_id=$1 ORDER BY id',[workspace])).rows;
}
async function registrations(db,tableId){
  return (await db.query('SELECT id,name,package_id AS "packageId",config FROM pims_registrations WHERE table_id=$1 ORDER BY id',[tableId])).rows;
}
async function savePackage(db,w,id,pkg,hash){
  await db.query('INSERT INTO pims_action_packages(workspace_id,id,package,digest) VALUES ($1,$2,$3,$4)',[w,id,pkg,hash]);
}
async function saveReg(db,id,tid,pid,name,config){
  await db.query('INSERT INTO pims_registrations(id,table_id,package_id,name,config) VALUES ($1,$2,$3,$4,$5)',
    [id,tid,pid,name,config]);
}
export function manage(store,session,body){
  return store.transaction(async db=>{
    const owner=await store.workspace(db,session,!!body);
    if(!owner)throw forbidden();
    if(!body)return {packages:await packages(db,owner.id)};
    await runFunction(body);
    const id=randomUUID(),hash=digest(body);
    await savePackage(db,owner.id,id,body,hash);
    return {id,digest:hash};
  });
}
function publicSchema(pkg,config){
  const props=Object.fromEntries(Object.entries(pkg.inputs).filter(([k])=>config.bindings[k].source==='caller'));
  if(config.records)props.record={type:'string',enum:config.records.map(r=>r.label)};
  return inputSchema(props);
}
async function verifyConfig(db,tableId,pkg,name,config){
  const names=['fieldId','bindings',config.records?'records':'rowId'];
  if(Object.hasOwn(config,'approval')){
    names.push('approval');
    const kinds=config.approval?.automatic;
    requireShape(keys(config.approval,['automatic']) && Array.isArray(kinds) && kinds.length<=3 &&
      new Set(kinds).size===kinds.length && kinds.every(k=>['Apply','Partial','Return'].includes(k)));
  }
  requireShape(text(name) && keys(config,names) &&
    keys(config.bindings,Object.keys(pkg.inputs)));
  const targets=config.records??[{rowId:config.rowId}];
  if(config.records){
    requireShape(!Object.hasOwn(pkg.inputs,'record') && Array.isArray(targets) && targets.length>0 &&
      targets.length<=100 && targets.every(r=>keys(r,['rowId','label'])&&text(r.label)) &&
      new Set(targets.map(r=>r.label)).size===targets.length);
  }
  const ids=targets.map(r=>uuid(r.rowId));
  const fields=new Set([uuid(config.fieldId)]);
  for(const [k,b] of Object.entries(config.bindings)){
    if(b?.source==='fixed'){
      requireShape(keys(b,['source','value']));
      checkInputs({[k]:pkg.inputs[k]},{[k]:b.value});
    }else if(b?.source==='record'){
      requireShape(keys(b,['source','fieldId','path']) && Array.isArray(b.path) &&
        b.path.length<=5 && b.path.every(identifier));
      fields.add(uuid(b.fieldId));
    }else requireShape(b?.source==='caller' && keys(b,['source']));
  }
  requireShape((await db.query('SELECT id FROM pims_fields WHERE table_id=$1 AND id=ANY($2::uuid[])',
    [tableId,[...fields]])).rowCount===fields.size);
  requireShape((await db.query('SELECT id FROM pims_rows WHERE table_id=$1 AND id=ANY($2::uuid[])',
    [tableId,ids])).rowCount===ids.length);
  requireShape(Buffer.byteLength(JSON.stringify(config))<=32768);
}
export function register(store,session,tableId,body){
  return store.transaction(async db=>{
    await store.table(db,session,tableId,true,!!body);
    if(!body)return {registrations:await registrations(db,tableId)};
    const {name,packageId,...config}=body;
    const {rows:[item]}=await db.query('SELECT package FROM pims_action_packages WHERE workspace_id=$1 AND id=$2',
      [store.config.workspaceId,uuid(packageId)]);
    if(!item)throw hidden();
    await verifyConfig(db,tableId,item.package,name,config);
    const id=randomUUID();
    await saveReg(db,id,tableId,packageId,name,config);
    return {id,name,inputSchema:publicSchema(item.package,config)};
  });
}

// The exact registration, issuer, resource and current group memberships matter.
// Run grants are independent of table visibility. Matching denies still win.
async function permitted(db,store,session,id=null){
  const {rows}=await db.query(
    `SELECT a.id,a.name,a.config,a.table_id,p.package,p.digest
       FROM pims_registrations a JOIN pims_tables t ON a.table_id=t.id
       JOIN pims_workspaces w ON w.id=t.workspace_id
       JOIN pims_action_packages p ON p.id=a.package_id AND p.workspace_id=w.id
       CROSS JOIN LATERAL (
         SELECT bool_or(g.effect='allow' AND g.permission='run:action:'||a.id::text) AS allowed,
                bool_or(g.effect='deny') AS denied
         FROM pims_grants g
         WHERE (g.table_id=t.id OR g.workspace_id=w.id) AND g.issuer=$2
           AND g.permission IN ('read:view','write:view','run:action:'||a.id::text)
           AND (g.expires_at IS NULL OR g.expires_at>statement_timestamp())
           AND (g.subject=$3 OR g.group_id IN (
             SELECT m.group_id FROM pims_group_members m JOIN pims_groups b ON b.id=m.group_id
              WHERE b.workspace_id=w.id AND m.issuer=$2 AND m.subject=$3))
       ) rights
      WHERE w.id=$1 AND ($4::uuid IS NULL OR t.id=$4)
        AND ($5::uuid IS NULL OR EXISTS (SELECT FROM pims_views v WHERE v.id=$5 AND v.table_id=t.id))
        AND ($6::uuid IS NULL OR a.id=$6) AND
         ((w.owner_issuer=$2 AND w.owner_subject=$3) OR (rights.allowed AND NOT rights.denied))
      ORDER BY a.name,a.id`,[...store.principal(session),session.tableId,session.viewId,id]);
  return rows;
}
export function discover(store,session){
  return store.transaction(async db=>({registrations:(await permitted(db,store,session))
    .map(r=>({id:r.id,name:r.name,inputSchema:publicSchema(r.package,r.config)}))}));
}

function resolveInputs(cfg,values,caller){
  return Object.fromEntries(Object.entries(cfg.bindings).map(([k,b])=>{
    if(b.source==='fixed')return [k,b.value];
    if(b.source==='caller')return [k,caller[k]];
    let value=values[uuid(b.fieldId)];
    for(const key of b.path){
      requireShape(object(value) && Object.hasOwn(value,key));
      value=value[key];
    }
    requireShape(value!==undefined);
    return [k,value];
  }));
}

export function invoke(store,types,session,id,request){
  return store.transaction(async db=>{
    const [found]=await permitted(db,store,session,id);
    if(!found)throw hidden();
    const tableId=found.table_id;
    await db.query('SELECT id FROM pims_workspaces WHERE id=$1 FOR SHARE',[store.config.workspaceId]);
    await db.query('SELECT id FROM pims_tables WHERE id=$1 FOR UPDATE',[tableId]);
    // A queued invocation may outlive its session while waiting for a lock.
    if(!await store.session(session.digest,db))throw unauthenticated();
    const [registration]=await permitted(db,store,session,id);
    if(!registration || registration.table_id!==tableId)throw hidden();
    const {name,config,package:pkg}=registration;
    const inputs=request.inputs,invocationId=uuid(request.invocationId);
    checkInputs(publicSchema(pkg,config).properties,inputs);
    const receipt={invocationId,accepted:true};
    const {rows:[previous]}=await db.query(
      `SELECT execution FROM pims_proposals WHERE table_id=$1 AND execution->>'id'=$2
       AND execution->>'invocationId'=$3 AND author->>'issuer'=$4 AND author->>'subject'=$5`,
      [tableId,id,invocationId,session.issuer,session.subject]);
    if(previous){
      if(previous.execution.fingerprint!==digest(inputs))throw conflict('Use a new invocation ID for different inputs.');
      return receipt;
    }
    const rowId=uuid(config.records?config.records.find(r=>r.label===inputs.record)?.rowId:config.rowId);
    const fieldId=uuid(config.fieldId);
    const ids={tableId,rowId,fieldId};
    if(registration.digest!==digest(pkg))throw actionError();
    // Only the owner's immutable configuration can add this authority.
    const execution={id,name,invocationId,fingerprint:digest(inputs),
      ...(config.approval ? {approval:config.approval} : {})};
    try{
      const target=await actionTarget(db,types,ids);
      const args=resolveInputs(config,target.values,inputs);
      const plan=await runRegistered(pkg,args,{name,bindings:config.bindings,approval:target.approval,
        override:config.approval},target.evaluate);
      if(plan.reviewOnly)execution.reviewOnly=true;
      await proposeAction(db,store,types,session,ids,randomUUID(),plan.input,execution,plan.expected);
    }catch(e){
      // Never expose private values through type rejections or guest exceptions.
      if(e instanceof ApiError)throw actionError();
      throw e;
    }
    return receipt;
  });
}

export async function exportActions(db,workspaceId,tables){
  const items=await packages(db,workspaceId);
  if(!items.length)return {};
  const entries=[];
  for(const t of tables)for(const reg of await registrations(db,t.id))entries.push({tableId:t.id,...reg});
  return {actions:{packages:items,registrations:entries}};
}

export async function restoreActions(db,workspaceId,manifest){
  const defs=new Map(),regs=new Map();
  if(manifest.actions){
    for(const item of manifest.actions.packages){
      validatePackage(item.package);
      requireShape(item.digest===digest(item.package));
      const id=uuid(item.id);
      defs.set(id,item.package);
      await savePackage(db,workspaceId,id,item.package,item.digest);
    }
    for(const reg of manifest.actions.registrations){
      const id=uuid(reg.id),tid=uuid(reg.tableId),pid=uuid(reg.packageId);
      requireShape(defs.has(pid) && manifest.tables.some(t=>t.id===tid));
      await verifyConfig(db,tid,defs.get(pid),reg.name,reg.config);
      regs.set(id,{...reg,tableId:tid,packageId:pid});
      await saveReg(db,id,tid,pid,reg.name,reg.config);
    }
  }
  for(const t of manifest.tables)for(const row of t.rows)for(const cell of row.histories)for(const p of cell.proposals){
    if(!p.execution)continue;
    const reg=regs.get(p.execution.id);
    requireShape(reg && reg.tableId===t.id && reg.name===p.execution.name && p.revision===1 &&
      equal(reg.config.approval,p.execution.approval) &&
      (!p.execution.reviewOnly || (defs.get(reg.packageId).capabilities.includes('preview:cell') &&
        p.decision?.request?.action!=='automatic')) &&
      uuid(reg.config.fieldId)===cell.fieldId && (reg.config.records??[reg.config]).some(r=>uuid(r.rowId)===row.id) &&
      p.submission.request.inputs?.length===1 && p.submission.request.inputs[0]?.kind===defs.get(reg.packageId).operation);
  }
}
