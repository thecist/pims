import { isDeepStrictEqual as equal } from 'node:util';
import { conflict, hidden, invalid } from './errors.js';
import { references } from './ids.js';
import { empty, present } from './types/fields.js';

// Physical storage only. These splices never become input to interpret or merge.
// JSONB may reorder object keys. Use a stable representation and count Unicode
// code points so a splice cannot cut through a surrogate pair.
export const interval = 32;
const bytes = obj => Buffer.byteLength(JSON.stringify(obj));
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(k =>
      JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export const rowState = (cells, fieldId) => Object.hasOwn(cells, fieldId) ? present(cells[fieldId]) : empty;

export function encode(version, previous, {state, ...facts}) {
  const full = { state };
  if (!previous.present || !state.present || (version - 1) % interval === 0) return { ...facts, ...full };
  const from = Array.from(canonical(previous.value)), to = Array.from(canonical(state.value));
  let left = 0, right = 0;
  const limit = Math.min(from.length, to.length);
  while (left < limit && from[left] === to[left]) ++left;
  while (right < limit - left && from.at(-1-right) === to.at(-1-right)) ++right;
  const patch = { delta: [left, right, to.slice(left, to.length - right).join('')] };
  // Compare the content as well as the record. Tiny values should never
  // become dependent on an earlier version just to reduce wrapper overhead.
  const cheaper = bytes(patch.delta) < bytes(state.value) && bytes(patch) < bytes(full);
  return { ...facts, ...(cheaper ? patch : full) };
}

export function reconstruct(previous, encoded) {
  const {delta, state, ...facts} = encoded;
  if (state !== undefined) {
    if (delta !== undefined || typeof state?.present !== 'boolean' ||
        !equal(state, state.present ? present(state.value) : empty) ||
        (state.present && !Object.hasOwn(state,'value'))) throw invalid('Invalid checkpoint.');
    return { ...facts, state };
  }
  if (!previous.present || !Array.isArray(delta) || delta.length !== 3) throw invalid('Missing checkpoint.');
  const [left,right,middle] = delta;
  const from = Array.from(canonical(previous.value));
  if (![left,right].every(n => Number.isSafeInteger(n) && n >= 0) ||
      left + right > from.length || typeof middle !== 'string') throw invalid('Invalid history delta.');
  const value = from.slice(0,left).join('') + middle + from.slice(from.length-right).join('');
  try {
    return { ...facts, state: present(JSON.parse(value)) };
  } catch { throw invalid('Invalid history JSON.'); }
}

export async function saveVersion(db, rowId, fieldId, version, previous, transition) {
  await db.query(
    'INSERT INTO pims_cell_versions (row_id,field_id,version,transition) VALUES ($1,$2,$3,$4)',
    [rowId, fieldId, version, encode(version, previous, transition)]);
}

export function expand(entries, start = 1) {
  let state = empty;
  return entries.map(({version,transition}, i) => {
    if (version !== i + start) throw conflict('Incomplete version history.');
    const change = references(reconstruct(state, transition));
    state = change.state;
    return { ...change, version };
  });
}

export async function atVersion(db, rowId, fieldId, version) {
  if (!Number.isInteger(version) || version < 1 || version > 2147483647) throw hidden();
  const {rows} = await db.query(
    `SELECT version,transition FROM pims_cell_versions
     WHERE row_id=$1 AND field_id=$2 AND version BETWEEN
       (SELECT max(version) FROM pims_cell_versions WHERE row_id=$1 AND field_id=$2
        AND version BETWEEN greatest(1,$3::int-$4::int+1) AND $3 AND transition ? 'state')
       AND $3 ORDER BY version`, [rowId,fieldId,version,interval]);
  if (rows.at(-1)?.version !== version) throw hidden();
  return expand(rows,rows[0].version).at(-1);
}

// A text PATCH used to overwrite the cell without a record. Bootstrap only
// marks the last observed value. It cannot infer any earlier value or author.
export async function recordText(db, rowId, fieldId, before, value) {
  if (before.present && before.value === value) return;
  const {rows} = await db.query(
    'SELECT max(version) AS head FROM pims_cell_versions WHERE row_id=$1 AND field_id=$2',
    [rowId,fieldId]);
  const version = rows[0].head ?? 0;
  const prior = version ? (await atVersion(db,rowId,fieldId,version)).state : empty;
  if (!equal(prior,before)) throw conflict('Text history does not match the row.');
  await saveVersion(db,rowId,fieldId,version+1,prior,
    { kind: before.present ? 'text' : 'initialize', state: present(value), effectiveEdits: [] });
}
