import { verify } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { interpret, present, validate } from './fields.js';
import { matchesSchema } from './schema.js';
import { decodeKey, encode, sha256 } from './trust.js';

const idPattern = /^[a-z][a-zA-Z0-9-]*(?:\.[a-z][a-zA-Z0-9-]*)+@[1-9][0-9]{0,8}$/;
const list = a => Array.isArray(a) && a.length > 0 && a.length <= 64;
const text = s => typeof s === 'string' && !!s.trim();
const exact = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) &&
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
function check(ok, message) {
  if (!ok) throw Error('Invalid input standard. ' + message);
}

function verifyDefinition(def) {
  check(exact(def, ['record','signature']) && text(def.signature), 'Expected a signed definition.');
  const { record, signature } = def;
  const common = ['format','id','publicKey','behavior'];
  const group = record?.format === 'pims.group.v1';
  check((group || record?.format === 'pims.operation.v1') &&
    exact(record, [...common, ...(group ? ['members'] : ['inputSchema','cases'])]) &&
    text(record.id) && record.id.length <= 160 && idPattern.test(record.id) &&
    text(record.publicKey) && text(record.behavior), 'Expected a versioned operation or group.');
  const bytes = Buffer.from(signature, 'base64');
  let valid = false;
  try {
    valid = bytes.toString('base64') === signature &&
      verify(null, encode(record), decodeKey(record.publicKey), bytes);
  } catch { /* malformed key */ }
  check(valid, 'Bad signature for ' + record.id);
  return { record, digest: sha256(encode(def)), group };
}

// Independent approval comes from an exact type pin, or from an expected digest
// supplied by a caller. The public key in a file cannot grant itself authority.
export function inspectStandards(bundle, expected) {
  check(exact(bundle, ['format','standards','definitions']) && bundle.format === 'pims.inputs.v1' &&
    list(bundle.standards) && list(bundle.definitions), 'Expected a self-contained inputs bundle.');
  const bytes = encode(bundle);
  check(bytes.length <= 512 * 1024, 'Bundle exceeds 512 KiB.');
  check(equal(bundle, JSON.parse(bytes)), 'Definitions must round-trip as JSON.');
  const standardsDigest = sha256(bytes);
  check(expected === undefined || expected === standardsDigest, 'Unexpected bundle digest.');
  const byId = new Map();
  for (const def of bundle.definitions) {
    const item = verifyDefinition(def);
    check(!byId.has(item.record.id), 'Duplicate definition.');
    byId.set(item.record.id, item);
  }
  const selected = new Set(bundle.standards);
  check(selected.size === bundle.standards.length, 'Duplicate claim.');
  for (const id of bundle.standards) {
    const item = byId.get(id);
    check(item, 'Missing definition.');
    if (!item.group) continue;
    const members = item.record.members;
    check(list(members), 'Empty or oversized group.');
    const ids = new Set();
    for (const member of members) {
      const op = byId.get(member?.id);
      check(exact(member, ['id','digest']) && op && !op.group && op.digest === member.digest &&
        !ids.has(member.id), 'Expected a unique, directly pinned operation in ' + id);
      ids.add(member.id);
      selected.add(member.id);
    }
  }
  check(selected.size === byId.size, 'Unreferenced definition.');
  const operations = [];
  let count = 0;
  for (const { record, digest, group } of byId.values()) {
    if (group) continue;
    const { id, inputSchema: schema, cases } = record;
    const kind = schema?.properties?.kind?.const;
    check(text(kind) && kind.length <= 128 && !operations.some(op => op.kind === kind) &&
      schema.type === 'object' && schema.additionalProperties === false &&
      Array.isArray(schema.required) && schema.required.includes('kind') && matchesSchema(schema),
      'Expected a local object schema with a unique required kind for ' + id);
    check(list(cases) && (count += cases.length) <= 128, 'Missing or too many examples.');
    let positive = false, negative = false;
    for (const c of cases) {
      const reject = c?.reject === true;
      const fields = reject ? ['reject'] : Array.isArray(c?.edits) ? ['after','edits'] : ['after'];
      check(exact(c, ['before','input',...fields]) &&
        c.input?.kind === kind, 'Malformed example for ' + id);
      if (reject) negative = true;
      else {
        check(matchesSchema(schema, c.input), 'Example violates input schema for ' + id);
        positive = true;
      }
    }
    check(positive && negative, 'Include success and rejection examples for ' + id);
    operations.push({ id, kind, digest });
  }
  return { standards: [...bundle.standards], standardsDigest, operations };
}

// Use the same sandbox and value checks as a live request. A bad initial value,
// an interrupted guest or a failed apply cannot count as a successful rejection.
export function checkStandards(types, pin, bundle, expected, settings = types.standardSettings(pin)) {
  const info = inspectStandards(bundle, expected);
  // One configuration belongs to the entire run, even across group boundaries.
  // The initial value check also verifies it against the exact type's schema.
  check(settings && typeof settings === 'object' && !Array.isArray(settings), 'Invalid suite settings.');
  const binding = { pin, settings: structuredClone(settings) };
  for (const { record } of bundle.definitions) {
    if (record.format !== 'pims.operation.v1') continue;
    for (const [i, c] of record.cases.entries()) {
      const label = record.id + ' example ' + (i + 1);
      try {
        validate(types, binding, c.before);
        if (c.reject) {
          check(types.rejectsInput(pin, c.before, c.input, binding.settings), 'Unexpected acceptance.');
        } else {
          const result = interpret(types, binding, present(c.before), { inputs: [c.input] });
          check(equal(result.proposed.value, c.after), 'Unexpected result.');
          if (c.edits) check(equal(result.edits, c.edits), 'Unexpected recorded edits.');
        }
      } catch (cause) {
        throw Error('Input standard failed for ' + label + '. ' + cause.message, { cause });
      }
    }
  }
  return { ...info, settings: binding.settings };
}
