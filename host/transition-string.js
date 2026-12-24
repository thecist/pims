// One explicit operator action. No HTTP route, automatic upgrade or general delete.
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {authorize} from './auth.js';
import {binding as bindingSchema} from './contract.js';
import {conflict, hidden, invalid} from './errors.js';
import {rowState} from './history.js';
import {validateCell} from './portable.js';
import {cellValues, uuid} from './ids.js';
import {defaultView, textType} from './model.js';
import {initializeRow, record} from './cells.js';
import {describeType, validate} from './types/fields.js';
import {matchesSchema} from './types/schema.js';
import {encode, sha256} from './types/trust.js';
import example from './string-3.0.0.json' with {type:'json'};

const schema = {$schema:'https://json-schema.org/draft/2020-12/schema', ...bindingSchema};

function check(condition) {
  if (!condition) throw conflict('Legacy field or history changed. Inspect the field before retrying.');
}

async function inspect(db, types, workspaceId, table, fieldId, binding) {
  const tableId = table.id;
  const {rows:[field]} = await db.query(
    'SELECT * FROM pims_fields WHERE table_id=$1 AND id=$2 FOR UPDATE', [tableId,fieldId]);
  if (!field) throw hidden();
  check(equal(field.type_ref,textType));
  if (!matchesSchema(schema,binding) || !equal(binding.pin,example.pin) || binding.required !== false) {
    throw invalid('Supply the exact String 3.0.0 binding with required set to false.');
  }
  describeType(types,binding);
  // Only all-column views can follow this replacement without a mapping.
  const views = await db.query('SELECT definition FROM pims_views WHERE table_id=$1',[tableId]);
  check(views.rows.every(v=>equal(v.definition,defaultView)));
  check(!(await db.query('SELECT 1 FROM pims_proposals WHERE field_id=$1 LIMIT 1',[fieldId])).rowCount);
  const {rows} = await db.query(
    'SELECT id,cells FROM pims_rows WHERE table_id=$1 ORDER BY id FOR UPDATE',[tableId]);
  const versions = await db.query(
    'SELECT row_id,version,transition FROM pims_cell_versions WHERE field_id=$1 ORDER BY row_id,version FOR UPDATE',
    [fieldId]);
  const histories = new Map();
  for (const entry of versions.rows) {
    if (!histories.has(entry.row_id)) histories.set(entry.row_id,[]);
    histories.get(entry.row_id).push(entry);
  }
  const copies = [];
  for (const {id,cells} of rows) {
    // Accept the same UUID spellings as restore. Reject two keys for one cell.
    const state = rowState(cellValues(cells),fieldId);
    const entries = histories.get(id) ?? [];
    validateCell(types,textType,{version:entries.length,entries,proposals:[]},state);
    histories.delete(id);
    if (!state.present) continue;
    validate(types,binding,state.value);
    const sourceKey = Object.keys(cells).find(key=>uuid(key)===fieldId);
    copies.push({id,sourceKey,value:state.value});
  }
  check(histories.size === 0);
  const confirm = sha256(encode({workspaceId,table,field,binding,rows:rows.map(r=>r.id),versions:versions.rows}));
  const preview = {workspaceId,tableId,tableName:table.name,fieldId,fieldName:field.name,binding,copied:copies.length,
    absent:rows.length-copies.length,discardedVersions:versions.rowCount,confirm};
  return {preview,copies,field};
}

export async function transitionString(store, token, options) {
  const {binding,confirm} = structuredClone(options);
  const tableId = uuid(options.tableId), fieldId = uuid(options.fieldId);
  const request = {headers:{authorization:'Bearer ' + token}};
  await authorize(store,'tables:write')(request);
  return store.transaction(async db => {
    const table = await store.table(db,request.principal,tableId,true);
    const {preview,copies,field} = await inspect(db,store.types,store.config.workspaceId,table,fieldId,binding);
    if (confirm === undefined) return preview;
    if (confirm !== preview.confirm) throw conflict('Preview does not match this replacement.');

    // Keep the original until every present cell has a validated v1 on a new ID.
    const newFieldId = randomUUID();
    await db.query(
      `INSERT INTO pims_fields (id,table_id,name,position,attributes,type_ref)
       SELECT $1,$2,$3,COALESCE(MAX(position),-1)+1,$4,$5 FROM pims_fields WHERE table_id=$2`,
      [newFieldId,tableId,newFieldId,field.attributes,binding]);
    await record(db,tableId,{kind:'field',fieldId:newFieldId});
    for (const {id,sourceKey,value} of copies) {
      const result = await db.query(
        `UPDATE pims_rows SET cells=(cells - $3::text) || jsonb_build_object($4::text,cells->$3::text)
         WHERE table_id=$1 AND id=$2 AND cells ? $3::text AND NOT (cells ? $4::text)
         RETURNING cells->$4::text AS value`, [tableId,id,sourceKey,newFieldId]);
      check(result.rowCount === 1 && result.rows[0].value === value);
      await initializeRow(db,id,[{id:newFieldId}],{[newFieldId]:value});
      await record(db,tableId,{kind:'row',rowId:id});
    }
    const removed = await db.query('DELETE FROM pims_cell_versions WHERE field_id=$1',[fieldId]);
    check(removed.rowCount === preview.discardedVersions);
    check((await db.query(
      'DELETE FROM pims_fields WHERE id=$1 AND table_id=$2 AND type_ref=$3',
      [fieldId,tableId,textType])).rowCount === 1);
    check((await db.query(
      'UPDATE pims_fields SET name=$3,position=$4 WHERE table_id=$1 AND id=$2',
      [tableId,newFieldId,field.name,field.position])).rowCount === 1);
    return {...preview,newFieldId};
  });
}
