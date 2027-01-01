import { isDeepStrictEqual as equal } from 'node:util';
import { conflict, forbidden, hidden, invalid } from './errors.js';
import { describeBinding, empty, present, interpret, reconcile, resolution, materialize,
  usesResolutionList, canAutoApprove, resolutionReceipt, storedSubmission, returnedSubmission } from './types/fields.js';
import { references, receiptIds, cellValues } from './ids.js';
import { atVersion, expand, rowState, saveVersion } from './history.js';
import { receiptBindings } from './field-settings.js';
import { enqueue } from './delivery-queue.js';

const principal = ({issuer, subject}) => ({issuer, subject});
const owner = access => access === 'owner';
const receipt = (types,binding,p) => ({
  proposalId: p.proposal_id, revision: p.revision, author: p.author,
  ...(p.execution ? { registration: {id:p.execution.id, name:p.execution.name,
    invocationId:p.execution.invocationId} } : {}),
  submission: p.decision?.outcome === 'return' ? returnedSubmission(types,binding,p.submission) : p.submission,
  decision: p.decision
});

// Serialize writes on the home table before allocating cursors. A newer visible
// event on this table cannot commit ahead of an older in-flight event.
export async function record(db, tableId, event, author = null) {
  const {rows:[entry]}=await db.query('INSERT INTO pims_changes (table_id,event,author) VALUES ($1,$2,$3) RETURNING cursor',
    [tableId, event, author]);
  if (event.kind==='cell' && author===null) await enqueue(db,tableId,event.fieldId,entry.cursor);
}

export function changes(store, session, tableId, after) {
  if (BigInt(after) > 9223372036854775807n) throw invalid('Invalid change cursor.');
  return store.transaction(async db => {
    const table = await store.table(db, session, tableId);
    const { rows } = await db.query(
      `SELECT cursor::text AS token, event FROM pims_changes
       WHERE table_id=$1 AND cursor > $2 AND (author IS NULL OR $3 OR author=$4)
       ORDER BY cursor LIMIT 100`, [tableId, after, owner(table.access), principal(session)]);
    return { changes: rows.map(row => {
      const {previous,current,...event} = references(row.event);
      return {...event,cursor:row.token};
    }),
      nextCursor: rows.at(-1)?.token ?? after };
  }, ' ISOLATION LEVEL REPEATABLE READ READ ONLY');
}

export async function initializeRow(db, rowId, fields, values) {
  for (const {id} of fields) {
    if (Object.hasOwn(values,id)) await saveVersion(db,rowId,id,1,empty,
      { kind: 'initialize', state: present(values[id]), effectiveEdits: [] });
  }
}

async function loadCell(db, types, {tableId, rowId, fieldId}, requested) {
  const result = await db.query(
    `SELECT f.type_ref, r.cells FROM pims_fields f JOIN pims_rows r ON r.table_id=f.table_id
     WHERE f.table_id=$1 AND r.id=$2 AND f.id=$3`, [tableId, rowId, fieldId]);
  if (!result.rowCount) throw hidden();
  const { type_ref: binding, cells } = result.rows[0];
  const schema=describeBinding(types, binding);
  if (requested !== undefined) return atVersion(db,rowId,fieldId,Number(requested));
  const entries = await db.query(
    'SELECT version,transition FROM pims_cell_versions WHERE row_id=$1 AND field_id=$2 ORDER BY version',
    [rowId, fieldId]);
  const history = expand(entries.rows);
  const values = cellValues(cells);
  const state = rowState(values,fieldId);
  if (!equal(history.at(-1)?.state ?? empty, state)) throw conflict('Cell history does not match the row.');
  return { history, binding, schema, state, version: history.length, values };
}

async function decide(db, types, ids, cell, actor, proposal, request, preview) {
  const { tableId, rowId, fieldId } = ids;
  const { proposal_id: proposalId, revision, submission, author } = proposal;
  const { action } = request;
  const reference = { rowId, fieldId, proposalId, revision };
  const decision = { actor, request, headVersion: cell.version, outcome: action };
  if (['approve','choose','keep','acceptProposed','automatic'].includes(action)) {
    const selected = resolution(types,cell.binding,cell.state,submission,preview,request,
      action==='automatic' ? proposal.execution?.approval : undefined);
    Object.assign(decision,resolutionReceipt(preview,selected));
    if (decision.outcome !== 'return') {
      const next = cell.version + 1;
      const { candidate, effectiveEdits } = selected;
      const transition = { kind: submission.kind, proposalId, revision, state: candidate, effectiveEdits };
      await saveVersion(db,rowId,fieldId,next,cell.state,transition);
      if (candidate.present) cell.values[fieldId] = candidate.value;
      else delete cell.values[fieldId];
      await db.query('UPDATE pims_rows SET cells=$2 WHERE id=$1', [rowId,cell.values]);
      decision.version = next;
      await record(db, tableId, { kind: 'cell', rowId, fieldId, version: next });
    }
  }
  const changed = await db.query(
    `UPDATE pims_proposals SET decision=$4 WHERE table_id=$1 AND proposal_id=$2 AND revision=$3
     AND decision IS NULL`, [tableId, proposalId, revision, decision]);
  if (!changed.rowCount) throw conflict('This revision is closed.');
  await record(db, tableId, { kind: decision.outcome, ...reference }, author);
  return receipt(types,cell.binding,{ ...proposal, decision });
}

export function cellRequest(store, types, session, ids, operation, request) {
  const { tableId } = ids;
  const read = ['read','version'].includes(operation);
  return store.transaction(async db => {
    const { access } = await store.table(db, session, tableId, false, !read);
    if (!read && access === 'read') throw forbidden();
    if (operation === 'decide' && request.action !== 'withdraw' && !owner(access)) throw forbidden();
    return operate(db,store,types,session,ids,operation,request,access);
  }, read ? ' ISOLATION LEVEL REPEATABLE READ READ ONLY' : '');
}

// Read only after the table lock and live action grant check. Evaluation
// has no insert, event, cursor, decision or externally usable proposal ID.
export async function actionTarget(db,types,ids) {
  const {binding,history,state,values,version}=await loadCell(db,types,ids);
  return {values,approval:binding.approval,evaluate(input) {
    const request={baseVersion:version,inputs:[input]};
    const submission={request,base:state,...interpret(types,binding,state,request)};
    return {version,preview:reconcile(types,binding,submission,history)};
  }};
}

// Called only by the registration service after the table lock and live rule check.
// No caller-controlled proposal, actor, target, revision, base or decision.
export function proposeAction(db,store,types,session,ids,proposalId,input,execution,expected) {
  return operate(db,store,types,session,ids,'submit',{proposalId,revision:1,inputs:[input]},null,execution,expected);
}

async function operate(db,store,types,session,ids,operation,request,access,execution=null,expected) {
    const actor=principal(session);
    const {tableId,rowId,fieldId}=ids;
    const read=operation==='read';
    if (operation === 'version') return loadCell(db,types,ids,ids.version);
    const cell = await loadCell(db, types, ids);
    const { binding, history, state, version } = cell;
    if(execution) request.baseVersion=version;
    // Measure just the returned value, once. Keep counts out of persisted
    // history, exports, decisions and nested historical receipts.
    function measurement(key,target) {
      if (!target?.present || !cell.schema['x-pims-length']) return {};
      const count=types.measureLength?.(binding.pin,target.value,binding.settings);
      return count===undefined ? {} : {[key]:count};
    }
    const original = await receiptBindings(db,ids,binding);
    const view = proposal => receipt(types,original(proposal),proposal);
    const restore = p => ({ ...receiptIds(p), submission: materialize(types,original(p),history,p.submission) });
    const preview = p => reconcile(types, binding, p.submission, history);
    if (read) {
      const { rows } = await db.query(
        `SELECT * FROM pims_proposals WHERE table_id=$1 AND row_id=$2 AND field_id=$3
         AND ($4 OR author=$5) ORDER BY proposal_id,revision`,
        [tableId,rowId,fieldId,owner(access),actor]);
      const proposals = rows.map(restore).map(p => ({ ...view(p), mine: equal(p.author, actor),
        ...(p.decision ? {} : { preview: preview(p) }) }));
      return { state, version, history, proposals, ...measurement('valueLength',state) };
    }

    const { proposalId, revision } = request;
    const { rows } = await db.query(
      `SELECT * FROM pims_proposals WHERE table_id=$1 AND proposal_id=$2 ORDER BY revision DESC`,
      [tableId, proposalId]);
    if (rows.length && (rows[0].row_id !== rowId || rows[0].field_id !== fieldId)) throw hidden();
    const latest = rows[0] && restore(rows[0]);
    const prior = rows.find(p => p.revision === revision);
    const exact = prior === rows[0] ? latest : prior && restore(prior);
    if (operation === 'submit') {
      if(latest && (latest.execution || execution)) throw forbidden();
      if (latest && !equal(latest.author,actor)) throw forbidden();
      if (exact) {
        if (!equal(exact.submission.request, request)) throw conflict('Revision already used with different content.');
        const saved=exact.decision ? view(exact) : { ...view(exact), preview: preview(exact) };
        return equal(original(exact),binding)
          ? {...saved,...measurement('proposedLength',exact.submission.proposed)} : saved;
      }
      if (revision !== (latest?.revision ?? 0) + 1 || request.baseVersion > version) {
        throw conflict('Check the proposal revision and base version.');
      }
      if (latest?.decision && !['return','partial'].includes(latest.decision.outcome)) {
        throw conflict('Start a new proposal after a final decision.');
      }
      const base = history[request.baseVersion - 1]?.state ?? empty;
      const submission = { request, base, ...interpret(types, binding, base, request) };
      // Re-evaluate the input from the actual head, never from guest data.
      const result = preview({submission});
      if (expected && (expected.version!==version || !equal(expected.preview,result))) {
        throw conflict('The proposed outcome changed.');
      }
      if (latest && !latest.decision) {
        await decide(db, types, ids, cell, actor, latest, { action: 'superseded' });
      }
      const created = await db.query(
        `INSERT INTO pims_proposals (table_id,row_id,field_id,proposal_id,revision,author,submission,execution,local_execution)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [tableId,rowId,fieldId,proposalId,revision,actor,storedSubmission(submission),execution,!!execution]);
      const proposal = { ...created.rows[0], submission };
      await record(db, tableId, { kind: 'submitted', rowId, fieldId, proposalId, revision }, actor);
      const saved=!execution?.reviewOnly && canAutoApprove(execution?.approval ?? binding.approval,result)
        ? await decide(db, types, ids, cell, actor, proposal, { action: 'automatic' }, result)
        : { ...view(proposal), preview: result };
      return execution ? saved : {...saved,...measurement('proposedLength',submission.proposed)};
    }

    if (!exact) throw hidden();
    if (request.action === 'withdraw' && !equal(exact.author,actor)) throw forbidden();
    if (!['approve','choose','keep','acceptProposed','return','reject','withdraw'].includes(request.action) ||
        Object.hasOwn(request,'target') || (request.action === 'choose') !== Object.hasOwn(request,'choiceId')) {
      throw invalid('The resolution does not match the action.');
    }
    if (exact.decision && equal(exact.decision.actor,actor) && equal(exact.decision.request,request)) {
      return view(exact);
    }
    if (latest !== exact || exact.decision || request.headVersion !== version) {
      throw conflict('Revision or head changed. Read the latest preview.');
    }
    // A list Return is a resolution with its own ID, reason and receipt.
    // Presence changes and legacy submissions still use host-managed return.
    if (request.action === 'return' && usesResolutionList(types,binding) && preview(exact).resolutions) {
      throw invalid('Choose an offered resolution.');
    }
    if (['approve','choose','keep','acceptProposed'].includes(request.action)) {
      // ACTION-06 applies only to this immutable, locally accepted invocation.
      // Restored metadata never confers authority on the destination.
      if (!(exact.local_execution && exact.execution && exact.revision===1)) {
        const author = await store.table(db, exact.author, tableId);
        if (author.access === 'read') throw forbidden();
      }
      return decide(db, types, ids, cell, actor, exact, request, preview(exact));
    }
    return decide(db, types, ids, cell, actor, exact, request);
}
