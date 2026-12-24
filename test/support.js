import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { PostgresStore } from '../host/store.js';
import { buildApp } from '../host/app.js';
import { record } from '../host/cells.js';
import { textType } from '../host/model.js';

// Seed an existing field in the isolated test schema. New definitions require
// a binding, but previously stored text still needs full history coverage.
export async function existingText(store, tableId, name, attributes = {}) {
  const field = { id: randomUUID(), name, attributes, typeRef: textType };
  await store.transaction(async db => {
    await db.query(
      `INSERT INTO pims_fields (id, table_id, name, position, attributes, type_ref)
       SELECT $1, $2, $3, COALESCE(MAX(position), -1) + 1, $4, $5
       FROM pims_fields WHERE table_id=$2`,
      [field.id, tableId, name, attributes, field.typeRef]
    );
    await record(db, tableId, { kind: 'field', fieldId: field.id });
  });
  return field;
}

export function nullable() {
  const pin = { id: 'sha256:'+'1'.repeat(64), version:'2.0.0', digest:'sha256:'+'2'.repeat(64),
    manifestDigest:'sha256:'+'3'.repeat(64) };
  const types = {
    receipt: { packages: [{...pin, name:'nullable', apiVersion:'2.0.0', settingsSchema:{
      $schema:'https://json-schema.org/draft/2020-12/schema', type:'object', properties:{}, additionalProperties:false
    }}] },
    run(_pin, op, value) {
      if (op === 'describe') return { $schema:'https://json-schema.org/draft/2020-12/schema',type:'null' };
      if (op === 'validate') return value === null;
      throw Error('Absence must never reach interpret or merge.');
    }
  };
  return {pin, types};
}

export const allScopes = 'tables:read tables:write grants:manage';
export async function subjectToken(subject) {
  const res = await fetch((process.env.PIMS_TEST_ISSUER || 'http://127.0.0.1:4100') + '/token/' + subject, {
    method: 'POST',
    redirect: 'error'
  });
  assert.equal(res.status, 200, 'Start the loopback demo issuer.');
  return (await res.json()).token;
}
export function tokenBody(token, scope = allScopes, resource) {
  const body = {
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    subject_token: token,
    scope
  };
  if (resource) body.resource = 'urn:pims:table:' + resource;
  return body;
}
export function demoDatabase() {
  if (process.env.PIMS_TEST_DATABASE_URL) return process.env.PIMS_TEST_DATABASE_URL;
  if (existsSync('.env')) process.loadEnvFile('.env');
  const password = process.env.PIMS_DEMO_DB_PASSWORD;
  if (!password) throw Error('Initialize and start the local Compose demo first.');
  return 'postgresql://pims:' + encodeURIComponent(password) + '@127.0.0.1:55432/pims';
}
// The database suite exercises ID-token verification without an interactive
// login or a service that can issue tokens for arbitrary subjects.
const signFor = new WeakMap();
async function testIdentity(t) {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const kid = randomUUID();
  const jwks = JSON.stringify({ keys: [{ ...await exportJWK(publicKey), kid, alg: 'RS256' }] });
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/keys') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(jwks);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => server.close());
  const identity = { issuer: 'https://identity.example.test/' + kid, audience: 'test-client',
    tokenUse: 'id', jwksUrl: 'http://127.0.0.1:' + server.address().port + '/keys' };
  const sign = subject => new SignJWT({ token_use: 'id' })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setSubject(subject).setIssuer(identity.issuer).setAudience(identity.audience)
    .setIssuedAt().setExpirationTime('5m').sign(privateKey);
  return { identity, sign };
}

export async function isolatedStore(t) {
  const { identity, sign } = await testIdentity(t);
  const url = new URL(demoDatabase());
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  const schema = 'pims_test_' + randomUUID().replaceAll('-', '');
  // The identifier is generated locally and this connection creates its own fresh schema.
  await admin.query('CREATE SCHEMA ' + schema);
  url.searchParams.set('options', '-c search_path=' + schema);
  const services = [];
  t.after(async () => {
    try {
      for (const { app, store } of services) {
        await app.close();
        await store.close();
      }
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    } finally {
      await admin.end();
    }
  });
  return async (workspaceId, owner, types) => {
    const config = JSON.parse(readFileSync(new URL('../config/demo.json', import.meta.url)));
    config.workspaceId = workspaceId;
    config.identity = identity;
    config.databaseUrl = url.href;
    const store = new PostgresStore(config, types);
    const app = await buildApp(config, store, types);
    signFor.set(app, sign);
    services.push({ app, store });
    await store.bootstrap(owner);
    await store.ready();
    return { app, store };
  };
}
export async function request(app, method, url, token, payload, expected = 200) {
  const res = await app.inject({
    method,
    url,
    headers: token ? { authorization: 'Bearer ' + token } : {},
    payload
  });
  assert.equal(
    res.statusCode,
    expected,
    method +
      ' ' +
      url +
      ' returned ' +
      res.statusCode +
      (res.statusCode >= 400 ? ' (' + res.json().error + ')' : '')
  );
  return res.statusCode === 204 ? null : res.json();
}
export async function session(app, subject, scope, resource) {
  const body = new URLSearchParams(tokenBody(await signFor.get(app)(subject), scope, resource));
  const result = await app.inject({
    method: 'POST',
    url: '/v1/token',
    payload: body.toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded' }
  });
  assert.equal(result.statusCode, 200, 'Form token exchange succeeded');
  return result.json().access_token;
}
