import {
  existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import {
  bundlePath, format, loadTypes, readBundle, readLock, readPin, releaseKey, sortedPins
} from './registry.js';
import { encode, verifyRelease } from './trust.js';

function saveBundle(directory, pin, source) {
  const bundle = readBundle(source);
  verifyRelease(pin, bundle);
  const target = bundlePath(directory, pin);
  if (existsSync(target)) {
    verifyRelease(pin, readBundle(target));
    return;
  }
  const packages = join(directory, 'packages');
  mkdirSync(packages, { recursive: true });
  const stage = mkdtempSync(join(packages, '.pending-'));
  try {
    for (const [name, bytes] of Object.entries(bundle)) writeFileSync(join(stage, name), bytes);
    renameSync(stage, target);
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

// Serialize local installers. The reader only ever sees a complete, verified lock.
export async function install(directory, pairs) {
  if (!pairs.length) throw new Error('At least one pin and release directory are required.');
  mkdirSync(directory, { recursive: true });
  const lock = join(directory, 'types.lock.json');
  const pending = lock + '.pending';
  writeFileSync(pending, '', { flag: 'wx' });
  try {
    const existing = existsSync(lock) ? readLock(lock) : [];
    const pins = new Map(existing.map(pin => [releaseKey(pin), pin]));
    for (const [path, source] of pairs) {
      const pin = readPin(path);
      const key = releaseKey(pin);
      if (pins.has(key) && !encode(pins.get(key)).equals(encode(pin))) {
        throw new Error('Cannot replace a pinned release. Publish a new version.');
      }
      saveBundle(directory, pin, source);
      pins.set(key, pin);
    }
    writeFileSync(pending, encode({ format, packages: sortedPins(pins.values()) }));
    const { receipt } = await loadTypes(directory, undefined, 'types.lock.json.pending');
    renameSync(pending, lock);
    return receipt;
  } catch (error) {
    unlinkSync(pending);
    throw error;
  }
}
