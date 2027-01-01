import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { PostgresStore } from '../host/store.js';
import { buildApp } from '../host/app.js';
// A signed-release-shaped catalog fixture. Edits replace the first sensor reading.
// A long, unchanged suffix exercises checkpoint compression without involving UI code.
export function readings() {
  const pin = {id:'sha256:'+'a'.repeat(64), version:'2.0.0',
    digest:'sha256:'+'b'.repeat(64), manifestDigest:'sha256:'+'c'.repeat(64)};
  const $schema = 'https://json-schema.org/draft/2020-12/schema';
  const binding = {pin, settings:{}, required:false, approval:'automatic'};
  const types = {
    receipt: {packages: [{...pin, name:'readings', apiVersion:'2.0.0', settingsSchema:{
      $schema, type:'object', properties:{}, additionalProperties:false
    }}]},
    run(actual, operation, current, next, edits) {
      assert.deepEqual(actual,pin);
      if (operation === 'describe') return {$schema,type:'array',minItems:1,items:{type:'integer'}};
      if (operation === 'validate') return Array.isArray(current) && current.length > 0 &&
        current.every(Number.isSafeInteger);
      if (operation === 'interpret' && Number.isSafeInteger(next)) return {reading:next};
      if (operation === 'apply' && Number.isSafeInteger(next?.reading)) return [next.reading,...current.slice(1)];
      if (operation === 'merge') return {kind:'Apply',effectiveEdits:edits};
      throw Error('Unexpected operation or value');
    }
  };
  return {binding,types};
}

export async function addReadingField(app, owner, tableId, name, attributes = {}) {
  const {binding} = readings();
  return request(app,'POST','/v1/tables/'+tableId+'/fields',owner,{name,attributes,binding},201);
}

export async function setReading(app, owner, cell, baseVersion, reading) {
  const proposal = {proposalId:randomUUID(),revision:1,baseVersion,
    ...(baseVersion ? {inputs:[reading]} : {initialize:[reading]})};
  const receipt = await request(app,'POST',cell+'/proposals',owner,proposal);
  assert.equal(receipt.decision.outcome,'applied');
  assert.equal(receipt.decision.version,baseVersion+1);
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

export const allScopes = 'read:view write:view manage:grants';
export function tokenBody(token, scope = allScopes, resource) {
  const body = {
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    subject_token: token,
    scope
  };
  if (resource) body.resource = resource.startsWith('urn:pims:') ? resource : 'urn:pims:table:' + resource;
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
const approvalKeys = new WeakMap();
export async function testIdentity(t, kid = randomUUID()) {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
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
  const identity = { issuer: 'https://identity.example.test/' + randomUUID(), audience: 'test-client',
    tokenUse: 'id', jwksUrl: 'http://127.0.0.1:' + server.address().port + '/keys' };
  const sign = (subject, issuer = identity.issuer, audience = identity.audience, use = 'id') =>
    new SignJWT({ token_use: use })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setSubject(subject).setIssuer(issuer).setAudience(audience)
    .setIssuedAt().setExpirationTime('5m').sign(privateKey);
  return { identity, sign };
}

export async function isolatedStore(t, configure = () => {}, provider) {
  const { identity, sign } = provider ?? await testIdentity(t);
  const approvalKey = await generateKeyPair('EdDSA');
  const approval = { origin:'https://approval.example.test', hostOrigin:'https://host.example.test',
    publicKey:await exportJWK(approvalKey.publicKey) };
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
  return async (workspaceId, owner, types, settings = approval) => {
    const config = JSON.parse(readFileSync(new URL('./config.json', import.meta.url)));
    config.workspaceId = workspaceId;
    config.identity = identity;
    config.databaseUrl = url.href;
    config.approval = settings;
    configure(config);
    const store = new PostgresStore(config, types);
    const app = await buildApp(config, store, types);
    signFor.set(app, sign);
    approvalKeys.set(app, approvalKey.privateKey);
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
// Expire the checked session before the handler enters its transaction.
export function expireAfterAuthentication(t,store) {
  const check=store.session.bind(store);
  t.mock.method(store,'session',async digest=>{
    const principal=await check(digest);
    assert.ok(principal);
    await store.pool.query('UPDATE pims_sessions SET expires_at=clock_timestamp() WHERE digest=$1',[digest]);
    return principal;
  },{times:1});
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

// Only an isolated test authority has this signing key. Exercise the actual
// browser receipt route, never a grant bypass or privileged host flag.
export function linkData(pending) {
  const bytes = Buffer.from(new URL(pending.approvalUrl).hash.slice(1),'base64url');
  return { ...JSON.parse(bytes), digest:createHash('sha256').update(bytes).digest('base64url') };
}

export async function signDecision(app, pending, decision = 'approve', overrides = {}) {
  const link = linkData(pending);
  return new SignJWT({decision, digest:link.digest, provider:link.account.issuer,
    subject:link.account.subject, ...overrides})
    .setProtectedHeader({alg:'EdDSA',typ:'approval+jwt'}).setIssuer(new URL(pending.approvalUrl).origin)
    .setAudience(link.reply).setJti(link.id).setIssuedAt().setExpirationTime('1m').sign(approvalKeys.get(app));
}

export async function confirmSharing(app, pending, decision = 'approve', status = 200, overrides) {
  const receipt = await signDecision(app,pending,decision,overrides);
  const response = await app.inject({method:'POST',url:'/v1/sharing-decisions',
    headers:{'content-type':'application/x-www-form-urlencoded'},payload:new URLSearchParams({receipt}).toString()});
  assert.equal(response.statusCode,status,response.body);
}

export async function approvedSharing(app, root, owner, input) {
  const url = root + '/sharing-requests';
  const pending = await request(app,'POST',url,owner,{...input,useBefore:null},201);
  await confirmSharing(app,pending);
  await request(app,'POST',url+'/'+pending.id+'/apply',owner,{});
}

export async function grantRead(app,root,owner,subject,expiresAt = null) {
  await approvedSharing(app,root,owner,{action:'grant',grants:[{subject,permission:'read',expiresAt}]});
  const {grants} = await request(app,'GET',root+'/grants',owner);
  return grants.find(g => g.subject===subject);
}

export function revokeRead(app,root,owner,grantId) {
  return approvedSharing(app,root,owner,{action:'revoke',grantIds:[grantId]});
}
