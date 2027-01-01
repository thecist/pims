import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { extract } from 'tar-stream';
import { createEngine } from './runtime.js';
import { matchesSchema } from './schema.js';
import { checkStandards } from './standards.js';
import { encode, sha256, verifyRelease } from './trust.js';

export const format = 'pims.types.v1';
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const MiB = 1024 * 1024;

function read(path, limit) {
  const info = lstatSync(path);
  if (!info.isFile() || info.size > limit) throw new Error('Invalid or oversized package file.');
  const bytes = readFileSync(path);
  if (bytes.length > limit) throw new Error('Oversized package file.');
  return bytes;
}

function checkPin(pin) {
  if (!pin || Object.keys(pin).sort().join() !== 'digest,id,manifestDigest,version' ||
      ![pin.id, pin.digest, pin.manifestDigest].every(d => typeof d === 'string' && digestPattern.test(d)) ||
      typeof pin.version !== 'string' || !versionPattern.test(pin.version)) {
    throw new Error('Expected an exact ID, version, archive digest and manifest digest.');
  }
  return pin;
}

export function releaseKey(pin) {
  return pin.id + '@' + pin.version;
}

export function readLock(path) {
  const lock = JSON.parse(utf8.decode(read(path, 64 * 1024)));
  if (lock?.format !== format || !Array.isArray(lock.packages) || Object.keys(lock).length !== 2) {
    throw new Error('Invalid type lock.');
  }
  const pins = lock.packages.map(checkPin);
  if (new Set(pins.map(releaseKey)).size !== pins.length) throw new Error('Duplicate type release.');
  return pins;
}

export function bundlePath(directory, pin) {
  return join(directory, 'packages', pin.manifestDigest.slice(7));
}

export function readBundle(directory) {
  return {
    'manifest.json': read(join(directory, 'manifest.json'), 64 * 1024),
    'manifest.sig': read(join(directory, 'manifest.sig'), 64),
    'package.tgz': read(join(directory, 'package.tgz'), 4 * MiB)
  };
}

// Keep archive paths virtual. Only source text from this release enters its module map.
async function unpack(archive, manifest, contents) {
  const stream = extract();
  stream.end(gunzipSync(archive, { maxOutputLength: 8 * MiB }));
  const files = new Map();
  for await (const entry of stream) {
    const { name, type } = entry.header;
    const path = name.slice('package/'.length);
    if (type !== 'file' || !name.startsWith('package/') || /[\\:\x00-\x1f]/.test(path) ||
        path.split('/').some(part => !part || part === '..' || part === '.') ||
        files.has(path) || files.size >= 512) {
      throw new Error('Invalid or duplicate archive entry.');
    }
    const chunks = [];
    for await (const chunk of entry) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const hash = sha256(bytes);
    if (!contents.byHash.has(hash)) {
      if (bytes.length > contents.remaining) throw new Error('Type installation exceeds the file budget.');
      contents.remaining -= bytes.length;
      contents.byHash.set(hash, { bytes });
    }
    files.set(path, contents.byHash.get(hash));
  }

  if (!files.has('package.json')) throw new Error('Missing package.json.');
  const pkg = JSON.parse(utf8.decode(files.get('package.json').bytes));
  if (pkg.type !== 'module' || pkg.version !== manifest.version ||
      typeof pkg.name !== 'string' || pkg.name.split('/').at(-1) !== manifest.name ||
      typeof pkg.exports !== 'string' || !pkg.exports.startsWith('./') ||
      ['scripts', 'dependencies', 'optionalDependencies', 'peerDependencies'].some(
        key => Object.keys(pkg[key] ?? {}).length
      )) {
    throw new Error('Expected a self-contained ESM package matching its manifest.');
  }
  const modules = new Map();
  for (const [path, file] of files) {
    if (!/\.m?js$/.test(path)) continue;
    file.source ??= utf8.decode(file.bytes);
    modules.set(path, file.source);
  }
  if (!modules.has(pkg.exports.slice(2))) throw new Error('Missing type entry point.');
  if (pkg.pimsMerge !== undefined && !['pims.resolutions.v1','pims.resolutions.v2'].includes(pkg.pimsMerge)) {
    throw new Error('Unsupported type merge format.');
  }
  if (pkg.pimsInterpret !== undefined && (!pkg.pimsMerge || pkg.pimsInterpret !== 'pims.operations.v1')) {
    throw new Error('Unsupported type interpret format.');
  }
  if (pkg.pimsStandardSettings !== undefined && pkg.pimsStandards === undefined) {
    throw new Error('Suite settings require declared standards.');
  }
  if (pkg.pimsRejections !== undefined && pkg.pimsRejections !== 'pims.rejection.v1') {
    throw new Error('Unsupported type rejection format.');
  }
  return { entry: pkg.exports, modules, count: files.size, mergeFormat: pkg.pimsMerge,
    suiteSettings: pkg.pimsStandardSettings, rejections: pkg.pimsRejections,
    interpretFormat: pkg.pimsInterpret, standards: pkg.pimsStandards };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function sortedPins(pins) {
  return [...pins].sort((a, b) => {
    const left = releaseKey(a), right = releaseKey(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

// The operator can verify a candidate without an expectation. The host always passes
// an independent fingerprint, with the empty string reserved for zero installed types.
export async function loadTypes(directory, expected, filename = 'types.lock.json', onVerified) {
  const pins = directory === undefined ? [] : sortedPins(readLock(join(directory, filename)));
  const engine = pins.length ? await createEngine() : null;
  const engineDigest = engine?.digest ?? null;
  const fingerprint = sha256(encode({ format, engineDigest, packages: pins }));
  if (expected !== undefined && (expected ? expected !== fingerprint : pins.length > 0)) {
    throw new Error('Unexpected type installation fingerprint.');
  }

  const releases = new Map();
  const contents = { byHash: new Map(), remaining: 64 * MiB };
  const packages = [];
  function find(reference) {
    const release = releases.get(releaseKey(reference));
    if (!release || release.pin.digest !== reference.digest ||
        release.pin.manifestDigest !== reference.manifestDigest) {
      throw new Error('Exact type release is not installed.');
    }
    return release;
  }
  const types = {
    receipt: { packages },
    standards: reference => structuredClone(find(reference).standards ?? null),
    standardSettings: reference => structuredClone(find(reference).suiteSettings),
    reportsRejections: reference => find(reference).rejections === 'pims.rejection.v1',
    matchesInput(reference, input) {
      const schema = find(reference).inputs?.get(input?.kind);
      return !schema || matchesSchema(schema, input);
    },
    rejectsInput: (reference, ...args) => find(reference).invoke('interpret', args, true),
    measureLength(reference,value,settings) {
      const release=find(reference);
      try {
        const count=release.invoke('measureLength',[value,settings]);
        return Number.isSafeInteger(count) && count>=0 ? count : undefined;
      } catch {
        // Measurement is advisory. Omit unavailable or failed guest results.
        return undefined;
      }
    },
    run(reference, operation, ...args) {
      const result = find(reference).invoke(operation, args);
      if (operation === 'validate' && typeof result !== 'boolean') throw new Error('Expected a boolean.');
      return result;
    }
  };
  let fileCount = 0;
  for (const pin of pins) {
    const bundle = readBundle(bundlePath(directory, pin));
    const manifest = verifyRelease(pin, bundle);
    const { entry, modules, count, mergeFormat, interpretFormat, standards, suiteSettings = {}, rejections } =
      await unpack(bundle['package.tgz'], manifest, contents);
    fileCount += count;
    const invoke = (operation, args, probe) => engine.run(modules, entry, operation, args, probe, rejections);
    const schema = invoke('inspect', []);
    if (schema?.type !== 'object' || !isObject(schema.properties) ||
        typeof schema.additionalProperties !== 'boolean' || !matchesSchema(schema)) {
      throw new Error('Invalid settings schema.');
    }
    packages.push({ ...pin, name: manifest.name, apiVersion: manifest.apiVersion, settingsSchema: schema,
      ...(mergeFormat ? {mergeFormat} : {}), ...(interpretFormat ? {interpretFormat} : {}) });
    releases.set(releaseKey(pin), { pin, invoke, standards, suiteSettings, rejections });
    if (standards !== undefined) {
      const { settings, ...claims } = checkStandards(types, pin, standards);
      Object.assign(packages.at(-1), claims);
      find(pin).inputs = new Map(standards.definitions
        .filter(d => d.record.format === 'pims.operation.v1')
        .map(({record:{inputSchema}}) => [inputSchema.properties.kind.const, inputSchema]));
    }
    onVerified?.({ pin, manifest, entry, modules });
  }
  types.receipt = { fingerprint, engineDigest, fileCount, uniqueFiles: contents.byHash.size, packages };
  return types;
}
