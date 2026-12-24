import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existingText, isolatedStore, request, session } from './support.js';
import { loadTypes } from '../host/types/registry.js';
import { transitionString } from '../host/transition-string.js';

const folder = process.env.PIMS_TEST_STRING_TYPES;
const fingerprint = process.env.PIMS_TEST_STRING_FINGERPRINT;
const reload = () => loadTypes(folder, fingerprint);
const snapshot = (app, token) => request(app, 'GET', '/v1/workspace/export', token);
const local = path => fileURLToPath(new URL(path, import.meta.url));
function command(args, token, env = {}) {
  const result = spawnSync(process.execPath, [local('../host/replace-text.js'), ...args], {
    env:{...process.env, ...env}, input:token+'\n', encoding:'utf8', windowsHide:true, timeout:30000
  });
  assert.ifError(result.error);
  assert.ok(!(result.stdout+result.stderr).includes(token), 'do not echo the bearer');
  return result;
}

test('FIELD-04 incomplete or ambiguous discard requests fail before opening a store', () => {
  for (const extra of [['--discard-old-history'], ['--force','x'], ['--discard-old-history','yes']]) {
    const result = command([randomUUID(), randomUUID(), 'missing.json', ...extra], randomUUID());
    assert.equal(result.status,1);
    assert.match(result.stderr,/Usage/);
    assert.equal(result.stdout,'');
  }
});

test('FIELD-04 HISTORY-01/03 ACCESS-01 typed replacement is explicit, atomic and portable',
  {skip: !folder && !fingerprint}, async t => {
    assert.ok(folder && fingerprint, 'Supply both the directory and trusted fingerprint');
    const workspace = randomUUID();
    const types = await reload();
    const start = await isolatedStore(t);
    const {app, store} = await start(workspace, 'owner', types);
    const owner = await session(app, 'owner');
    const reader = await session(app, 'reader');
    const table = await request(app, 'POST', '/v1/tables', owner, {name:'Mixed'}, 201);
    const root = '/v1/tables/' + table.id;
    const call = (method, path, body, status = 200, token = owner) =>
      request(app, method, root + path, token, body, status);
    const field = await existingText(store, table.id, 'Notes', {format:'plain'});
    const keep = await existingText(store, table.id, 'Other');
    const pin = name => {
      const {id, version, digest, manifestDigest} = types.receipt.packages.find(p =>
        p.name === name && p.version === '3.0.0');
      return {id,version,digest,manifestDigest};
    };
    const binding = {pin:pin('string'), required:false, settings:{}, approval:'manual'};
    const tags = await call('POST','/fields',{name:'Tags',binding:{...binding,pin:pin('tag-set')}},201);
    const input = text => ({values:{[field.id]:text}});
    const text = i => '  e\u0301 👩‍💻 **literal** ' + i + ' 🌿'.repeat(100) + '\r\n';
    const row = await call('POST','/rows',{values:{
      [field.id]:text(1),[keep.id]:'sibling',[tags.id]:['bug']
    }},201);
    const empty = await call('POST','/rows',input(''),201);
    const absent = await call('POST','/rows',{values:{}},201);
    // An upgraded, pre-history row can have an alternate UUID spelling in its JSON keys.
    const key = 'urn:uuid:'+field.id.toUpperCase();
    await store.pool.query('UPDATE pims_rows SET cells=$1 WHERE id=$2',[{[key]:''},empty.id]);
    await store.pool.query(
      "UPDATE pims_cell_versions SET transition=jsonb_set(transition,'{kind}',to_jsonb('baseline'::text)) WHERE row_id=$1",
      [empty.id]);
    const path = '/rows/' + row.id;
    const cell = (r, f) => '/rows/' + r.id + '/cells/' + f.id;
    const proposal = {proposalId:randomUUID(),revision:1,baseVersion:1,inputs:['urgent']};
    await call('POST',cell(row,tags)+'/proposals',proposal);
    for (let i=2; i<=34; ++i) await call('PATCH',path,input(text(i)));
    await call('PUT','/grants',{subject:'reader',permission:'read'});
    const grants = await call('GET','/grants');
    const plan = {tableId:table.id,fieldId:field.id,binding};
    const run = (overrides={}, token=owner) => transitionString(store, token, {...plan,...overrides});
    const setEmpty = cells => store.pool.query('UPDATE pims_rows SET cells=$1 WHERE id=$2',[cells,empty.id]);
    for (const cells of [{[key]:'',[field.id]:''},{[key]:'unexpected'}]) {
      await setEmpty(cells);
      await assert.rejects(run(),{status:400});
      assert.deepEqual((await store.pool.query('SELECT cells FROM pims_rows WHERE id=$1',[empty.id])).rows[0].cells,cells);
    }
    await setEmpty({[key]:''});
    const initial = await snapshot(app,owner);
    const stale = await run();
    assert.deepEqual(await snapshot(app,owner),initial);
    await call('PATCH',path,input(text(35)));
    const before = await snapshot(app,owner);
    const preview = await run();
    assert.equal(preview.workspaceId,workspace);
    const dir = mkdtempSync(join(tmpdir(),'pims-transition-'));
    const configPath = join(dir,'host.json');
    const {databaseUrl,...config} = store.config;
    writeFileSync(configPath,JSON.stringify(config));
    t.after(()=>{unlinkSync(configPath); rmdirSync(dir);});
    const cli = (args=[], token=owner, fp=fingerprint) => command(
      [table.id,field.id,local('../host/string-3.0.0.json'),...args], token, {
        PIMS_CONFIG:configPath, [config.databaseUrlEnv]:databaseUrl,
        PIMS_TYPES_DIR:folder, PIMS_TYPES_FINGERPRINT:fp
      });
    const checked = cli();
    assert.equal(checked.status,0,checked.stderr);
    assert.deepEqual(JSON.parse(checked.stdout),preview);
    assert.deepEqual([preview.copied,preview.absent,preview.discardedVersions],[2,1,36]);
    assert.match(preview.confirm,/^sha256:[a-f0-9]{64}$/);
    assert.notEqual(stale.confirm,preview.confirm);
    const confirm = preview.confirm;
    const unchanged = async () => {
      assert.deepEqual(await snapshot(app,owner),before);
      assert.deepEqual(await call('GET','/grants'),grants);
    };
    const denied = async (overrides, token, status) => {
      await assert.rejects(run({confirm,...overrides},token),{status});
      await unchanged();
    };
    const apply = digest => ['--discard-old-history',digest];
    for (const result of [cli(apply(confirm), reader), cli(apply(stale.confirm)),
      cli(apply(confirm),owner,'sha256:'+'0'.repeat(64))]) {
      assert.equal(result.status,1);
      assert.equal(result.stdout,'');
      assert.ok(!result.stderr.includes(databaseUrl));
      await unchanged();
    }
    await denied({},'invalid',401);
    await denied({},reader,403);
    await denied({},await session(app,'owner','tables:read'),403);
    await denied({},await session(app,'owner','tables:write',randomUUID()),404);
    await denied({confirm:stale.confirm},owner,409);
    await denied({fieldId:keep.id},owner,409);
    await denied({fieldId:tags.id},owner,409);
    await denied({binding:{...binding,pin:pin('tag-set')}},owner,400);
    await denied({binding:{...binding,settings:{maxLength:1}}},owner,400);
    await denied({binding:{...binding,approval:'automatic'}},owner,409);
    await denied({binding:{...binding,required:true}},owner,400);
    await denied({binding:{...binding,approval:'invented'}},owner,400);
    await denied({binding:{...binding,pin:{...binding.pin,digest:pin('tag-set').digest}}},owner,400);
    // Force a late database failure after the new field and cells were prepared.
    await store.pool.query(`CREATE FUNCTION refuse_old_field() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'intentional rollback'; END $$;
      CREATE TRIGGER rollback_check BEFORE DELETE ON pims_fields
      FOR EACH ROW EXECUTE FUNCTION refuse_old_field()`);
    await assert.rejects(run({confirm}),/intentional rollback/);
    await unchanged();
    await store.pool.query('DROP TRIGGER rollback_check ON pims_fields');
    const cursor = (await call('GET','/changes?after=0')).nextCursor;
    const applied = cli(apply(confirm));
    assert.equal(applied.status,0,applied.stderr);
    const changed = JSON.parse(applied.stdout);
    const after = await snapshot(app,owner);
    const fresh = after.tables[0].fields[0];
    assert.equal(changed.newFieldId,fresh.id);
    assert.notEqual(fresh.id,field.id);
    assert.deepEqual(fresh,{...field,id:fresh.id,typeRef:binding});
    assert.deepEqual(after.tables[0].fields.slice(1),before.tables[0].fields.slice(1));
    assert.deepEqual(after.tables[0].views,before.tables[0].views);
    assert.deepEqual(await call('GET','/grants'),grants);
    for (const r of after.tables[0].rows) {
      const prior = before.tables[0].rows.find(x=>x.id===r.id);
      assert.deepEqual(r.histories.slice(1),prior.histories.slice(1));
      assert.ok(!Object.hasOwn(r.values,field.id));
      const present = r.id !== absent.id;
      assert.equal(r.histories[0].version,present?1:0);
      assert.equal(Object.hasOwn(r.values,fresh.id),present);
      if (present) assert.equal(r.values[fresh.id],prior.values[field.id]);
    }
    assert.equal((await store.pool.query('SELECT 1 FROM pims_cell_versions WHERE field_id=$1',[field.id])).rowCount,0);
    assert.deepEqual((await call('GET',cell(empty,fresh))).state,{present:true,value:''});
    assert.deepEqual((await call('GET',cell(absent,fresh))).state,{present:false});
    const current = await call('GET',cell(row,fresh),undefined,200,reader);
    assert.equal(current.version,1);
    assert.equal(current.state.value,text(35));
    assert.equal(current.history.length,1);
    const events = (await call('GET','/changes?after='+cursor,undefined,200,reader)).changes;
    assert.ok(events.some(e=>e.kind==='field' && e.fieldId===fresh.id));
    assert.ok(events.some(e=>e.kind==='row' && e.rowId===row.id));
    await assert.rejects(run({confirm}),{status:404});
    await call('GET',cell(row,field),undefined,404);
    await call('PATCH',path,input('stale'),400);
    await call('PATCH',path,{values:{[fresh.id]:'bypass'}},400);
    const edit = {...proposal,proposalId:randomUUID(),inputs:[{kind:'append',text:'!'}]};
    await call('POST',cell(row,fresh)+'/proposals',edit,403,reader);
    assert.deepEqual(await snapshot(app,owner),after);
    const reopened = await start(workspace,'owner',await reload());
    const token = await session(reopened.app,'owner');
    assert.deepEqual(await snapshot(reopened.app,token),after);
    const editPath=root+cell(row,fresh);
    await request(reopened.app,'POST',editPath+'/proposals',token,edit);
    await request(reopened.app,'POST',editPath+'/decisions',token,{
      proposalId:edit.proposalId, revision:1, headVersion:1, action:'approve'
    });
    const edited = await call('GET',cell(row,fresh));
    assert.equal(edited.version,2);
    assert.equal(edited.state.value,text(35)+'!');
    const exported = await snapshot(app,owner);
    const destination = await (await isolatedStore(t))(workspace,'new-owner',await reload());
    const other = await session(destination.app,'new-owner');
    await request(destination.app,'POST','/v1/workspace/import',other,exported,201);
    assert.deepEqual(await snapshot(destination.app,other),exported);
    assert.deepEqual((await request(destination.app,'GET',root+'/grants',other)).grants,[]);
  });
