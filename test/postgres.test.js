import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readings, addReadingField, setReading, isolatedStore, nullable, request, session, allScopes, grantRead, revokeRead } from './support.js';

test('sign-out ends just the presented session at this host, regardless of scopes', async (t) => {
  const start = await isolatedStore(t);
  const { app } = await start(randomUUID(), 'owner');
  const other = await start(randomUUID(), 'owner');
  const first = await session(app, 'reader', 'tables:read');
  const second = await session(app, 'reader', 'tables:read');
  const limited = await session(app, 'owner', 'tables:write');
  const end = (target, token, status) =>
    request(target, 'DELETE', '/v1/session', token, undefined, status);
  await end(other.app, first, 401);
  await end(app, first, 204);
  await end(app, first, 401);
  await request(app, 'GET', '/v1/tables', first, undefined, 401);
  await request(app, 'GET', '/v1/tables', second);
  await end(app, limited, 204);
  await request(app, 'POST', '/v1/tables', limited, { name: 'Too late' }, 401);
});

test('authorized table and field creates commit after expiry, and the next action needs a fresh session', async (t) => {
  const start = await isolatedStore(t);
  const { pin, types } = nullable();
  const binding = { pin, settings: {}, required: false, approval: 'manual' };
  const { app, store } = await start(randomUUID(), 'owner', types);

  function expireAfterPermission(method, token) {
    const check = store[method].bind(store);
    const digest = createHash('sha256').update(token).digest();
    t.mock.method(store, method, async (...args) => {
      const resource = await check(...args);
      assert.ok(resource);
      const result = await store.pool.query(
        'UPDATE pims_sessions SET expires_at=clock_timestamp() WHERE digest=$1', [digest]
      );
      assert.equal(result.rowCount, 1);
      return resource;
    }, { times: 1 });
  }

  const tables = '/v1/tables';
  const tableWriter = await session(app, 'owner');
  expireAfterPermission('workspace', tableWriter);
  const table = await request(app, 'POST', tables, tableWriter, { name: 'Projects' }, 201);
  const fields = tables + '/' + table.id + '/fields';
  await request(app, 'POST', fields, tableWriter, { name: 'Too late', binding }, 401);
  await request(app, 'POST', tables, tableWriter, { name: 'Too late' }, 401);

  const fieldWriter = await session(app, 'owner');
  expireAfterPermission('table', fieldWriter);
  const title = await request(app, 'POST', fields, fieldWriter, { name: 'Title', binding }, 201);
  await request(app, 'POST', fields, fieldWriter, { name: 'Too late again', binding }, 401);
  await request(app, 'POST', tables + '/' + table.id + '/sharing-requests', fieldWriter,
    {action:'grant',grants:[{subject:'reader',permission:'read',expiresAt:null}],useBefore:null}, 401);

  const observer = await session(app, 'owner');
  const catalog = await request(app, 'GET', tables, observer);
  assert.deepEqual(catalog.tables.map((item) => item.id), [table.id]);
  const saved = await request(app, 'GET', tables + '/' + table.id, observer);
  assert.deepEqual(saved.fields, [title]);
  assert.deepEqual((await request(app, 'GET', tables + '/' + table.id + '/grants', observer)).grants, []);
});

test('row and table deletion are unavailable even to an owner and preserve history', async (t) => {
  const start = await isolatedStore(t);
  const { app } = await start(randomUUID(), 'owner', readings().types);
  const owner = await session(app, 'owner');
  const reader = await session(app, 'reader');
  const readOnly = await session(app, 'owner', 'tables:read');
  const catalog = '/v1/tables';
  const first = await request(app, 'POST', catalog, owner, { name: 'First' }, 201);
  const second = await request(app, 'POST', catalog, owner, { name: 'Second' }, 201);
  const base = catalog + '/' + first.id;
  const other = catalog + '/' + second.id;
  const scoped = await session(app, 'owner', allScopes, first.id);
  const field = await addReadingField(app, owner, first.id, 'Item');
  const row = await request(app, 'POST', base + '/rows', owner, { values: { [field.id]: [1] } }, 201);
  const kept = await request(app, 'POST', base + '/rows', owner, { values: { [field.id]: [2] } }, 201);
  const sibling = await request(app, 'POST', other + '/rows', owner, { values: {} }, 201);
  await grantRead(app,base,owner,'reader');
  const rowPath = base + '/rows/' + row.id;
  const before = await request(app,'GET','/v1/workspace/export',owner);
  for (const url of [rowPath, base, other]) {
    for (const bearer of [owner,reader,readOnly,scoped]) {
      await request(app,'DELETE',url,bearer,undefined,404);
    }
  }
  assert.deepEqual(await request(app,'GET','/v1/workspace/export',owner),before);
  assert.deepEqual((await request(app,'GET',base+'/rows',reader)).rows.map(r => r.id).sort(),
    [row.id,kept.id].sort());
  assert.deepEqual((await request(app,'GET',other+'/rows',owner)).rows,[sibling]);
});

test('PostgreSQL keeps stable definitions, checks live grants, and imports data without authority', async (t) => {
  const start = await isolatedStore(t),
    workspaceId = randomUUID();
  const { app, store } = await start(workspaceId, 'owner', readings().types);
  await assert.rejects(store.bootstrap('reader'), { code: 'conflict' });
  const owner = await session(app, 'owner'),
    reader = await session(app, 'reader');
  const api = await session(app, 'projects-api');
  const create = (name) => request(app, 'POST', '/v1/tables', owner, { name }, 201);
  const inventory = await create('Inventory'),
    projects = await create('Projects');
  const inv = '/v1/tables/' + inventory.id,
    proj = '/v1/tables/' + projects.id;
  const field = await addReadingField(app, owner, inventory.id, 'Item', { display: 'plain' });
  const second = await addReadingField(app, owner, inventory.id, 'Location');
  const title = await addReadingField(app, owner, projects.id, 'Project title');
  const row = await request(
    app,
    'POST',
    inv + '/rows',
    owner,
    { values: { [field.id]: [1] } },
    201
  );
  await request(app, 'POST', proj + '/rows', owner, { values: { [title.id]: [10] } }, 201);
  const renamed = await request(app, 'PATCH', inv + '/fields/' + field.id, owner, { name: 'Item name' });
  assert.deepEqual(renamed, { ...field, name: 'Item name' });
  await Promise.all([
    setReading(app, owner, inv + '/rows/' + row.id + '/cells/' + field.id, 1, 2),
    setReading(app, owner, inv + '/rows/' + row.id + '/cells/' + second.id, 0, 3)
  ]);
  assert.deepEqual((await request(app, 'GET', inv + '/rows', owner)).rows[0].values, {
    [field.id]: [2],
    [second.id]: [3]
  });
  await request(app, 'POST', inv + '/rows', owner, { values: { [title.id]: 'wrong table' } }, 400);
  await request(app, 'GET', proj + '/rows/' + row.id + '/cells/' + title.id, owner, undefined, 404);
  const initial = await request(app, 'GET', '/v1/tables', reader);
  assert.deepEqual(initial, { workspace: null, tables: [] });
  const grant = await grantRead(app,inv,owner,'reader');
  assert.deepEqual(await grantRead(app,inv,owner,'reader'), grant);
  await grantRead(app,proj,owner,'projects-api');
  assert.deepEqual(
    (await request(app, 'GET', '/v1/tables', reader)).tables.map((t) => t.id),
    [inventory.id]
  );
  await request(app, 'GET', inv + '/rows', reader);
  await request(app, 'GET', proj + '/rows', reader, undefined, 404);
  await request(app, 'GET', inv + '/rows', api, undefined, 404);
  await request(app, 'GET', proj + '/rows', api);
  await request(app, 'POST', inv + '/rows', reader, { values: {} }, 403);
  await request(app, 'GET', inv + '/grants', reader, undefined, 403);
  const scoped = await session(app, 'owner', allScopes, inventory.id);
  assert.deepEqual(
    (await request(app, 'GET', '/v1/tables', scoped)).tables.map((t) => t.id),
    [inventory.id]
  );
  await request(app, 'GET', proj, scoped, undefined, 404);
  await request(app, 'GET', '/v1/workspace/export', scoped, undefined, 403);
  const readOnlyOwner = await session(app, 'owner', 'tables:read');
  await request(app, 'POST', inv + '/sharing-requests', readOnlyOwner,
    {action:'grant',grants:[{subject:'reader',permission:'read',expiresAt:null}],useBefore:null}, 403);
  const other = await start(randomUUID(), 'reader', readings().types);
  await request(other.app, 'GET', '/v1/tables', reader, undefined, 401);
  const family = await session(other.app, 'reader');
  const shared = await request(other.app, 'GET', '/v1/tables', family);
  assert.ok(shared.workspace.id !== workspaceId);
  assert.deepEqual(
    shared.tables.map((t) => t.id),
    [inventory.id]
  );
  await request(other.app, 'GET', proj, family, undefined, 404);
  await revokeRead(app,inv,owner,grant.id);
  await request(app, 'GET', inv + '/rows', reader, undefined, 404);
  await request(other.app, 'GET', inv, family, undefined, 404);
  const manifest = await request(app, 'GET', '/v1/workspace/export', owner);
  const moved = manifest.tables.find((t) => t.id === inventory.id);
  const {valueSchema, ...definition} = field;
  assert.deepEqual(valueSchema.items, {type:'integer'});
  assert.deepEqual(moved.fields[0], { ...definition, name: 'Item name' });
  assert.deepEqual(moved.views, inventory.views);
  const destination = await (await isolatedStore(t))(workspaceId, 'projects-api', readings().types);
  const dest = destination.app,
    destOwner = await session(dest, 'projects-api'),
    stranger = await session(dest, 'owner');
  await request(dest, 'POST', '/v1/workspace/import', stranger, manifest, 403);
  await request(dest, 'POST', '/v1/workspace/import', destOwner, { ...manifest, grants: [] }, 400);
  const broken = structuredClone(manifest);
  broken.tables.at(-1).rows[0].values[randomUUID()] = 'unknown field';
  await request(dest, 'POST', '/v1/workspace/import', destOwner, broken, 400);
  assert.deepEqual((await request(dest, 'GET', '/v1/tables', destOwner)).tables, []);
  await request(dest, 'POST', '/v1/workspace/import', destOwner, manifest, 201);
  assert.deepEqual(await request(dest, 'GET', '/v1/workspace/export', destOwner), manifest);
  assert.deepEqual((await request(dest, 'GET', proj + '/grants', destOwner)).grants, []);
  await request(dest, 'GET', proj, stranger, undefined, 404);
  await request(dest, 'POST', '/v1/workspace/import', destOwner, manifest, 409);
});
