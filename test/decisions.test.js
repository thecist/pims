import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readings,addReadingField,setReading,isolatedStore,session,request,grantRead} from './support.js';

async function fixture(t) {
  const start = await isolatedStore(t);
  const {app,store}=await start(randomUUID(),'owner',readings().types);
  const owner=await session(app,'owner'), reader=await session(app,'guest');
  const post=(url,body)=>request(app,'POST',url,owner,body,201);
  const table = await post('/v1/tables',{name:'Policy'});
  const root='/v1/tables/'+table.id;
  const field=await addReadingField(app,owner,table.id,'Samples');
  const row=await post(root+'/rows',{values:{[field.id]:[1]}});
  const path=root+'/rows/'+row.id;
  const snapshot=()=>request(app,'GET','/v1/workspace/export',owner);
  return {app,store,root,path,owner,reader,snapshot,field};
}

test('ACCESS-01 rejects elevated grants without changing the table or its grants',async t=>{
  const {app,root,owner,reader,snapshot}=await fixture(t);
  const url=root+'/grants';
  await grantRead(app,root,owner,'guest');
  const before=await snapshot(), grants=await request(app,'GET',url,owner);
  for (const permission of ['review','propose']) {
    await request(app,'POST',root+'/sharing-requests',owner,
      {action:'grant',grants:[{subject:'guest',permission,expiresAt:null}],useBefore:null},400);
  }
  assert.deepEqual(await request(app,'GET',url,owner),grants);
  assert.equal((await request(app,'GET',root,reader)).access,'read');
  assert.deepEqual(await snapshot(),before);
});

test('HISTORY-01 and AUTH-02 transfer cell versions without credentials or authority',async t=>{
  const {app,root,path,owner,reader,snapshot,field}=await fixture(t);
  await setReading(app,owner,path+'/cells/'+field.id,1,2);
  const data=await snapshot();
  for (const value of [owner,reader]) assert.ok(!JSON.stringify(data).includes(value));
  assert.doesNotMatch(JSON.stringify(data),/access_token|subject_token|refresh_token|password|session_token/);
  assert.equal(data.format,'pims.workspace.v3');
  assert.equal(data.tables[0].rows[0].histories[0].version,2);
  assert.deepEqual((await request(app,'GET',path+'/cells/'+field.id+'/versions/1',owner)).state.value,[1]);
  await grantRead(app,root,owner,'guest');
  await request(app,'GET','/v1/workspace/export',reader,undefined,403);
});

test('HISTORY-03 denies deletion and leaves the entire export unchanged',async t=>{
  const {app,root,path,owner,snapshot}=await fixture(t);
  const before=await snapshot();
  for (const url of [path,root]) await request(app,'DELETE',url,owner,undefined,404);
  assert.deepEqual(await snapshot(),before);
});

test('REVIEW-01 and REVIEW-04 reject an arbitrary decision target at the HTTP boundary',async t=>{
  const {app,path,field,owner,snapshot}=await fixture(t);
  const before=await snapshot();
  const outcome=await request(app,'POST',path+'/cells/'+field.id+'/decisions',owner,{
    proposalId:randomUUID(),revision:1,headVersion:1,action:'replace',target:'Different'
  },400);
  assert.match(outcome.error_description,/schema/);
  assert.deepEqual(await snapshot(),before);
});

test('REVIEW-05 and SYNC-01 owner can self-approve, read-only users cannot act or see private decisions',async t=>{
  const pin={id:'sha256:'+'a'.repeat(64),version:'2.0.0',
    digest:'sha256:'+'b'.repeat(64),manifestDigest:'sha256:'+'c'.repeat(64)};
  const types={receipt:{packages:[{...pin,apiVersion:'2.0.0',settingsSchema:{
    $schema:'https://json-schema.org/draft/2020-12/schema', type:'object', properties:{}, additionalProperties:false
  }}]},run(_pin,op,...args){
    if (op==='describe') return {$schema:'https://json-schema.org/draft/2020-12/schema',type:'string'};
    if (op==='validate') return typeof args[0]==='string';
    if (op==='interpret') return args[1];
    if (op==='apply') return args[0]+args[1];
    if (op==='merge') {
      assert.deepEqual(args,['original',[],['!'],{}]);
      return {kind:'Apply',effectiveEdits:args[2]};
    }
    throw Error('Unexpected operation');
  }};
  const {app}=await (await isolatedStore(t))(randomUUID(),'owner',types);
  const owner=await session(app,'owner'), guest=await session(app,'guest');
  const post=(path,payload,person=owner,status=201)=>request(app,'POST',path,person,payload,status);
  const table=await post('/v1/tables',{name:'Personal'});
  const root='/v1/tables/'+table.id;
  const field=await post(root+'/fields',{name:'Note',binding:{pin,settings:{},required:true,approval:'manual'}});
  const row=await post(root+'/rows',{values:{[field.id]:'original'}});
  const cell=root+'/rows/'+row.id+'/cells/'+field.id;
  await grantRead(app,root,owner,'guest');
  const cursor=(await request(app,'GET',root+'/changes',owner)).nextCursor;
  const changes=root+'/changes?after='+cursor;
  const proposal={proposalId:randomUUID(),baseVersion:1,revision:1,inputs:['!']};
  await post(cell+'/proposals',proposal,owner,200);
  const choice={proposalId:proposal.proposalId,headVersion:1,revision:1,action:'approve'};
  const before=await request(app,'GET','/v1/workspace/export',owner);
  const denied = await app.inject({method:'POST',url:cell+'/decisions',payload:choice,
    headers:{authorization:'Bearer '+guest}});
  assert.ok([403,404].includes(denied.statusCode));
  await post(cell+'/decisions',{...choice,action:'replace',target:'arbitrary'},owner,400);
  assert.deepEqual(await request(app,'GET','/v1/workspace/export',owner),before);
  await post(cell+'/decisions',{...choice,action:'return'},owner,200);
  assert.equal((await request(app,'GET',cell,owner)).proposals[0].decision.outcome,'return');
  const second={...proposal,revision:2};
  await post(cell+'/proposals',second,owner,200);
  await post(cell+'/decisions',{...choice,revision:2,action:'withdraw'},owner,200);
  assert.equal((await request(app,'GET',cell,owner)).version,1);
  const log=await request(app,'GET',changes,owner);
  assert.deepEqual(log.changes.map(x=>x.kind),['submitted','return','submitted','withdraw']);
  assert.notEqual(log.nextCursor,cursor);
  assert.deepEqual((await request(app,'GET',changes,guest)).changes,[]);
  const next={...proposal,proposalId:randomUUID()};
  await post(cell+'/proposals',next,owner,200);
  const receipt=await post(cell+'/decisions',{...choice,proposalId:next.proposalId},owner,200);
  assert.deepEqual(receipt.decision.actor,receipt.author);
  const shared=await request(app,'GET',cell,guest);
  assert.deepEqual(shared.proposals,[]);
  assert.equal(shared.state.value,'original!');
});
