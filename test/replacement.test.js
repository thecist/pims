import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import tls from 'node:tls';
import https from 'node:https';
import pg from 'pg';
import { chromium } from 'playwright';
import { allScopes, demoDatabase, subjectToken, tokenBody } from './support.js';

const host = 'https://localhost:8443';
const renderer = 'http://127.0.0.1:4173';
const compose = (...args) =>
  execFileSync('docker', ['compose', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();

async function connectTLS(ca) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: '127.0.0.1', port: 8443, servername: 'localhost', ca }, () => {
      const spki = socket.getPeerX509Certificate().publicKey.export({ type: 'spki', format: 'der' });
      const fingerprint = createHash('sha256').update(spki).digest('base64');
      socket.end();
      resolve(fingerprint);
    });
    socket.on('error', reject);
  });
}

function client(ca) {
  return async (method, path, token, body, status = 200) => {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body) headers['Content-Type'] = 'application/json';
    const { code, bytes } = await new Promise((resolve, reject) => {
      const req = https.request(host + path, { method, headers, ca, family: 4 }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ code: res.statusCode, bytes: Buffer.concat(chunks).toString() }));
      });
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
    assert.equal(code, status, method + ' ' + path + ' returned ' + code);
    return bytes ? JSON.parse(bytes) : null;
  };
}

async function login(page, subject) {
  await page.goto(renderer);
  await page.getByLabel('Host address').fill(host);
  await page.getByLabel('Identity token').fill(await subjectToken(subject));
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByText('Connected.', { exact: true }).waitFor();
}

async function visibleValue(page, label) {
  const cell = page.getByLabel(label, { exact: true });
  await cell.waitFor({ state: 'visible' });
  return cell.inputValue();
}

async function makeTable(page, name, field, first, edited) {
  await page.getByLabel('New table').fill(name);
  await page.getByRole('button', { name: 'Create table' }).click();
  await page.getByRole('heading', { name, exact: true }).waitFor();
  await page.getByLabel('New text field').fill(field);
  await page.getByRole('button', { name: 'Add field' }).click();
  await page.getByLabel('New ' + field, { exact: true }).fill(first);
  await page.getByRole('button', { name: 'Add row', exact: true }).click();
  await page.getByLabel(field + ' row 1').fill(edited);
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByText('Changes saved.', { exact: true }).waitFor();
  assert.equal(await visibleValue(page, field + ' row 1'), edited);
}

async function share(page, subject) {
  if (!(await page.locator('#sharing').evaluate((el) => el.open)))
    await page.getByText('Sharing', { exact: true }).click();
  await page.getByLabel('Recipient subject').fill(subject);
  await page.getByRole('button', { name: 'Grant read access' }).click();
  await page.getByRole('button', { name: 'Revoke ' + subject }).waitFor();
}

test(
  'HTTPS renderer round trip, direct sharing, live revocation and real host replacement',
  { timeout: 150000 },
  async (t) => {
    const ca = compose('exec', '-T', 'gateway', 'cat', '/data/caddy/pki/authorities/local/root.crt');
    const pin = await connectTLS(ca);
    const api = client(ca);
    const issue = async (subject, scope) =>
      (await api('POST', '/v1/token', null, tokenBody(await subjectToken(subject), scope))).access_token;
    const owner = await issue('owner', allScopes),
      reader = await issue('reader', 'tables:read'),
      service = await issue('projects-api', 'tables:read');
    const existing = (await api('GET', '/v1/tables', owner)).tables.map((t) => t.name);
    const suffix =
      existing.includes('Inventory') || existing.includes('Projects')
        ? ' ' + randomUUID().slice(0, 8)
        : '';
    const inventory = 'Inventory' + suffix,
      projects = 'Projects' + suffix;
    // Pin only this demo gateway's CA-verified leaf key inside the ephemeral browser.
    const browser = await chromium.launch({
      channel: process.env.PIMS_BROWSER_CHANNEL || undefined,
      headless: true,
      args: ['--ignore-certificate-errors-spki-list=' + pin]
    });
    t.after(() => browser.close());
    const ownerContext = await browser.newContext();
    let page = await ownerContext.newPage();
    const pageErrors = [];
    ownerContext.on('page', (p) => p.on('pageerror', (err) => pageErrors.push(err.message)));
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await login(page, 'owner');
    await makeTable(page, inventory, 'Item', 'Desk lamp', 'Reading lamp');
    await share(page, 'reader');
    await makeTable(page, projects, 'Project title', 'Table app', 'PIMS v1');
    await share(page, 'projects-api');

    const catalog = (await api('GET', '/v1/tables', owner)).tables;
    const invId = catalog.find((t) => t.name === inventory).id,
      projId = catalog.find((t) => t.name === projects).id;
    const inv = '/v1/tables/' + invId,
      proj = '/v1/tables/' + projId;
    const beforeInventory = await api('GET', inv, owner),
      beforeProjects = await api('GET', proj, owner);
    const invRows = await api('GET', inv + '/rows', reader),
      projRows = await api('GET', proj + '/rows', service);
    assert.equal(invRows.rows[0].values[beforeInventory.fields[0].id], 'Reading lamp');
    assert.equal(projRows.rows[0].values[beforeProjects.fields[0].id], 'PIMS v1');
    const db = new pg.Client({ connectionString: demoDatabase() });
    await db.connect();
    try {
      const res = await db.query('SELECT id, cells FROM pims_rows WHERE table_id=$1', [invId]);
      assert.deepEqual(
        res.rows,
        invRows.rows.map((r) => ({ id: r.id, cells: r.values }))
      );
    } finally {
      await db.end();
    }
    await api('GET', proj + '/rows', reader, undefined, 404);
    await api('GET', inv + '/rows', service, undefined, 404);
    const sharedCatalog = await api('GET', '/v1/tables', reader);
    assert.equal(sharedCatalog.workspace, null);
    assert.ok(!sharedCatalog.tables.some((t) => t.id === projId));

    await page.close();
    page = await ownerContext.newPage();
    await login(page, 'owner');
    await page.getByRole('button', { name: inventory, exact: true }).click();
    assert.equal(await visibleValue(page, 'Item row 1'), 'Reading lamp');
    await share(page, 'reader'); // Repeating the grant keeps its ID and has one visible effect.
    await page.getByRole('button', { name: 'Revoke reader' }).click();
    await page.getByText('Access revoked.', { exact: true }).waitFor();
    await api('GET', inv + '/rows', reader, undefined, 404);
    const remaining = await api('GET', proj + '/grants', owner);
    assert.ok(remaining.grants.some((g) => g.subject === 'projects-api'));
    await page.close();

    const oldHost = compose('ps', '-q', 'host'),
      oldDb = compose('ps', '-q', 'db');
    assert.ok(oldHost && oldDb);
    compose('up', '-d', '--wait', '--no-deps', '--force-recreate', 'host');
    assert.notEqual(compose('ps', '-q', 'host'), oldHost);
    assert.equal(compose('ps', '-q', 'db'), oldDb);
    assert.deepEqual(await api('GET', inv, owner), beforeInventory);
    assert.deepEqual(await api('GET', proj, owner), beforeProjects);
    assert.deepEqual(await api('GET', inv + '/rows', owner), invRows);
    assert.deepEqual(await api('GET', proj + '/rows', service), projRows);
    assert.deepEqual(await api('GET', inv + '/grants', owner), { grants: [] });
    assert.deepEqual(await api('GET', proj + '/grants', owner), remaining);
    await api('GET', inv + '/rows', reader, undefined, 404);
    page = await ownerContext.newPage();
    await login(page, 'owner');
    await page.getByRole('button', { name: inventory, exact: true }).click();
    assert.equal(await visibleValue(page, 'Item row 1'), 'Reading lamp');
    await page.getByRole('button', { name: projects, exact: true }).click();
    assert.equal(await visibleValue(page, 'Project title row 1'), 'PIMS v1');
    assert.deepEqual(pageErrors, []);
    t.diagnostic(
      'Reopened ' +
        inventory +
        ' and ' +
        projects +
        ' over HTTPS after replacing only the host container.'
    );
  }
);
