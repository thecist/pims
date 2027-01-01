import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { readConfig } from '../host/config.js';
import { verifier } from '../host/auth.js';
import { testIdentity } from './support.js';

test('AUTH-10 one explicit trust list, or a legacy singleton', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pims-config-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const path = join(dir, 'config.json');
  const load = settings => {
    writeFileSync(path, JSON.stringify({ listen:{host:'localhost',port:8080},
      workspaceId:randomUUID(), databaseUrlEnv:'PATH', ...settings }));
    return readConfig(path);
  };
  const a = {issuer:'https://one.example', jwksUrl:'https://one.example/keys', audience:'first'};
  const b = {issuer:'https://two.example', jwksUrl:'https://two.example/keys', audience:'second'};
  assert.deepEqual(load({identity:a}).identity, a);
  assert.deepEqual(load({issuers:[b,a],ownerIssuer:a.issuer}).issuers, [b,a]);
  for (const settings of [{}, {issuers:[]}, {issuers:a}, {issuers:[a],identity:b},
    {issuers:[a,{...b,issuer:a.issuer}]}, {issuers:[a],ownerIssuer:b.issuer},
    ...[null, {...b, audience:' '}, {...b, issuer:'http://bad.example'},
       {...b,tokenUse:'access'}, {...b,jwksUrl:'https://x:y@bad.example/keys'}]
      .map(entry => ({issuers:[a,entry]}))]) assert.throws(() => load(settings));
});

test('AUTH-10 same kid and subject, independent signing keys, audiences and token use', async t => {
  const a = await testIdentity(t, 'shared');
  const b = await testIdentity(t, 'shared');
  b.identity.audience = 'second';
  delete b.identity.tokenUse;
  const verify = verifier({ issuers:[a.identity, b.identity] });
  for (const {sign, identity} of [a,b,a]) {
    assert.equal((await verify(await sign('same'))).iss, identity.issuer);
  }
  assert.equal((await verify(await b.sign('same', undefined, undefined, 'custom'))).sub, 'same');
  for (const jwt of [await a.sign('same', b.identity.issuer, b.identity.audience),
    await b.sign('same', a.identity.issuer, a.identity.audience),
    await a.sign('same', undefined, b.identity.audience),
    await b.sign('same', undefined, a.identity.audience),
    await a.sign('same', undefined, undefined, 'access'),
    await b.sign('same', b.identity.issuer + '/'), 'invalid'])
    await assert.rejects(verify(jwt), {code:'invalid_grant'});
});
