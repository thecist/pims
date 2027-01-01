import { isDeepStrictEqual as equal } from 'node:util';
import { invalid } from './errors.js';
import { expand, rowState, saveVersion } from './history.js';
import { tableIds } from './ids.js';
import { fieldTimeline } from './field-settings.js';
import { empty, interpret, reconcile, replay, legacyConflict, resolution, resolutionReceipt, storedSubmission,
  usesResolutionList, validate } from './types/fields.js';

export const manifestFormat = 'pims.workspace.v3';

function check(condition) {
  if (!condition) throw invalid('Incomplete or inconsistent cell history.');
}

// Exports are owner-only. Identity records here attribute past actions. They
// are never fed to bootstrap, grant or session creation.
export async function exportHistory(db, table) {
  const cells = new Map();
  for (const row of table.rows) {
    row.histories = table.fields.map(({id: fieldId}) => {
      const cell = {fieldId, version:0, entries:[], proposals:[]};
      cells.set(row.id + '/' + fieldId, cell);
      return cell;
    });
  }
  const versions = await db.query(
    `SELECT row_id,field_id,version,transition FROM pims_cell_versions v
     JOIN pims_rows r ON r.id=v.row_id WHERE r.table_id=$1 ORDER BY row_id,field_id,version`, [table.id]);
  for (const {row_id,field_id,version,transition} of versions.rows) {
    const cell = cells.get(row_id + '/' + field_id);
    check(cell && version === cell.version+1);
    cell.entries.push({version,transition});
    cell.version = version;
  }
  const records = await db.query(
    'SELECT * FROM pims_proposals WHERE table_id=$1 ORDER BY proposal_id,revision', [table.id]);
  for (const p of records.rows) {
    // Older receipts cached the base and proposed values. The base version
    // and original interpreted operations already identify both exactly.
    cells.get(p.row_id + '/' + p.field_id).proposals.push({
      proposalId:p.proposal_id, revision:p.revision, author:p.author,
      submission:storedSubmission(p.submission), decision:p.decision, ...(p.execution?{execution:p.execution}:{})
    });
  }
  for (const row of table.rows) {
    for (const cell of row.histories) {
      check(equal(expand(cell.entries).at(-1)?.state ?? empty, rowState(row.values,cell.fieldId)));
    }
  }
  // Preserve event order and visibility. Cursor numbers are local to a store.
  table.changes = (await db.query(
    'SELECT event,author FROM pims_changes WHERE table_id=$1 ORDER BY cursor',[table.id])).rows;
  table.changeCount = table.changes.length;
  tableIds(table);
  checkProposalEvents(table);
  fieldTimeline(table.fields,table.changes);
}

// A private submission precedes its private outcome. A committed outcome
// immediately follows the public version event in the same transaction.
// Check both directions so dropping events cannot leave a valid-looking receipt.
function checkProposalEvents(table) {
  check(table.changes.length === table.changeCount);
  const pending = new Map();
  const heads = new Map();
  for (const row of table.rows) {
    for (const cell of row.histories) {
      if (!cell.proposals.length) continue;
      const key = row.id + '/' + cell.fieldId;
      const first = cell.entries[0]?.transition;
      heads.set(key, first && !first.proposalId ? 1 : 0);
      for (const p of cell.proposals) {
        const id = p.proposalId + '/' + p.revision;
        check(!pending.has(id));
        pending.set(id, {key, receipt:p, submitted:false});
      }
    }
  }

  let committed;
  for (const {event,author} of table.changes) {
    const {kind,rowId,fieldId,proposalId,revision} = event;
    if (proposalId === undefined) {
      check(!committed && author === null);
      if (kind === 'cell') committed = event;
      else if (kind === 'row' || kind === 'deleted') {
        check(typeof rowId === 'string' && equal(event,{kind,rowId}));
      } else if (kind === 'field') check(typeof fieldId === 'string' && (equal(event,{kind,fieldId}) ||
        (event.previous && event.current && equal(event,{kind,fieldId,previous:event.previous,current:event.current}))));
      else check(equal(event,{kind:'permissions'}));
      continue;
    }
    check(typeof proposalId === 'string' && Number.isInteger(revision));
    const id = proposalId + '/' + revision;
    const entry = pending.get(id);
    check(entry && entry.key === rowId + '/' + fieldId && equal(author,entry.receipt.author) &&
      equal(event,{kind,rowId,fieldId,proposalId,revision}));
    const {submission,decision} = entry.receipt;
    const head = heads.get(entry.key);
    if (kind === 'submitted') {
      check(!committed && !entry.submitted && submission.request.baseVersion <= head &&
        !pending.has(proposalId + '/' + (revision-1)));
      entry.submitted = true;
      if (!decision) pending.delete(id);
      continue;
    }
    check(entry.submitted && decision && kind === decision.outcome && decision.headVersion === head);
    if (decision.version !== undefined) {
      check(decision.version === head+1 &&
        equal(committed,{kind:'cell',rowId,fieldId,version:decision.version}));
      heads.set(entry.key,decision.version);
      committed = undefined;
    } else check(!committed);
    pending.delete(id);
  }
  check(!committed && pending.size === 0);
}

function checkReceipt(types, binding, history, receipt, previous, timeline) {
  const {proposalId,revision,author,submission,decision} = receipt;
  const {request,kind,edits} = submission;
  check(request.proposalId === proposalId && request.revision === revision &&
    revision === (previous?.revision ?? 0)+1 && request.baseVersion <= history.length);
  if (previous) check(equal(previous.author,author) &&
    ['return','partial','superseded'].includes(previous.decision?.outcome));
  const base = history[request.baseVersion-1]?.state ?? empty;
  const atSubmission = timeline.submission(receipt) ?? binding;
  const original = interpret(types,atSubmission,base,request);
  check(original.kind === kind && equal(original.edits,edits) &&
    equal(original.inputIndices,submission.inputIndices));
  if (!decision) {
    if (!equal(atSubmission,binding)) {
      check(equal(interpret(types,binding,base,request),original));
      reconcile(types,binding,{request,base,...original},history);
    }
    return;
  }
  binding = timeline.decision(receipt) ?? binding;
  const {actor,headVersion,outcome,version,request:choice} = decision;
  if (choice?.action === 'automatic') {
    check(equal(atSubmission,binding) && !receipt.execution?.reviewOnly);
    if(receipt.execution)check(headVersion===request.baseVersion);
  }
  check(typeof actor?.issuer === 'string' && typeof actor.subject === 'string' &&
    Number.isInteger(headVersion) && headVersion >= request.baseVersion && headVersion <= history.length &&
    typeof choice?.action === 'string');
  if (!['automatic','superseded'].includes(choice.action)) {
    check(choice.proposalId === proposalId && choice.revision === revision && choice.headVersion === headVersion);
    const allowed = ['proposalId','revision','headVersion','action','reason'];
    if (choice.action === 'choose') {
      check(typeof choice.choiceId === 'string' && choice.choiceId.trim() && [...choice.choiceId].length <= 160);
      allowed.push('choiceId');
    }
    if (choice.action === 'replace') allowed.push('target');
    check(Object.keys(choice).every(key => allowed.includes(key)) &&
      (choice.reason === undefined || (typeof choice.reason === 'string' && [...choice.reason].length <= 1024)));
  } else check(equal(actor,author) && equal(choice,{action:choice.action}));
  if (['return','reject','withdraw','superseded'].includes(choice.action)) {
    check(version === undefined && outcome === choice.action && (outcome !== 'withdraw' || equal(actor,author)) &&
      decision.resolutionId === undefined && decision.unresolvedIndices === undefined);
    return;
  }
  const full = {request,base,...original};
  const preview = reconcile(types,binding,full,history.slice(0,headVersion));
  const head = history[headVersion-1]?.state ?? empty;
  const change = history[headVersion];
  if (outcome !== 'return') check(version === headVersion+1 && change?.proposalId === proposalId &&
    change.revision === revision && change.kind === kind);
  // A retired decision can be preserved as history only. No write handler
  // accepts this action. Verify its recorded edits instead of generating new ones.
  if (choice.action === 'replace') {
    // This action predates list packages. A presence change also lacks a
    // resolution list, so the preview alone cannot identify old packages.
    check(outcome === 'applied' && !usesResolutionList(types,binding) && preview.kind === 'NeedsReview' &&
      decision.unresolvedIndices === undefined && head.present && kind === 'edit' &&
      equal(change.state.value,choice.target));
    return;
  }
  // The original list draft allowed keep and acceptProposed on unselected
  // conflicts. Verify those closed decisions against the historical head.
  // A new or pending proposal can only use the current resolver.
  const selected = (preview.resolutions || preview.requiresFreshBase) && ['keep','acceptProposed'].includes(choice.action)
    ? legacyConflict(types,binding,head,full,preview,choice.action)
    // restoreActions checks an override against its exact registration
    // in the same transaction. No grant or local exception is imported.
    : resolution(types,binding,head,full,preview,choice,receipt.execution?.approval);
  const expected = resolutionReceipt(preview,selected);
  check(outcome === expected.outcome && equal(decision.unresolvedIndices,expected.unresolvedIndices) &&
    decision.resolutionId === expected.resolutionId);
  if (preview.resolutions) {
    check(equal(decision,{actor,headVersion,request:choice,...expected,
      ...(outcome === 'return' ? {} : {version:headVersion+1})}));
  }
  if (outcome === 'return') return;
  check(equal(selected.candidate,change.state) && equal(selected.effectiveEdits,change.effectiveEdits));
}

function validateCell(types, binding, cell, current, timeline, rowId) {
  check(cell.entries.length === cell.version);
  const history = expand(cell.entries);
  check(equal(history.at(-1)?.state ?? empty,current));
  const latest = new Map();
  const decisions = new Map();
  for (const p of cell.proposals) {
    checkReceipt(types,binding,history,p,latest.get(p.proposalId),timeline);
    latest.set(p.proposalId,p);
    if (p.decision?.version) {
      check(!decisions.has(p.decision.version));
      decisions.set(p.decision.version,p);
    }
  }
  for (const last of latest.values()) check(last.decision?.outcome !== 'superseded');
  let prior = empty;
  for (const step of history) {
    const {version,kind,state,effectiveEdits,proposalId,revision} = step;
    const atVersion = timeline.version(rowId,cell.fieldId,version);
    check(Array.isArray(effectiveEdits) && (!atVersion.required || state.present));
    const receipt = decisions.get(version);
    if (receipt) {
      check(receipt.proposalId === proposalId && receipt.revision === revision);
    } else {
      check(proposalId === undefined && revision === undefined &&
        version === 1 && kind === 'initialize');
    }
    if (state.present) validate(types,atVersion,state.value);
    if (kind === 'edit') {
      check(prior.present && state.present &&
        equal(replay(types,atVersion,prior.value,effectiveEdits),state.value));
    } else {
      check(!effectiveEdits.length && (kind === 'initialize' ? !prior.present && state.present :
        kind === 'clear' && prior.present && !state.present));
    }
    prior = state;
  }
  return history;
}

// Run inside the same transaction as the workspace, field and row inserts.
// Neither a missing field history nor an old current-values-only manifest
// can silently turn a cleared or populated cell into a new first version.
export async function importHistory(db, types, table) {
  const fields = new Map(table.fields.map(f => [f.id, f.typeRef]));
  checkProposalEvents(table);
  const timeline = fieldTimeline(table.fields,table.changes,types);
  for (const row of table.rows) {
    const remaining = new Set(fields.keys());
    for (const cell of row.histories) {
      check(remaining.delete(cell.fieldId));
      const history = validateCell(types, fields.get(cell.fieldId), cell, rowState(row.values,cell.fieldId),timeline,row.id);
      let previous = empty;
      for (const {version,...transition} of history) {
        await saveVersion(db,row.id,cell.fieldId,version,previous,transition);
        previous = transition.state;
      }
      for (const p of cell.proposals) {
        await db.query(
          `INSERT INTO pims_proposals (table_id,row_id,field_id,proposal_id,revision,author,submission,decision,execution)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [table.id,row.id,cell.fieldId,p.proposalId,p.revision,p.author,p.submission,p.decision,p.execution??null]);
      }
    }
    check(remaining.size === 0);
  }
  for (const {event,author} of table.changes) {
    await db.query('INSERT INTO pims_changes(table_id,event,author) VALUES ($1,$2,$3)',
      [table.id,event,author]);
  }
}
