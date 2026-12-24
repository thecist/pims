import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readings, addReadingField, setReading, isolatedStore, request, session} from './support.js';
import {encode, reconstruct, interval} from '../host/history.js';
import {present} from '../host/types/fields.js';

test('physical deltas are independent of semantic edits and use a smaller checkpoint when practical', () => {
  const before = present({tags:['💫','x'.repeat(800)],meta:{key:100}});
  const after = present({meta:{key:100},tags:['🌟','x'.repeat(800)]});
  const edit = {kind:'edit',state:after,effectiveEdits:[{rename:'🌟'}]};
  const stored = encode(2,before,edit);
  assert.ok(stored.delta);
  assert.equal(stored.state,undefined);
  assert.deepEqual(reconstruct(before,stored),edit);
  assert.deepEqual(encode(interval+1,before,edit),edit);
  const tiny = {kind:'edit',state:present(2),effectiveEdits:[{increment:1}]};
  assert.deepEqual(encode(2,present(1),tiny),tiny);
  assert.throws(()=>reconstruct(before,{delta:[1000000,0,'']}),/delta/);
  assert.throws(()=>reconstruct(before,{...edit,delta:[1,0,'']}),/checkpoint/);
});

test('HISTORY-01 HISTORY-02 checkpoint replay survives restart and full transfer', async t => {
  const {types} = readings();
  const start = await isolatedStore(t), workspace = randomUUID();
  const {app,store} = await start(workspace,'owner',types);
  const token = await session(app,'owner');
  const post = (path,payload) => request(app,'POST',path,token,payload,201);
  const table = await post('/v1/tables',{name:'Telemetry'});
  const root = '/v1/tables/'+table.id;
  const field = await addReadingField(app,token,table.id,'Samples');
  const optional = await addReadingField(app,token,table.id,'Later');
  const samples = n => [n,...Array(100).fill(20)];
  const row = await post(root+'/rows',{values:{[field.id]:samples(1)}});
  const path = root+'/rows/'+row.id+'/cells/';
  const cell = path+field.id;
  for (let v=2; v<=interval+3; ++v) await setReading(app,token,cell,v-1,v);
  await setReading(app,token,path+optional.id,0,7);
  const history = await request(app,'GET',cell,token);
  assert.equal(history.version,interval+3);
  for (const step of history.history) assert.deepEqual(step.state.value,samples(step.version));
  const cached = await store.pool.query(
    'SELECT version,transition FROM pims_cell_versions WHERE field_id=$1 ORDER BY version',[field.id]);
  assert.deepEqual(cached.rows.filter(r=>r.transition.state).map(r=>r.version),[1,interval+1]);
  assert.equal(cached.rows.filter(r=>r.transition.delta).length,interval+1);
  const reopened=await start(workspace,'owner',types);
  for (const v of [1,2,interval,interval+1,interval+3]) {
    assert.deepEqual((await request(reopened.app,'GET',cell+'/versions/'+v,token)).state.value,samples(v));
  }
  await request(app,'GET',cell+'/versions/99',token,undefined,404);
  const manifest = await request(app,'GET','/v1/workspace/export',token);
  const target=await (await isolatedStore(t))(workspace,'new-owner',types);
  const dest=await session(target.app,'new-owner');
  await t.test('HISTORY-01 and SYNC-01 reject missing events and preserve the destination', async () => {
    const before = await request(target.app,'GET','/v1/workspace/export',dest);
    for (const damage of [
      table=>{table.changes=[];},
      table=>{table.changes.shift();},
      table=>{table.changes=table.changes.filter(c=>c.event.kind!=='row');},
      table=>{table.changes=[];table.changeCount=0;},
      table=>{
        table.changes=table.changes.filter(c=>c.event.kind!=='cell');
        table.changeCount=table.changes.length;
      }
    ]) {
      const broken = structuredClone(manifest);
      damage(broken.tables[0]);
      await request(target.app,'POST','/v1/workspace/import',dest,broken,400);
      assert.deepEqual(await request(target.app,'GET','/v1/workspace/export',dest),before);
    }
  });
  for (const damage of [
    m=>{m.format='pims.workspace.v2';},
    m=>{delete m.tables[0].rows[0].histories;},
    m=>{m.tables[0].rows[0].histories.pop();},
    m=>{m.tables[0].rows[0].values[field.id]=samples(-1);},
    m=>{m.tables[0].rows[0].histories[0].entries[0].transition.kind='unrecognized';},
    m=>{m.tables[0].rows[0].histories[0].entries[2].transition.delta[0]=-1;}
  ]) {
    const broken=structuredClone(manifest);
    damage(broken);
    await request(target.app,'POST','/v1/workspace/import',dest,broken,400);
    assert.deepEqual((await request(target.app,'GET','/v1/tables',dest)).tables,[]);
  }
  await request(target.app,'POST','/v1/workspace/import',dest,manifest,201);
  const restored=await request(target.app,'GET',cell,dest);
  assert.deepEqual(restored.history,history.history);
  assert.deepEqual(restored.state,history.state);
  assert.deepEqual(restored.proposals,history.proposals.map(p=>({...p,mine:false})));
  await setReading(target.app,dest,cell,interval+3,interval+4);
  assert.equal((await request(target.app,'GET',cell,dest)).version,interval+4);
});

test('PORT-01 bootstrap rejects ambiguous field keys without changing stored data', async t=>{
  const {types}=readings();
  const {app,store}=await (await isolatedStore(t))(randomUUID(),'owner',types);
  const token=await session(app,'owner');
  const table=await request(app,'POST','/v1/tables',token,{name:'Telemetry'},201);
  const field=await addReadingField(app,token,table.id,'Samples');
  const url='/v1/tables/'+table.id+'/rows';
  const row=await request(app,'POST',url,token,{values:{[field.id]:[1]}},201);
  const cells={[field.id]:[1],['urn:uuid:'+field.id.toUpperCase()]:[2]};
  await store.pool.query('UPDATE pims_rows SET cells=$1 WHERE id=$2',[cells,row.id]);
  await assert.rejects(store.bootstrap('owner'),/Ambiguous field IDs/);
  assert.deepEqual((await store.pool.query('SELECT cells FROM pims_rows WHERE id=$1',[row.id])).rows[0].cells,cells);
});

test('ACCESS-01 upgrade restricts earlier elevated grants and preserves bound cell history', async t=>{
  const {types}=readings();
  const {app,store}=await (await isolatedStore(t))(randomUUID(),'owner',types);
  const token=await session(app,'owner'), guest=await session(app,'other');
  const table=await request(app,'POST','/v1/tables',token,{name:'Upgrade'},201);
  const root='/v1/tables/'+table.id;
  const field=await addReadingField(app,token,table.id,'Samples');
  await request(app,'PUT',root+'/grants',token,{subject:'other'});
  const row=await request(app,'POST',root+'/rows',token,{values:{[field.id]:[1]}},201);
  const path=root+'/rows/'+row.id+'/cells/'+field.id;
  const saved=await request(app,'GET',path,token);
  await store.pool.query(`ALTER TABLE pims_grants DROP CONSTRAINT pims_grants_permission_check;
    UPDATE pims_grants SET permission='review';
    UPDATE pims_format SET version=2`);
  await assert.rejects(store.ready(),/Unsupported/);
  await store.bootstrap('owner');
  await store.bootstrap('owner');
  assert.equal((await request(app,'GET',root,guest)).access,'read');
  await request(app,'POST',path+'/decisions',guest,{
    action:'approve',proposalId:randomUUID(),revision:1,headVersion:1},403);
  await assert.rejects(store.pool.query('DELETE FROM pims_rows WHERE id=$1',[row.id]),{code:'23503'});
  assert.deepEqual(await request(app,'GET',path,token),saved);
});

test('HISTORY-01 PORT-01 preserve initialized cells when the recorded stream begins later', async t => {
  const {types} = readings();
  const workspace = randomUUID();
  const {app,store} = await (await isolatedStore(t))(workspace,'owner',types);
  const owner = await session(app,'owner');
  const table = await request(app,'POST','/v1/tables',owner,{name:'Readings'},201);
  const field = await addReadingField(app,owner,table.id,'Samples');
  const path = '/v1/tables/'+table.id+'/rows';
  const row = await request(app,'POST',path,owner,{values:{[field.id]:[7]}},201);
  // An earlier API 2 import initialized v1 without generating public row events.
  await store.pool.query('DELETE FROM pims_changes WHERE table_id=$1',[table.id]);
  await setReading(app,owner,path+'/'+row.id+'/cells/'+field.id,1,8);
  const exported = await request(app,'GET','/v1/workspace/export',owner);
  const transferred = exported.tables[0];
  assert.equal(transferred.rows[0].histories[0].version,2);
  assert.deepEqual(transferred.changes.map(c=>c.event.kind),['submitted','cell','applied']);
  const target = await (await isolatedStore(t))(workspace,'next',types);
  const next = await session(target.app,'next');
  await request(target.app,'POST','/v1/workspace/import',next,exported,201);
  assert.deepEqual(await request(target.app,'GET','/v1/workspace/export',next),exported);
});
