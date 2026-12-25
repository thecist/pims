import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isolatedStore, session, request, allScopes, confirmSharing, linkData, grantRead, revokeRead } from './support.js';

async function setup(t) {
  const start = await isolatedStore(t);
  const workspace = randomUUID();
  const { app, store } = await start(workspace, 'owner');
  const owner = await session(app, 'owner');
  const reader = await session(app, 'ada');
  const create = name => request(app, 'POST', '/v1/tables', owner, { name }, 201);
  const table = await create('Inventory');
  const sibling = await create('Projects');
  const root = '/v1/tables/' + table.id;
  const changes = root + '/sharing-requests';
  const snapshot = async () => ({
    grants: await request(app, 'GET', root + '/grants', owner),
    data: await request(app, 'GET', '/v1/workspace/export', owner),
    events: await request(app, 'GET', root + '/changes', owner)
  });
  return { app, store, root, table, owner, reader, sibling, changes, snapshot, start, workspace };
}

test('AUTH-04/05 ordinary owner sessions cannot create grants, even after another exchange', async t => {
  const { app, root, owner, snapshot } = await setup(t);
  const before = await snapshot();
  for (const token of [owner, await session(app, 'owner')]) {
    const res = await app.inject({ method: 'PUT', url: root + '/grants',
      headers: { authorization: 'Bearer ' + token }, payload: { subject: 'ada' } });
    assert.ok([403,404].includes(res.statusCode), 'Unapproved direct grant returned ' + res.statusCode);
  }
  assert.deepEqual(await snapshot(), before);
});

test('AUTH-05 ordinary owner sessions cannot revoke an existing grant', async t => {
  const { app, store, root, table, owner, reader, snapshot } = await setup(t);
  const id = randomUUID();
  await store.pool.query('INSERT INTO pims_grants (id,table_id,issuer,subject) VALUES ($1,$2,$3,$4)',
    [id, table.id, store.config.identity.issuer, 'ada']);
  const before = await snapshot();
  const res = await app.inject({ method: 'DELETE', url: root + '/grants/' + id,
    headers: { authorization: 'Bearer ' + owner } });
  assert.ok([403,404].includes(res.statusCode), 'Unapproved revocation returned ' + res.statusCode);
  assert.deepEqual(await snapshot(), before);
  assert.equal((await request(app, 'GET', root, reader)).access, 'read');
});

const time = ms => new Date(Date.now() + ms).toISOString();
const read = (subject, expiresAt = null) => ({ subject, permission: 'read:view', effect:'allow', expiresAt });
const add = (...grants) => ({ action: 'grant', grants, useBefore: null });
const drop = (...grantIds) => ({ action: 'revoke', grantIds, useBefore: null });

test('AUTH-04/05 exact grants require independent confirmation and the original session', async t => {
  const { app, store, root, owner, reader, changes, sibling, snapshot } = await setup(t);
  const before = await snapshot();
  const scope = { ...add(read('ada'), read('jo', time(600000))), useBefore: time(90000) };
  const pending = await request(app, 'POST', changes, owner, scope, 201);
  const path = changes + '/' + pending.id;
  assert.equal(new URL(pending.approvalUrl).origin, 'https://approval.example.test');
  const status = () => request(app, 'GET', path, owner);
  const apply = (token, body, code) => request(app, 'POST', path + '/apply', token, body, code);
  assert.equal((await status()).status, 'pending');
  const other = await session(app, 'owner');
  await request(app, 'GET', path, other, undefined, 404);
  await request(app, 'POST', path + '/approve', owner, {}, 404);
  await request(app, 'POST', '/decision', owner, { id: pending.id, decision: 'approve' }, 404);
  await apply(owner, {}, 403);
  for (const changed of [{subject:'ada'}, {provider:'other'}, {digest:'changed'}]) {
    await confirmSharing(app,pending,'approve',403,changed);
  }
  const shown = linkData(pending);
  assert.deepEqual(shown.entries,scope.grants.map(g=>({account:'Account · '+g.subject,access:'ALLOW read:view',expires:g.expiresAt})));
  assert.equal(shown.resource.name, 'Inventory');
  assert.equal(shown.until, scope.useBefore);
  assert.equal(shown.account.issuer, store.config.identity.issuer);
  assert.equal((await status()).status, 'pending');
  await confirmSharing(app,pending);
  assert.equal((await status()).status, 'approved');
  await confirmSharing(app,pending,'approve',409);
  await apply(other, {}, 404);
  await request(app, 'POST', path.replace(root, '/v1/tables/' + sibling.id) + '/apply', owner, {}, 404);
  for (const change of [add(read('ada')), add(read('ada'), read('jo')), { useBefore: null },
    { action: 'revoke' }, { subject: 'eve' }, { permission: 'write' }]) {
    await apply(owner, change, 400);
  }
  assert.deepEqual(await snapshot(), before);
  const results = await Promise.all([1,2].map(() => app.inject({method:'POST',url:path+'/apply',
    headers:{authorization:'Bearer '+owner},payload:{}})));
  assert.deepEqual(results.map(r => r.statusCode).sort(), [200,409]);
  assert.equal((await status()).status, 'applied');
  const { grants } = await request(app,'GET',root+'/grants',owner);
  assert.deepEqual(grants.map(({ subject, permission,effect, expiresAt }) => ({ subject, permission,effect, expiresAt })), scope.grants);
  assert.equal((await request(app,'GET',root,reader)).access, 'read');
  await request(app,'GET','/v1/tables/'+sibling.id,reader,undefined,404);
  await request(app,'POST',root+'/rows',reader,{values:{}},403);
  await request(app,'POST',changes,reader,scope,403);
  const exported = JSON.stringify((await snapshot()).data);
  for (const secret of [pending.id, pending.approvalUrl, owner, reader, 'useBefore']) assert.ok(!exported.includes(secret));

  const revoke = await request(app,'POST',changes,owner,drop(grants[0].id),201);
  const remove = changes+'/'+revoke.id+'/apply';
  const after = await snapshot();
  await request(app,'POST',remove,owner,{},403);
  assert.deepEqual(await snapshot(), after);
  const view = linkData(revoke);
  assert.deepEqual(view.entries,[{account:'Account · ada',access:'ALLOW read:view',expires:null,reference:grants[0].id}]);
  await confirmSharing(app,revoke);
  await request(app,'POST',remove,owner,{},200);
  await apply(owner, {}, 409);
  await request(app,'GET',root,reader,undefined,404);
  assert.deepEqual((await request(app,'GET',root+'/grants',owner)).grants,[grants[1]]);
});

test('AUTH-05 malformed, expired, cancelled and out-of-scope requests never change sharing', async t => {
  const { app, store, root, owner, changes, sibling, snapshot } = await setup(t);
  const before = await snapshot();
  const scope = add(read('ada'));
  for (const bad of [add(), add(read('ada'),read('ada')), add(read('owner')),
    add({...read('ada'), permission:'edit'}), add(read('ada', time(-10000))),
    add(read('ada', '2028-02-31T00:00:00.000Z')), add({...read('ada'), group:'family'}),
    {...scope, useBefore:time(86400000)}, {...scope, useBefore:time(-2000)},
    {...scope, approved:true}, {...scope, link:true}, {...scope, action:'revoke'}]) {
    await request(app,'POST',changes,owner,bad,400);
  }
  await request(app,'POST',changes,await session(app,'owner','tables:read'),scope,403);
  await request(app,'POST',changes,await session(app,'owner',allScopes,sibling.id),scope,404);
  for (const decision of ['cancel','expire','logout','lost']) {
    const token = await session(app,'owner');
    const pending = await request(app,'POST',changes,token,scope,201);
    const {id} = pending;
    const path = changes+'/'+id;
    await confirmSharing(app,pending,decision==='cancel'?'cancel':'approve');
    if (decision==='cancel') await confirmSharing(app,pending,'approve',409);
    if (decision==='expire') {
      await store.pool.query("UPDATE pims_sharing_requests SET use_before=now()-interval '1 second' WHERE id=$1",[id]);
      assert.equal((await request(app,'GET',path,token)).status, 'expired');
    }
    if (decision==='logout') await request(app,'DELETE','/v1/session',token,undefined,204);
    if (decision==='lost') await store.pool.query("UPDATE pims_workspaces SET owner_subject='new'");
    await request(app,'POST',path+'/apply',token,{},decision==='logout'?401:decision==='lost'?404:409);
    if (decision==='lost') await store.pool.query("UPDATE pims_workspaces SET owner_subject='owner'");
    assert.deepEqual(await snapshot(),before);
  }
});

test('AUTH-03/05 a stale batch cannot restore or remove a newer grant, and failures roll back', async t => {
  const {app,store,owner,changes,root,reader,snapshot,start,workspace} = await setup(t);
  const pending = async input => {
    const p = await request(app,'POST',changes,owner,input,201);
    await confirmSharing(app,p);
    return changes+'/'+p.id+'/apply';
  };
  const first = await grantRead(app,root,owner,'ada');
  const restore = await pending(add(read('ada')));
  const remove = await pending(drop(first.id));
  const batch = await pending(add(read('another'),read('ada',time(60000))));
  const before = await snapshot();
  await request(app,'POST',batch,owner,{},409);
  assert.deepEqual(await snapshot(),before);
  await revokeRead(app,root,owner,first.id);
  await request(app,'POST',restore,owner,{},409);
  const next = await grantRead(app,root,owner,'ada',time(600000));
  assert.notEqual(first.id,next.id);
  await request(app,'POST',remove,owner,{},409);
  const replacement = await start(workspace,'owner');
  assert.equal((await request(replacement.app,'GET',root,reader)).access,'read');
  await store.pool.query("UPDATE pims_grants SET expires_at=now()-interval '1 second' WHERE id=$1",[next.id]);
  await request(app,'GET',root,reader,undefined,404);
  assert.deepEqual((await request(app,'GET','/v1/tables',reader)).tables,[]);
  assert.deepEqual((await request(app,'GET',root+'/grants',owner)).grants,[]);
});

test('AUTH-03/06 lost authority, wrong account and sign-out before the click block approval', async t => {
  const {app,store,owner,changes,snapshot} = await setup(t);
  const before = await snapshot();
  const p = await request(app,'POST',changes,owner,add(read('ada')),201);
  await store.pool.query("UPDATE pims_workspaces SET owner_subject='other'");
  await confirmSharing(app,p,'approve',404);
  await store.pool.query("UPDATE pims_workspaces SET owner_subject='owner'");
  const token = await session(app,'owner');
  const q = await request(app,'POST',changes,token,add(read('ada')),201);
  await request(app,'DELETE','/v1/session',token,undefined,204);
  await confirmSharing(app,q,'approve',403);
  await confirmSharing(app,p,'approve',403,{subject:'other'});
  assert.deepEqual(await snapshot(),before);
});

test('AUTH-01/04 a missing approval service blocks changes without disabling ordinary reads',async t=>{
  const {app} = await (await isolatedStore(t))(randomUUID(),'owner',undefined,null);
  const owner = await session(app,'owner');
  const {id} = await request(app,'POST','/v1/tables',owner,{name:'Existing'},201);
  const path = '/v1/tables/'+id;
  await request(app,'POST',path+'/sharing-requests',owner,add(read('ada')),503);
  assert.deepEqual(await request(app,'GET',path+'/grants',owner),{grants:[]});
});

test('AUTH-03 session expiry during an authorized sharing transaction does not veto the commit', async t => {
  const {app,store,root,owner,reader,changes} = await setup(t);
  const p = await request(app,'POST',changes,owner,add(read('ada')),201);
  await confirmSharing(app,p);
  const check = store.table.bind(store);
  t.mock.method(store,'table',async (db,session,...args)=>{
    const table = await check(db,session,...args);
    await db.query('UPDATE pims_sessions SET expires_at=clock_timestamp() WHERE digest=$1',[session.digest]);
    return table;
  },{times:1});
  await request(app,'POST',changes+'/'+p.id+'/apply',owner,{});
  await request(app,'GET',root+'/grants',owner,undefined,401);
  assert.equal((await request(app,'GET',root,reader)).access,'read');
});

test('AUTH-05/07 altered links, expired recipients and stale revocation batches fail as a unit',async t=>{
  const {app,store,owner,changes,root,snapshot} = await setup(t);
  const pending = await request(app,'POST',changes,owner,add(read('ada'),read('jo')),201);
  const {digest,...doc} = linkData(pending);
  for (const different of [
    { ...doc, entries:doc.entries.slice(1) },
    { ...doc, action:'Revoke read access' },
    { ...doc, resource:{...doc.resource,name:'Projects'} },
    { ...doc, until:time(1200000) }
  ]) {
    const approvalUrl = new URL(pending.approvalUrl).origin+'/#'+Buffer.from(JSON.stringify(different)).toString('base64url');
    await confirmSharing(app,{approvalUrl},'approve',403);
  }
  assert.equal((await request(app,'GET',changes+'/'+pending.id,owner)).status,'pending');
  await confirmSharing(app,pending);
  await request(app,'POST',changes+'/'+pending.id+'/apply',owner,{});
  const {grants} = await request(app,'GET',root+'/grants',owner);
  const revoke = await request(app,'POST',changes,owner,drop(...grants.map(g=>g.id)),201);
  await confirmSharing(app,revoke);
  await store.pool.query("UPDATE pims_grants SET expires_at=now()-interval '1 second' WHERE id=$1",[grants[1].id]);
  const before = await snapshot();
  await request(app,'POST',changes+'/'+revoke.id+'/apply',owner,{},409);
  assert.deepEqual(await snapshot(),before);
  assert.equal((await request(app,'GET',root+'/grants',owner)).grants[0].subject,'ada');
});

test('PORT-01 upgrade retains existing grants, sign-out removes only temporary requests',async t=>{
  const {app,store,owner,reader,changes,root,table} = await setup(t);
  const grant = randomUUID();
  await store.pool.query('INSERT INTO pims_grants (id,table_id,issuer,subject) VALUES($1,$2,$3,$4)',
    [grant,table.id,store.config.identity.issuer,'ada']);
  await store.pool.query('DROP TABLE pims_sharing_requests; ALTER TABLE pims_grants DROP COLUMN expires_at; UPDATE pims_format SET version=3');
  await assert.rejects(store.ready(), /Unsupported/);
  await store.bootstrap('owner');
  await store.bootstrap('owner');
  await store.ready();
  const before = await request(app,'GET',root+'/grants',owner);
  assert.equal(before.grants[0].id,grant);
  assert.equal(before.grants[0].expiresAt,null);
  const p = await request(app,'POST',changes,owner,drop(grant),201);
  await confirmSharing(app,p);
  await request(app,'DELETE','/v1/session',owner,undefined,204);
  assert.equal((await store.pool.query('SELECT * FROM pims_sharing_requests WHERE id=$1',[p.id])).rowCount,0);
  assert.equal((await request(app,'GET',root,reader)).access,'read');
  assert.deepEqual(await request(app,'GET',root+'/grants',await session(app,'owner')),before);
});
