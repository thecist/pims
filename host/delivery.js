import {randomUUID} from 'node:crypto';
import {array,attrs,id,name,obj} from './contract.js';
import {hasScope} from './auth.js';
import {forbidden,hidden,invalid} from './errors.js';
import {uuid} from './ids.js';
import {checkName} from './groups.js';
import {dispatch,issuers,workerGrants} from './delivery-queue.js';

// First supported schema subset. Fixed, named choices keep URLs, device
// addresses and secrets in the operator's external configuration.
const choice={type:'string',pattern:'^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$'};
const key={type:'string',pattern:'^[a-zA-Z][a-zA-Z0-9_]{0,31}$'};
const schema=obj({
  type:{type:'string',enum:['object']},
  additionalProperties:{type:'boolean',enum:[false]},
  required:{...array(key),minItems:1,maxItems:6,uniqueItems:true},
  properties:{type:'object',minProperties:1,maxProperties:6,propertyNames:key,
    additionalProperties:obj({type:{type:'string',enum:['string']},
      enum:{...array(choice),minItems:1,maxItems:32,uniqueItems:true}})}
});
const info={name,description:{...name,maxLength:512},schema,standard:name};
const required=['name','description','schema'];
const methodInput=obj(info,required);
const methodOutput=obj({id,...info,active:{type:'boolean'}},['id',...required,'active']);
const input={methodId:id,fieldId:id,destination:attrs};
const subscriptionInput=obj(input,['methodId','destination']);
const subscriptionOutput=obj({id,...input},['id','methodId','destination']);
const event=obj({type:{type:'string',enum:['cell.changed']},tableId:id,rowId:id,fieldId:id,
  version:{type:'integer',minimum:1}});
const ticket=obj({deliveryId:id,leaseId:id});
const delivery=obj({methodId:id,deliveryId:id,destination:attrs,event});
const nullable=value=>({anyOf:[value,{type:'null'}]});

function register(store,{principal,params:{tableId},body}){
  return store.transaction(async db=>{
    await store.table(db,principal,tableId,true);
    const {name,description,standard,schema}=body;
    checkName(name);checkName(description);
    if(standard!==undefined)checkName(standard);
    const keys=Object.keys(schema.properties);
    if(keys.length!==schema.required.length || keys.some(k=>!schema.required.includes(k) ||
      Object.hasOwn(Object.prototype,k) || k==='prototype' ||
      schema.properties[k].enum.some(x=>x!==x.trim())))throw invalid('Use one named choice for every required field.');
    const id=randomUUID();
    await db.query('INSERT INTO pims_delivery_methods(id,table_id,name,config) VALUES($1,$2,$3,$4)',
      [id,tableId,name,{description,standard,schema}]);
    return {id,...body,active:false};
  });
}

async function methods(db,store,tableId,owner,methodId=null){
  const {rows}=await db.query(`SELECT d.id,d.name,d.config,
      EXISTS(${workerGrants} AND g.issuer=ANY($2::text[])) AS active
    FROM pims_delivery_methods d JOIN pims_tables t ON t.id=d.table_id
    WHERE d.table_id=$1 AND ($3::uuid IS NULL OR d.id=$3) ORDER BY d.name,d.id`,
    [tableId,issuers(store),methodId]);
  return rows.filter(row=>owner || row.active).map(({config,...meta})=>({...meta,...config}));
}

function discover(store,{principal,params:{tableId}}){
  return store.transaction(async db=>{
    const table=await store.table(db,principal,tableId);
    return {methods:await methods(db,store,tableId,table.access==='owner')};
  });
}

function subscriptions(store,{principal,params:{tableId,subscriptionId},body}){
  if(!hasScope(principal,'read:view'))throw forbidden();
  return store.transaction(async db=>{
    await store.table(db,principal,tableId,false,!!body);
    const identity=[tableId,principal.issuer,principal.subject];
    const own='d.table_id=$1 AND s.method_id=d.id AND s.issuer=$2 AND s.subject=$3';
    if(subscriptionId){
      const {rowCount}=await db.query(`DELETE FROM pims_subscriptions s USING pims_delivery_methods d
        WHERE ${own} AND s.id=$4`,[...identity,subscriptionId]);
      if(!rowCount)throw hidden();
      return {cancelled:true};
    }
    if(!body){
      const {rows}=await db.query(`SELECT s.id,s.method_id AS "methodId",s.field_id AS "fieldId",s.destination
        FROM pims_subscriptions s,pims_delivery_methods d WHERE ${own} ORDER BY s.id`,identity);
      return {subscriptions:rows.map(({fieldId,...s})=>fieldId?{...s,fieldId}:s)};
    }
    const methodId=uuid(body.methodId),fieldId=body.fieldId && uuid(body.fieldId);
    const [method]=await methods(db,store,tableId,false,methodId);
    if(!method)throw hidden();
    const {destination}=body,{required,properties}=method.schema;
    if(Object.keys(destination).length!==required.length ||
      !required.every(k=>Object.hasOwn(destination,k) && properties[k].enum.includes(destination[k])))
      throw invalid('Choose a listed value for each delivery setting.');
    if(fieldId && !(await db.query('SELECT id FROM pims_fields WHERE table_id=$1 AND id=$2',
      [tableId,fieldId])).rowCount)throw invalid('Choose a field on this table.');
    const id=randomUUID();
    await db.query(`INSERT INTO pims_subscriptions(id,method_id,issuer,subject,field_id,destination)
      VALUES($1,$2,$3,$4,$5,$6)`,[id,methodId,principal.issuer,principal.subject,fieldId,destination]);
    return {id,methodId,...(fieldId?{fieldId}:{}),destination};
  });
}

export function deliveryRoutes(route,store){
  const root='/v1/tables/:tableId',methods=root+'/delivery-methods',subs=root+'/subscriptions';
  const querystring=obj({}),table={params:obj({tableId:id}),querystring};
  route('POST',methods,'Register a delivery method as owner','configure:delivery',
    {...table,body:methodInput},201,methodOutput,r=>register(store,r));
  route('GET',methods,'List authorized methods. Owners can also see inactive configurations','read:view',
    table,200,obj({methods:array(methodOutput)}),r=>discover(store,r));
  route('POST',subs,'Subscribe to future committed cell changes with read access','subscribe:view',
    {...table,body:subscriptionInput},201,subscriptionOutput,r=>subscriptions(store,r));
  route('GET',subs,'List your own saved subscriptions with read access','subscribe:view',
    table,200,obj({subscriptions:array(subscriptionOutput)}),r=>subscriptions(store,r));
  route('POST',subs+'/:subscriptionId/cancel','Cancel your subscription and discard undelivered jobs','subscribe:view',
    {params:obj({tableId:id,subscriptionId:id}),body:obj({}),querystring},200,obj({cancelled:{type:'boolean'}}),
    r=>subscriptions(store,r));
  const base='/v1/delivery-methods/:methodId',job=base+'/deliveries/:deliveryId';
  const worker=(path,summary,params,body,response)=>route('POST',path,summary,'deliver:job',
    {params:obj(params),body:obj(body),querystring},200,obj(response),r=>dispatch(store,r));
  worker(base+'/claim','Lease one opaque job for 30 seconds',{methodId:id},{},{job:nullable(ticket)});
  worker(job+'/open','Recheck access and release a committed reference once per lease',
    {methodId:id,deliveryId:id},{leaseId:id},{delivery:nullable(delivery)});
  worker(job+'/settle','Acknowledge or schedule another attempt for your opened job',
    {methodId:id,deliveryId:id},{leaseId:id,result:{type:'string',enum:['ack','retry']}},{accepted:{type:'boolean'}});
}
