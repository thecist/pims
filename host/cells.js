import { isDeepStrictEqual as equal } from 'node:util';
import { conflict, forbidden, hidden, invalid } from './errors.js';
import { empty, present, interpret, reconcile, replacement } from './types/fields.js';

const principal = ({issuer, subject}) => ({issuer, subject});
const canReview = access => ['owner', 'review'].includes(access);
const canPropose = access => ['owner', 'propose'].includes(access);
const receipt = p => ({
  proposalId: p.proposal_id, revision: p.revision, author: p.author,
  submission: p.submission, decision: p.decision
});

// Serialize writes on the home table before allocating cursors. A newer visible
// event on this table cannot commit ahead of an older in-flight event.
export async function record(db, tableId, event, author = null) {
  await db.query('INSERT INTO pims_changes (table_id,event,author) VALUES ($1,$2,$3)',
    [tableId, event, author]);
}

export function changes(store, session, tableId, after) {
  if (BigInt(after) > 9223372036854775807n) throw invalid('Invalid change cursor.');
  return store.transaction(async db => {
    const table = await store.table(db, session, tableId);
    const { rows } = await db.query(
      `SELECT cursor::text AS token, event FROM pims_changes
       WHERE table_id=$1 AND cursor > $2 AND (author IS NULL OR $3 OR author=$4)
       ORDER BY cursor LIMIT 100`, [tableId, after, canReview(table.access), principal(session)]);
    return { changes: rows.map(row => ({ ...row.event, cursor: row.token })),
      nextCursor: rows.at(-1)?.token ?? after };
  }, ' ISOLATION LEVEL REPEATABLE READ READ ONLY');
}

export async function initializeRow(db, rowId, fields, values) {
  for (const {id, typeRef} of fields) {
    if (!typeRef.pin || !Object.hasOwn(values, id)) continue;
    await db.query(
      'INSERT INTO pims_cell_versions (row_id,field_id,version,transition) VALUES ($1,$2,1,$3)',
      [rowId, id, { kind: 'initialize', state: present(values[id]), effectiveEdits: [] }]);
  }
}

async function loadCell(db, {tableId, rowId, fieldId}) {
  const result = await db.query(
    `SELECT f.type_ref, r.cells FROM pims_fields f JOIN pims_rows r ON r.table_id=f.table_id
     WHERE f.table_id=$1 AND r.id=$2 AND f.id=$3`, [tableId, rowId, fieldId]);
  if (!result.rowCount) throw hidden();
  const { type_ref: binding, cells } = result.rows[0];
  if (!binding.pin) throw invalid('This field uses built-in text.');
  const entries = await db.query(
    'SELECT version,transition FROM pims_cell_versions WHERE row_id=$1 AND field_id=$2 ORDER BY version',
    [rowId, fieldId]);
  const history = entries.rows.map(({ version, transition }, i) => {
    if (version !== i + 1) throw conflict('Incomplete version history.');
    return { version, ...transition };
  });
  const state = Object.hasOwn(cells, fieldId) ? present(cells[fieldId]) : empty;
  if (!equal(history.at(-1)?.state ?? empty, state)) throw conflict('Cell history does not match the row.');
  return { history, binding, state, version: history.length };
}

async function decide(db, types, ids, cell, actor, proposal, request, preview) {
  const { tableId, rowId, fieldId } = ids;
  const { proposal_id: proposalId, revision, submission, author } = proposal;
  const { action, choiceId } = request;
  const reference = { rowId, fieldId, proposalId, revision };
  const decision = { actor, request, headVersion: cell.version, outcome: action };
  if (['approve','choose','replace','automatic'].includes(action)) {
    const choice = preview.choices?.find(c => c.id === choiceId);
    let selected;
    if (action === 'choose') {
      if (!choice) throw invalid('Choose an offered resolution.');
      selected = choice;
    } else if (action === 'replace') {
      if (preview.kind !== 'NeedsReview' || submission.kind !== 'edit') throw invalid('No replacement requested.');
      selected = replacement(types, cell.binding, cell.state, request.target);
    } else {
      if (preview.kind === 'NeedsReview') throw conflict('Select an explicit resolution or return the proposal.');
      selected = preview;
    }
    const next = cell.version + 1;
    const { candidate, effectiveEdits } = selected;
    const transition = { kind: submission.kind, proposalId, revision, state: candidate, effectiveEdits };
    await db.query(
      'INSERT INTO pims_cell_versions (row_id,field_id,version,transition) VALUES ($1,$2,$3,$4)',
      [rowId,fieldId,next,transition]);
    await db.query(
      `UPDATE pims_rows SET cells=CASE WHEN $3 THEN cells || $4::jsonb ELSE cells - $2::text END WHERE id=$1`,
      [rowId,fieldId,candidate.present,JSON.stringify({ [fieldId]: candidate.value })]);
    decision.version = next;
    decision.outcome = preview.kind === 'Partial' ? 'partial' : 'applied';
    decision.preview = preview;
    if (preview.kind === 'Partial') decision.unresolvedIndices = preview.unresolvedIndices;
    await record(db, tableId, { kind: 'cell', rowId, fieldId, version: next });
  }
  const changed = await db.query(
    `UPDATE pims_proposals SET decision=$4 WHERE table_id=$1 AND proposal_id=$2 AND revision=$3
     AND decision IS NULL`, [tableId, proposalId, revision, decision]);
  if (!changed.rowCount) throw conflict('This revision is closed.');
  await record(db, tableId, { kind: decision.outcome, ...reference }, author);
  return receipt({ ...proposal, decision });
}

export function cellRequest(store, types, session, ids, operation, request) {
  const { tableId, rowId, fieldId } = ids;
  const actor = principal(session);
  const read = operation === 'read';
  return store.transaction(async db => {
    const { access } = await store.table(db, session, tableId, false, !read);
    const cell = await loadCell(db, ids);
    const { binding, history, state, version } = cell;
    const preview = p => reconcile(types, binding, p.submission, history);
    if (read) {
      const { rows } = await db.query(
        `SELECT * FROM pims_proposals WHERE table_id=$1 AND row_id=$2 AND field_id=$3
         AND ($4 OR author=$5) ORDER BY proposal_id,revision`,
        [tableId,rowId,fieldId,canReview(access),actor]);
      const proposals = rows.map(p => ({ ...receipt(p), mine: equal(p.author, actor),
        ...(p.decision ? {} : { preview: preview(p) }) }));
      return { state, version, history, proposals };
    }

    const { proposalId, revision } = request;
    const { rows } = await db.query(
      `SELECT * FROM pims_proposals WHERE table_id=$1 AND proposal_id=$2 ORDER BY revision DESC`,
      [tableId, proposalId]);
    const latest = rows[0];
    if (latest && (latest.row_id !== rowId || latest.field_id !== fieldId)) throw hidden();
    const exact = rows.find(p => p.revision === revision);
    if (operation === 'submit') {
      if (!canPropose(access) || (latest && !equal(latest.author,actor))) throw forbidden();
      if (exact) {
        if (!equal(exact.submission.request, request)) throw conflict('Revision already used with different content.');
        return exact.decision ? receipt(exact) : { ...receipt(exact), preview: preview(exact) };
      }
      if (revision !== (latest?.revision ?? 0) + 1 || request.baseVersion > version) {
        throw conflict('Check the proposal revision and base version.');
      }
      if (latest?.decision && !['return','partial'].includes(latest.decision.outcome)) {
        throw conflict('Start a new proposal after a final decision.');
      }
      const base = history[request.baseVersion - 1]?.state ?? empty;
      const submission = { request, base, ...interpret(types, binding, base, request) };
      if (latest && !latest.decision) {
        await decide(db, types, ids, cell, actor, latest, { action: 'superseded' });
      }
      const created = await db.query(
        `INSERT INTO pims_proposals (table_id,row_id,field_id,proposal_id,revision,author,submission)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [tableId,rowId,fieldId,proposalId,revision,actor,submission]);
      const proposal = created.rows[0];
      await record(db, tableId, { kind: 'submitted', rowId, fieldId, proposalId, revision }, actor);
      const result = preview(proposal);
      if ((result.kind === 'Apply' && binding.approval !== 'manual') ||
          (result.kind === 'Partial' && binding.approval === 'allowPartial')) {
        return decide(db, types, ids, cell, actor, proposal, { action: 'automatic' }, result);
      }
      return { ...receipt(proposal), preview: result };
    }

    if (!exact || (!canReview(access) && !equal(exact.author, actor))) throw hidden();
    if (request.action === 'withdraw') {
      if (!equal(exact.author, actor) || !canPropose(access)) throw forbidden();
    } else if (!canReview(access) || equal(exact.author, actor)) throw forbidden();
    if ((request.action === 'choose') !== Object.hasOwn(request,'choiceId') ||
        (request.action === 'replace') !== Object.hasOwn(request,'target')) {
      throw invalid('The resolution does not match the action.');
    }
    if (exact.decision && equal(exact.decision.actor,actor) && equal(exact.decision.request,request)) {
      return receipt(exact);
    }
    if (latest !== exact || exact.decision || request.headVersion !== version) {
      throw conflict('Revision or head changed. Read the latest preview.');
    }
    if (['approve','choose','replace'].includes(request.action)) {
      const author = await store.table(db, exact.author, tableId);
      if (!canPropose(author.access)) throw forbidden();
      return decide(db, types, ids, cell, actor, exact, request, preview(exact));
    }
    return decide(db, types, ids, cell, actor, exact, request);
  }, read ? ' ISOLATION LEVEL REPEATABLE READ READ ONLY' : '');
}
