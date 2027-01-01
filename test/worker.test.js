import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {actionHook,consume,openLedger} from '../worker/events.js';
import {isolatedStore,session,request,readings,addReadingField,setReading,grantRead,revokeRead} from './support.js';

test('EVENT-01 mixed case resource identifiers preserve the subscription and trigger one action',async t=>{
  const [table,rowId,fieldId,registrationId]=Array.from({length:4},()=>randomUUID());
  const ledger=openLedger(':memory:','https://pims.example',table.toUpperCase(),'Subscriber');
  t.after(()=>ledger.close());
  const calls=[];
  const hook=actionHook({rowId:rowId.toUpperCase(),fieldId:fieldId.toUpperCase(),
    registrationId:registrationId.toUpperCase(),inputs:{}},async(path,method,{invocationId})=>{
      calls.push(path);
      return {accepted:true,invocationId};
    });
  await consume(ledger,async path=>path.includes('/changes?')?
    {changes:[{kind:'cell',cursor:'1',rowId,fieldId,version:1}],nextCursor:'1'}:
    {version:1,state:{present:false}},hook);
  assert.deepEqual(calls,['/v1/registrations/'+registrationId+'/run']);
  assert.equal(ledger.table,table);
  assert.equal(ledger.reserve({rowId:rowId.toUpperCase(),fieldId,version:1}),undefined);
});

test('EVENT-01 stop, backlog, two consumers, replay, revoked access and no private submission effects',async t=>{
  const {app}=await (await isolatedStore(t))(randomUUID(),'owner',readings().types);
  const own=await session(app,'owner');
  const {id}=await request(app,'POST','/v1/tables',own,{name:'Tools'},201);
  const root='/v1/tables/'+id;
  const field=await addReadingField(app,own,id,'Temperature');
  const row=await request(app,'POST',root+'/rows',own,{values:{[field.id]:[3]}},201);
  const cell=root+'/rows/'+row.id+'/cells/'+field.id;
  const grant=await grantRead(app,root,own,'listener');
  const token=await session(app,'listener','read:view',id);
  const url='http://127.0.0.1:8081';
  const file=join(mkdtempSync(join(tmpdir(),'pims-events-')),'ledger.db');
  const get=async path=>{
    const r=await app.inject({url:path,headers:{authorization:'Bearer '+token}});
    if(r.statusCode!==200)throw Error('Denied');
    return r.json();
  };
  const open=()=>openLedger(file,url,id,'listener');
  const a=open();await consume(a,get);assert.equal(a.count(),0);a.close();
  await setReading(app,own,cell,1,4);
  await setReading(app,own,cell,2,5);
  const b=open(),c=open();
  t.after(()=>{b.close();c.close();});
  await assert.rejects(consume(b,path=>path.includes('/versions/')?Promise.reject(Error('failure')):get(path)));
  assert.equal(b.count(),0);
  await Promise.all([consume(b,get),consume(c,get)]);
  assert.equal(b.count(),2);
  b.replay();await consume(b,get);
  assert.equal(c.count(),2);
  const after=c.after();
  await revokeRead(app,root,own,grant.id);
  await assert.rejects(consume(c,get));
  assert.equal(b.after(),after);
  assert.equal(b.count(),2);
});
