import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isolatedStore, testIdentity, request, tokenBody, session, confirmSharing } from './support.js';

test('AUTH-10 issuer pairs constrain sessions, ownership, grants and logout', async t => {
  const other = await testIdentity(t);
  other.identity.audience = 'another-client';
  const start = await isolatedStore(t, config => {
    config.issuers = [other.identity, config.identity];
    config.ownerIssuer = config.identity.issuer;
    delete config.identity;
  });
  const {app,store} = await start(randomUUID(), 'owner');
  const {issuers,ownerIssuer} = store.config;
  delete store.config.ownerIssuer;
  await assert.rejects(store.bootstrap('owner'), /ownerIssuer/);
  store.config.ownerIssuer = other.identity.issuer;
  await assert.rejects(store.bootstrap('owner'), /different owner/);
  store.config.ownerIssuer = ownerIssuer;
  const first = await session(app, 'owner');
  const login = async subject => (await request(app,'POST','/v1/token',null,
    tokenBody(await other.sign(subject)))).access_token;
  const second = await login('owner');
  const tables = '/v1/tables';
  const {id} = await request(app,'POST',tables,first,{name:'Private'},201);
  const root = tables + '/' + id;
  await request(app,'POST',tables,second,{name:'Forbidden'},403);
  await request(app,'GET',root,second,undefined,404);
  assert.equal((await request(app,'GET',tables,first)).tables.length, 1);
  assert.deepEqual((await request(app,'GET',tables,second)).tables, []);
  const swap = () => issuers.map((e,i) => ({...e, audience:issuers[1-i].audience}));
  const changes = root + '/sharing-requests';
  const pending = await request(app,'POST',changes,first,{action:'grant',useBefore:null,
    grants:[{subject:'reader',permission:'read:view',effect:'allow',expiresAt:null}]},201);
  await confirmSharing(app,pending,'approve',403,{provider:other.identity.issuer});
  store.config.issuers = swap();
  await confirmSharing(app,pending,'approve',403);
  store.config.issuers = issuers;
  const path = changes + '/' + pending.id;
  assert.equal((await request(app,'GET',path,first)).status, 'pending');
  await confirmSharing(app,pending);
  await request(app,'POST',path+'/apply',await session(app,'owner'),{},404);
  await request(app,'POST',path+'/apply',first,{});
  await request(app,'GET',root,await session(app,'reader'));
  await request(app,'GET',root,await login('reader'),undefined,404);
  store.config.issuers = [issuers[0]];
  await request(app,'GET',tables,first,undefined,401);
  await request(app,'GET',tables,second);
  store.config.issuers = swap();
  for (const token of [first,second]) {
    await request(app,'GET',tables,token,undefined,401);
    await request(app,'DELETE','/v1/session',token,undefined,401);
  }
  store.config.issuers = issuers;
  await request(app,'DELETE','/v1/session',second,undefined,204);
  await request(app,'GET',tables,second,undefined,401);
  await request(app,'GET',root,first);
});
