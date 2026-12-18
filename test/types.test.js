import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import {
  cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';
import { pack } from 'tar-stream';
import { snapshot, verifyCandidate } from '../host/types/tooling.js';
import { bundlePath, loadTypes } from '../host/types/registry.js';
import { encode, sha256 } from '../host/types/trust.js';

function workingDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'pims-type-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function publicKey(pair) {
  return pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}

function signed(record, pair) {
  return { record, signature: sign(null, encode(record), pair.privateKey).toString('base64') };
}

function publisher() {
  const initial = generateKeyPairSync('ed25519');
  const recovery = generateKeyPairSync('ed25519');
  const genesis = signed({
    kind: 'datatype', nonce: randomBytes(32).toString('hex'),
    initialPublicKey: publicKey(initial), recoveryPublicKey: publicKey(recovery)
  }, initial);
  return { initial, recovery, genesis, id: sha256(encode(genesis)) };
}

const source = [
  "import { calls } from './shared.js';",
  'export default {',
  '  settingsSchema: { type: "object", properties: {}, additionalProperties: false },',
  '  validate(value, settings) { return value <= settings.limit; },',
  '  interpret(current, input, settings) { return { input, calls: calls() }; },',
  '  apply(current, edit) { return current + edit.input; },',
  '  diff(previous, next) { return { input: next - previous }; },',
  '  merge(base, left, right, settings) { return { kind: "Apply", edit: right }; }',
  '};'
].join('\n');

async function release(directory, options = {}) {
  const {
    author = publisher(), rotations = [], signer = author.initial, version = '1.0.0',
    code = source, metadata, extra = []
  } = options;
  const dir = mkdtempSync(join(directory, 'release-'));
  const name = 'example';
  const pkg = { name, version, type: 'module', exports: './index.js', ...metadata };
  const tar = pack();
  const output = buffer(tar);
  tar.entry({ name: 'package/package.json' }, encode(pkg));
  tar.entry({ name: 'package/index.js' }, code);
  tar.entry({ name: 'package/shared.js' }, 'let n = 0; export function calls() { return ++n; }');
  for (const header of extra) tar.entry(header, '');
  tar.finalize();
  const archive = gzipSync(await output);
  const digest = sha256(archive);
  const { id, genesis } = author;
  const manifest = encode({
    format: 'pims.datatype.v1', apiVersion: options.apiVersion ?? '1.0.0', version, name, id, digest,
    identity: { genesis, rotations }
  });
  const pin = { id, version, digest, manifestDigest: sha256(manifest) };
  writeFileSync(join(dir, 'manifest.json'), manifest);
  writeFileSync(join(dir, 'manifest.sig'), sign(null, manifest, signer.privateKey));
  writeFileSync(join(dir, 'package.tgz'), archive);
  return { dir, pin };
}

// A fixture represents the read-only layout the host receives from any installer.
async function mount(directory, releases, filename = 'types.lock.json') {
  mkdirSync(join(directory, 'packages'), { recursive: true });
  for (const { dir, pin } of releases) cpSync(dir, bundlePath(directory, pin), { recursive: true });
  const packages = releases.map(r => r.pin);
  writeFileSync(join(directory, filename), encode({ format: 'pims.types.v1', packages }));
  if (filename === 'types.lock.json.pending') return verifyCandidate(directory);
  return (await loadTypes(directory)).receipt;
}

test('identical bytes and repeatable host loading in either lock order', async t => {
  const dir = workingDirectory(t);
  const a = await release(dir);
  const b = await release(dir);
  const first = join(dir, 'first');
  const other = join(dir, 'other');
  const alone = await mount(first, [a]);
  assert.equal(alone.packages.length, 1);
  const together = await mount(first, [a, b]);
  assert.deepEqual(together, await mount(other, [b, a]));
  const exported = await snapshot(first, together.fingerprint);
  assert.equal(exported.sources.length, 2);
  assert.equal(exported.releases.length, 2);
  assert.equal(exported.receipt.fingerprint, together.fingerprint);
  await assert.rejects(snapshot(first, alone.fingerprint), /fingerprint/);
  assert.equal(together.fileCount, 6);
  assert.equal(together.uniqueFiles, 3);
  assert.notEqual(alone.fingerprint, together.fingerprint);
  const { run } = await loadTypes(other, together.fingerprint);
  for (const pin of [a.pin, b.pin, a.pin]) {
    assert.equal(run(pin, 'validate', 4, { limit: 3 }), false);
    assert.deepEqual(run(pin, 'interpret', 1, 2, {}), { input: 2, calls: 1 });
    assert.equal(run(pin, 'apply', 1, { input: 2 }), 3);
    assert.deepEqual(run(pin, 'diff', 1, 3), { input: 2 });
    assert.deepEqual(run(pin, 'merge', 1, {}, { input: 2 }, {}), { kind: 'Apply', edit: { input: 2 } });
  }
  assert.throws(() => run({ ...a.pin, version: '2.0.0' }, 'validate'), /not installed/);
  assert.throws(() => run({ ...a.pin, digest: sha256('other') }, 'validate'), /not installed/);
  assert.throws(() => run(a.pin, 'constructor'), /Unsupported/);
});

test('two API generations use independent pins and only API 2 can describe', async t => {
  const dir = workingDirectory(t);
  const author = publisher();
  const v1 = await release(dir, { author });
  const v2 = await release(dir, { author, version: '2.0.0', apiVersion: '2.0.0',
    code: source.replace('settingsSchema:', 'describe(s) { return { maximum: s.limit }; }, settingsSchema:') });
  const receipt = await mount(dir, [v1, v2]);
  const { run } = await loadTypes(dir, receipt.fingerprint);
  assert.throws(() => run(v1.pin, 'describe', {}), /Unsupported/);
  assert.deepEqual(run(v2.pin, 'describe', { limit: 0 }), { maximum: 0 });
  const bad = await release(dir, { apiVersion: '2.0.0' });
  await assert.rejects(mount(join(dir, 'bad'), [bad]), /execution/);
  const future = await release(dir, { apiVersion: '3.0.0' });
  await assert.rejects(mount(join(dir, 'future'), [future]), /contract/);
});

test('old and new releases coexist across signing and recovery rotations', async t => {
  const dir = workingDirectory(t);
  const author = publisher();
  const second = generateKeyPairSync('ed25519');
  const third = generateKeyPairSync('ed25519');
  const change = signed({ previous: author.id, nextPublicKey: publicKey(second), authority: 'signing' }, author.initial);
  const reset = signed({ previous: sha256(encode(change)), nextPublicKey: publicKey(third), authority: 'recovery' }, author.recovery);
  const a = await release(dir, { author });
  const b = await release(dir, {
    author, version: '2.0.0', rotations: [change, reset], signer: third,
    code: source.replace('current + edit.input', 'current * edit.input')
  });
  await mount(dir, [a, b]);
  const { run } = await loadTypes(dir);
  assert.equal(run(a.pin, 'apply', 2, { input: 3 }), 5);
  assert.equal(run(b.pin, 'apply', 2, { input: 3 }), 6);
  const broken = await release(dir, { author, version: '3.0.0', rotations: [reset], signer: third });
  await assert.rejects(mount(dir, [broken], 'types.lock.json.pending'), /Broken key history/);
  assert.equal((await loadTypes(dir)).receipt.packages.length, 2);
});

test('changed or missing release bytes and lock changes fail closed', async t => {
  const dir = workingDirectory(t);
  const a = await release(dir);
  const { fingerprint } = await mount(dir, [a]);
  await assert.rejects(loadTypes(dir, ''), /fingerprint/);
  for (const name of ['manifest.json', 'manifest.sig', 'package.tgz']) {
    const path = join(bundlePath(dir, a.pin), name);
    const bytes = readFileSync(path);
    const changed = Buffer.from(bytes);
    changed[0] ^= 1;
    writeFileSync(path, changed);
    await assert.rejects(loadTypes(dir, fingerprint), /Manifest|signature|digest/);
    unlinkSync(path);
    await assert.rejects(loadTypes(dir, fingerprint), /ENOENT/);
    writeFileSync(path, bytes);
  }
  const path = join(dir, 'types.lock.json');
  for (const packages of [[], [a.pin, a.pin], [{ ...a.pin, version: 'latest' }], [{ ...a.pin, manifestDigest: '../x' }]]) {
    writeFileSync(path, encode({ format: 'pims.types.v1', packages }));
    await assert.rejects(loadTypes(dir, fingerprint), /fingerprint|Duplicate|Expected/);
  }
  unlinkSync(path);
  await assert.rejects(loadTypes(dir, fingerprint), /ENOENT/);
  await assert.rejects(loadTypes(undefined, fingerprint), /fingerprint/);
  assert.equal((await loadTypes(undefined, '')).receipt.packages.length, 0);
});

test('candidate preflight rejects invalid packages without changing the active installation', async t => {
  const dir = workingDirectory(t);
  const a = await release(dir);
  const b = await release(dir);
  const original = await mount(dir, [a]);
  for (const options of [
    { code: source.replace('merge(', 'other(') },
    { code: source.replace('properties: {}', 'properties: []') },
    { code: "import 'node:fs';\n" + source },
    { code: "import '../outside.js';\n" + source },
    { metadata: { scripts: { postinstall: 'exit 1' } } },
    { metadata: { dependencies: { other: '*' } } },
    { extra: [{ name: 'package/index.js' }] },
    { extra: [{ name: 'package/../outside.js' }] },
    { extra: [{ name: 'package/x', type: 'symlink', linkname: '../outside.js' }] }
  ]) {
    const bad = await release(dir, options);
    await assert.rejects(mount(dir, [b, bad], 'types.lock.json.pending'));
    assert.deepEqual((await loadTypes(dir)).receipt, original);
  }
  assert.equal((await mount(dir, [a, b], 'types.lock.json.pending')).packages.length, 2);
});

test('calls get JSON only, no ambient access, and bounded execution', async t => {
  const dir = workingDirectory(t);
  const code = source.replace('return current + edit.input;', [
    'if (current) while (true) {}',
    'return [typeof process, typeof require, typeof fetch, typeof Date, typeof Math.random,',
    '  typeof WebSocket, typeof performance, typeof setTimeout, typeof globalThis.crypto];'
  ].join('\n'));
  const item = await release(dir, { code });
  const { pin } = item;
  await mount(dir, [item]);
  const { run } = await loadTypes(dir);
  assert.deepEqual(run(pin, 'apply', 0, {}), Array(9).fill('undefined'));
  assert.throws(() => run(pin, 'apply', 1, {}), /exceeded/);
  assert.throws(() => run(pin, 'apply', 0, 'x'.repeat(1024 * 1024)), /too large/);
  assert.deepEqual(run(pin, 'apply', 0, {}), Array(9).fill('undefined'));
});
