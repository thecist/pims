import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,writeFile,unlink,rmdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {isolatedStore,session,request,readings,addReadingField,setReading,approvedSharing,
  confirmSharing,linkData,grantRead,revokeRead,testIdentity} from './support.js';
import {deliverOne,hostClient,webhook,exchangeWorker} from '../worker/webhook.js';

const method={name:'Office notices',description:'POST committed cell references to a configured destination.',
  standard:'standard-webhooks',schema:{type:'object',additionalProperties:false,required:['endpoint'],
    properties:{endpoint:{type:'string',enum:['Office','Lab']}}}};
const scope='read:view write:view manage:grants configure:delivery subscribe:view';
const grant=(subject,permission,effect='allow')=>({action:'grant',grants:[{subject,permission,effect,expiresAt:null}]});
import {expireAfterAuthentication} from './support.js';

test('AUTH-03 DELIVERY-03 a claim finishes after session expiry, the next request is denied',async t=>{
  const {allow,subscribe,change,claim,store,count,base,worker,post}=await setup(t);
  await allow();
  await subscribe();
  await change();
  expireAfterAuthentication(t,store);
  assert.ok((await claim()).deliveryId);
  await post(base+'/claim',worker,{},401);
  assert.equal(await count(),1);
});

async function setup(t,configure){
  const start=await isolatedStore(t,configure),workspace=randomUUID(),{types}=readings();
  const {app,store}=await start(workspace,'owner',types);
  const owner=await session(app,'owner',scope);
  const get=(url,who=owner,status=200)=>request(app,'GET',url,who,undefined,status);
  const post=(url,who,body={},status=200)=>request(app,'POST',url,who,body,status);
  const table=await post('/v1/tables',owner,{name:'Readings'},201);
  const root='/v1/tables/'+table.id,methods=root+'/delivery-methods',subs=root+'/subscriptions';
  const field=await addReadingField(app,owner,table.id,'Temperature');
  const row=await post(root+'/rows',owner,{values:{[field.id]:[1]}},201);
  const cell=root+'/rows/'+row.id+'/cells/'+field.id;
  const change=(v=1)=>setReading(app,owner,cell,v,871153);
  const reader=await session(app,'reader',scope),worker=await session(app,'relay','deliver:job');
  const read=await grantRead(app,root,owner,'reader');
  const {id}=await post(methods,owner,method,201);
  const base='/v1/delivery-methods/'+id,permission='deliver:method:'+id;
  const allow=(subject='relay')=>approvedSharing(app,root,owner,grant(subject,permission));
  const input={methodId:id,fieldId:field.id,destination:{endpoint:'Office'}};
  const subscribe=()=>post(subs,reader,input,201);
  const claim=async(who=worker)=>(await post(base+'/claim',who)).job;
  const use=({deliveryId,leaseId},result,who=worker,status=200)=>
    post(base+'/deliveries/'+deliveryId+(result?'/settle':'/open'),who,{leaseId,...(result?{result}:{})},status);
  const count=async()=>(await store.pool.query('SELECT * FROM pims_deliveries')).rowCount;
  const event={type:'cell.changed',tableId:table.id,rowId:row.id,fieldId:field.id,version:2};
  return {app,store,start,workspace,types,owner,reader,worker,read,table,root,methods,subs,cell,change,
    id,base,permission,allow,input,subscribe,claim,use,count,event,get,post};
}

test('DELIVERY-01/02/03 AUTH-05 exact signed provider grant and discovery have no ambient read or configure rights',async t=>{
  const {app,get,post,owner,reader,worker,root,methods,subs,id,base,permission,input,subscribe,count}=await setup(t);
  await assert.rejects(session(app,'relay','read:view deliver:job'),/exchange succeeded/i);
  const stranger=await session(app,'outsider',scope);
  await get(methods,stranger,404);
  await post(methods,reader,method,403);
  await post(methods,owner,{...method,schema:{type:'object'}},400);
  await post(subs,stranger,input,404);
  await post(subs,reader,input,404);
  await post(base+'/claim',owner,{},403);
  const pending=await post(root+'/sharing-requests',owner,{...grant('relay',permission),useBefore:null},201);
  assert.match(JSON.stringify(linkData(pending)),/Office notices/);
  await post(base+'/claim',worker,{},404);
  assert.deepEqual(await get(methods,reader),{methods:[]});
  await confirmSharing(app,pending);
  await post(base+'/claim',worker,{},404);
  await post(root+'/sharing-requests/'+pending.id+'/apply',owner);
  assert.deepEqual(await get(methods,reader),{methods:[{id,...method,active:true}]});
  await get(root,worker,403);
  await get(root,await session(app,'relay','read:view'),404);
  await post(base+'/claim',await session(app,'outsider','deliver:job'),{},404);
  await post(base+'/claim',await session(app,'relay','deliver:job','urn:pims:table:'+randomUUID()),{},404);
  const other=await post(methods,owner,{...method,name:'Second endpoint'},201);
  await post('/v1/delivery-methods/'+other.id+'/claim',worker,{},404);
  await post('/v1/workspace/sharing-requests',owner,{...grant('relay',permission),useBefore:null},400);
  await post(root+'/sharing-requests',owner,{...grant('relay','deliver:method:'+randomUUID()),useBefore:null},400);
  for(const bad of [{destination:{endpoint:'https://example.org'}},{destination:{endpoint:'Lab',secret:'x'}},
    {destination:{}},{subscriber:'outsider'},{fieldId:randomUUID()}])await post(subs,reader,{...input,...bad},400);
  assert.deepEqual(await get(subs,reader),{subscriptions:[]});
  const saved=await subscribe();
  assert.deepEqual(saved,{id:saved.id,...input});
  await post(subs,reader,input,409);
  assert.deepEqual(await get(subs,owner),{subscriptions:[]});
  await post(subs+'/'+saved.id+'/cancel',owner,{},404);
  assert.deepEqual(await get(subs,reader),{subscriptions:[saved]});
  assert.equal(await count(),0);
  assert.ok(!JSON.stringify(await get('/v1/workspace/export')).includes(id));
});

test('EVENT-02/03 DELIVERY-01 durable subscription after logout and host restart, actual signed HTTP retry and polling',async t=>{
  const {app,store,start,workspace,types,reader,worker,id,allow,subscribe,root,change,event,count}=await setup(t);
  await allow();await subscribe();
  await request(app,'DELETE','/v1/session',reader,undefined,204);
  await change();
  assert.equal(await count(),1);
  const next=await start(workspace,'owner',types);
  await next.app.listen({host:'127.0.0.1',port:0});
  const api=hostClient('http://127.0.0.1:'+next.app.server.address().port,worker);
  const received=[];
  const dest=createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    received.push({event:JSON.parse(body),id:req.headers['webhook-id'],auth:req.headers.authorization});
    res.writeHead(received.length===1?503:204).end();
  });
  dest.listen(0,'127.0.0.1');await once(dest,'listening');
  t.after(()=>{dest.closeAllConnections();dest.close();});
  const send=webhook({methodId:id,endpoints:{Office:{url:'http://127.0.0.1:'+dest.address().port,
    secret:'whsec_'+randomBytes(32).toString('base64')}}});
  assert.equal(await deliverOne(api,id,send),'retry');
  assert.equal(await count(),1);
  assert.equal(await deliverOne(api,id,send),'idle');
  await store.pool.query('UPDATE pims_deliveries SET ready_at=now()');
  assert.equal(await deliverOne(api,id,send),'ack');
  assert.deepEqual(received,[0,1].map(()=>({event,id:received[0].id,auth:undefined})));
  assert.equal(await count(),0);
  assert.equal(await deliverOne(api,id,send),'idle');
  const again=await session(app,'reader','read:view');
  const feed=await request(app,'GET',root+'/changes?after=0',again);
  assert.equal(feed.changes.filter(x=>x.kind==='cell' && x.version===2).length,1);
});

test('EVENT-03 ACCESS-07 losing read access or cancelling between claim and release suppresses private data',async t=>{
  const {app,owner,reader,root,subs,read,store,allow,subscribe,change,claim,use,count,get,post,cell}=await setup(t);
  await allow();const saved=await subscribe();await change();
  const first=await claim();
  assert.deepEqual(Object.keys(first).sort(),['deliveryId','leaseId']);
  const state=await get(cell);
  await revokeRead(app,root,owner,read.id);
  assert.deepEqual(await use(first),{delivery:null});
  assert.equal(await count(),0);
  assert.deepEqual(await get(cell),state);
  await change(2);
  await grantRead(app,root,owner,'reader');
  assert.equal(await claim(),null);
  await change(3);
  const second=await claim();
  await approvedSharing(app,'/v1/workspace',owner,grant('reader','read:view','deny'));
  assert.deepEqual(await use(second),{delivery:null});
  await get(subs,reader,404);
  const deny=(await get('/v1/workspace/grants')).grants.find(g=>g.effect==='deny');
  await revokeRead(app,'/v1/workspace',owner,deny.id);
  await change(4);
  const third=await claim();
  await post(subs+'/'+saved.id+'/cancel',reader);
  assert.deepEqual(await use(third),{delivery:null});
  await change(5);
  assert.equal(await claim(),null);
  assert.equal((await store.pool.query('SELECT count(*)::int n FROM pims_subscriptions')).rows[0].n,0);
});

test('DELIVERY-03 one worker per lease, stale, revoked and wrong claims cannot open or acknowledge',async t=>{
  const {app,root,store,owner,worker,allow,subscribe,change,claim,use,event,count,base,get,post}=await setup(t);
  await allow();await allow('relay2');await subscribe();await change();
  const second=await session(app,'relay2','deliver:job');
  const jobs=await Promise.all([claim(),claim()]);
  assert.equal(jobs.filter(Boolean).length,1);
  const job=jobs.find(Boolean);
  assert.deepEqual(await use(job,null,second),{delivery:null});
  await use(job,'ack',worker,409);
  const rule=(await get(root+'/grants')).grants.find(g=>g.subject==='relay');
  await revokeRead(app,root,owner,rule.id);
  await post(base+'/claim',worker,{},404);
  await use(job,null,worker,404);
  await allow();
  assert.deepEqual(await use(job),{delivery:null});
  await store.pool.query("UPDATE pims_deliveries SET lease_expires=now()-interval '1 second'");
  const replacement=await claim(second);
  assert.equal(job.deliveryId,replacement.deliveryId);
  assert.notEqual(job.leaseId,replacement.leaseId);
  const {delivery}=await use(replacement,null,second);
  assert.deepEqual(delivery.event,event);
  assert.deepEqual(await use(replacement,null,second),{delivery:null});
  await use(job,'ack',worker,409);
  await use(replacement,'ack',worker,409);
  assert.equal(await count(),1);
  await use(replacement,'ack',second);
  assert.equal(await count(),0);
  await use(replacement,'retry',second,409);
});

test('AUTH-10 DELIVERY-03 exchange uses the existing provider pair, same subject from another issuer has no grant',async t=>{
  const other=await testIdentity(t);
  const {app,store,base,allow}=await setup(t,config=>{
    config.issuers=[config.identity,other.identity];config.ownerIssuer=config.identity.issuer;
    delete config.identity;
  });
  await allow();
  await app.listen({host:'127.0.0.1',port:0});
  const origin='http://127.0.0.1:'+app.server.address().port;
  await assert.rejects(exchangeWorker(origin,await other.sign('relay',other.identity.issuer,'wrong')));
  const token=await exchangeWorker(origin,await other.sign('relay'));
  await request(app,'POST',base+'/claim',token,{},404);
  await request(app,'GET','/v1/tables',token,undefined,403);
  const entry=await store.pool.query('SELECT scopes FROM pims_sessions WHERE issuer=$1',[other.identity.issuer]);
  assert.deepEqual(entry.rows,[{scopes:['deliver:job']}]);
  await assert.rejects(exchangeWorker(origin+'/bad','invalid'));
});

test('EVENT-03 ACCESS-09 group deny, writer-only read, revoked worker and expired subscriber suppress release',async t=>{
  const {app,store,owner,worker,reader,read,root,permission,base,allow,subscribe,claim,change,use,post,get,count}=await setup(t);
  await revokeRead(app,root,owner,read.id);
  const workspace='/v1/workspace';
  await approvedSharing(app,workspace,owner,{action:'createGroup',name:'Readers',members:['reader']});
  const [{id:groupId}]=(await get('/v1/groups')).groups;
  const group=(permission,effect)=>({action:'grant',grants:[{groupId,permission,effect,expiresAt:null}]});
  await post(root+'/sharing-requests',owner,{...group(permission,'allow'),useBefore:null},400);
  await approvedSharing(app,root,owner,group('write:view','allow'));
  await allow();await subscribe();await change();
  const first=await claim();
  await approvedSharing(app,workspace,owner,group('read:view','deny'));
  assert.deepEqual(await use(first),{delivery:null});
  await get(root+'/delivery-methods',reader,404);
  const remove=async(location,predicate)=>{
    const deny=(await get(location+'/grants')).grants.find(predicate);
    await revokeRead(app,location,owner,deny.id);
  };
  await remove(workspace,g=>g.effect==='deny');
  await change(2);
  const second=await claim();
  await approvedSharing(app,workspace,owner,{action:'addMembers',groupId,members:['relay']});
  await approvedSharing(app,root,owner,group(permission,'deny'));
  await use(second,null,worker,404);
  assert.deepEqual(await get(root+'/delivery-methods',reader),{methods:[]});
  await remove(root,g=>g.effect==='deny');
  await store.pool.query("UPDATE pims_grants SET expires_at=now()-interval '2 seconds' WHERE group_id=$1",[groupId]);
  assert.deepEqual(await use(second),{delivery:null});
  assert.equal(await count(),0);
  await store.pool.query("UPDATE pims_grants SET expires_at=now()-interval '2 seconds' WHERE permission=$1",[permission]);
  await post(base+'/claim',worker,{},404);
});

test('EVENT-02/03 HISTORY-01 a field filter skips unrelated commits and rolled-back transactions',async t=>{
  const {app,store,owner,reader,root,table,allow,input,subscribe,subs,change,claim,count,post,get,use}=await setup(t);
  await allow();await subscribe();
  const other=await addReadingField(app,owner,table.id,'Other');
  const row=await post(root+'/rows',owner,{values:{[other.id]:[10]}},201);
  const cell=root+'/rows/'+row.id+'/cells/'+other.id;
  await setReading(app,owner,cell,1,11);
  assert.equal(await count(),0);
  const {fieldId,...all}=input;
  const saved=await post(subs,reader,all,201);
  assert.deepEqual(saved,{id:saved.id,...all});
  await post(subs,reader,all,409);
  assert.equal(await count(),0);
  await setReading(app,owner,cell,2,13);
  const job=await claim();
  assert.equal((await use(job)).delivery.event.fieldId,other.id);
  await use(job,'ack');
  const before=await get('/v1/workspace/export');
  await store.pool.query('ALTER TABLE pims_deliveries ADD CONSTRAINT test_rollback CHECK(false)');
  await assert.rejects(change(),/returned 500/);
  await store.pool.query('ALTER TABLE pims_deliveries DROP CONSTRAINT test_rollback');
  assert.deepEqual(await get('/v1/workspace/export'),before);
  assert.equal(await count(),0);
  await change();
  assert.equal(await count(),2);
});

test('DELIVERY-01/02 EVENT-03 external worker process handles the same implementation under two configurations',async t=>{
  const {app,owner,worker,root,reader,methods,subs,id,allow,subscribe,change,event,input,count,post}=await setup(t);
  const other=await post(methods,owner,{...method,name:'Other notices'},201);
  await allow();
  await approvedSharing(app,root,owner,grant('relay','deliver:method:'+other.id));
  await subscribe();
  await post(subs,reader,{...input,methodId:other.id},201);
  await change();
  assert.equal(await count(),2);
  const received=[];
  const receiver=createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    received.push([req.url,JSON.parse(body),req.headers.authorization]);
    res.writeHead(204).end();
  });
  receiver.listen(0,'127.0.0.1');await once(receiver,'listening');
  t.after(()=>{receiver.closeAllConnections();receiver.close();});
  await app.listen({host:'127.0.0.1',port:0});
  const dir=await mkdtemp(join(tmpdir(),'pims-webhook-'));
  const file=join(dir,'worker.json');
  const target='http://127.0.0.1:'+receiver.address().port;
  await writeFile(file,JSON.stringify({origin:'http://127.0.0.1:'+app.server.address().port,
    methods:[id,other.id].map((methodId,index)=>({methodId,endpoints:{
      Office:{url:target+'/'+index,secretEnv:'PIMS_WEBHOOK_OFFICE'},Lab:{url:target+'/lab',secretEnv:'PIMS_WEBHOOK_LAB'}}}))}));
  t.after(async()=>{await unlink(file);await rmdir(dir);});
  const env={PIMS_WORKER_CONFIG:file,PIMS_WORKER_SESSION:worker,
    PIMS_WEBHOOK_OFFICE:'whsec_'+randomBytes(32).toString('base64'),
    PIMS_WEBHOOK_LAB:'whsec_'+randomBytes(32).toString('base64')};
  if(process.env.SystemRoot)env.SystemRoot=process.env.SystemRoot;
  const {stdout,stderr}=await promisify(execFile)(process.execPath,
    [fileURLToPath(new URL('../worker/webhook.js',import.meta.url)),'--once'],{env,timeout:15000});
  assert.deepEqual(stdout.trim().split(/\r?\n/),['ack','ack']);
  assert.equal(stderr,'');
  assert.deepEqual(received,[['/0',event,undefined],['/1',event,undefined]]);
  assert.equal(await count(),0);
});

test('PORT-01 EVENT-02 upgrade from format 7 preserves signed access and existing history without backfill',async t=>{
  const {owner,store,get,root,change,allow,subscribe,count}=await setup(t);
  await change();
  const before=await get('/v1/workspace/export'),grants=await get(root+'/grants');
  await store.pool.query('UPDATE pims_format SET version=7');
  await assert.rejects(store.ready(),/Unsupported PIMS storage format/);
  await store.bootstrap('owner');
  await store.ready();
  assert.deepEqual(await get(root+'/grants'),grants);
  assert.deepEqual(await get('/v1/workspace/export'),before);
  await allow();await subscribe();
  assert.equal(await count(),0);
  await change(2);
  assert.equal(await count(),1);
});
