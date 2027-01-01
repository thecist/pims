import { isDeepStrictEqual as equal } from 'node:util';
import { invalid, conflict, hidden } from './errors.js';
import { describeBinding, validate, interpret, reconcile, materialize } from './types/fields.js';
import { expand, rowState } from './history.js';
import { cellValues } from './ids.js';

// Aggregate only cell addresses, never drafts or author identities. Recheck
// owner access in the same snapshot as the counts.
export function reviewIndex(store, session, tableId) {
  return store.transaction(async db => {
    await store.table(db, session, tableId, true, false);
    const {rows:cells} = await db.query(
      `SELECT row_id AS "rowId", field_id AS "fieldId", count(*)::int AS total,
        (count(*) FILTER (WHERE decision IS NULL))::int AS pending
        FROM pims_proposals WHERE table_id=$1
        GROUP BY row_id, field_id ORDER BY row_id, field_id`, [tableId]);
    return {cells};
  }, ' ISOLATION LEVEL REPEATABLE READ READ ONLY');
}

export function configureField(store, session, {tableId,fieldId}, input) {
  return store.transaction(async db => {
    await store.table(db, session, tableId, true);
    const {rows:[field]} = await db.query(
      `SELECT id,name,attributes,type_ref AS "typeRef" FROM pims_fields
       WHERE table_id=$1 AND id=$2 FOR UPDATE`, [tableId,fieldId]);
    if (!field) throw hidden();
    const previous = field.typeRef;
    if (!equal(previous,input.expected)) throw conflict('Field settings changed. Reopen settings to try again.');
    const {settings,required,approval} = input;
    const current = {pin:previous.pin, settings, required, approval};
    const valueSchema = describeBinding(store.types,current);
    if (equal(current,previous)) return {...field,valueSchema};
    if (required !== previous.required || !equal(settings,previous.settings)) {
      await checkRows(db,store.types,tableId,fieldId,previous,current);
    }
    // One ordered event, no edits, new cell versions, decisions or grants.
    await db.query('UPDATE pims_fields SET type_ref=$3 WHERE table_id=$1 AND id=$2',
      [tableId,fieldId,current]);
    await db.query('INSERT INTO pims_changes(table_id,event) VALUES ($1,$2)',
      [tableId,{kind:'field',fieldId,previous,current}]);
    return {...field,typeRef:current,valueSchema};
  });
}

async function checkRows(db,types,tableId,fieldId,previous,current) {
  const {rows} = await db.query('SELECT cells FROM pims_rows WHERE table_id=$1',[tableId]);
  for (const row of rows) {
    const state = rowState(cellValues(row.cells),fieldId);
    if (!state.present && current.required) throw conflict('Fill empty cells before requiring this field.');
    if (state.present) {
      try { validate(types,current,state.value); }
      catch { throw conflict('An existing value would be invalid under these settings.'); }
    }
  }
  const pending = await db.query(
    'SELECT row_id,submission FROM pims_proposals WHERE table_id=$1 AND field_id=$2 AND decision IS NULL',
    [tableId,fieldId]);
  for (const p of pending.rows) {
    const entries = await db.query(
      'SELECT version,transition FROM pims_cell_versions WHERE row_id=$1 AND field_id=$2 ORDER BY version',
      [p.row_id,fieldId]);
    const history = expand(entries.rows);
    const original = materialize(types,previous,history,p.submission);
    try {
      const next = interpret(types,current,original.base,original.request);
      if (equal(next.edits,original.edits) && equal(next.inputIndices,original.inputIndices) &&
          equal(next.proposed,original.proposed) && equal(next.kind,original.kind) &&
          equal(reconcile(types,current,original,history),reconcile(types,previous,original,history))) continue;
    } catch (e) { if (!e.status) throw e; }
    throw conflict('These settings would change a pending proposal. Review it first.');
  }
}

// Walk backwards from the installed bindings. Original proposals and decisions
// must remain reproducible even when the owner later changes auto-approval.
export function fieldTimeline(fields,changes,types) {
  const active = new Map(fields.map(f=>[f.id,f.typeRef]));
  const sent = new Map(), decided = new Map(), steps = new Map(), initial = new Map();
  const key = p => p.proposalId+'/'+p.revision;
  const changed = new Set(changes.filter(c=>c.event.kind==='field' && c.event.previous).map(c=>c.event.fieldId));
  for(let i=changes.length-1; i>=0; i--) {
    const {event:e}=changes[i];
    const {fieldId,kind,rowId}=e;
    if (kind==='field' && ('previous' in e || 'current' in e)) {
      const {previous,current}=e;
      if (!current || !previous || !equal(current,active.get(fieldId)) ||
          !equal(current.pin,previous.pin) || equal(current,previous) ||
          !equal(e,{kind,fieldId,previous,current})) throw invalid('Inconsistent field settings history.');
      if (types) describeBinding(types,previous);
      active.set(fieldId,previous);
    } else if (kind==='row') {
      for (const id of changed) initial.set(rowId+'/'+id,active.get(id));
    } else if (changed.has(fieldId)) {
      if (kind==='cell') steps.set(rowId+'/'+fieldId+'/'+e.version,active.get(fieldId));
      else if (e.proposalId) (kind==='submitted'?sent:decided).set(key(e),active.get(fieldId));
    }
  }
  return {
    submission: p=>sent.get(key(p)), decision: p=>decided.get(key(p)),
    version: (rowId,id,v)=>steps.get(rowId+'/'+id+'/'+v) ?? initial.get(rowId+'/'+id) ?? active.get(id)
  };
}

export async function receiptBindings(db, {tableId,fieldId,rowId}, binding) {
  const {rows} = await db.query(
    `SELECT event FROM pims_changes WHERE table_id=$1 AND event->>'fieldId'=$2
     AND ((event->>'kind'='field' AND event ? 'previous') OR
       (event->>'kind'='submitted' AND event->>'rowId'=$3)) ORDER BY cursor`,
    [tableId,fieldId,rowId]);
  const timeline = fieldTimeline([{id:fieldId,typeRef:binding}],rows);
  return p => timeline.submission({proposalId:p.proposal_id,revision:p.revision}) ?? binding;
}
