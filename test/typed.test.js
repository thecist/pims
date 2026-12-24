import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isolatedStore, nullable, request, session, grantRead, revokeRead } from './support.js';
import { loadTypes } from '../host/types/registry.js';
import { PostgresStore } from '../host/store.js';

const pinOf = ({ id, version, digest, manifestDigest }) => ({ id, version, digest, manifestDigest });
const proposal = (baseVersion, ...inputs) => ({ proposalId: randomUUID(), revision: 1, baseVersion, inputs });
const decide = (p, headVersion, action = 'approve', extra = {}) =>
  ({ proposalId: p.proposalId, revision: p.revision, headVersion, action, ...extra });

async function setup(t, types) {
  const start = await isolatedStore(t);
  const workspace = randomUUID();
  const {app,store} = await start(workspace, 'owner', types);
  const owner = await session(app, 'owner');
  const reader = await session(app, 'reader');
  const bystander = await session(app, 'projects-api');
  const table = await request(app, 'POST', '/v1/tables', owner, {name: 'Changes'}, 201);
  const base = '/v1/tables/' + table.id;
  const grant = subject => grantRead(app,base,owner,subject);
  await grant('reader');
  await grant('projects-api');
  const call = (method, path, bearer = owner, body, status) =>
    request(app, method, base + path, bearer, body, status);
  const field = (name, pin, settings = {}, required = false, approval = 'manual', status = 201) =>
    call('POST', '/fields', owner, { name, binding: {pin, settings, required, approval} }, status);
  const revoke = id => revokeRead(app,base,owner,id);
  return {app, store, start, workspace, tableId: table.id, owner, reader, bystander, call, field, grant, revoke};
}

test('FIELD-02 denies new unbound fields without changing the catalog or history', async t => {
  const {pin, types} = nullable();
  const {call, app, owner, reader, field} = await setup(t, types);
  const snapshot = () => request(app, 'GET', '/v1/workspace/export', owner);
  const before = await snapshot();
  await call('POST', '/fields', owner, {name:'Unbound'}, 400);
  await call('POST', '/fields', owner, {name:'Incomplete', binding:{pin}}, 400);
  const binding = {pin, settings:{}, required:false, approval:'manual'};
  await call('POST', '/fields', owner, {name:'Unknown', binding:{
    ...binding, pin:{...pin,manifestDigest:pin.id}
  }}, 400);
  await call('POST', '/fields', reader, {name:'Denied', binding}, 403);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual((await field('Bound', pin)).typeRef, binding);
});

test('REVIEW-02 portable receipts and automatic initialization survive mixed-case UUIDs', async t => {
  const {pin,types} = nullable();
  const {call,owner,field,app,store,workspace} = await setup(t,types);
  const opt = await field('Nullable',pin,{},false,'automatic');
  const row = await call('POST','/rows',owner,{values:{}},201);
  const path = '/rows/'+row.id+'/cells/'+opt.id;
  const alternate = '/rows/'+row.id.toUpperCase()+'/cells/'+opt.id.toUpperCase();
  const init = {proposalId:randomUUID(),revision:1,baseVersion:0,initialize:null};
  const first = await call('POST',alternate+'/proposals',owner,{...init,proposalId:init.proposalId.toUpperCase()});
  assert.equal(first.decision.outcome,'applied');
  assert.deepEqual((await call('GET',path)).state,{present:true,value:null});
  assert.deepEqual(await call('POST',path+'/proposals',owner,init),first);
  const snapshot = await request(app,'GET','/v1/workspace/export',owner);
  const table = snapshot.tables[0];
  assert.deepEqual(table.rows[0].values,{[opt.id]:null});
  const duplicate = {[opt.id]:null,[opt.id.toUpperCase()]:null};
  await call('POST','/rows',owner,{values:duplicate},400);
  assert.deepEqual(await request(app,'GET','/v1/workspace/export',owner),snapshot);
  // Simulate case variants already persisted by the previous host.
  await store.pool.query('UPDATE pims_rows SET cells=$2 WHERE id=$1',[row.id,{[opt.id.toUpperCase()]:null}]);
  await store.pool.query(`UPDATE pims_proposals SET submission=jsonb_set(submission,'{request,proposalId}',to_jsonb(upper(proposal_id::text)))`);
  await store.pool.query(`UPDATE pims_changes SET event=jsonb_set(event,'{fieldId}',to_jsonb(upper(event->>'fieldId'))) WHERE event ? 'fieldId'`);
  assert.deepEqual(await request(app,'GET','/v1/workspace/export',owner),snapshot);
  assert.deepEqual(await call('POST',path+'/proposals',owner,init),first);
  const target = await (await isolatedStore(t))(workspace,'owner',types);
  const dest = await session(target.app,'owner');
  const alternateSnapshot = JSON.parse(JSON.stringify(snapshot).replaceAll(opt.id,opt.id.toUpperCase()));
  await request(target.app,'POST','/v1/workspace/import',dest,alternateSnapshot,201);
  assert.deepEqual(await request(target.app,'GET','/v1/workspace/export',dest),snapshot);
  await call('POST',path+'/proposals',owner,{proposalId:randomUUID(),revision:1,baseVersion:1,clear:true});
  assert.deepEqual((await call('GET','/rows')).rows[0].values,{});
});

test('null is a present value, empty is distinct, and direct writes cannot bypass review', async t => {
  const {pin,types} = nullable();
  const {call, owner, reader, field, start, workspace, app} = await setup(t, types);
  const req = await field('Required', pin, {}, true);
  const opt = await field('Optional', pin);
  const sibling = await field('Sibling', pin);
  for (const values of [{}, {[req.id]:false}, {[req.id]:null,[sibling.id]:false}]) {
    await call('POST','/rows',owner,{values},400);
  }
  const values = {[req.id]:null, [sibling.id]:null};
  const row = await call('POST','/rows',owner,{values},201);
  assert.deepEqual(row.values, values);
  const path = '/rows/'+row.id;
  const cell = path+'/cells/'+opt.id;
  await field('Too late',pin,{},true,'manual',409);
  const before = await request(app,'GET','/v1/workspace/export',owner);
  await call('PATCH',path,owner,{values:{[opt.id]:null}},404);
  assert.deepEqual(await request(app,'GET','/v1/workspace/export',owner),before);
  assert.equal((await call('GET',cell)).state.present,false);
  const initialize = {proposalId:randomUUID(), revision:1,baseVersion:0,initialize:null};
  await call('POST',cell+'/proposals',reader,initialize,403);
  await call('POST',cell+'/proposals',owner,initialize);
  await call('POST',cell+'/decisions',owner,decide(initialize,0));
  assert.equal((await call('GET','/rows')).rows[0].values[opt.id], null);
  const clear = { proposalId:randomUUID(), revision:1, baseVersion:1, clear:true };
  await call('POST',path+'/cells/'+req.id+'/proposals',owner,clear,400);
  await call('POST',cell+'/proposals',reader,clear,403);
  await call('POST',cell+'/proposals',owner,clear);
  await call('POST',cell+'/decisions',owner,decide(clear,1));
  assert.equal(Object.hasOwn((await call('GET','/rows')).rows[0].values,opt.id),false);
  assert.equal((await call('GET',cell)).version,2);
  const returned = {...initialize, proposalId:randomUUID(), baseVersion:2};
  await call('POST',cell+'/proposals',owner,returned);
  await call('POST',cell+'/decisions',owner,decide(returned,2,'return'));
  assert.equal((await call('GET',cell)).version,2);
  const snapshot = await request(app,'GET','/v1/workspace/export',owner);
  assert.equal(snapshot.format,'pims.workspace.v3');
  const target = await (await isolatedStore(t))(workspace,'owner',types);
  const dest = await session(target.app,'owner');
  await t.test('REVIEW-04 restore rejects extra decision targets and unoffered choices',async () => {
    const before = await request(target.app,'GET','/v1/workspace/export',dest);
    for (const extra of [{target:123},{choiceId:'unsolicited'},{unexpected:true}]) {
      const broken = structuredClone(snapshot);
      const history = broken.tables[0].rows[0].histories.find(h=>h.fieldId===opt.id);
      const result = history.proposals.find(p=>p.decision.outcome==='applied');
      Object.assign(result.decision.request,extra);
      await request(target.app,'POST','/v1/workspace/import',dest,broken,400);
      assert.deepEqual(await request(target.app,'GET','/v1/workspace/export',dest),before);
    }
  });
  await t.test('HISTORY-01 and SYNC-01 require the complete ordered proposal events before restore', async () => {
    const before = await request(target.app,'GET','/v1/workspace/export',dest);
    for (const damage of [
      events => events.splice(events.findIndex(e => e.event.kind === 'submitted'),1),
      events => events.splice(events.findIndex(e => e.event.kind === 'cell'),1),
      events => events.splice(events.findIndex(e => e.event.kind === 'applied'),1),
      events => events.splice(events.findIndex(e => e.event.kind === 'return'),1),
      events => events.push(events.find(e => e.event.kind === 'submitted')),
      events => events.reverse(),
      events => { events.find(e => e.event.kind === 'applied').author = null; },
      events => { events.find(e => e.event.kind === 'cell').event.version++; }
    ]) {
      const broken = structuredClone(snapshot);
      damage(broken.tables[0].changes);
      await request(target.app,'POST','/v1/workspace/import',dest,broken,400);
      assert.deepEqual(await request(target.app,'GET','/v1/workspace/export',dest),before);
    }
  });
  await request(target.app,'POST','/v1/workspace/import',dest,snapshot,201);
  assert.deepEqual(await request(target.app,'GET','/v1/workspace/export',dest),snapshot);
  const restoredPath = '/v1/tables/'+snapshot.tables[0].id+cell;
  const original = await call('GET',cell);
  // The destination has a different issuer, even though the username matches.
  assert.deepEqual(await request(target.app,'GET',restoredPath,dest),
    {...original, proposals:original.proposals.map(p=>({...p,mine:false}))});
  assert.deepEqual((await request(target.app,'GET',restoredPath+'/versions/1',dest)).state,
    {present:true,value:null});
  assert.deepEqual((await call('GET',path+'/cells/'+sibling.id)).history.map(h=>h.state.value),[null]);
  for (const url of [path,'']) await call('DELETE',url,owner,undefined,404);
  assert.deepEqual(await request(app,'GET','/v1/workspace/export',owner),snapshot);
});

test('TYPE-04 invalid configuration, values and merge results leave persisted history unchanged', async t => {
  const pin = { id: 'sha256:' + '1'.repeat(64), version:'2.0.0', digest:'sha256:' + '2'.repeat(64),
    manifestDigest: 'sha256:' + '3'.repeat(64) };
  const $schema = 'https://json-schema.org/draft/2020-12/schema';
  const settingsSchema = { $schema, type:'object', properties:{}, additionalProperties:false };
  const types = {
    receipt: { packages: [{...pin, name:'counter', apiVersion:'2.0.0', settingsSchema}] },
    run(_pin, op, a, b) {
      if (op === 'describe') return { $schema, type:'integer', maximum:5 };
      if (op === 'validate') return true; // A faulty type ignores its own declared limit.
      if (op === 'interpret') return b;
      if (op === 'apply') return a + b;
      if (op === 'merge') return {kind:'Apply', effectiveEdits:[1], extra:true};
      throw Error(op);
    }
  };
  const {app, call, owner, field} = await setup(t, types);
  const snapshot = () => request(app, 'GET', '/v1/workspace/export', owner);
  const initial = await snapshot();
  await field('Invalid', pin, {undeclared:1}, false, 'automatic', 400);
  assert.deepEqual(await snapshot(), initial);
  const counter = await field('Count', pin, {}, true, 'automatic');
  const beforeRow = await snapshot();
  await call('POST', '/rows', owner, {values:{[counter.id]:6}}, 400);
  assert.deepEqual(await snapshot(), beforeRow);
  const row = await call('POST', '/rows', owner, {values:{[counter.id]:1}}, 201);
  const path = '/rows/' + row.id + '/cells/' + counter.id;
  const beforeProposal = await snapshot();
  await call('POST', path + '/proposals', owner, proposal(1, 1), 400);
  assert.deepEqual(await snapshot(), beforeProposal);
  assert.equal((await call('GET', path)).version, 1);
});

const installation = process.env.PIMS_TEST_TYPES;
test('signed Duration and TagSet reconcile against PostgreSQL history and exact revisions',
  { skip: !installation && 'Supply the independent test installation and fingerprint.' }, async t => {
  assert.ok(process.env.PIMS_TEST_FINGERPRINT);
  const types = await loadTypes(installation,process.env.PIMS_TEST_FINGERPRINT);
  const {app, store, owner, reader, bystander, call, field, grant, revoke, start, workspace} = await setup(t,types);
  await request(app,'GET','/v1/types',undefined,undefined,401);
  const catalog = (await request(app,'GET','/v1/types',owner)).packages;
  const duration = pinOf(catalog.find(p=>p.name==='duration' && p.apiVersion==='2.0.0'));
  const tag = pinOf(catalog.find(p=>p.name==='tag-set' && p.apiVersion==='2.0.0'));
  assert.ok(catalog.every(p => p.apiVersion === '2.0.0'));
  await field('Wrong',{...tag,digest:duration.digest},{},false,'manual',400);
  await field('Bad limits',duration,{maxSeconds:-1},false,'manual',400);
  const limit = await request(app,'POST','/v1/types/describe',owner,{pin:duration,settings:{maxSeconds:0}});
  assert.equal(limit.valueSchema.properties.seconds.maximum,0);
  const d = await field('Time',duration,{maxSeconds:5000},true);
  const tags = await field('Tags',tag,{maxTags:3,allowedTags:['bug','urgent','work']});
  const auto = await field('Automatic',duration,{},false,'automatic');
  assert.equal((await call('GET','')).fields[0].valueSchema.properties.seconds.maximum,5000);
  const values = {[d.id]:{seconds:900},[tags.id]:['bug'],[auto.id]:{seconds:0}};
  await call('POST','/rows',owner,{values:{...values,[tags.id]:['unknown']}},400);
  const row = await call('POST','/rows',owner,{values},201);
  const root = '/rows/'+row.id+'/cells/';
  const path = root+d.id;
  const submit = (p, expected=200, token=owner, url=path) => call('POST',url+'/proposals',token,p,expected);
  const review = (p, expected=200, token=owner, url=path) => call('POST',url+'/decisions',token,p,expected);
  const initial = (await call('GET','/changes')).nextCursor;
  const p1 = proposal(1,'+1m');
  for (const access of ['propose','review','owner']) {
    await call('POST','/sharing-requests',owner,
      {action:'grant',grants:[{subject:'projects-api',permission:access,expiresAt:null}],useBefore:null},400);
  }
  await submit(p1,403,bystander);
  await submit(p1,403,reader);
  await submit(p1);
  await submit({...p1,inputs:['+2m']},409);
  assert.equal((await call('GET',path)).version,1);
  assert.equal((await call('GET','/changes?after='+initial,bystander)).changes.length,0);
  assert.equal((await call('GET','/changes?after='+initial)).changes[0].kind,'submitted');
  await review(decide(p1,1),403,reader);
  const first = await review(decide(p1,1));
  assert.deepEqual(await review(decide(p1,1)),first);
  assert.deepEqual(await submit(p1),first);
  const a = proposal(2,'+1m'), b = proposal(2,'+3m');
  await Promise.all([submit(a),submit(b)]);
  await review(decide(a,2));
  await review(decide(b,2),409);
  const v4 = await review(decide(b,3));
  assert.equal(v4.decision.version,4);
  assert.equal(v4.submission.request.baseVersion,2);
  assert.deepEqual(v4.submission.proposed.value,{seconds:1140});
  const current = await call('GET',path);
  assert.deepEqual(current.state.value,{seconds:1200});
  assert.deepEqual(current.history[3].effectiveEdits,[{kind:'MinutesAdded',minutes:3}]);
  const times = proposal(4,'*2'), later=proposal(4,'+1m');
  await submit(times); await review(decide(times,4));
  assert.equal((await submit(later)).preview.kind,'NeedsReview');
  await review(decide(later,5),409);
  await review(decide(later,5,'choose',{choiceId:'unknown'}),400);
  await review(decide(later,5,'choose',{choiceId:'add'}));
  assert.equal((await call('GET',path)).state.value.seconds,2460);
  const tagPath = root+tags.id;
  const remove=proposal(1,{kind:'TagsChanged',remove:['bug'],add:[]});
  await submit(remove,200,owner,tagPath);
  await review(decide(remove,1),200,owner,tagPath);
  const keep=proposal(1,'bug','urgent');
  const partial=await submit(keep,200,owner,tagPath);
  assert.deepEqual(partial.preview.unresolvedIndices,[0]);
  await review(decide(keep,2),200,owner,tagPath);
  const resolved=await call('GET',tagPath);
  assert.deepEqual(resolved.state.value,['urgent']);
  assert.equal(resolved.proposals.length,2);
  assert.equal(resolved.history[2].effectiveEdits.length,1);
  assert.equal((await call('GET',tagPath,bystander)).proposals.length,0);
  const withdrawn=proposal(6,'+1m');
  await submit(withdrawn);
  const newer = {...withdrawn,revision:2,inputs:['+2m']};
  await submit(newer);
  await review(decide(withdrawn,6),409);
  await review(decide(newer,6,'withdraw'),200,owner);
  assert.equal((await call('GET',path)).version,6);
  const returned = proposal(6,'+1m');
  await submit(returned);
  await review(decide(returned,6,'return',{reason:'Please check the units.'}));
  assert.equal((await call('GET',path,reader)).version,6);
  const revised = {...returned,revision:2,inputs:['+2m']};
  await submit(revised);
  await review(decide(revised,6,'reject'));
  await submit({...revised,revision:3},409);
  const replacement = proposal(4,'+1m');
  assert.equal((await submit(replacement)).preview.kind,'NeedsReview');
  const beforeDenials = await request(app,'GET','/v1/workspace/export',owner);
  for (const user of [owner,bystander]) {
    await review(decide(replacement,6,'replace',{target:{seconds:2300}}),400,user);
    await review(decide(replacement,6,'acceptProposed',{target:{seconds:2300}}),400,user);
  }
  await review(decide(replacement,6,'acceptProposed'),403,bystander);
  assert.deepEqual(await request(app,'GET','/v1/workspace/export',owner),beforeDenials);
  assert.equal((await call('GET',path)).version,6);
  const resolution = await review(decide(replacement,6,'acceptProposed'));
  await review(decide(replacement,6,'acceptProposed'),403,reader);
  assert.equal(resolution.submission.proposed.value.seconds,1260);
  assert.deepEqual(resolution.decision.actor,resolution.author);
  const replaced = await call('GET',path);
  assert.equal(replaced.state.value.seconds,1260);
  assert.deepEqual(replaced.history[6].effectiveEdits,
    [types.run(duration,'diff',{seconds:2460},{seconds:1260})]);
  const withoutPins = new PostgresStore(store.config);
  try { await assert.rejects(withoutPins.ready(), /exact installed/); }
  finally { await withoutPins.close(); }
  const replacementHost = await start(workspace,'owner',types);
  const tables = (await request(replacementHost.app,'GET','/v1/tables',owner)).tables;
  const restored = await request(replacementHost.app,'GET','/v1/tables/'+tables[0].id+path,owner);
  assert.deepEqual(restored,replaced);
  const add=proposal(1,'+1m');
  const concurrent = await Promise.all([submit(add,200,owner,root+auto.id),submit(add,200,owner,root+auto.id)]);
  assert.deepEqual(concurrent[0],concurrent[1]);
  assert.equal((await call('GET',root+auto.id)).version,2);
  const waiting=proposal(7,'+1m');
  await submit(waiting);
  const g=await grant('reader');
  await review(decide(waiting,7),403,reader);
  await revoke(g.id);
  await call('GET','/changes',reader,undefined,404);
  await call('GET',path,reader,undefined,404);
  assert.equal((await store.pool.query('SELECT count(*)::int AS n FROM pims_cell_versions')).rows[0].n,12);

  // At rest the original request and interpretation are retained once. Cache
  // neither full base/proposed snapshots nor a duplicate review preview.
  const data = (await store.pool.query('SELECT submission,decision FROM pims_proposals')).rows;
  assert.ok(data.every(p => !('base' in p.submission) && !('proposed' in p.submission) && !p.decision?.preview));
  const preserve=proposal(4,'+1m');
  assert.equal((await submit(preserve)).preview.kind,'NeedsReview');
  await review(decide(preserve,7,'keep'));
  const kept = await call('GET',path);
  assert.deepEqual(kept.history.at(-1).effectiveEdits,[]);
  assert.deepEqual(kept.state,replaced.state);
  const snapshot = await request(app,'GET','/v1/workspace/export',owner);
  const target = await (await isolatedStore(t))(workspace,'owner',types);
  const dest = await session(target.app,'owner');
  const rootPath = '/v1/tables/'+tables[0].id;
  for (const damage of [
    entry => entry.entries.splice(1,1),
    entry => { entry.entries[1].transition.effectiveEdits[0].minutes = 10; },
    entry => { entry.proposals.find(p=>p.decision?.version === 4).submission.edits = []; },
    entry => { entry.proposals = []; }
  ]) {
    const broken = structuredClone(snapshot);
    damage(broken.tables[0].rows[0].histories.find(x=>x.fieldId===d.id));
    const result = await target.app.inject({method:'POST',url:'/v1/workspace/import',
      headers:{authorization:'Bearer '+dest},payload:broken});
    assert.ok([400,409].includes(result.statusCode),result.body);
    assert.deepEqual((await request(target.app,'GET','/v1/tables',dest)).tables,[]);
  }
  await request(target.app,'POST','/v1/workspace/import',dest,snapshot,201);
  assert.deepEqual(await request(target.app,'GET','/v1/workspace/export',dest),snapshot);
  for (const route of [path,tagPath,root+auto.id]) {
    const source = await call('GET',route);
    assert.deepEqual(await request(target.app,'GET',rootPath+route,dest),
      {...source,proposals:source.proposals.map(p=>({...p,mine:false}))});
  }
  assert.deepEqual((await request(target.app,'GET',rootPath+'/grants',dest)).grants,[]);
  const stranger = await session(target.app,'projects-api');
  await request(target.app,'GET',rootPath+path,stranger,undefined,404);
  const pending = (await call('GET',path)).proposals.find(p=>!p.decision);
  assert.equal(pending.proposalId,waiting.proposalId);
  assert.equal((await request(target.app,'GET',rootPath+path+'/versions/4',dest)).state.value.seconds,1200);
});

test('FIELD-05 rejects malformed or missing persisted bindings at startup, even without rows', async t => {
  const {pin,types} = nullable();
  const start = await isolatedStore(t);
  const {app,store} = await start(randomUUID(),'owner',types);
  const owner = await session(app,'owner');
  const table = await request(app,'POST','/v1/tables',owner,{name:'Catalog'},201);
  const binding = {pin,settings:{},required:false,approval:'manual'};
  const field = await request(app,'POST','/v1/tables/'+table.id+'/fields',owner,{name:'Option',binding},201);
  const replace = ref => store.pool.query('UPDATE pims_fields SET type_ref=$1::jsonb WHERE id=$2',
    [JSON.stringify(ref),field.id]);
  const stored = async () => (await store.pool.query('SELECT type_ref FROM pims_fields WHERE id=$1',[field.id])).rows[0].type_ref;
  for (const bad of [null, {}, {id:pin.id,version:pin.version}, {pin}, {...binding,required:'no'},
    {...binding,approval:'unknown'}, {...binding,pin:{...pin,digest:pin.id}},
    {...binding,pin:{...pin,unexpected:1}}, {...binding,settings:{unknown:1}}]) {
    await replace(bad);
    await assert.rejects(store.ready(),{status:400});
    assert.deepEqual(await stored(),bad);
    await request(app,'GET','/v1/tables/'+table.id,owner,undefined,400);
    await request(app,'POST','/v1/tables/'+table.id+'/rows',owner,{values:{}},400);
    assert.deepEqual(await stored(),bad);
  }
  await replace(binding);
  await store.ready();
  assert.deepEqual(await request(app,'GET','/v1/tables/'+table.id+'/rows',owner),{rows:[]});
  const row = await request(app,'POST','/v1/tables/'+table.id+'/rows',owner,{values:{[field.id]:null}},201);
  const snapshot = () => request(app,'GET','/v1/workspace/export',owner);
  const before = await snapshot();
  const cell='/v1/tables/'+table.id+'/rows/'+row.id+'/cells/'+field.id;
  await replace({pin});
  await request(app,'GET',cell,owner,undefined,400);
  await request(app,'GET',cell+'/versions/1',owner,undefined,400);
  await request(app,'POST',cell+'/proposals',owner,
    {proposalId:randomUUID(),revision:1,baseVersion:1,clear:true},400);
  await request(app,'GET','/v1/workspace/export',owner,undefined,400);
  await replace(binding);
  assert.deepEqual(await snapshot(),before);
});

test('FIELD-05 PORT-01 importing an invalid field rolls back the complete manifest', async t => {
  const {pin,types} = nullable();
  const workspace = randomUUID();
  const {app} = await (await isolatedStore(t))(workspace,'owner',types);
  const owner = await session(app,'owner');
  const table = await request(app,'POST','/v1/tables',owner,{name:'Source'},201);
  const binding = {pin,settings:{},required:false,approval:'manual'};
  await request(app,'POST','/v1/tables/'+table.id+'/fields',owner,{name:'First',binding},201);
  await request(app,'POST','/v1/tables/'+table.id+'/fields',owner,{name:'Second',binding},201);
  const manifest = await request(app,'GET','/v1/workspace/export',owner);
  const target = await (await isolatedStore(t))(workspace,'next',types);
  const token = await session(target.app,'next');
  const snapshot = () => request(target.app,'GET','/v1/workspace/export',token);
  const before = await snapshot();
  for (const typeRef of [undefined, {}, {pin}, {id:pin.id,version:pin.version},
    {...binding,approval:'unsupported'}, {...binding,pin:{...pin,digest:pin.id}}]) {
    const broken=structuredClone(manifest);
    broken.tables[0].fields[1].typeRef=typeRef;
    await request(target.app,'POST','/v1/workspace/import',token,broken,400);
    assert.deepEqual(await snapshot(),before);
  }
  await request(target.app,'POST','/v1/workspace/import',token,manifest,201);
  assert.deepEqual(await snapshot(),manifest);
});
