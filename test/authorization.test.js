import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { isolatedStore, session, request, readings, approvedSharing, confirmSharing, linkData } from './support.js';

const scopes = 'read:view write:view manage:grants';
const rule = (permission, effect = 'allow', subject = 'ada', expiresAt = null) =>
  ({ subject, permission, effect, expiresAt });
const add = (...grants) => ({ action:'grant', grants, useBefore:null });
const remove = id => ({ action:'revoke', grantIds:[id], useBefore:null });
const workspace = '/v1/workspace';

async function fixture(t) {
  const start = await isolatedStore(t);
  const {types,binding} = readings();
  const workspaceId = randomUUID();
  const {app,store} = await start(workspaceId,'owner',types);
  const owner = await session(app,'owner');
  const get = (url,who = owner,code = 200) => request(app,'GET',url,who,undefined,code);
  const post = (url,who,body,code = 200) => request(app,'POST',url,who,body,code);
  const table = await post('/v1/tables',owner,{name:'Inventory'},201);
  const second = await post('/v1/tables',owner,{name:'Projects'},201);
  const root = '/v1/tables/'+table.id, sibling = '/v1/tables/'+second.id;
  const view = '/v1/views/'+table.views[0].id;
  const change = (url,input) => approvedSharing(app,url,owner,input);
  const rules = async url => (await get(url+'/grants')).grants;
  const snapshot = async () => ({data:await get(workspace+'/export'),grants:await rules(root)});
  return {app,store,owner,table,second,root,sibling,view,change,rules,get,post,snapshot,
    binding,start,workspaceId,types};
}

test('AUTH-08 independent session and grant lifetimes. Exchange never restores an expired rule',async t=>{
  const {app,owner,store,root,change,get,rules} = await fixture(t);
  const ada = await session(app,'ada',scopes);
  await get(root,ada,404);
  const until = new Date(Date.now()+3600000).toISOString();
  await change(root,add(rule('read:view','allow','ada',until)));
  await get(root,ada);
  await store.pool.query('UPDATE pims_sessions SET expires_at=now() WHERE digest=$1',
    [createHash('sha256').update(ada).digest()]);
  await get(root,ada,401);
  const replacement = await session(app,'ada','read:view');
  await get(root,replacement);
  const [saved] = await rules(root);
  assert.equal(saved.expiresAt,until);
  await store.pool.query("UPDATE pims_grants SET expires_at=now()-interval '1 second' WHERE id=$1",[saved.id]);
  await get(root,replacement,404);
  await get(root,await session(app,'ada',scopes),404);
  assert.deepEqual(await rules(root),[]);
  await get(root,owner);
});

test('ACCESS-07 deny survives fresh approval and renewal. Only confirmed removal lifts it',async t=>{
  const {app,owner,root,change,rules,get,post,snapshot} = await fixture(t);
  const ada = await session(app,'ada');
  const requests = root+'/sharing-requests';
  const pending = await post(requests,owner,add(rule('read:view','deny')),201);
  assert.match(linkData(pending).entries[0].access,/deny.*read:view/i);
  const before = await snapshot();
  await post(requests+'/'+pending.id+'/apply',owner,{},403);
  assert.deepEqual(await snapshot(),before);
  await confirmSharing(app,pending);
  await post(requests+'/'+pending.id+'/apply',owner,{});
  await change(root,add(rule('read:view')));
  const grants = await rules(root);
  assert.equal(grants.length,2);
  const deny = grants.find(g=>g.effect==='deny');
  for (const token of [ada,await session(app,'ada',scopes)]) {
    assert.deepEqual((await get('/v1/tables',token)).tables,[]);
    for (const suffix of ['','/rows','/changes']) await get(root+suffix,token,404);
  }
  const revoke = await post(requests,owner,remove(deny.id),201);
  assert.match(linkData(revoke).entries[0].access,/deny.*read:view/i);
  await confirmSharing(app,revoke,'cancel');
  await post(requests+'/'+revoke.id+'/apply',owner,{},409);
  assert.deepEqual(await rules(root),grants);
  await get(root,ada,404);
  await change(root,remove(deny.id));
  await get(root,ada);
});

test('AUTH-05 exact effects, scopes and targets survive confirmation. Invalid batches are inert',async t=>{
  const {app,root,owner,get,post,snapshot,sibling} = await fixture(t);
  const path = root+'/sharing-requests';
  const before = await snapshot();
  for (const wrong of [rule('delete:view'),rule('write:table'),rule('manage:grants'),rule('read:view','override'),
    rule('read:view'),{...rule('read:view','deny'),extra:true}]) {
    await post(path,owner,add(rule('read:view'),wrong),400);
  }
  const batch = add(rule('read:view'),rule('write:view','deny'));
  const pending = await post(path,owner,batch,201);
  const doc = linkData(pending);
  assert.match(doc.entries[0].access,/allow.*read:view/i);
  assert.match(doc.entries[1].access,/deny.*write:view/i);
  await confirmSharing(app,pending);
  const suffix = '/sharing-requests/'+pending.id+'/apply';
  await post(sibling+suffix,owner,{},404);
  await post(root+suffix,owner,{effect:'allow'},400);
  assert.deepEqual(await snapshot(),before);
  await post(root+suffix,owner,{});
  await post(root+suffix,owner,{},409);
  assert.equal((await get(root+'/grants')).grants.length,2);
});

test('ACCESS-07 workspace and direct rules share one deny-first check across table and view addresses',async t=>{
  const {app,root,sibling,table,view,change,rules,get,owner,post} = await fixture(t);
  const ada = await session(app,'ada');
  await change(workspace,add(rule('read:view')));
  await change(view,add(rule('read:view','deny')));
  await get(root,ada,404);
  await get(view,ada,404);
  await get(sibling,ada);
  assert.equal((await get('/v1/views',ada)).views.length,1);
  assert.deepEqual(await rules(view),await rules(root));
  await change(root,remove((await rules(view))[0].id));
  assert.equal((await get(view,ada)).tableId,table.id);
  await change(workspace,add(rule('read:view','deny')));
  await change(root,add(rule('read:view')));
  for (const url of [root,sibling,view]) await get(url,ada,404);
  assert.equal((await get('/v1/views',ada)).views.length,0);
  assert.equal((await get('/v1/tables',owner)).tables.length,2);
  await post(workspace+'/sharing-requests',owner,add(rule('read:view','deny','owner')),400);
  await post(root+'/sharing-requests',owner,add(rule('write:view','deny','owner')),400);
  await post(workspace+'/sharing-requests',ada,add(rule('read:view')),403);
  const scoped = await session(app,'owner',scopes,table.id);
  await post(workspace+'/sharing-requests',scoped,add(rule('read:view')),403);
  await get(workspace+'/grants',scoped,403);
  await get(sibling,scoped,404);
});

test('ACCESS-08 REVIEW-06 writers add rows and propose edits. Owners retain schema, review and sharing',async t=>{
  const {app,root,owner,binding,post,change,get,snapshot,rules} = await fixture(t);
  const ada = await session(app,'ada'), jo = await session(app,'jo');
  const ro = await session(app,'ada','read:view');
  const field = await post(root+'/fields',owner,{name:'Celsius',binding},201);
  const manual = await post(root+'/fields',owner,{name:'Reviewed',binding:{...binding,approval:'manual'}},201);
  await change(root,add(rule('read:view'),rule('write:view'),rule('read:view','allow','jo')));
  assert.equal((await get(root,ada)).access,'write');
  const row = await post(root+'/rows',ada,{values:{[field.id]:[2]}},201);
  const base = root+'/rows/'+row.id+'/cells/';
  const cell = base+manual.id;
  const auto = {proposalId:randomUUID(),revision:1,baseVersion:1,inputs:[3]};
  assert.equal((await post(base+field.id+'/proposals',ada,auto)).decision.outcome,'applied');
  const proposal = {proposalId:randomUUID(),revision:1,baseVersion:0,initialize:[12]};
  const pending = await post(cell+'/proposals',ada,proposal);
  assert.equal(pending.decision,null);
  assert.equal(pending.author.subject,'ada');
  assert.equal((await get(cell,jo)).proposals.length,0);
  assert.ok(!JSON.stringify(await get(root+'/changes',jo)).includes(proposal.proposalId));
  const decision = {proposalId:proposal.proposalId,revision:1,headVersion:0,action:'approve'};
  const before = await snapshot();
  await post(cell+'/decisions',ada,decision,403);
  await post(cell+'/decisions',jo,{...decision,action:'withdraw'},403);
  await post(root+'/rows',ro,{values:{}},403);
  await post(root+'/fields',ada,{name:'Injected',binding},403);
  await request(app,'PATCH',root+'/fields/'+field.id,ada,{name:'Edited'},403);
  await post('/v1/tables',ada,{name:'New view'},403);
  await post(root+'/sharing-requests',ada,add(rule('write:view','allow','jo')),403);
  await get(root+'/grants',ada,403);
  await get(workspace+'/export',ada,403);
  assert.deepEqual(await snapshot(),before);
  await change(workspace,add(rule('write:view','deny')));
  assert.equal((await get(root,ada)).access,'read');
  const blocked = await snapshot();
  await post(root+'/rows',ada,{values:{}},403);
  await post(cell+'/proposals',ada,{...proposal,revision:2},403);
  await post(cell+'/decisions',owner,decision,403);
  assert.deepEqual(await snapshot(),blocked);
  await change(workspace,remove((await rules(workspace))[0].id));
  const receipt = await post(cell+'/decisions',owner,decision);
  assert.equal(receipt.author.subject,'ada');
  assert.equal(receipt.decision.actor.subject,'owner');
  assert.equal(receipt.decision.outcome,'applied');
  await change(root,add(rule('write:view','deny')));
  await change(workspace,add(rule('write:view')));
  await post(root+'/rows',ada,{values:{}},403);
  await change(root,add(rule('read:view','deny')));
  for (const path of [root,root+'/rows',cell,cell+'/versions/1',root+'/changes']) await get(path,ada,404);
  await post(cell+'/proposals',ada,proposal,404);
});

test('ACCESS-05/06/07/09 group rules follow membership. Individual snapshots and deny precedence survive changes',async t=>{
  const {app,root,sibling,owner,post,change,get,rules,snapshot} = await fixture(t);
  const ada = await session(app,'ada','write:view'), jo = await session(app,'jo'), kim = await session(app,'kim');
  const groups = async () => (await get('/v1/groups')).groups;
  const create = {action:'createGroup',name:'Editors',members:['ada'],useBefore:null};
  const path = workspace+'/sharing-requests';
  await post(path,ada,create,403);
  await get('/v1/groups',ada,403);
  await post(path,owner,{...create,members:['ada','ada']},400);
  await post(path,owner,{...create,members:[{groupId:randomUUID()}]},400);
  const first = await post(path,owner,create,201);
  await post(path+'/'+first.id+'/apply',owner,{},403);
  assert.deepEqual(await groups(),[]);
  await confirmSharing(app,first);
  await post(path+'/'+first.id+'/apply',owner,{});
  const [group] = await groups();
  assert.deepEqual(group.members,['ada']);
  const groupId = group.id;
  const manual = (permission,effect='allow') => ({permission,effect,groupId,expiresAt:null});
  const membership = (action,...members)=>({action,groupId,members,useBefore:null});
  await post(root+'/sharing-requests',owner,add({...manual('read:view'),subject:'jo'}),400);
  await post(root+'/sharing-requests',owner,add({...manual('read:view'),groupId:randomUUID()}),400);
  await change(root,add(manual('write:view')));
  await change(sibling,add(...group.members.map(subject=>rule('read:view','allow',subject))));
  assert.equal((await get(root,ada)).access,'write');
  await post(root+'/rows',ada,{values:{}},201);
  await get(root,jo,404);
  const addJo = await post(path,owner,membership('addMembers','jo'),201);
  assert.match(JSON.stringify(linkData(addJo)),/Editors/);
  assert.match(JSON.stringify(linkData(addJo)),/write:view/);
  await confirmSharing(app,addJo);
  await get(root,jo,404);
  await post(path+'/'+addJo.id+'/apply',owner,{});
  await get(root,jo);
  await get(sibling,jo,404);
  await change(workspace,add(manual('read:view','deny')));
  await change(root,add(rule('write:view','allow','jo')));
  await get(root,jo,404);
  await get(sibling,ada,404);
  const removeAda = await post(path,owner,membership('removeMembers','ada'),201);
  await confirmSharing(app,removeAda,'cancel');
  await post(path+'/'+removeAda.id+'/apply',owner,{},409);
  await get(sibling,ada,404);
  await change(workspace,membership('removeMembers','ada'));
  await get(sibling,ada);
  await get(root,ada,404);
  await change(workspace,remove((await rules(workspace))[0].id));
  await change(root,add(rule('read:view','deny','jo')));
  await get(root,jo,404);
  const stale = await post(path,owner,membership('addMembers','kim'),201);
  await confirmSharing(app,stale);
  const grant = (await rules(root)).find(g=>g.groupId===groupId);
  assert.equal(grant.subject,undefined);
  await change(root,remove(grant.id));
  const before = await snapshot();
  await post(path+'/'+stale.id+'/apply',owner,{},409);
  assert.deepEqual(await snapshot(),before);
  assert.deepEqual((await groups())[0].members,['jo']);
  await get(root,kim,404);
  assert.ok(!JSON.stringify(before.data).includes(groupId));
});

test('AUTH-08 ACCESS-08 scoped sessions cannot widen a view or renew a deny away',async t=>{
  const {app,store,root,table,view,sibling,change,post,get,rules,owner} = await fixture(t);
  const limit = 'urn:pims:view:'+table.views[0].id.toUpperCase();
  await change(workspace,add(rule('write:view')));
  const writer = await session(app,'ada','write:view',limit);
  const reader = await session(app,'ada','read:view',limit);
  const scopedOwner = await session(app,'owner',scopes,limit);
  assert.equal((await get(root,writer)).access,'write');
  assert.equal((await get(view,reader)).access,'read');
  await post(root+'/rows',reader,{values:{}},403);
  await get(sibling,writer,404);
  await get(sibling,scopedOwner,404);
  await get('/v1/groups',scopedOwner,403);
  await get('/v1/workspace/export',scopedOwner,403);
  await post('/v1/tables',scopedOwner,{name:'Out of scope'},403);
  assert.deepEqual((await get('/v1/views',writer)).views.map(v=>v.id),[table.views[0].id]);
  const deny = add(rule('read:view','deny','ada',new Date(Date.now()+600000).toISOString()));
  await approvedSharing(app,view,scopedOwner,deny);
  await get(view,writer,404);
  await get(root,await session(app,'ada','write:view',limit),404);
  await post(root+'/rows',writer,{values:{}},404);
  await get(root,owner);
  const [block] = await rules(root);
  await store.pool.query("UPDATE pims_grants SET expires_at=now()-interval '1 second' WHERE id=$1",[block.id]);
  assert.equal((await get(view,writer)).access,'write');
  await post(root+'/rows',writer,{values:{}},201);
});

test('AUTH-03 a queued writer checks current rules after a concurrent workspace deny commits',async t=>{
  const {app,store,owner,root,get,post,change,workspaceId} = await fixture(t);
  await change(root,add(rule('write:view')));
  const writer = await session(app,'ada');
  const db = await store.pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT id FROM pims_workspaces WHERE id=$1 FOR UPDATE',[workspaceId]);
    const original = store.table.bind(store);
    const ready = Promise.withResolvers();
    t.mock.method(store,'table',async (...args)=>{
      ready.resolve();
      return original(...args);
    },{times:1});
    const response = post(root+'/rows',writer,{values:{}},403);
    await ready.promise;
    await db.query(`INSERT INTO pims_grants(id,workspace_id,issuer,subject,effect,permission)
      VALUES ($1,$2,$3,'ada','deny','write:view')`,[randomUUID(),workspaceId,store.config.identity.issuer]);
    await db.query('COMMIT');
    await response;
    assert.deepEqual((await get(root+'/rows',owner)).rows,[]);
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});

test('ACCESS-09 groups are local to their workspace. Owners retain authority and named grants stay distinct',async t=>{
  const {app,start,owner,types,root,change,rules,get,post} = await fixture(t);
  const other = await start(randomUUID(),'other',types);
  const foreignOwner = await session(other.app,'other');
  await approvedSharing(other.app,workspace,foreignOwner,
    {action:'createGroup',name:'Team',members:['ada']});
  const [foreign] = (await request(other.app,'GET','/v1/groups',foreignOwner)).groups;
  const groupRule = groupId=>({groupId,permission:'read:view',effect:'deny',expiresAt:null});
  await post(root+'/sharing-requests',owner,add(groupRule(foreign.id)),400);
  await change(workspace,{action:'createGroup',name:'Team',members:['ada','owner']});
  const [local] = (await get('/v1/groups')).groups;
  await change(root,add(groupRule(local.id),rule('write:view'),rule('read:view','allow',local.id)));
  assert.equal((await get(root,owner)).access,'owner');
  await get(root,await session(app,'ada'),404);
  assert.equal((await get(root,await session(app,local.id))).access,'read');
  assert.equal((await rules(root)).length,3);
  const otherAda = await session(other.app,'ada');
  await request(other.app,'GET',root,otherAda,undefined,404);
  await change(workspace,{action:'removeMembers',groupId:local.id,members:['ada']});
  assert.equal((await request(other.app,'GET',root,otherAda)).access,'write');
  await request(other.app,'GET',root+'/grants',otherAda,undefined,403);
});

test('REVIEW-02/06 SYNC-01 writers only revise and withdraw their own work. A lost author grant blocks approval',async t=>{
  const {app,root,owner,binding,post,change,get,rules,snapshot} = await fixture(t);
  const field = await post(root+'/fields',owner,{name:'Sample',binding:{...binding,approval:'manual'}},201);
  const row = await post(root+'/rows',owner,{values:{}},201);
  const cell = root+'/rows/'+row.id+'/cells/'+field.id;
  const [ada,jo] = await Promise.all(['ada','jo'].map(subject=>session(app,subject)));
  await change(root,add(rule('write:view'),rule('write:view','allow','jo')));
  const first = {proposalId:randomUUID(),revision:1,baseVersion:0,initialize:[1]};
  const withdrawal = {proposalId:first.proposalId,revision:1,headVersion:0,action:'withdraw'};
  await post(cell+'/proposals',ada,first);
  const before = await snapshot();
  await post(cell+'/proposals',jo,{...first,revision:2},403);
  await post(cell+'/decisions',jo,withdrawal,403);
  assert.equal((await get(cell,jo)).proposals.length,0);
  assert.deepEqual(await snapshot(),before);
  await post(cell+'/decisions',ada,withdrawal);
  const next = {...first,proposalId:randomUUID()};
  await post(cell+'/proposals',ada,next);
  await change(root,remove((await rules(root)).find(g=>g.subject==='ada').id));
  const blocked = await snapshot();
  await post(cell+'/decisions',owner,{...withdrawal,proposalId:next.proposalId,action:'approve'},404);
  assert.deepEqual(await snapshot(),blocked);
});

test('PORT-01 AUTH-05 storage v4 keeps original IDs and deadlines and retires pending receipts on upgrade',async t=>{
  const {app,store,table,owner,root,rules,post,get,change} = await fixture(t);
  const ada = await session(app,'ada');
  const until = new Date(Date.now()+900000).toISOString(), id = randomUUID();
  const pending = await post(root+'/sharing-requests',owner,add(rule('write:view')),201);
  await confirmSharing(app,pending);
  // Rebuild the v4 constraints in this disposable schema, including the
  // one-per-account uniqueness constraint and original read-only default.
  await store.pool.query(`
    ALTER TABLE pims_grants DROP CONSTRAINT pims_grants_permission_check,
      DROP COLUMN workspace_id, DROP COLUMN group_id, DROP COLUMN effect,
      ALTER COLUMN subject SET NOT NULL, ALTER COLUMN table_id SET NOT NULL,
      ALTER COLUMN permission SET DEFAULT 'read',
      ADD UNIQUE (table_id,issuer,subject),
      ADD CONSTRAINT pims_grants_permission_check CHECK (permission='read');
    ALTER TABLE pims_sharing_requests DROP COLUMN workspace_id, ALTER COLUMN table_id SET NOT NULL;
    ALTER TABLE pims_sessions DROP COLUMN view_id;
    UPDATE pims_format SET version=4`);
  await store.pool.query('INSERT INTO pims_grants(id,table_id,issuer,subject,expires_at) VALUES ($1,$2,$3,$4,$5)',
    [id,table.id,store.config.identity.issuer,'ada',until]);
  await assert.rejects(store.ready(),/Unsupported/);
  await store.bootstrap('owner');
  await store.bootstrap('owner');
  await store.ready();
  const path = root+'/sharing-requests/'+pending.id;
  assert.equal((await get(path)).status,'stale');
  await post(path+'/apply',owner,{},409);
  assert.deepEqual(await rules(root),[{id,issuer:store.config.identity.issuer,...rule('read:view','allow','ada',until)}]);
  assert.equal((await get(root,ada)).access,'read');
  await change(root,add(rule('write:view')));
  await change(root,add(rule('write:view','deny')));
  assert.equal((await rules(root)).length,3);
  assert.equal((await get(root,ada)).access,'read');
});
