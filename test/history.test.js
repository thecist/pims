import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {isolatedStore, request, session} from './support.js';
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

test('text PATCH keeps version history across checkpoints, restart and a full export and import', async t => {
  const start = await isolatedStore(t), workspace = randomUUID();
  const {app,store}=await start(workspace,'owner');
  const token = await session(app,'owner');
  const post = (path,payload)=>request(app,'POST',path,token,payload,201);
  const table = await post('/v1/tables',{name:'Text'});
  const root = '/v1/tables/'+table.id;
  const field = await post(root+'/fields',{name:'Article'});
  const optional = await post(root+'/fields',{name:'Later'});
  const text = i => 'A'.repeat(500)+' ✨ '+i+' B'.repeat(500);
  const values = i => ({[field.id]:text(i)});
  const row = await post(root+'/rows',{values:values(1)});
  const path = root+'/rows/'+row.id;
  const cell = path+'/cells/'+field.id;
  const patch = values=>request(app,'PATCH',path,token,{values});
  for (let v=2; v<=interval+3; ++v) await patch(values(v));
  await patch(values(interval+3));
  await patch({[optional.id]:'first'});
  const history = await request(app,'GET',cell,token);
  assert.equal(history.version,interval+3);
  for (const step of history.history) assert.equal(step.state.value,text(step.version));
  const cached = await store.pool.query(
    'SELECT version,transition FROM pims_cell_versions WHERE field_id=$1 ORDER BY version',[field.id]);
  assert.deepEqual(cached.rows.filter(r=>r.transition.state).map(r=>r.version),[1,interval+1]);
  assert.equal(cached.rows.filter(r=>r.transition.delta).length,interval+1);
  const reopened=await start(workspace,'owner');
  for (const v of [1,2,interval,interval+1,interval+3]) {
    assert.equal((await request(reopened.app,'GET',cell+'/versions/'+v,token)).state.value,text(v));
  }
  await request(app,'GET',cell+'/versions/99',token,undefined,404);
  await request(app,'POST',cell+'/proposals',token,
    {proposalId:randomUUID(),revision:1,baseVersion:0,initialize:'bypass'},400);
  const manifest = await request(app,'GET','/v1/workspace/export',token);
  const target=await (await isolatedStore(t))(workspace,'new-owner');
  const dest=await session(target.app,'new-owner');
  await t.test('HISTORY-01 and SYNC-01 reject missing public events and preserve the destination', async () => {
    const before = await request(target.app,'GET','/v1/workspace/export',dest);
    for (const damage of [
      table=>{table.changes=[];},
      table=>{table.changes.shift();},
      table=>{table.changes=[];table.changeCount=0;}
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
    m=>{m.tables[0].rows[0].values[field.id]='out of sync';},
    m=>{m.tables[0].rows[0].histories[0].entries[2].transition.delta[0]=-1;}
  ]) {
    const broken=structuredClone(manifest);
    damage(broken);
    await request(target.app,'POST','/v1/workspace/import',dest,broken,400);
    assert.deepEqual((await request(target.app,'GET','/v1/tables',dest)).tables,[]);
  }
  await request(target.app,'POST','/v1/workspace/import',dest,manifest,201);
  assert.deepEqual(await request(target.app,'GET',cell,dest),history);
  await request(target.app,'PATCH',path,dest,{values:values(interval+4)});
  assert.equal((await request(target.app,'GET',cell,dest)).version,interval+4);
});

test('HISTORY-01 text uses the original Unicode length limit on write and restore', async t => {
  const start=await isolatedStore(t), workspace=randomUUID();
  const {app,store}=await start(workspace,'owner');
  const token=await session(app,'owner');
  const post=(url,body,status=201)=>request(app,'POST',url,token,body,status);
  const table=await post('/v1/tables',{name:'Books'});
  const root='/v1/tables/'+table.id;
  const field=await post(root+'/fields',{name:'Title'});
  const text='📚'.repeat(65536);
  const rowId=randomUUID();
  await store.pool.query('INSERT INTO pims_rows VALUES ($1,$2,$3)',[rowId,table.id,{[field.id]:text}]);
  await store.pool.query('UPDATE pims_format SET version=1');
  await store.bootstrap('owner');
  const original=await request(app,'GET','/v1/workspace/export',token);
  const target=await (await isolatedStore(t))(workspace,'owner');
  const dest=await session(target.app,'owner');
  await request(target.app,'POST','/v1/workspace/import',dest,original,201);
  assert.deepEqual(await request(target.app,'GET','/v1/workspace/export',dest),original);
  const patch=value=>({values:{[field.id]:value}});
  await post(root+'/rows',patch(text+'a'),400);
  assert.deepEqual(await request(app,'GET','/v1/workspace/export',token),original);
  await post(root+'/rows',patch(text));
});

test('PORT-01 mixed-case text baselines survive upgrade and duplicate spellings roll back', async t => {
  const start=await isolatedStore(t), workspace=randomUUID();
  const {app,store}=await start(workspace,'owner');
  const token=await session(app,'owner');
  const table=await request(app,'POST','/v1/tables',token,{name:'Legacy'},201);
  const root='/v1/tables/'+table.id;
  const field=await request(app,'POST',root+'/fields',token,{name:'Title'},201);
  const key=field.id.toUpperCase();
  const row=randomUUID();
  await store.pool.query('INSERT INTO pims_rows VALUES ($1,$2,$3)',[row,table.id,{[key]:'Kept'}]);
  await store.pool.query('UPDATE pims_format SET version=1');
  await store.bootstrap('owner');
  const path=root+'/rows/'+row;
  const cell=path+'/cells/'+field.id;
  const first=await request(app,'GET',cell,token);
  assert.equal(first.history[0].kind,'baseline');
  assert.equal(first.state.value,'Kept');
  await request(app,'PATCH',path,token,{values:{[field.id]:'Second'}});
  const baseline=await request(app,'GET',cell+'/versions/1',token);
  assert.equal(baseline.state.value,'Kept');
  const missed=randomUUID();
  await store.pool.query('INSERT INTO pims_rows VALUES ($1,$2,$3)',[missed,table.id,{[key]:'Missed'}]);
  await store.bootstrap('owner');
  await store.bootstrap('owner');
  const saved=await request(app,'GET','/v1/workspace/export',token);
  const copy=saved.tables[0].rows.find(r=>r.id===missed);
  assert.equal(copy.histories[0].version,1);
  assert.equal(copy.histories[0].entries[0].transition.kind,'baseline');
  await store.pool.query('INSERT INTO pims_rows VALUES ($1,$2,$3)',
    [randomUUID(),table.id,{[key]:'First',[field.id]:'Other'}]);
  await store.pool.query('UPDATE pims_format SET version=2');
  await assert.rejects(store.bootstrap('owner'),/ambiguous/i);
  assert.equal((await store.pool.query('SELECT version FROM pims_format')).rows[0].version,2);
  assert.equal((await store.pool.query('SELECT count(*)::int AS n FROM pims_cell_versions')).rows[0].n,3);
});

test('upgrade labels existing text as a baseline and downgrades earlier elevated grants', async t => {
  const start = await isolatedStore(t), workspace = randomUUID();
  const {app,store}=await start(workspace,'owner');
  const token = await session(app,'owner'), guest = await session(app,'other');
  const table = await request(app,'POST','/v1/tables',token,{name:'Upgrade'},201);
  const root = '/v1/tables/'+table.id;
  const field = await request(app,'POST',root+'/fields',token,{name:'Label'},201);
  await request(app,'PUT',root+'/grants',token,{subject:'other'});
  const row = randomUUID();
  // Simulate the older on-disk layout in this disposable schema.
  await store.pool.query('INSERT INTO pims_rows VALUES ($1,$2,$3)',[row,table.id,{[field.id]:'known'}]);
  await store.pool.query(`ALTER TABLE pims_grants DROP CONSTRAINT pims_grants_permission_check;
    UPDATE pims_grants SET permission='review';
    UPDATE pims_format SET version=2`);
  await assert.rejects(store.ready(),/Unsupported/);
  await store.bootstrap('owner');
  await store.bootstrap('owner');
  const path=root+'/rows/'+row+'/cells/'+field.id;
  assert.equal((await request(app,'GET',root,guest)).access,'read');
  const saved=await request(app,'GET',path,token);
  assert.equal(saved.version,1);
  assert.equal(saved.history[0].kind,'baseline');
  assert.equal(saved.state.value,'known');
  await request(app,'POST',path+'/decisions',guest,{
    action:'approve',proposalId:randomUUID(),revision:1,headVersion:1},403);
  await assert.rejects(store.pool.query('DELETE FROM pims_rows WHERE id=$1',[row]),{code:'23503'});
  assert.deepEqual(await request(app,'GET',path,token),saved);
});
