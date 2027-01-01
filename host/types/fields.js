import { isDeepStrictEqual as equal } from 'node:util';
import { ApiError, invalid, conflict } from '../errors.js';
import { binding as bindingSchema } from '../contract.js';
import { matchesSchema } from './schema.js';
import resultSchema from './resolutions.schema.json' with {type:'json'};

const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const label = x => typeof x === 'string' && x.trim().length > 0;
const only = (value, keys) => Object.keys(value).every(k => keys.includes(k));
export const present = value => ({ present: true, value });
export const empty = { present: false };

function run(types, binding, operation, ...args) {
  try {
    return types.run(binding.pin, operation, ...args);
  } catch (err) {
    if ((operation === 'interpret' || operation === 'validate') && err?.code === 'type_rejected') {
      throw new ApiError(400, 'type_rejected', err.message);
    }
    throw invalid('The pinned type could not perform ' + operation + ' with these arguments.');
  }
}

function installation(types, pin) {
  return types?.receipt.packages.find(p =>
    ['id', 'version', 'digest', 'manifestDigest'].every(k => p[k] === pin[k]));
}

// Describing a candidate type needs only a pin and settings. A field also
// carries its presence rule and approval policy, including on disk.
const fieldSchema = {$schema:'https://json-schema.org/draft/2020-12/schema', ...bindingSchema};
export function describeBinding(types, binding) {
  if (!object(binding) || !matchesSchema(fieldSchema, binding)) {
    throw invalid('A complete installed type binding is required.');
  }
  return describeType(types, binding);
}

export function describeType(types, binding) {
  const found = installation(types, binding.pin);
  const { settings } = binding;
  if (found?.apiVersion !== '2.0.0') throw invalid('An exact installed API 2 pin is required.');
  if (!matchesSchema(found.settingsSchema, settings)) throw invalid('Invalid type settings.');
  const schema = run(types, binding, 'describe', settings);
  if (!matchesSchema(schema)) throw invalid('Invalid configured value schema.');
  return schema;
}

export function validate(types, binding, value) {
  validateValue(types, binding, value, describeType(types, binding));
}

function validateValue(types, binding, value, schema) {
  const explain = types.reportsRejections?.(binding.pin);
  const conforms = matchesSchema(schema, value);
  if (conforms || explain) {
    // Only a package that opted in receives the optional diagnostic flag.
    const valid = run(types, binding, 'validate', value, binding.settings, ...(explain ? [true] : []));
    if (valid !== true) throw invalid('The value violates the pinned type or its settings.');
  }
  if (!conforms) throw invalid('The value violates the configured schema.');
}

export function validateRow(types, fields, values) {
  const known = new Set(fields.map(f => f.id));
  if (Object.keys(values).some(key => !known.has(key))) throw invalid('Unknown field.');
  for (const { id, typeRef } of fields) {
    const schema = describeBinding(types, typeRef);
    if (Object.hasOwn(values, id)) {
      validateValue(types, typeRef, values[id], schema);
    } else if (typeRef.required) {
      throw invalid('A required field is absent.');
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
  const expanded = installation(types,binding.pin)?.interpretFormat === 'pims.operations.v1';
  const edits = [], inputIndices = [];
  let value = base.value;
  for (const [index,input] of request.inputs.entries()) {
    if (types.matchesInput?.(binding.pin, input) === false) {
      throw invalid('The named input violates the declared operation schema.');
    }
    const result = run(types, binding, 'interpret', value, input, binding.settings);
    if (expanded && (!object(result) || !only(result,['operations']) ||
        !Array.isArray(result.operations) || !result.operations.length)) {
      throw invalid('Expected a nonempty list of interpreted operations.');
    }
    const operations = expanded ? result.operations : [result];
    value = replay(types, binding, value, operations);
    for (const operation of operations) {
      edits.push(operation);
      if (expanded) inputIndices.push(index);
    }
  }
  return { kind: 'edit', proposed: present(value), edits, ...(expanded ? {inputIndices} : {}) };
}

// Store only the inputs, interpreted edits and their origins. Reconstruct
// snapshots from the immutable version whenever a receipt is displayed.
export function storedSubmission({request,kind,edits,inputIndices}) {
  return {request,kind,edits,...(inputIndices === undefined ? {} : {inputIndices})};
}

// Only an opted-in package receives freshness. History may have moved
// forward without any effective edits. Never infer freshness from the log.
function merge(types,binding,base,committed,edits,baseIsCurrent) {
  const format=installation(types,binding.pin)?.mergeFormat;
  const context=format==='pims.resolutions.v2' ? [{baseIsCurrent}] : [];
  return run(types,binding,'merge',base,committed,edits,binding.settings,...context);
}

// A full Return preserves every operation. Separately, a marked package can
// describe a clean draft against the author's original base. Only its own
// selected, verified Apply can supply that draft. Never execute it here.
export function returnedSubmission(types,binding,submission) {
  const {base,edits,proposed,inputIndices} = submission;
  if (!inputIndices) return submission;
  try {
    const result = merge(types,binding,base.value,[],edits,true);
    const plan = resolutionList(result,edits.length,list => present(replay(types,binding,base.value,list)));
    const clean = plan.resolutions.find(r => r.id === plan.selectedId);
    if (clean?.kind === 'Apply' && equal(clean.candidate,proposed)) {
      return {...submission,returnDraft:clean.effectiveEdits};
    }
  } catch {
    // An unavailable suggestion must not prevent reading or returning work.
  }
  return submission;
}

// Validate and replay every offer before exposing any of them. The host adds
// candidates and derives the preview status. The package cannot supply either.
function resolutionList(result, count, candidate) {
  const malformed = () => { throw invalid('Invalid reconciliation result.'); };
  if (!matchesSchema(resultSchema,result)) malformed();
  const ids = new Set();
  const resolutions = result.resolutions.map(offer => {
    if (ids.has(offer.id)) malformed();
    ids.add(offer.id);
    if (offer.kind === 'Return') return offer;
    if (offer.kind === 'Partial') {
      const remaining = offer.unresolvedIndices;
      if (remaining.length >= count || remaining.some((x,i) => x >= count || (i && x <= remaining[i-1]))) {
        malformed();
      }
    }
    return {...offer,candidate:candidate(offer.effectiveEdits)};
  });
  const selected = resolutions.find(r => r.id === result.selectedId);
  if (!selected && result.selectedId !== null) malformed();
  return {...result,resolutions,kind:selected?.kind ?? 'NeedsReview'};
}

export function canAutoApprove(policy, preview) {
  const selected = preview.resolutions
    ? preview.resolutions.find(r => r.id === preview.selectedId) : preview;
  if (!selected || !['Apply','Partial','Return'].includes(selected.kind)) return false;
  if (policy === 'automatic') return selected.kind === 'Apply';
  if (policy === 'allowPartial') return selected.kind === 'Apply' || selected.kind === 'Partial';
  return Array.isArray(policy?.automatic) && policy.automatic.includes(selected.kind);
}

export function usesResolutionList(types, binding) {
  return ['pims.resolutions.v1','pims.resolutions.v2'].includes(installation(types,binding.pin)?.mergeFormat);
}

export function reconcile(types, binding, submission, history) {
  const { base, request, edits, proposed, kind } = submission;
  const since = history.slice(request.baseVersion);
  const head = history.at(-1)?.state ?? empty;
  if (!equal(base, history[request.baseVersion - 1]?.state ?? empty)) throw conflict('Base changed.');
  if (kind !== 'edit' || since.some(x => x.kind !== 'edit')) {
    if (since.length) return {
      kind: 'NeedsReview', reason: 'Cell presence changed. Return for a fresh base.',
      ...(usesResolutionList(types,binding) ? {requiresFreshBase:true} : {})
    };
    return { kind: 'Apply', effectiveEdits: [], candidate: proposed };
  }
  const committed = since.flatMap(x => x.effectiveEdits);
  if (!equal(replay(types, binding, base.value, committed), head.value) ||
      !equal(replay(types, binding, base.value, edits), proposed.value)) {
    throw conflict('The recorded edits no longer reproduce the cell history.');
  }
  const result = merge(types,binding,base.value,committed,edits,since.length===0);
  const malformed = () => { throw invalid('Invalid reconciliation result.'); };
  if (!object(result)) malformed();
  const candidate = list => present(replay(types, binding, head.value, list));
  if (usesResolutionList(types,binding)) {
    return resolutionList(result,edits.length,candidate);
  }
  // Preserve the signed API 2.0.0 releases and their historical previews.
  const { effectiveEdits, unresolvedIndices: indices, reason, choices } = result;
  if (result.kind === 'NeedsReview') {
    if (!only(result, ['kind', 'reason', 'choices']) || !label(reason)) malformed();
    if (choices === undefined) return { kind: result.kind, reason };
    if (!Array.isArray(choices) || !choices.length || choices.length > 32) malformed();
    const seen = new Set();
    const checked = choices.map(choice => {
      if (!object(choice) || !only(choice, ['id', 'label', 'effectiveEdits']) ||
          !label(choice.id) || choice.id.length > 160 ||
          seen.has(choice.id) || !label(choice.label)) malformed();
      seen.add(choice.id);
      return { id: choice.id, label: choice.label, effectiveEdits: choice.effectiveEdits,
        candidate: candidate(choice.effectiveEdits) };
    });
    return { kind: result.kind, reason, choices: checked };
  }
  if (!Array.isArray(effectiveEdits)) malformed();
  if (result.kind === 'Partial') {
    if (!only(result, ['kind', 'effectiveEdits', 'unresolvedIndices', 'reason'])) malformed();
    if (!label(reason) || !effectiveEdits.length || !Array.isArray(indices) || !indices.length ||
        indices.length >= edits.length || indices.some((x, i) => !Number.isInteger(x) || x < 0 ||
          x >= edits.length || (i && x <= indices[i - 1]))) malformed();
  } else if (result.kind !== 'Apply' || !only(result, ['kind', 'effectiveEdits'])) malformed();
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
  return {...storedSubmission(submission),base,proposed};
}

// Legacy previews have no list. Old receipts also need this exact calculation
// on import, including the checks on presence, intent and replay.
export function legacyConflict(types, binding, head, submission, preview, action) {
  if (!['keep','acceptProposed'].includes(action) || preview.kind !== 'NeedsReview' ||
      submission.kind !== 'edit' || !head.present) {
    throw invalid('This conflict requires a fresh submission.');
  }
  if (action === 'keep') return { candidate: head, effectiveEdits: [] };
  const target = submission.proposed.value;
  const edits = [run(types, binding, 'diff', head.value, target)];
  if (!equal(replay(types,binding,head.value,edits),target)) throw invalid('Proposal replay failed.');
  return { candidate: submission.proposed, effectiveEdits: edits };
}

export function resolution(types, binding, head, submission, preview, request, policy=binding.approval) {
  // A null selection changes who must choose, never which outcomes exist.
  if ((preview.resolutions || preview.requiresFreshBase) &&
      !['choose','approve','automatic'].includes(request.action)) {
    throw invalid('Choose an offered resolution.');
  }
  if (request.action === 'choose') {
    const choice = (preview.resolutions ?? preview.choices)?.find(c => c.id === request.choiceId);
    if (!choice) throw invalid('Choose an offered resolution.');
    return choice;
  }
  if (['keep','acceptProposed'].includes(request.action)) {
    return legacyConflict(types,binding,head,submission,preview,request.action);
  }
  if (!['approve','automatic'].includes(request.action) || preview.kind === 'NeedsReview') {
    if (preview.resolutions) throw conflict('Choose an offered resolution explicitly.');
    if (preview.requiresFreshBase) throw conflict('Return this proposal for a fresh revision.');
    throw conflict('Select an explicit resolution or return the proposal.');
  }
  if (request.action === 'automatic' && !canAutoApprove(policy,preview)) {
    throw conflict('The selected resolution requires approval.');
  }
  if (!preview.resolutions) return preview;
  const selected = preview.resolutions.find(r => r.id === preview.selectedId);
  if (!selected) throw conflict('Choose an offered resolution.');
  return selected;
}

// Use the chosen kind for both writes and replay. On the original API 2
// choices have no kind and always apply a complete resolution.
export function resolutionReceipt(preview, selected) {
  const kind = selected.kind ?? 'Apply';
  const reason = preview.resolutions ? selected.reason : preview.reason;
  return {
    outcome: kind === 'Return' ? 'return' : kind === 'Partial' ? 'partial' : 'applied',
    ...(preview.resolutions && selected.id ? {resolutionId:selected.id} : {}),
    ...(reason ? {reason} : {}),
    ...(kind === 'Partial' ? {unresolvedIndices:selected.unresolvedIndices} : {})
  };
}
