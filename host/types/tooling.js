// Local, read-only adapter for trusted developer tools. No database or network access.
import { loadTypes } from './registry.js';
import { sha256 } from './trust.js';
export { createDriver } from './runtime.js';
export { inspectStandards, checkStandards } from './standards.js';
export { loadTypes };
export const version = 1;

export async function verifyInstallation(directory, expected) {
  return (await loadTypes(directory, expected)).receipt;
}

export async function verifyCandidate(directory) {
  return (await loadTypes(directory, undefined, 'types.lock.json.pending')).receipt;
}

export async function snapshot(directory, expected) {
  if (!expected) throw new Error('Supply the approved installation fingerprint.');
  const sources = new Map();
  const releases = [];
  const details = new Map();
  const { receipt } = await loadTypes(directory, expected, 'types.lock.json',
    ({ pin, manifest, entry, modules }) => {
      const files = [];
      for (const [name, source] of modules) {
        const hash = sha256(Buffer.from(source));
        sources.set(hash, source);
        files.push([name, hash]);
      }
      releases.push({ pin, entry, modules: files });
      details.set(pin.manifestDigest, {
        apiVersion: manifest.apiVersion, rotations: manifest.identity.rotations.length
      });
    });
  for (const item of receipt.packages) Object.assign(item, details.get(item.manifestDigest));
  return { receipt, sources: [...sources], releases };
}
