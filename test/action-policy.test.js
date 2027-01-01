import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readings,isolatedStore,session,request,approvedSharing,testIdentity,expireAfterAuthentication} from './support.js';

const scopes='read:view write:view manage:grants configure:action run:action';
const all=['Apply','Partial','Return'];
const pkg={name:'Readings',version:'1.0.0',operation:'sample',capabilities:['propose:cell'],
  inputs:{value:{type:'integer'}},
  source:'export default ({value})=>({kind:"sample",value})'};

// One input can have two operations. A partial here leaves the latter open.
function fixture(){
  const {binding,types}=readings();
  binding.approval='manual';
  Object.assign(types.receipt.packages[0],{interpretFormat:'pims.operations.v1',mergeFormat:'pims.resolutions.v2'});
  const run=types.run;
  types.run=(pin,op,value,input,edits,...rest)=>{
    if(op==='interpret'){
      if(input.kind!=='sample'||!Number.isSafeInteger(input.value)||input.value<0)throw Error('Invalid reading');
      return {operations:[{reading:input.value},{reading:input.value+1}]};
    }
    if(op!=='merge')return run(pin,op,value,input,edits,...rest);
    const n=edits[0].reading;
    const offer=n===2 ? {kind:'Partial',effectiveEdits:edits.slice(0,1),reason:'Second reading missing',unresolvedIndices:[1]}
      : n===3||n===4 ? {kind:'Return',reason:'Check reading'} : {kind:'Apply',effectiveEdits:edits};
    const resolutions=[{id:'primary',label:'First',...offer}];
    if(n===4)return {selectedId:null,resolutions,reason:'Choose explicitly'};
    if(n===5)resolutions.push({id:'second',kind:'Return',label:'Return',reason:'Try again'});
    return {resolutions,selectedId:'primary'};
  };
  return {binding,types};
}

async function setup(t,provider){
  const {binding,types}=fixture(),workspace=randomUUID();
  const {app,store}=await (await isolatedStore(t,undefined,provider))(workspace,'owner',types);
  const owner=await session(app,'owner',scopes),runner=await session(app,'runner',scopes);
  const post=(url,body,status=201,user=owner)=>request(app,'POST',url,user,body,status);
  const get=(url,user=owner,status=200)=>request(app,'GET',url,user,undefined,status);
  const table=await post('/v1/tables',{name:'Station'}),root='/v1/tables/'+table.id;
  const field=await post(root+'/fields',{name:'Temperature',binding});
  const row=await post(root+'/rows',{values:{[field.id]:[0]}});
  const cell=root+'/rows/'+row.id+'/cells/'+field.id;
  const create=root+'/registrations';
  const install=definition=>post('/v1/actions',definition);
  const base={packageId:(await install(pkg)).id,fieldId:field.id,rowId:row.id,bindings:{value:{source:'caller'}}};
  const register=(name,automatic,packageId=base.packageId)=>post(create,{...base,name,packageId,
    ...(automatic===undefined?{}:{approval:{automatic}})});
  const grant=(...regs)=>approvedSharing(app,root,owner,{action:'grant',grants:regs.map(r=>({
    subject:'runner',permission:'run:action:'+r.id,effect:'allow',expiresAt:null}))});
  const path=r=>'/v1/registrations/'+r.id+'/run';
  const run=(reg,value,status=200,id=randomUUID(),user=owner)=>post(path(reg),
    {inputs:{value},invocationId:id},status,user);
  async function policy(approval){
    const expected=(await get(root)).fields[0].typeRef;
    return request(app,'PUT',root+'/fields/'+field.id+'/settings',owner,
      {expected,settings:expected.settings,required:false,approval});
  }
  const snapshot=()=>get('/v1/workspace/export');
  const read=()=>get(cell);
  return {app,workspace,store,types,owner,runner,get,post,cell,root,create,base,install,register,grant,path,run,policy,snapshot,read};
}

test('AUTH-03 ACTION-05 a run finishes after session expiry, the next request is denied',async t=>{
  const s=await setup(t);
  const reg=await s.register('Weather',['Apply']);
  await s.grant(reg);
  expireAfterAuthentication(t,s.store);
  await s.run(reg,1,200,randomUUID(),s.runner);
  const before=await s.snapshot();
  await s.run(reg,1,401,randomUUID(),s.runner);
  assert.deepEqual(await s.snapshot(),before);
});

test('ACTION-09 HISTORY-01 mixed-case action receipts survive restore and retry without duplicate work',async t=>{
  const identity=await testIdentity(t);
  const s=await setup(t,identity);
  const reg=await s.register('Weather',['Apply']);
  await s.grant(reg);
  const invocationId=randomUUID();
  const receipt=await s.run(reg,1,200,invocationId,s.runner);
  const original=await s.snapshot(), archive=structuredClone(original);
  const execution=archive.tables[0].rows[0].histories[0].proposals.find(p=>p.execution).execution;
  execution.invocationId=invocationId.toUpperCase();
  execution.id=reg.id.toUpperCase();
  const {app}=await (await isolatedStore(t,undefined,identity))(s.workspace,'owner',s.types);
  const owner=await session(app,'owner',scopes),runner=await session(app,'runner','run:action');
  const duplicate=structuredClone(archive);
  const proposals=duplicate.tables[0].rows[0].histories[0].proposals;
  const alias=structuredClone(proposals.find(p=>p.execution));
  alias.execution.invocationId=invocationId;
  alias.proposalId=randomUUID();
  proposals.push(alias);
  const before=await request(app,'GET','/v1/workspace/export',owner);
  await request(app,'POST','/v1/workspace/import',owner,duplicate,400);
  assert.deepEqual(await request(app,'GET','/v1/workspace/export',owner),before);
  await request(app,'POST','/v1/workspace/import',owner,archive,201);
  const snapshot=()=>request(app,'GET','/v1/workspace/export',owner);
  assert.deepEqual(await snapshot(),original);
  const run=status=>request(app,'POST',s.path(reg),runner,{inputs:{value:1},invocationId},status);
  await run(404);
  await approvedSharing(app,s.root,owner,{action:'grant',grants:[
    {subject:'runner',permission:'run:action:'+reg.id,effect:'allow',expiresAt:null}]});
  const afterGrant=await snapshot();
  assert.deepEqual(await run(200),receipt);
  assert.deepEqual(await snapshot(),afterGrant);
});

test('ACTION-07/05 registration-only authority, live inheritance, run-only privacy and unmodified ordinary writes',async t=>{
  const s=await setup(t);
  const {post,get,runner,owner,cell,root,create,base,register,run,read,snapshot}=s;
  const inherited=await register('By field'),automatic=await register('Immediate',['Apply']),manual=await register('Review',[]);
  await s.grant(automatic);
  const config={...base,name:'Unauthorized',approval:{automatic:all}};
  const untouched=await snapshot();
  // A run grant gives no table visibility, even with a configure scope.
  await post(create,config,404,runner);
  await post('/v1/actions',{...pkg,name:'Other'},403,runner);
  await get(create,runner,404);
  for(const approval of [null,'automatic',{}, {automatic:['Apply','Apply']},{automatic:['NeedsReview']},
    {automatic:[],source:'field'}, {automatic:[false]}, {automatic:all,selectedId:'primary'}]){
    await post(create,{...config,approval},400);
  }
  const ordinary={proposalId:randomUUID(),revision:1,baseVersion:1,inputs:[{kind:'sample',value:1}]};
  await post(cell+'/proposals',{...ordinary,approval:config.approval},400);
  await post(cell+'/proposals',{...ordinary,execution:{id:automatic.id}},400);
  await run(inherited,1,404,randomUUID(),runner);
  const inv={invocationId:randomUUID(),inputs:{value:1}};
  await post(s.path(automatic),{...inv,approval:config.approval},400,runner);
  await post(s.path(automatic),{...inv,inputs:{value:1,canAutoApprove:true}},400,runner);
  assert.deepEqual(await snapshot(),untouched);
  const visible=(await get('/v1/registrations',runner)).registrations;
  assert.deepEqual(visible,[automatic]);
  assert.deepEqual(Object.keys(visible[0]).sort(),['id','inputSchema','name']);
  const receipt=await post(s.path(automatic),inv,200,runner);
  assert.deepEqual(receipt,{invocationId:inv.invocationId,accepted:true});
  assert.deepEqual(await post(s.path(automatic),inv,200,runner),receipt);
  assert.equal((await read()).version,2);
  assert.equal((await read()).proposals[0].author.subject,'runner');
  assert.equal((await read()).proposals[0].decision.request.action,'automatic');
  assert.equal((await get(root)).fields[0].typeRef.approval,'manual');
  await get(cell,runner,404);
  await approvedSharing(s.app,root,owner,{action:'grant',grants:[
    {subject:'writer',permission:'write:view',effect:'allow',expiresAt:null}]});
  const writer=await session(s.app,'writer',scopes);
  const beforeWriter=await snapshot();
  await post(create,config,403,writer);
  await get(create,writer,403);
  await run(automatic,1,404,randomUUID(),writer);
  assert.deepEqual(await snapshot(),beforeWriter);
  assert.equal((await post(cell+'/proposals',{...ordinary,baseVersion:2},200,owner)).decision,null);
  await run(inherited,1);
  assert.equal((await read()).version,2);
  await s.policy('automatic');
  await run(inherited,1);
  await run(manual,1);
  const last=await read();
  assert.equal(last.version,3);
  assert.equal(last.proposals.filter(p=>!p.decision).length,3);
  assert.equal((await get(create)).registrations.find(x=>x.id===manual.id).config.approval.automatic.length,0);
});

test('ACTION-07 REVIEW-08–12 Partial, Return and no selection, history replay and invalid archives',async t=>{
  const {workspace,types,register,run,read,snapshot,policy,post,cell}=await setup(t);
  const allow=await register('All',all),apply=await register('Apply only',['Apply']);
  await run(allow,2);
  const partial=await read();
  assert.deepEqual(partial.state.value,[2]);
  assert.deepEqual(partial.proposals[0].decision.unresolvedIndices,[1]);
  assert.equal(partial.proposals[0].decision.outcome,'partial');
  await run(allow,3);
  await run(allow,4);
  await run(apply,2);
  await run(apply,3);
  const current=await read();
  assert.equal(current.version,2);
  assert.equal(current.proposals.filter(x=>x.decision?.outcome==='return').length,1);
  assert.equal(current.proposals.filter(x=>!x.decision).length,3);
  const unselected=current.proposals.find(p=>p.preview?.selectedId===null);
  assert.equal(unselected.preview.kind,'NeedsReview');
  const decision={proposalId:unselected.proposalId,headVersion:2,revision:1};
  await post(cell+'/decisions',{...decision,action:'approve'},409);
  await post(cell+'/decisions',{...decision,action:'choose',choiceId:'primary'},200);
  await policy('automatic');
  const manifest=await snapshot();
  const dest=await (await isolatedStore(t))(workspace,'other',types);
  const admin=await session(dest.app,'other',scopes);
  const restore=(body,status)=>request(dest.app,'POST','/v1/workspace/import',admin,body,status);
  const exported=()=>request(dest.app,'GET','/v1/workspace/export',admin);
  const before=await exported();
  for(const mutate of [
    m=>{m.actions.registrations.find(r=>r.id===allow.id).config.approval.automatic=['Apply'];},
    m=>{m.tables[0].rows[0].histories[0].proposals.find(p=>p.decision?.outcome==='partial').execution.approval.automatic=['Partial'];},
    m=>{m.tables[0].rows[0].histories[0].proposals.find(p=>p.decision?.outcome==='partial').execution.reviewOnly=true;},
    m=>{m.actions.registrations[0].config.approval={automatic:['Custom']};}
  ]){
    const forged=structuredClone(manifest);
    mutate(forged);
    await restore(forged,400);
    assert.deepEqual(await exported(),before);
  }
  await restore(manifest,201);
  assert.deepEqual(await exported(),manifest);
});

const evaluating=body=>({...pkg,capabilities:['propose:cell','preview:cell'],
  source:pkg.source+'; export function decide(change,inputs,context){'+body+'}'});

test('ACTION-08/09 inspect immutable outcomes, request review, reconsider without intermediate history and retry once',async t=>{
  const {register,install,run,read,snapshot,grant,runner,policy}=await setup(t);
  const module=await install(evaluating(`
    if(!Object.isFrozen(change)||!Object.isFrozen(change.resolutions)||!Object.isFrozen(change.resolutions[0])
       || !Object.isFrozen(context.approval.automatic) || context.inputSources.value!=='caller'
       || JSON.stringify(change).includes('candidate') || 'effectiveEdits' in change.resolutions[0])throw Error();
    if(context.name==='Inherit'){
      if(context.approval.source!=='field' || change.canAutoApprove!==context.approval.automatic.includes('Apply'))throw Error();
      return change.submit();
    }
    if(context.approval.source!=='registration'||context.approval.automatic.length!==3)throw Error();
    if(!change.selected){
      if(change.canAutoApprove || change.reason!=='Choose explicitly')throw Error();
      return change.submitForReview();
    }
    if(!change.canAutoApprove)throw Error();
    if(change.selected.kind==='Partial'){
      if(!Object.isFrozen(change.selected.unresolvedIndices)||change.selected.unresolvedIndices[0]!==1)throw Error();
      return {kind:'sample',value:1};
    }
    if(change.selected.kind==='Return')return change.cancel();
    if(inputs.value===5 && change.resolutions.length===2)return change.submitForReview();
    return change.submit();
  `));
  const instance=await register('Careful',all,module.id);
  await grant(instance);
  const id=randomUUID();
  const attempts=await Promise.all([run(instance,2,200,id,runner),run(instance,2,200,id,runner)]);
  assert.deepEqual(attempts,[{invocationId:id,accepted:true},{invocationId:id,accepted:true}]);
  const first=await read();
  assert.equal(first.version,2);
  assert.equal(first.proposals.length,1);
  assert.equal(first.proposals[0].submission.request.inputs[0].value,1);
  assert.equal(first.proposals[0].decision.outcome,'applied');
  assert.equal((await snapshot()).tables[0].changes.filter(c=>c.event.kind==='submitted').length,1);
  await run(instance,5,200,randomUUID(),runner);
  await run(instance,4,200,randomUUID(),runner);
  assert.equal((await read()).version,2);
  assert.equal((await read()).proposals.filter(p=>!p.decision).length,2);
  const before=await snapshot();
  const refused=await run(instance,3,400,randomUUID(),runner);
  assert.deepEqual(await run(instance,-1,400,randomUUID(),runner),refused);
  assert.deepEqual(await snapshot(),before);
  const field=await register('Inherit',undefined,module.id);
  await run(field,1);
  assert.equal((await read()).version,2);
  await policy('automatic');
  await run(field,1);
  assert.equal((await read()).version,3);
});

test('ACTION-09 no guest escalation, undeclared operations, grouped changes, repeated previews or forged decisions',async t=>{
  const {install,register,run,read,snapshot}=await setup(t);
  for(const [i,body] of [
    'change.canAutoApprove=true; return change.submit()',
    'context.approval.automatic.push("Apply"); return change.submit()',
    'return {canAutoApprove:true,selectedId:"primary"}',
    'return {kind:"other",value:1}',
    'return [{kind:"sample",value:2},{kind:"sample",value:3}]',
    'return {kind:"sample",value:inputs.value+1}',
    'return {kind:"sample",value:-1}',
    'return Promise.resolve(change.submit())'
  ].entries()){
    const action=await register('Invalid '+i,[],(await install(evaluating(body))).id);
    const original=await snapshot();
    await run(action,1,400);
    assert.deepEqual(await snapshot(),original);
  }
  const good=await register('No override',[],(await install(evaluating('return change.submit()'))).id);
  await run(good,1);
  assert.equal((await read()).proposals[0].decision,null);
});

test('ACTION-09 a changed host result after preview never commits or leaves a submission',async t=>{
  const {types,register,install,snapshot,run}=await setup(t);
  const pkg=await install(evaluating('return change.submit()'));
  const reg=await register('Check again',all,pkg.id);
  const before=await snapshot(),original=types.run;
  let merges=0;
  // Simulate a misbehaving type whose answer changes between evaluation
  // and the independent final check, without changing the locked cell.
  types.run=(...args)=>{
    const result=original(...args);
    if(args[1]==='merge' && ++merges===2)result.selectedId='second';
    return result;
  };
  await run(reg,5,400);
  assert.equal(merges,2);
  assert.deepEqual(await snapshot(),before);
});

test('ACTION-09 no default cannot be inferred, a new same-kind input may replace a preview',async t=>{
  const {register,install,run,read,snapshot}=await setup(t);
  const module=await install(evaluating(`
    if (!change.selected && context.name==='Alternative') return {kind:'sample',value:5};
    return change.submit();
  `));
  const original=await register('One offer',all,module.id);
  const alternative=await register('Alternative',all,module.id);
  await run(original,4);
  const pending=await read();
  assert.equal(pending.version,1);
  assert.equal(pending.proposals[0].preview.selectedId,null);
  assert.equal(pending.proposals[0].decision,null);
  await run(alternative,4);
  const after=await read();
  assert.equal(after.version,2);
  assert.equal(after.proposals.length,2);
  assert.equal(after.proposals.find(p=>p.decision).submission.request.inputs[0].value,5);
  assert.equal((await snapshot()).tables[0].changes.filter(c=>c.event.kind==='submitted').length,2);
});

test('ACTION-07/09 EVENT-03 notifications follow actual committed versions, excluding previews, returns and pending changes',async t=>{
  const {app,owner,root,base,runner,register,run,grant,read,get}=await setup(t);
  const config=await session(app,'owner','configure:delivery subscribe:view read:view');
  const {id}=await request(app,'POST',root+'/delivery-methods',config,{name:'Display',description:'Office display',
    schema:{type:'object',additionalProperties:false,required:['device'],properties:{device:{type:'string',enum:['Lobby']}}}},201);
  await approvedSharing(app,root,owner,{action:'grant',grants:[{
    subject:'relay',permission:'deliver:method:'+id,effect:'allow',expiresAt:null}]});
  const relay=await session(app,'relay','deliver:job');
  const call=(path,body={})=>request(app,'POST','/v1/delivery-methods/'+id+path,relay,body);
  await request(app,'POST',root+'/subscriptions',config,{methodId:id,destination:{device:'Lobby'}},201);
  const action=await register('Managed',all);
  await grant(action);
  await get(root+'/delivery-methods',runner,404);
  await run(action,3,200,randomUUID(),runner);
  await run(action,4,200,randomUUID(),runner);
  assert.equal((await read()).version,1);
  assert.equal((await call('/claim')).job,null);
  const invocation=randomUUID();
  await run(action,2,200,invocation,runner);
  await run(action,2,200,invocation,runner);
  const {job}=await call('/claim');
  const path='/deliveries/'+job.deliveryId;
  const {delivery}=await call(path+'/open',{leaseId:job.leaseId});
  assert.deepEqual(delivery,{methodId:id,deliveryId:job.deliveryId,destination:{device:'Lobby'},
    event:{type:'cell.changed',tableId:root.split('/').at(-1),fieldId:base.fieldId,rowId:base.rowId,version:2}});
  await call(path+'/settle',{leaseId:job.leaseId,result:'ack'});
  assert.equal((await call('/claim')).job,null);
});

test('ACTION-07 older hosts cannot silently ignore a restrictive policy after bootstrap',async t=>{
  const {store,snapshot,register}=await setup(t);
  await register('Default');
  const before=await snapshot();
  await store.pool.query('UPDATE pims_format SET version=6');
  await assert.rejects(store.ready(),/Unsupported PIMS storage format/);
  await store.bootstrap('owner');
  await store.ready();
  assert.deepEqual(await snapshot(),before);
});
