import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import * as support from './support.js';
import {loadTypes} from '../host/types/registry.js';
const {isolatedStore, session, request} = support;

async function fixture(t,types,ref) {
  const start = await isolatedStore(t), workspace = randomUUID();
  const {app} = await start(workspace,'owner',types);
  const owner = await session(app,'owner');
  const table = await request(app,'POST','/v1/tables',owner,{name:'Inventory'},201);
  const root = '/v1/tables/'+table.id;
  const field = await request(app,'POST',root+'/fields',owner,{name:'Item',binding:ref},201);
  const add = async value => (await request(app,'POST',root+'/rows',owner,
    {values:value === undefined ? {} : {[field.id]:value}},201)).id;
  const route = root+'/fields/'+field.id+'/settings';
  const put = (changes,status=200,who=owner,expected=ref) => request(app,'PUT',route,who,
    {expected,settings:expected.settings,required:expected.required,approval:expected.approval,...changes},status);
  const get = (path,who=owner,status=200) => request(app,'GET',path,who,undefined,status);
  const backup = () => get('/v1/workspace/export');
  const restore = async (data,invalid=false) => {
    const dest=await (await isolatedStore(t))(workspace,'restored',types);
    const token=await session(dest.app,'restored');
    await request(dest.app,'POST','/v1/workspace/import',token,data,invalid?400:201);
    const exported=await request(dest.app,'GET','/v1/workspace/export',token);
    if (invalid) assert.deepEqual(exported.tables,[]);
    else assert.deepEqual(exported,data);
  };
  return {app,owner,root,field,add,put,get,backup,restore};
}

test('FIELD-01/05 ACCESS-08 only the owner can change settings or list review counts, with no privilege or pin changes',async t=>{
  const {types,binding}=support.readings();
  const {app,owner,root,add,put,get,backup}=await fixture(t,types,binding);
  await add(undefined);
  await add([14]);
  const viewer=await session(app,'viewer');
  const limited=await session(app,'owner','tables:read');
  if(support.approvedSharing){
    await support.approvedSharing(app,root,owner,{action:'grant',grants:[
      {subject:'viewer',permission:'read:view',effect:'allow',expiresAt:null},
      {subject:'editor',permission:'write:view',effect:'allow',expiresAt:null}
    ],useBefore:null});
  } else await request(app,'PUT',root+'/grants',owner,{subject:'viewer'},200);
  const actors=[viewer,limited];
  if(support.approvedSharing) actors.push(await session(app,'editor'));
  const before=await backup();
  for(const who of actors) {
    await put({approval:'manual'},403,who);
    await get(root+'/review',who,403);
  }
  await put({required:true},409);
  await put({settings:{unknown:true}},400);
  await put({pin:binding.pin},400);
  await put({approval:'everyone'},400);
  await put({approval:'manual'},409,owner,{...binding,approval:'manual'});
  assert.deepEqual(await backup(),before);
  assert.deepEqual(await get(root+'/review'),{cells:[]});
  await put({approval:'manual'});
  const after=await backup();
  await put({required:false},409);
  await put({approval:'manual'},200,owner,{...binding,approval:'manual'});
  assert.deepEqual(await backup(),after);
});

test('FIELD-01 HISTORY-01 REVIEW-02/05/11 existing pending work survives, only future submissions follow new approval, old decisions restore', {
  skip:!process.env.PIMS_TEST_STRING_TYPES
},async t=>{
  const types=await loadTypes(process.env.PIMS_TEST_STRING_TYPES,process.env.PIMS_TEST_STRING_FINGERPRINT);
  const {id,version,digest,manifestDigest}=types.receipt.packages.find(p=>p.name==='string');
  const ref={pin:{id,version,digest,manifestDigest},settings:{},required:false,approval:'manual'};
  const {app,owner,root,field,add,put,get,backup,restore}=await fixture(t,types,ref);
  const row=await add('abc');
  const cell=root+'/rows/'+row+'/cells/'+field.id;
  const submit=(baseVersion,text)=>request(app,'POST',cell+'/proposals',owner,
    {proposalId:randomUUID(),baseVersion,revision:1,inputs:[{kind:'append',text}]});
  const proposal=await submit(1,'d');
  const before=await backup();
  await put({settings:{maxLength:2}},409);
  await put({settings:{maxLength:3}},409);
  assert.deepEqual(await backup(),before);
  const updated=await put({required:true,approval:'automatic',settings:{maxLength:50}});
  assert.deepEqual(updated.typeRef.pin,ref.pin);
  assert.equal(updated.valueSchema.maxLength,50);
  const pending=await get(cell);
  assert.equal(pending.version,1);
  assert.equal(pending.proposals[0].decision,null);
  assert.deepEqual((await get(root+'/review')).cells,[{rowId:row,fieldId:field.id,pending:1,total:1}]);
  await request(app,'POST',cell+'/decisions',owner,{proposalId:proposal.proposalId,revision:1,
    action:'choose',choiceId:pending.proposals[0].preview.selectedId,headVersion:1});
  assert.equal((await submit(2,'e')).decision.outcome,'applied');
  const prior=await get(cell);
  await put({approval:'manual',settings:{maxLength:70}},200,owner,updated.typeRef);
  assert.deepEqual(await get(cell),prior);
  assert.equal((await submit(3,'f')).decision,null);
  assert.deepEqual((await get(root+'/review')).cells,[{rowId:row,fieldId:field.id,pending:1,total:3}]);
  const saved=await backup();
  await restore(saved);
  const forged=structuredClone(saved);
  forged.tables[0].changes.find(c=>c.event.previous).event.previous.pin.digest='sha256:'+'6'.repeat(64);
  await restore(forged,true);
});
