import { createHash, createPublicKey, verify } from 'node:crypto';

export function sha256(bytes) {
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}

export function encode(value) {
  return Buffer.from(JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  }));
}

function decodeKey(encoded) {
  const key = createPublicKey({ key: Buffer.from(encoded, 'base64'), type: 'spki', format: 'der' });
  if (key.asymmetricKeyType !== 'ed25519' ||
      key.export({ type: 'spki', format: 'der' }).toString('base64') !== encoded) {
    throw new Error('Expected an Ed25519 public key.');
  }
  return key;
}

function checkSignature(record, key) {
  const signature = Buffer.from(record.signature, 'base64');
  if (signature.toString('base64') !== record.signature || !verify(null, encode(record.record), key, signature)) {
    throw new Error('Invalid identity signature.');
  }
}

function authority({ genesis, rotations }) {
  const { kind, nonce, initialPublicKey, recoveryPublicKey } = genesis.record;
  if (kind !== 'datatype' || typeof nonce !== 'string' || !/^[0-9a-f]{64}$/.test(nonce) ||
      !Array.isArray(rotations) || initialPublicKey === recoveryPublicKey) {
    throw new Error('Invalid data type identity.');
  }
  const recovery = decodeKey(recoveryPublicKey);
  let current = decodeKey(initialPublicKey);
  checkSignature(genesis, current);
  const id = sha256(encode(genesis));
  let head = id;
  for (const rotation of rotations) {
    const change = rotation.record;
    if (change.previous !== head || !['signing', 'recovery'].includes(change.authority)) {
      throw new Error('Broken key history.');
    }
    checkSignature(rotation, change.authority === 'signing' ? current : recovery);
    current = decodeKey(change.nextPublicKey);
    head = sha256(encode(rotation));
  }
  return { id, current };
}

export function verifyRelease(pin, bundle) {
  const bytes = bundle['manifest.json'];
  if (sha256(bytes) !== pin.manifestDigest) throw new Error('Manifest differs from pin.');
  const manifest = JSON.parse(bytes.toString('utf8'));
  if (!encode(manifest).equals(bytes) || manifest.format !== 'pims.datatype.v1' ||
      !['1.0.0', '2.0.0'].includes(manifest.apiVersion) || manifest.version !== pin.version ||
      typeof manifest.name !== 'string' || !manifest.name.trim()) {
    throw new Error('Unexpected package, version or contract.');
  }
  const { id, current } = authority(manifest.identity);
  if (id !== pin.id || manifest.id !== id) throw new Error('Package identity mismatch.');
  if (!verify(null, bytes, current, bundle['manifest.sig'])) throw new Error('Invalid release signature.');
  if (manifest.digest !== pin.digest || sha256(bundle['package.tgz']) !== pin.digest) {
    throw new Error('Archive digest mismatch.');
  }
  return manifest;
}
