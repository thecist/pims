import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PostgresStore } from '../host/store.js';
import { buildApp } from '../host/app.js';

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
export async function isolatedStore(t) {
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
    config.identity.issuer = process.env.PIMS_TEST_ISSUER || 'http://127.0.0.1:4100';
    config.identity.jwksUrl = config.identity.issuer + '/.well-known/jwks.json';
    config.databaseUrl = url.href;
    const store = new PostgresStore(config, types);
    const app = await buildApp(config, store, types);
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
  const body = new URLSearchParams(tokenBody(await subjectToken(subject), scope, resource));
  const result = await app.inject({
    method: 'POST',
    url: '/v1/token',
    payload: body.toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded' }
  });
  assert.equal(result.statusCode, 200, 'Form token exchange succeeded');
  return result.json().access_token;
}
