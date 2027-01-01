import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {isolatedStore,session,request,readings} from './support.js';
import {runFunction} from '../host/actions/runtime.js';

const pkg={name:'Transfer',version:'1.0.0',operation:'transfer',capabilities:['propose:cell'],
  inputs:{quantity:{type:'integer',minimum:1,maximum:100}},
  source:'export default ({quantity})=>({kind:"transfer",quantity})'};

test('ACTION-01 runtime refuses unrequested powers, imports, promises and undeclared operations',async()=>{
  for(const source of [
    'export default ()=>fetch("https://example.invalid")',
    'export default ()=>process.env',
    'import {readFile} from "node:fs"; export default ()=>readFile()',
    'export default async ()=>({kind:"transfer",quantity:3})',
    'export default ()=>({kind:"set",quantity:3})',
    'export default ()=>{while(true){}}'
  ])await assert.rejects(runFunction({...pkg,source},{quantity:2}),e=>e.status===400);
  await assert.rejects(runFunction({...pkg,capabilities:['write:view']},{quantity:3}));
  await assert.rejects(runFunction(pkg,{quantity:0}));
  assert.deepEqual(await runFunction(pkg,{quantity:3}),{kind:'transfer',quantity:3});
});

// Design experiment only. Two parts of one domain object belong to a single
// cell. There is no deduction from an independently addressable balance.
test('ACTION-04 experiment · one compound balance preserves a transfer in one ordinary proposal',async t=>{
  const {binding,types}=readings();
  binding.approval='manual';
  types.receipt.packages[0].name='pair';
  const balance={type:'integer',minimum:0};
  types.run=(_pin,op,value,input,edits)=>{
    if(op==='describe')return {$schema:'https://json-schema.org/draft/2020-12/schema',type:'object',
      properties:{a:balance,b:balance},required:['a','b'],additionalProperties:false};
    if(op==='validate')return [value.a,value.b].every(n=>Number.isSafeInteger(n)&&n>=0);
    if(op==='interpret' && input.kind==='transfer')return {quantity:input.quantity};
    if(op==='apply')return {a:value.a-input.quantity,b:value.b+input.quantity};
    if(op==='merge')return {kind:'Apply',effectiveEdits:edits};
    throw Error('Unexpected operation');
  };
  const {app}=await (await isolatedStore(t))(randomUUID(),'owner',types);
  const owner=await session(app,'owner','read:view write:view run:action configure:action');
  const post=(p,body,status=201)=>request(app,'POST',p,owner,body,status);
  const table=await post('/v1/tables',{name:'Stock'}),root='/v1/tables/'+table.id;
  const field=await post(root+'/fields',{name:'Balances',binding});
  const row=await post(root+'/rows',{values:{[field.id]:{a:100,b:50}}});
  const path=root+'/rows/'+row.id+'/cells/'+field.id;
  const read=()=>request(app,'GET',path,owner);
  const installed=await post('/v1/actions',pkg);
  const reg=await post(root+'/registrations',{name:'Move',packageId:installed.id,fieldId:field.id,
    rowId:row.id,bindings:{quantity:{source:'caller'}}});
  const run=(quantity,status=200)=>post('/v1/registrations/'+reg.id+'/run',
    {invocationId:randomUUID(),inputs:{quantity}},status);
  await run(20);
  const pending=await read();
  assert.deepEqual(pending.state.value,{a:100,b:50});
  const p=pending.proposals[0];
  assert.deepEqual(p.submission.proposed.value,{a:80,b:70});
  await post(path+'/decisions',{action:'approve',proposalId:p.proposalId,revision:1,headVersion:1},200);
  const after=await read();
  assert.equal(after.version,2);
  assert.deepEqual(after.state.value,{a:80,b:70});
  await run(90,400);
  assert.deepEqual(await read(),after);
});
