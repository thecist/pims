import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { buildApp } from '../host/app.js';
import { exchange, verifier } from '../host/auth.js';

test('AUTH-01 shipped interactive commands and images exclude the test issuer',async()=>{
  const read = file => readFile(new URL('../'+file,import.meta.url),'utf8');
  const files = ['package.json','compose.yaml','compose.cognito.yaml','Dockerfile','docs/index.html'];
  for(const file of files) assert.doesNotMatch(await read(file),
    /demo:(?:token|issuer)|demo\/(?:issuer|identity|token)\.|:4100|\bissuer:\s*\n\s+(?:profiles|build)|Copy token/i,file);
  assert.match(await read('compose.yaml'),/PIMS_OWNER_SUB/);
});

test('public docs and checked-in OpenAPI agree with the running host', async (t) => {
  const app = await buildApp(
    { identity: { jwksUrl: 'https://issuer.example/keys' } },
    {}
  );
  t.after(() => app.close());
  const docs = await app.inject('/docs');
  assert.match(docs.body, /Sign in and read Inventory/);
  assert.match(docs.body,/change\.canAutoApprove/);
  assert.match(docs.body, /href="#type-TokenRequest"/);
  assert.match(docs.body, /href="#type-TokenResponse"/);
  const spec = (await app.inject('/openapi.json')).json();
  const committed = JSON.parse(await readFile(new URL('../docs/openapi.json', import.meta.url)));
  assert.deepEqual(spec, committed);
  assert.equal(spec.openapi, '3.1.0');
  const token = spec.paths['/v1/token'].post;
  assert.deepEqual(token.security, []);
  assert.deepEqual(spec.paths['/v1/session'].delete.security, [{ session: [] }]);
  assert.equal((await app.inject({ method: 'DELETE', url: '/v1/session' })).statusCode, 401);
  assert.ok(token.requestBody.content['application/x-www-form-urlencoded']);
  assert.equal(spec.paths['/v1/tables/{tableId}/rows/{rowId}']?.patch, undefined);
  assert.ok(spec.components.schemas.Manifest);
  const postSchema=path=>spec.paths[path].post.requestBody.content['application/json'].schema;
  const reg=postSchema('/v1/tables/{tableId}/registrations');
  for(const branch of reg.oneOf){
    assert.equal(branch.required.includes('approval'),false);
    assert.deepEqual(branch.properties.approval.properties.automatic.items.enum,['Apply','Partial','Return']);
  }
  assert.equal('approval' in postSchema('/v1/registrations/{registrationId}/run').properties,false);
  for(const shape of spec.components.schemas.Proposal.oneOf){
    assert.equal('approval' in shape.properties,false);
    assert.equal(shape.additionalProperties,false);
  }
  assert.deepEqual(postSchema('/v1/actions').properties.capabilities.enum,
    [['propose:cell'],['propose:cell','preview:cell']]);
  const field = spec.paths['/v1/tables/{tableId}/fields'].post
    .requestBody.content['application/json'].schema;
  assert.deepEqual(field.required,['name','binding'],'FIELD-02 requires an explicit field binding');
  assert.deepEqual(field.properties.binding.required,['pin','settings','required','approval']);
  assert.deepEqual(spec.components.schemas.TypeRef,field.properties.binding);
  for (const path of ['/v1/tables/{tableId}','/v1/tables/{tableId}/rows/{rowId}']) {
    assert.equal(spec.paths[path]?.delete, undefined);
  }
  const decision = spec.components.schemas.Decision;
  assert.equal(decision.additionalProperties,false);
  assert.equal(decision.properties.target,undefined);
  assert.deepEqual(decision.properties.action.enum,
    ['approve','choose','keep','acceptProposed','return','reject','withdraw']);
  const rights=spec.components.schemas.Grant.properties.permission.anyOf;
  assert.deepEqual(rights[0].enum,['read:view','write:view']);
  assert.match('run:action:11111111-1111-4111-8111-111111111111',new RegExp(rights[1].pattern));
  assert.doesNotMatch('run:action:*',new RegExp(rights[1].pattern));
  assert.doesNotMatch('deliver:method:*',new RegExp(rights[2].pattern));
  assert.match('deliver:method:11111111-1111-4111-8111-111111111111',new RegExp(rights[2].pattern));
  assert.ok(spec.paths['/v1/tables/{tableId}/subscriptions'].post);
  assert.ok(spec.paths['/v1/delivery-methods/{methodId}/deliveries/{deliveryId}/open'].post);
  assert.deepEqual(spec.components.schemas.Grant.properties.effect.enum,['allow','deny']);
  for (const path of ['/v1/workspace','/v1/views/{viewId}','/v1/tables/{tableId}']) {
    assert.deepEqual(Object.keys(spec.paths[path+'/grants']),['get']);
    assert.ok(spec.paths[path+'/sharing-requests/{requestId}/apply'].post);
  }
  assert.deepEqual(Object.keys(spec.paths['/v1/groups']),['get']);
  const table = '/v1/tables/{tableId}';
  assert.equal(spec.paths[table+'/grants'].put, undefined);
  assert.equal(spec.paths[table+'/grants/{grantId}'], undefined);
  assert.ok(spec.paths[table+'/sharing-requests'].post);
  assert.ok(spec.paths[table+'/sharing-requests/{requestId}/apply'].post);
  assert.deepEqual(spec.paths['/v1/sharing-decisions'].post.security, []);
  assert.deepEqual(spec.components.schemas.Manifest.properties.format.enum,['pims.workspace.v3']);
  for (const match of JSON.stringify(spec).matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g)) {
    assert.ok(spec.components.schemas[match[1]], 'Missing schema ' + match[1]);
  }
  assert.equal((await app.inject('/v1/tables')).statusCode, 401);
});

test('the session is checked after the complete request body has arrived', async (t) => {
  let complete = false;
  const observed = [];
  const store = {
    async session() {
      observed.push(complete);
      return null;
    }
  };
  const app = await buildApp({ identity: { jwksUrl: 'https://issuer.example/keys' } }, store);
  t.after(() => app.close());
  const payload = Readable.from((async function* () {
    yield Buffer.from('{"name":');
    yield Buffer.from('"Projects"}');
    complete = true;
  })());
  const result = await app.inject({
    method: 'POST', url: '/v1/tables', payload,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + 'x'.repeat(43) }
  });
  assert.equal(result.statusCode, 401);
  assert.deepEqual(observed, [true]);
});

test('an independent browser renderer can call the API and protected routes still require a bearer', async (t) => {
  const config = JSON.parse(await readFile(new URL('./config.json', import.meta.url)));
  const app = await buildApp(config, {});
  t.after(() => app.close());
  for (const origin of ['http://localhost:4173', 'http://127.0.0.1:4174', 'https://classroom.example']) {
    const response = await app.inject({
      method: 'OPTIONS',
      url: '/v1/token',
      headers: {
        origin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type'
      }
    });
    assert.equal(response.statusCode, 204);
    assert.equal(response.headers['access-control-allow-origin'], '*');
    assert.equal(response.headers['access-control-allow-credentials'], undefined);
    assert.match(response.headers['access-control-allow-headers'], /authorization/i);
    const protectedRead = await app.inject({ url: '/v1/tables', headers: { origin } });
    assert.equal(protectedRead.statusCode, 401);
    assert.equal(protectedRead.headers['access-control-allow-origin'], '*');
  }
});

test('exchange checks the external issuer, signature, audience, expiry and operation scope', async (t) => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const key = { ...(await exportJWK(publicKey)), kid: 'fixture', alg: 'RS256' };
  const jwks = createServer((_req, res) =>
    res.setHeader('Content-Type', 'application/json').end(JSON.stringify({ keys: [key] }))
  );
  await new Promise((resolve) => jwks.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => jwks.close(resolve)));
  const issuer = 'https://issuer.example';
  const identity = { issuer, audience: 'pims', jwksUrl: 'http://127.0.0.1:' + jwks.address().port };
  const verify = verifier({ identity });
  const now = Math.floor(Date.now() / 1000);
  const sign = (aud, exp, iss = issuer, signingKey = privateKey, claims = {}) =>
    new SignJWT(claims)
      .setSubject('reader')
      .setIssuer(iss)
      .setAudience(aud)
      .setExpirationTime(exp)
      .setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
      .sign(signingKey);
  for (const invalid of [
    await sign('other-app', now + 100),
    await sign('pims', now - 10),
    await sign('pims', now + 100, 'https://other.example'),
    await sign('pims', now + 100, issuer, (await generateKeyPair('RS256')).privateKey)
  ])
    await assert.rejects(verify(invalid), { code: 'invalid_grant' });
  let persisted;
  const store = {
    newSession: async (s) => {
      persisted = s;
    }
  };
  const subject_token = await sign('pims', now + 100);
  const cognito = verifier({ identity: { ...identity, tokenUse: 'id' } });
  await assert.rejects(cognito(subject_token), { code: 'invalid_grant' });
  const typed = (token_use) => sign('pims', now + 100, issuer, privateKey, { token_use });
  await assert.rejects(cognito(await typed('access')), { code: 'invalid_grant' });
  assert.equal((await cognito(await typed('id'))).sub, 'reader');
  const result = await exchange(store, verify, { subject_token });
  assert.equal(result.scope, 'read:view');
  assert.ok(result.expires_in > 0 && result.expires_in <= 100);
  assert.equal(persisted.digest.length, 32);
  assert.ok(!Object.values(persisted).includes(result.access_token));
  await assert.rejects(exchange(store, verify, { subject_token, scope: 'everything' }), {
    code: 'invalid_scope'
  });
});
