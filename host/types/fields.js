import { isDeepStrictEqual as equal } from 'node:util';
import { invalid, conflict } from '../errors.js';

const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const label = x => typeof x === 'string' && x.trim().length > 0;
const dialect = 'https://json-schema.org/draft/2020-12/schema';
export const present = value => ({ present: true, value });
export const empty = { present: false };

function run(types, binding, operation, ...args) {
  try {
    return types.run(binding.pin, operation, ...args);
  } catch {
    throw invalid('The pinned type could not perform ' + operation + ' with these arguments.');
  }
}

export function describeType(types, binding) {
  const { pin, settings } = binding;
  const found = types?.receipt.packages.find(p =>
    ['id', 'version', 'digest', 'manifestDigest'].every(k => p[k] === pin[k]));
  if (found?.apiVersion !== '2.0.0') throw invalid('An exact installed API 2 pin is required.');
  const schema = run(types, binding, 'describe', settings);
  if (!object(schema) || schema.$schema !== dialect) throw invalid('Missing configured value schema.');
  // Schemas are data, never compiled as code or resolved over the network.
  const queue = [schema];
  for (const part of queue) {
    for (const [key, value] of Object.entries(part)) {
      if (['$ref', '$dynamicRef'].includes(key) && (typeof value !== 'string' || !value.startsWith('#'))) {
        throw invalid('References must stay inside the supplied schema.');
      }
      if (object(value) || Array.isArray(value)) queue.push(value);
    }
  }
  return schema;
}

export function validate(types, binding, value) {
  if (run(types, binding, 'validate', value, binding.settings) !== true) {
    throw invalid('The value violates the pinned type or its settings.');
  }
}

// Match JSON Schema maxLength in Unicode code points, including supplementary
// characters formerly accepted by built-in text fields.
export function validText(value) {
  if (typeof value !== 'string') return false;
  if (value.length <= 65536) return true;
  return value.length <= 131072 && [...value].length <= 65536;
}

export function validateRow(types, fields, values, patch = false) {
  const known = new Set(fields.map(f => f.id));
  if (Object.keys(values).some(key => !known.has(key))) throw invalid('Unknown field.');
  for (const { id, typeRef } of fields) {
    if (!Object.hasOwn(values, id)) {
      if (!patch && typeRef.required) throw invalid('A required field is absent.');
      continue;
    }
    const value = values[id];
    if (typeRef.pin) {
      if (patch) throw invalid('Submit a cell proposal to change an installed field.');
      validate(types, typeRef, value);
    } else if (!validText(value)) {
      throw invalid('A text field accepts a string of up to 65536 characters.');
    }
  }
}

export function replay(types, binding, value, edits) {
  if (!Array.isArray(edits)) throw invalid('Expected ordered edits.');
  const next = edits.reduce((v, edit) => run(types, binding, 'apply', v, edit), value);
  validate(types, binding, next);
  return next;
}

export function interpret(types, binding, base, request) {
  if (request.clear) {
    if (binding.required || !base.present) throw invalid('This cell cannot be cleared.');
    return { kind: 'clear', proposed: empty, edits: [] };
  }
  if (Object.hasOwn(request, 'initialize')) {
    if (base.present) throw conflict('Initialize only an absent cell.');
    validate(types, binding, request.initialize);
    return { kind: 'initialize', proposed: present(request.initialize), edits: [] };
  }
  if (!base.present) throw invalid('Supply an explicit initial value before interpreting inputs.');
  let value = base.value;
  const edits = request.inputs.map(input => {
    const edit = run(types, binding, 'interpret', value, input, binding.settings);
    value = replay(types, binding, value, [edit]);
    return edit;
  });
  return { kind: 'edit', proposed: present(value), edits };
}

export function reconcile(types, binding, submission, history) {
  const { base, request, edits, proposed, kind } = submission;
  const since = history.slice(request.baseVersion);
  const head = history.at(-1)?.state ?? empty;
  if (!equal(base, history[request.baseVersion - 1]?.state ?? empty)) throw conflict('Base changed.');
  if (kind !== 'edit' || since.some(x => x.kind !== 'edit')) {
    if (since.length) return { kind: 'NeedsReview', reason: 'Cell presence changed. Return for a fresh base.' };
    return { kind: 'Apply', effectiveEdits: [], candidate: proposed };
  }
  const committed = since.flatMap(x => x.effectiveEdits);
  if (!equal(replay(types, binding, base.value, committed), head.value) ||
      !equal(replay(types, binding, base.value, edits), proposed.value)) {
    throw conflict('The recorded edits no longer reproduce the cell history.');
  }
  const result = run(types, binding, 'merge', base.value, committed, edits, binding.settings);
  const malformed = () => { throw invalid('Invalid reconciliation result.'); };
  if (!object(result)) malformed();
  const candidate = list => present(replay(types, binding, head.value, list));
  const { effectiveEdits, unresolvedIndices: indices, reason, choices } = result;
  if (result.kind === 'NeedsReview') {
    if (!label(reason) || effectiveEdits !== undefined || indices !== undefined) malformed();
    if (choices === undefined) return { kind: result.kind, reason };
    if (!Array.isArray(choices) || !choices.length || choices.length > 32) malformed();
    const seen = new Set();
    const checked = choices.map(choice => {
      if (!object(choice) || !label(choice.id) || choice.id.length > 160 ||
          seen.has(choice.id) || !label(choice.label)) malformed();
      seen.add(choice.id);
      return { id: choice.id, label: choice.label, effectiveEdits: choice.effectiveEdits,
        candidate: candidate(choice.effectiveEdits) };
    });
    return { kind: result.kind, reason, choices: checked };
  }
  if (choices !== undefined || !Array.isArray(effectiveEdits)) malformed();
  if (result.kind === 'Partial') {
    if (!label(reason) || !effectiveEdits.length || !Array.isArray(indices) || !indices.length ||
        indices.length >= edits.length || indices.some((x, i) => !Number.isInteger(x) || x < 0 ||
          x >= edits.length || (i && x <= indices[i - 1]))) malformed();
  } else if (result.kind !== 'Apply' || indices !== undefined || reason !== undefined) malformed();
  return { kind: result.kind, candidate: candidate(effectiveEdits), effectiveEdits,
    ...(indices ? { unresolvedIndices: indices, reason } : {}) };
}

// Rebuild the original proposal from its immutable base and interpreted edits.
// No input is reinterpreted when a receipt is read.
export function materialize(types, binding, history, submission) {
  const { request, kind, edits } = submission;
  const base = history[request.baseVersion - 1]?.state ?? empty;
  if (request.baseVersion > history.length) throw invalid('Missing proposal base.');
  let proposed;
  if (kind === 'clear') proposed = empty;
  else if (kind === 'initialize') proposed = present(request.initialize);
  else if (kind === 'edit' && base.present) proposed = present(replay(types,binding,base.value,edits));
  else throw invalid('Invalid original proposal.');
  return {request,kind,edits,base,proposed};
}

// A conflict can use only an offered choice, the current head, or the exact
// submitted value. No caller-provided value is accepted here.
export function resolution(types, binding, head, submission, preview, request) {
  if (request.action === 'choose') {
    const choice = preview.choices?.find(c => c.id === request.choiceId);
    if (!choice) throw invalid('Choose an offered resolution.');
    return choice;
  }
  if (['keep','acceptProposed'].includes(request.action)) {
    if (preview.kind !== 'NeedsReview' || submission.kind !== 'edit' || !head.present) {
      throw invalid('This conflict requires a fresh submission.');
    }
    if (request.action === 'keep') return { candidate: head, effectiveEdits: [] };
    const target = submission.proposed.value;
    const edits = [run(types, binding, 'diff', head.value, target)];
    if (!equal(replay(types,binding,head.value,edits),target)) throw invalid('Proposal replay failed.');
    return { candidate: submission.proposed, effectiveEdits: edits };
  }
  if (!['approve','automatic'].includes(request.action) || preview.kind === 'NeedsReview') {
    throw conflict('Select an explicit resolution or return the proposal.');
  }
  return preview;
}
