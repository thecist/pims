import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import {
  cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';
import { pack } from 'tar-stream';
import { snapshot, verifyCandidate } from '../host/types/tooling.js';
import { bundlePath, loadTypes } from '../host/types/registry.js';
import { describeType, interpret, present, reconcile, validate } from '../host/types/fields.js';
import { encode, sha256 } from '../host/types/trust.js';

const dialect = 'https://json-schema.org/draft/2020-12/schema';
const emptySettings = {$schema:dialect,type:'object',properties:{},additionalProperties:false};

test('HISTORY-01 REVIEW-11 a presence change cannot authorize an archived custom target on a list type',async()=>{
  const {importHistory}=await import('../host/portable.js');
  const pin={id:'fixture'},binding={pin,settings:{},approval:'automatic'};
  const pkg={...pin,apiVersion:'2.0.0',settingsSchema:emptySettings};
  const types={receipt:{packages:[pkg]},run(_pin,op,a,b){
    if(op==='describe')return {$schema:dialect,type:'integer'};
    if(op==='validate')return Number.isInteger(a);
    if(op==='interpret'||op==='apply')return b;
    throw Error(op);
  }};
  const author={issuer:'fixture',subject:'author'};
  const fieldId=crypto.randomUUID(),rowId=crypto.randomUUID();
  const proposals=[],changes=[],entries=[{version:1,transition:{
    kind:'initialize',state:present(30),effectiveEdits:[],author}}];
  function commit(kind,state,request,edits,effectiveEdits=[]) {
    const proposalId=crypto.randomUUID(),revision=1,headVersion=entries.length,version=headVersion+1;
    const ref={proposalId,revision};
    const choice=kind==='edit'?{...ref,headVersion,action:'replace',target:99}:{action:'automatic'};
    proposals.push({...ref,author,submission:{kind,edits,request:{...ref,...request}},
      decision:{actor:author,headVersion,version,request:choice,outcome:'applied'}});
    entries.push({version,transition:{kind,state,effectiveEdits,author,...ref}});
    changes.push({event:{kind:'submitted',rowId,fieldId,...ref},author},
      {event:{kind:'cell',rowId,fieldId,version},author:null},
      {event:{kind:'applied',rowId,fieldId,...ref},author});
  }
  commit('clear',{present:false},{baseVersion:1,clear:true},[]);
  commit('initialize',present(45),{baseVersion:2,initialize:45},[]);
  commit('edit',present(99),{baseVersion:1,inputs:[40]},[40],[99]);
  const table={fields:[{id:fieldId,typeRef:binding}],changes,changeCount:changes.length,
    rows:[{id:rowId,values:{[fieldId]:99},histories:[{fieldId,entries,proposals,version:4}]}]};
  const writes=[];
  const restore=()=>importHistory({query(...args){writes.push(args);}},types,structuredClone(table));
  await restore(); // This action did exist before packages could offer resolution lists.
  assert.ok(writes.length);
  writes.length=0;
  for(const format of ['pims.resolutions.v1','pims.resolutions.v2']){
    pkg.mergeFormat=format;
    await assert.rejects(restore,/inconsistent cell history/);
    assert.deepEqual(writes,[]);
  }
});

test('TYPE-07 an explicit merge marker opts into base freshness',async t=>{
  const dir=workingDirectory(t);
  const pimsMerge='pims.resolutions.v2';
  const installed=await mount(dir,[await release(dir,{metadata:{pimsMerge}})]);
  assert.equal(installed.packages[0].mergeFormat,pimsMerge);
  const bad=workingDirectory(t);
  await assert.rejects(mount(bad,[await release(bad,{metadata:{pimsMerge:'pims.resolutions.v3'}})]),/merge format/);
});

test('TYPE-03/07 DURATION-03 a zero-edit commit still advances the base, without exposing author or policy',()=>{
  const pin={id:'fixture'},binding={pin,settings:{},approval:'manual'};
  const pkg={...pin,apiVersion:'2.0.0',settingsSchema:emptySettings,mergeFormat:'pims.resolutions.v2'};
  const seen=[];
  const types={receipt:{packages:[pkg]},run(_pin,op,...args){
    if(op==='describe')return {$schema:dialect,type:'integer'};
    if(op==='apply')return args[0]+args[1];
    if(op==='validate')return true;
    if(op==='merge'){
      seen.push(args);
      return {selectedId:'ok',resolutions:[{kind:'Apply',id:'ok',label:'OK',effectiveEdits:[1]}]};
    }
    throw Error(op);
  }};
  const history=[{kind:'initialize',state:present(10)}];
  const run=baseVersion=>reconcile(types,binding,{request:{baseVersion},kind:'edit',edits:[1],
    base:present(10),proposed:present(11)},history);
  run(1);
  history.push({kind:'edit',state:present(10),effectiveEdits:[],author:'private'});
  run(1);run(2);
  pkg.mergeFormat='pims.resolutions.v1';
  run(1);
  const prior=[10,[],[1],{}];
  assert.deepEqual(seen,[[...prior,{baseIsCurrent:true}],[...prior,{baseIsCurrent:false}],
    [...prior,{baseIsCurrent:true}],prior]);
});

test('TYPE-06 only a marked archive expands inputs, with exact order and no empty or open batches', async t => {
  const pimsMerge = 'pims.resolutions.v1', pimsInterpret = 'pims.operations.v1';
  for (const metadata of [{pimsInterpret},{pimsMerge,pimsInterpret:'other'}]) {
    const dir = workingDirectory(t);
    await assert.rejects(mount(dir,[await release(dir,{metadata})]),/interpret format/);
  }
  const dir = workingDirectory(t);
  const installed = await mount(dir,[await release(dir,{metadata:{pimsMerge,pimsInterpret}})]);
  assert.equal(installed.packages[0].interpretFormat,pimsInterpret);
});

test('TYPE-06 HISTORY-02 replay each input before interpreting the next, retaining its origin',()=>{
  const binding={pin:{id:'fixture'},settings:{}};
  const pkg={id:'fixture',apiVersion:'2.0.0',settingsSchema:emptySettings,interpretFormat:'pims.operations.v1'};
  const seen=[];
  const types={receipt:{packages:[pkg]},run(_pin,op,a,b) {
    if(op==='interpret') { seen.push(a); return b; }
    if(op==='apply') return a+(typeof b==='number'?b:1);
    if(op==='describe') return {$schema:dialect,type:'integer',maximum:10};
    if(op==='validate') return Number.isInteger(a);
    throw Error(op);
  }};
  const execute=(...inputs)=>interpret(types,binding,present(0),{inputs});
  const batch={operations:[4,2]};
  assert.deepEqual(execute(batch,{operations:[1]}),
    {kind:'edit',proposed:present(7),edits:[4,2,1],inputIndices:[0,0,1]});
  assert.deepEqual(seen,[0,6]);
  for (const bad of [null,[],[1],{},1,{operations:[]},{operations:1},{...batch,extra:true},{operations:[11]}]) {
    assert.throws(()=>execute(bad));
  }
  delete pkg.interpretFormat;
  assert.deepEqual(execute(batch,[1,2]),{kind:'edit',proposed:present(2),edits:[batch,[1,2]]});
});

test('TYPE-06 a retry hint cannot replace the receipt or block a full return',async()=>{
  const {returnedSubmission}=await import('../host/types/fields.js');
  const binding={pin:{id:'fixture'},settings:{}};
  const submission={kind:'edit',base:present(2),proposed:present(4),inputIndices:[0,0],edits:[0,2]};
  const candidate=(edits)=>({selectedId:'yes',resolutions:[{kind:'Apply',id:'yes',label:'Apply',effectiveEdits:edits}]});
  const project=plan=>returnedSubmission({
    receipt:{packages:[{id:'fixture',apiVersion:'2.0.0',settingsSchema:emptySettings}]},
    run(_pin,op,a,b) {
      if(op==='merge') { if(plan===null) throw Error('No hint'); return plan; }
      if(op==='apply') return a+b;
      if(op==='describe') return {$schema:dialect,type:'integer'};
      if(op==='validate') return Number.isInteger(a);
      throw Error(op);
    }
  },binding,submission);
  assert.deepEqual(project(candidate([2])),{...submission,returnDraft:[2]});
  for(const plan of [null,{},candidate([5]),{...candidate([2]),selectedId:null,reason:'Choose'}]){
    assert.deepEqual(project(plan),submission);
  }
});

test('REVIEW-08/09 TYPE-04 only the explicit offer is eligible and all alternatives must replay', async () => {
  const binding = {pin:{id:'fixture'},settings:{},approval:{automatic:['Return','Apply']}};
  const submission = {kind:'edit',request:{baseVersion:1},base:present(1),edits:[1,2],proposed:present(4)};
  const history = [{kind:'initialize',state:present(1)}];
  const evaluate = (plan, mergeFormat = 'pims.resolutions.v1') => reconcile({
    receipt:{packages:[{id:'fixture',apiVersion:'2.0.0',mergeFormat,settingsSchema:emptySettings}]},
    run(_pin,op,a,b) {
      if (op === 'apply') return a+b;
      if (op === 'describe') return {$schema:dialect,type:'integer',maximum:4};
      if (op === 'validate') return Number.isInteger(a);
      if (op === 'merge') return plan;
      throw Error(op);
    }
  },binding,submission,history);
  const back = {kind:'Return',id:'back',label:'Revise',reason:'Return both'};
  const apply = {kind:'Apply',id:'both',label:'Use both',effectiveEdits:[1,2]};
  const partial = {kind:'Partial',id:'some',label:'Use one',reason:'Collision',effectiveEdits:[1],unresolvedIndices:[1]};
  const options = [back,apply,partial];
  const plan = {selectedId:'some',resolutions:options};
  const result = evaluate(plan);
  assert.equal(result.kind,'Partial');
  assert.equal(result.resolutions[2].candidate.value,2);
  const { canAutoApprove, resolution } = await import('../host/types/fields.js');
  for (const resolutions of [options,[...options].reverse()]) {
    for (const selectedId of ['some','both','back',null]) {
      const preview = evaluate({selectedId,resolutions,reason:'Choose'});
      assert.equal(canAutoApprove(binding.approval,preview),['both','back'].includes(selectedId));
      assert.equal(canAutoApprove('allowPartial',preview),['some','both'].includes(selectedId));
      assert.equal(canAutoApprove('automatic',preview),selectedId==='both');
      assert.equal(canAutoApprove('manual',preview),false);
      for (const option of options) assert.equal(resolution(null,binding,null,submission,preview,
        {action:'choose',choiceId:option.id}).kind,option.kind);
      const automatic = () => resolution(null,binding,null,submission,preview,{action:'automatic'});
      if (['both','back'].includes(selectedId)) assert.equal(automatic().id,selectedId);
      else assert.throws(automatic);
    }
  }
  const lone = evaluate({selectedId:null,resolutions:[apply],reason:'Choose'});
  assert.equal(lone.kind,'NeedsReview');
  assert.equal(canAutoApprove('automatic',lone),false);
  // REVIEW-12. Both draft markers retain a true remainder even if no value changes.
  const before = structuredClone({submission,history});
  for (const format of ['pims.resolutions.v1','pims.resolutions.v2']) {
    const held={...partial,effectiveEdits:[]};
    const preview=evaluate({...plan,resolutions:[back,held]},format);
    assert.equal(preview.kind,'Partial');
    assert.deepEqual(preview.resolutions[1].candidate,history[0].state);
    assert.equal(canAutoApprove('automatic',preview),false);
    assert.equal(canAutoApprove('allowPartial',preview),true);
    assert.throws(()=>resolution(null,binding,null,submission,preview,{action:'automatic'}));
    for(const bad of [{reason:' '},{effectiveEdits:undefined},{effectiveEdits:false},
       ...[[],[0,1],[1,0],[1,1],[2],[-1]].map(unresolvedIndices=>({unresolvedIndices}))]){
      assert.throws(()=>evaluate({...plan,selectedId:back.id,resolutions:[back,{...held,...bad}]},format));
    }
  }
  assert.deepEqual({submission,history},before);
  // REVIEW-11. A null selection does not unlock any other decision paths.
  for (const format of ['pims.resolutions.v1','pims.resolutions.v2']) {
    for (const selectedId of [null,'back']) {
      const single=evaluate({selectedId,resolutions:[back],reason:'Refresh'},format);
      const decide=request=>resolution(null,binding,history[0].state,submission,single,request);
      for (const action of ['keep','acceptProposed','return']) {
        assert.throws(()=>decide({action}),err=>err.status===400 && /offered/.test(err.message));
      }
      assert.throws(()=>decide({action:'choose',choiceId:'apply'}));
      assert.equal(decide({action:'choose',choiceId:'back'}).id,'back');
      if (selectedId===null) assert.throws(()=>decide({action:'approve'}),/offered resolution explicitly/);
      else assert.equal(decide({action:'approve'}).id,'back');
    }
  }
  for (const bad of [null,{kind:'Apply',effectiveEdits:[]},{resolutions:options},
    {...plan,selectedId:null},{...plan,selectedId:'other'},{...plan,resolutions:[]},
    {...plan,resolutions:[...options,back]}, {...plan,resolutions:Array(33).fill(back)},
    ...[{...apply,effectiveEdits:[9]}, {...apply,choices:[back]}, {...back,effectiveEdits:[]},
      {...back,actor:'user'}, {...back,reason:''}, {...apply,kind:'NeedsReview'},
      ...[[1,1],[0,1],[2],[],[-1]].map(unresolvedIndices=>({...partial,id:'bad',unresolvedIndices}))
    ].map(x=>({...plan,resolutions:[partial,x]}))
  ]) assert.throws(()=>evaluate(bad));
  assert.throws(()=>evaluate(plan,null));
});

test('REVIEW-11 TYPE-08 a third-party setting cannot imply a selection or force an Apply',async()=>{
  const {canAutoApprove,resolution}=await import('../host/types/fields.js');
  const pin={id:'independent'};
  const binding={pin,approval:{automatic:['Apply','Partial','Return']},settings:{autoResolveConflicts:true}};
  const submission={kind:'edit',request:{baseVersion:1},base:present(1),edits:[1],proposed:present(2)};
  const settingsSchema={...emptySettings,properties:{autoResolveConflicts:{type:'boolean'}}};
  const offers=[{id:'all',kind:'Apply',label:'Use it',effectiveEdits:[1]},
    {id:'revise',kind:'Return',label:'Revise',reason:'Ask the author'}];
  for (const selectedId of [null,'revise']) {
    const types={
      receipt:{packages:[{...pin,apiVersion:'2.0.0',mergeFormat:'pims.resolutions.v1',settingsSchema}]},
      run(_pin,op,a,b) {
        if(op==='describe')return {$schema:dialect,type:'integer'};
        if(op==='validate')return Number.isInteger(a);
        if(op==='apply')return a+b;
        if(op==='merge')return {selectedId,resolutions:offers,reason:'Independent policy'};
        throw Error(op);
      }
    };
    const preview=reconcile(types,binding,submission,[{kind:'initialize',state:submission.base}]);
    assert.equal(preview.selectedId,selectedId);
    assert.equal(canAutoApprove(binding.approval,preview),selectedId!==null);
    const decide=action=>resolution(types,binding,submission.base,submission,preview,{action});
    if(selectedId===null)assert.throws(()=>decide('automatic'));
    else assert.equal(decide('automatic').id,'revise');
  }
});

function workingDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'pims-type-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function publicKey(pair) {
  return pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}

function signed(record, pair) {
  return { record, signature: sign(null, encode(record), pair.privateKey).toString('base64') };
}

function publisher() {
  const initial = generateKeyPairSync('ed25519');
  const recovery = generateKeyPairSync('ed25519');
  const genesis = signed({
    kind: 'datatype', nonce: randomBytes(32).toString('hex'),
    initialPublicKey: publicKey(initial), recoveryPublicKey: publicKey(recovery)
  }, initial);
  return { initial, recovery, genesis, id: sha256(encode(genesis)) };
}

const source = [
  "import { calls } from './shared.js';",
  'export default {',
  '  settingsSchema: { $schema: "' + dialect + '", type: "object", properties: { limit: { type: "integer" } }, additionalProperties: false },',
  '  describe(s) { return { $schema: "' + dialect + '", type: "integer", maximum: s.limit }; },',
  '  validate(value, settings) { return value <= settings.limit; },',
  '  interpret(current, input, settings) { return { input, calls: calls() }; },',
  '  apply(current, edit) { return current + edit.input; },',
  '  diff(previous, next) { return { input: next - previous }; },',
  '  merge(base, committed, proposed, settings) { return { kind: "Apply", effectiveEdits: proposed }; }',
  '};'
].join('\n');

async function release(directory, options = {}) {
  const {
    author = publisher(), rotations = [], signer = author.initial, version = '2.0.0',
    code = source, metadata, extra = []
  } = options;
  const dir = mkdtempSync(join(directory, 'release-'));
  const name = 'example';
  const pkg = { name, version, type: 'module', exports: './index.js', ...metadata };
  const tar = pack();
  const output = buffer(tar);
  tar.entry({ name: 'package/package.json' }, encode(pkg));
  tar.entry({ name: 'package/index.js' }, code);
  tar.entry({ name: 'package/shared.js' }, 'let n = 0; export function calls() { return ++n; }');
  for (const header of extra) tar.entry(header, '');
  tar.finalize();
  const archive = gzipSync(await output);
  const digest = sha256(archive);
  const { id, genesis } = author;
  const manifest = encode({
    format: 'pims.datatype.v1', apiVersion: options.apiVersion ?? '2.0.0', version, name, id, digest,
    identity: { genesis, rotations }
  });
  const pin = { id, version, digest, manifestDigest: sha256(manifest) };
  writeFileSync(join(dir, 'manifest.json'), manifest);
  writeFileSync(join(dir, 'manifest.sig'), sign(null, manifest, signer.privateKey));
  writeFileSync(join(dir, 'package.tgz'), archive);
  return { dir, pin };
}

// A fixture represents the read-only layout the host receives from any installer.
async function mount(directory, releases, filename = 'types.lock.json') {
  mkdirSync(join(directory, 'packages'), { recursive: true });
  for (const { dir, pin } of releases) cpSync(dir, bundlePath(directory, pin), { recursive: true });
  const packages = releases.map(r => r.pin);
  writeFileSync(join(directory, filename), encode({ format: 'pims.types.v1', packages }));
  if (filename === 'types.lock.json.pending') return verifyCandidate(directory);
  return (await loadTypes(directory)).receipt;
}

function inputBundle(options = {}) {
  const key = generateKeyPairSync('ed25519');
  const id = 'example.counter.add@1';
  const before = 2;
  const op = signed({
    format: 'pims.operation.v1', id, publicKey: publicKey(key), behavior: 'Add amount.',
    inputSchema: { $schema: dialect, type: 'object', additionalProperties: false,
      properties: { kind: { const: 'add' }, amount: { type: 'integer' } }, required: ['kind','amount'] },
    cases: [
      { before, input: { amount: 3, kind: 'add' }, after: 5 },
      { before, input: { kind: 'add', amount: '3' }, reject: true }
    ], ...options
  }, key);
  const group = signed({
    format: 'pims.group.v1', id: 'example.counter.edit@1', publicKey: publicKey(key),
    behavior: 'All counter edits.', members: [{ id, digest: sha256(encode(op)) }]
  }, key);
  return { format: 'pims.inputs.v1', standards: [group.record.id], definitions: [op, group] };
}
const counter = source.replace('return { input, calls: calls() };',
  'if (!Number.isInteger(input.amount)) throw Error(); return { input: input.amount };');

test('INPUT-05 download the exact signed group using read access alone, even without a registry', async t => {
  const dir = workingDirectory(t);
  const bundle = inputBundle();
  const r = await release(dir, { code: counter, metadata: { pimsStandards: bundle, pimsStandardSettings:{limit:12} } });
  const old = await release(dir);
  const receipt = await mount(dir, [r, old]);
  const types = await loadTypes(dir, receipt.fingerprint);
  const item = receipt.packages.find(p => p.id === r.pin.id);
  const {inspectStandards} = await import('../host/types/standards.js');
  const examples = bundle.definitions[0].record.cases;
  assert.equal(inspectStandards(inputBundle({cases:examples})).operations.length,1);
  assert.throws(()=>inspectStandards(inputBundle({cases:examples.map(c=>({...c,settings:null}))})),/example/);
  assert.deepEqual(item.standards, bundle.standards);
  assert.deepEqual(item.operations, [{ id:'example.counter.add@1', kind:'add',
    digest:sha256(encode(bundle.definitions[0])) }]);
  assert.equal(item.standardsDigest, sha256(encode(bundle)));
  const binding = {pin:r.pin, settings:{limit:12}};
  const input = {amount:3, kind:'add'};
  assert.equal(interpret(types,binding,present(2),{inputs:[input]}).proposed.value, 5);
  assert.throws(() => interpret(types,binding,present(2),{inputs:[{...input, extra:true}]}), /schema/);
  assert.equal(interpret(types,binding,present(2),{inputs:[{amount:2}]}).proposed.value, 4);
  const { buildApp } = await import('../host/app.js');
  const scopes = [];
  const app = await buildApp({identity:{jwksUrl:'https://issuer.example/keys'}},
    {session: async () => ({scopes})}, types);
  t.after(() => app.close());
  const headers = {authorization:'Bearer ' + 'a'.repeat(43)};
  const get = (pin, auth = headers) => app.inject({method:'POST',url:'/v1/types/standards',
    headers:auth, payload:{pin}});
  assert.equal((await get(r.pin, {})).statusCode, 401);
  assert.equal((await get(r.pin)).statusCode, 403);
  scopes.push('read:view');
  assert.deepEqual((await app.inject({url:'/v1/types', headers})).json().packages, receipt.packages);
  assert.deepEqual((await get(r.pin)).json(), {bundle});
  assert.deepEqual((await get(old.pin)).json(), {bundle:null});
  assert.equal((await get({...r.pin, digest:old.pin.digest})).statusCode, 400);
  assert.deepEqual((await get(r.pin)).json(), {bundle});
});

test('INPUT-07 reject altered definitions, missing members and incorrect behavior before activation', async t => {
  const broken = [
    b => { b.definitions[0].record.behavior += '!'; },
    b => { b.definitions.shift(); },
    b => { b.definitions[0] = inputBundle().definitions[0]; },
    b => { b.definitions.push(b.definitions[0]); },
    b => { b.standards = ['example.counter.add@1']; },
    b => { b.standards.push('example.counter.add@2'); }
  ];
  async function fails(bundle, code = counter) {
    const dir = workingDirectory(t);
    const r = await release(dir, {metadata:{pimsStandards:bundle,pimsStandardSettings:{limit:12}}, code});
    await assert.rejects(mount(dir,[r],'types.lock.json.pending'), /standard/i);
  }
  for (const change of broken) {
    const b = inputBundle();
    change(b);
    await fails(b);
  }
  await fails(inputBundle({inputSchema:{$schema:dialect, $ref:'https://example.com/shape'}}));
  await fails(inputBundle({id:'example.counter.add'}));
  await fails(inputBundle({cases:[]}));
  const wrongIntent = inputBundle().definitions[0].record.cases;
  wrongIntent[0].edits = [{input:4}];
  await fails(inputBundle({cases:wrongIntent}));
  const ambiguous = inputBundle();
  const other = inputBundle({id:'example.counter.plus@1'}).definitions[0];
  ambiguous.definitions.push(other);
  ambiguous.standards.push(other.record.id);
  await fails(ambiguous);
  await fails(inputBundle(), counter.replace('current + edit.input','current - edit.input'));
  await fails(inputBundle(), counter.replace('!Number.isInteger(input.amount)','false'));
  await fails(inputBundle(), counter.replace('!Number.isInteger(input.amount)','true'));
});

test('INPUT-11 one settings object applies to the full group, including negative cases',async t=>{
  const dir=workingDirectory(t);
  const bundle=inputBundle();
  const settings={limit:12};
  const {inspectStandards,checkStandards}=await import('../host/types/standards.js');
  for (const index of [0,1]) {
    const cases=structuredClone(bundle.definitions[0].record.cases);
    cases[index].settings=settings;
    assert.throws(()=>inspectStandards(inputBundle({cases})),/example/);
  }
  const candidate=await release(dir,{code:counter,metadata:{pimsStandards:bundle,pimsStandardSettings:settings}});
  await mount(dir,[candidate]);
  const types=await loadTypes(dir);
  assert.deepEqual(checkStandards(types,candidate.pin,bundle).settings,settings);
  assert.deepEqual(checkStandards(types,candidate.pin,bundle,undefined,{limit:5}).settings,{limit:5});
  assert.throws(()=>checkStandards(types,candidate.pin,bundle,undefined,{limit:4}),/example 1/);
  for(const config of [{},null,[],{limit:'bad'},{limit:12,extra:1}]) {
    const invalid=await release(dir,{code:counter,metadata:{pimsStandards:bundle,pimsStandardSettings:config}});
    await assert.rejects(mount(dir,[invalid],'types.lock.json.pending'),/settings|standard/i);
  }
  assert.deepEqual((await loadTypes(dir)).receipt,types.receipt);
});

test('INPUT-12 only intentional type rejections convey text, faults cannot pass a rejection example',async t=>{
  const dir=workingDirectory(t);
  const marker={pimsRejections:'pims.rejection.v1'};
  const reason='Choose a whole number.';
  const make=stmt=>counter.replace('throw Error();',stmt);
  const expected=make('throw {kind:"pims.rejection.v1",message:"'+reason+'"};');
  const r=await release(dir,{code:expected,metadata:marker});
  const broken=await Promise.all(['throw Error("private");','throw {kind:"other",message:"private"};',
    'throw {kind:"pims.rejection.v1",message:"private\\nstack"};',
    'throw {kind:"pims.rejection.v1",message:"private",stack:true};',
    'throw {kind:"pims.rejection.v1",message:"private".repeat(100)};']
    .map(stmt=>release(dir,{code:make(stmt),metadata:marker})));
  const legacy=await release(dir,{code:expected});
  await mount(dir,[r,legacy,...broken]);
  const types=await loadTypes(dir);
  const bad=pin=>interpret(types,{pin,settings:{limit:12}},present(2),{inputs:[{amount:'3'}]});
  assert.throws(()=>bad(r.pin),e=>e.message===reason && e.status===400 && e.code==='type_rejected');
  for(const item of [legacy,...broken])assert.throws(()=>bad(item.pin),
    e=>!e.message.includes('private') && e.message!==reason && e.code!=='type_rejected');
  const b=inputBundle();
  const metadata={...marker,pimsStandards:b,pimsStandardSettings:{limit:12}};
  const fault=await release(dir,{metadata,code:counter});
  await assert.rejects(mount(dir,[fault],'types.lock.json.pending'),/example 2/);
  const declared=await release(dir,{metadata,code:expected});
  await mount(dir,[declared],'types.lock.json.pending');
});

test('identical bytes and repeatable host loading in either lock order', async t => {
  const dir = workingDirectory(t);
  const a = await release(dir);
  const b = await release(dir);
  const first = join(dir, 'first');
  const other = join(dir, 'other');
  const alone = await mount(first, [a]);
  assert.equal(alone.packages.length, 1);
  const together = await mount(first, [a, b]);
  assert.deepEqual(together, await mount(other, [b, a]));
  const exported = await snapshot(first, together.fingerprint);
  assert.equal(exported.sources.length, 2);
  assert.equal(exported.releases.length, 2);
  assert.equal(exported.receipt.fingerprint, together.fingerprint);
  await assert.rejects(snapshot(first, alone.fingerprint), /fingerprint/);
  assert.equal(together.fileCount, 6);
  assert.equal(together.uniqueFiles, 3);
  assert.notEqual(alone.fingerprint, together.fingerprint);
  const { run } = await loadTypes(other, together.fingerprint);
  for (const pin of [a.pin, b.pin, a.pin]) {
    assert.equal(run(pin, 'validate', 4, { limit: 3 }), false);
    assert.deepEqual(run(pin, 'interpret', 1, 2, {}), { input: 2, calls: 1 });
    assert.equal(run(pin, 'apply', 1, { input: 2 }), 3);
    assert.deepEqual(run(pin, 'diff', 1, 3), { input: 2 });
    assert.deepEqual(run(pin, 'merge', 1, [], [{ input: 2 }], {}), { kind: 'Apply', effectiveEdits: [{ input: 2 }] });
  }
  assert.throws(() => run({ ...a.pin, version: '2.1.0' }, 'validate'), /not installed/);
  assert.throws(() => run({ ...a.pin, digest: sha256('other') }, 'validate'), /not installed/);
  assert.throws(() => run(a.pin, 'constructor'), /Unsupported/);
});

test('API 2 requires describe and rejects signed releases targeting other contracts', async t => {
  const dir = workingDirectory(t);
  const item = await release(dir);
  const receipt = await mount(dir, [item]);
  const { run } = await loadTypes(dir, receipt.fingerprint);
  assert.deepEqual(run(item.pin, 'describe', { limit: 0 }), { $schema: dialect, type: 'integer', maximum: 0 });
  const incomplete = await release(dir, { code: source.replace('describe(', 'other(') });
  await assert.rejects(mount(join(dir, 'incomplete'), [incomplete]), /execution/);
  for (const apiVersion of ['1.0.0', '3.0.0']) {
    const unsupported = await release(dir, { apiVersion });
    await assert.rejects(mount(join(dir, apiVersion), [unsupported]), /contract/);
  }
});

test('old and new releases coexist across signing and recovery rotations', async t => {
  const dir = workingDirectory(t);
  const author = publisher();
  const second = generateKeyPairSync('ed25519');
  const third = generateKeyPairSync('ed25519');
  const change = signed({ previous: author.id, nextPublicKey: publicKey(second), authority: 'signing' }, author.initial);
  const reset = signed({ previous: sha256(encode(change)), nextPublicKey: publicKey(third), authority: 'recovery' }, author.recovery);
  const a = await release(dir, { author });
  const b = await release(dir, {
    author, version: '2.1.0', rotations: [change, reset], signer: third,
    code: source.replace('current + edit.input', 'current * edit.input')
  });
  await mount(dir, [a, b]);
  const { run } = await loadTypes(dir);
  assert.equal(run(a.pin, 'apply', 2, { input: 3 }), 5);
  assert.equal(run(b.pin, 'apply', 2, { input: 3 }), 6);
  const broken = await release(dir, { author, version: '3.0.0', rotations: [reset], signer: third });
  await assert.rejects(mount(dir, [broken], 'types.lock.json.pending'), /Broken key history/);
  assert.equal((await loadTypes(dir)).receipt.packages.length, 2);
});

test('changed or missing release bytes and lock changes fail closed', async t => {
  const dir = workingDirectory(t);
  const a = await release(dir);
  const { fingerprint } = await mount(dir, [a]);
  await assert.rejects(loadTypes(dir, ''), /fingerprint/);
  for (const name of ['manifest.json', 'manifest.sig', 'package.tgz']) {
    const path = join(bundlePath(dir, a.pin), name);
    const bytes = readFileSync(path);
    const changed = Buffer.from(bytes);
    changed[0] ^= 1;
    writeFileSync(path, changed);
    await assert.rejects(loadTypes(dir, fingerprint), /Manifest|signature|digest/);
    unlinkSync(path);
    await assert.rejects(loadTypes(dir, fingerprint), /ENOENT/);
    writeFileSync(path, bytes);
  }
  const path = join(dir, 'types.lock.json');
  for (const packages of [[], [a.pin, a.pin], [{ ...a.pin, version: 'latest' }], [{ ...a.pin, manifestDigest: '../x' }]]) {
    writeFileSync(path, encode({ format: 'pims.types.v1', packages }));
    await assert.rejects(loadTypes(dir, fingerprint), /fingerprint|Duplicate|Expected/);
  }
  unlinkSync(path);
  await assert.rejects(loadTypes(dir, fingerprint), /ENOENT/);
  await assert.rejects(loadTypes(undefined, fingerprint), /fingerprint/);
  assert.equal((await loadTypes(undefined, '')).receipt.packages.length, 0);
});

test('candidate preflight rejects invalid packages without changing the active installation', async t => {
  const dir = workingDirectory(t);
  const a = await release(dir);
  const b = await release(dir);
  const original = await mount(dir, [a]);
  for (const options of [
    { code: source.replace('merge(', 'other(') },
    { code: source.replace('properties: { limit: { type: "integer" } }', 'properties: []') },
    { code: "import 'node:fs';\n" + source },
    { code: "import '../outside.js';\n" + source },
    { metadata: { scripts: { postinstall: 'exit 1' } } },
    { metadata: { dependencies: { other: '*' } } },
    { extra: [{ name: 'package/index.js' }] },
    { extra: [{ name: 'package/../outside.js' }] },
    { extra: [{ name: 'package/x', type: 'symlink', linkname: '../outside.js' }] }
  ]) {
    const bad = await release(dir, options);
    await assert.rejects(mount(dir, [b, bad], 'types.lock.json.pending'));
    assert.deepEqual((await loadTypes(dir)).receipt, original);
  }
  assert.equal((await mount(dir, [a, b], 'types.lock.json.pending')).packages.length, 2);
});

test('calls get JSON only, no ambient access, and bounded execution', async t => {
  const dir = workingDirectory(t);
  const code = source.replace('return current + edit.input;', [
    'if (current) while (true) {}',
    'return [typeof process, typeof require, typeof fetch, typeof Date, typeof Math.random,',
    '  typeof WebSocket, typeof performance, typeof setTimeout, typeof globalThis.crypto];'
  ].join('\n'));
  const item = await release(dir, { code });
  const { pin } = item;
  await mount(dir, [item]);
  const { run } = await loadTypes(dir);
  assert.deepEqual(run(pin, 'apply', 0, {}), Array(9).fill('undefined'));
  assert.throws(() => run(pin, 'apply', 1, {}), /exceeded/);
  assert.throws(() => run(pin, 'apply', 0, 'x'.repeat(1024 * 1024)), /too large/);
  assert.deepEqual(run(pin, 'apply', 0, {}), Array(9).fill('undefined'));
});

test('TYPE-01 each of the six API 2 operations is independently mandatory', async t => {
  const dir = workingDirectory(t);
  const original = await mount(dir, [await release(dir)]);
  for (const method of ['describe', 'validate', 'interpret', 'apply', 'diff', 'merge']) {
    const item = await release(dir, { code: source.replace(method + '(', 'other(') });
    await assert.rejects(mount(dir, [item], 'types.lock.json.pending'), /execution/, method);
  }
  assert.deepEqual((await loadTypes(dir)).receipt, original);
});

test('TYPE-04 preflight rejects invalid settings schemas without activating a candidate', async t => {
  const dir = workingDirectory(t);
  const original = await mount(dir, [await release(dir)]);
  for (const alteration of [
    s => s.replace('2020-12', '2019-09'),
    s => s.replace('type: "integer"', 'type: "not-a-type"'),
    s => s.replace('type: "integer"', '$ref: "https://example.invalid/schema"'),
    s => s.replace('type: "integer"', '$ref: "#/$defs/missing"'),
    s => s.replace('type: "integer"', '$dynamicRef: "#unknown"')
  ]) {
    const item = await release(dir, { code: alteration(source) });
    await assert.rejects(mount(dir, [item], 'types.lock.json.pending'), /settings schema/);
    assert.deepEqual((await loadTypes(dir)).receipt, original);
  }
});

test('FIELD-01 TYPE-04 require both declared settings and a valid configured description', async t => {
  const dir = workingDirectory(t);
  const item = await release(dir);
  await mount(dir, [item]);
  const types = await loadTypes(dir);
  const binding = {pin: item.pin, settings: {limit: 2}};
  const schema = describeType(types, binding);
  assert.equal(schema.maximum, 2);
  for (const settings of [{limit: 1.5}, {limit: 0, extra: true}]) {
    assert.throws(() => describeType(types, {...binding, settings}), /settings/);
  }
  // A signed type can accidentally claim a value is valid outside its own description.
  const incorrect = await release(dir, {code: source.replace('value <= settings.limit', 'true')});
  await mount(dir, [incorrect]);
  const loaded = await loadTypes(dir);
  const ref = {...binding, pin: incorrect.pin};
  validate(loaded, ref, 2);
  assert.throws(() => validate(loaded, ref, 3), /schema|description/);
  // A schema match alone can never confer domain validity.
  const stricter = {...types, run: (pin, op, ...args) =>
    op === 'validate' ? false : types.run(pin, op, ...args)};
  assert.throws(() => validate(stricter, binding, 2), /violates/);
});

test('TYPE-04 reject invalid descriptions and resolve references within one document', async t => {
  const dir = workingDirectory(t);
  const item = await release(dir);
  await mount(dir, [item]);
  const {pin} = item;
  const types = await loadTypes(dir);
  const binding = {pin, settings: {limit: 3}};
  const withSchema = schema => ({...types, run: (p, op, ...args) =>
    op === 'describe' ? { $schema: dialect, ...schema } : types.run(p, op, ...args)});
  for (const bad of [
    {type:'bogus'}, {type:'array', maxItems:-1}, {$ref:'#/$defs/missing'}, {$dynamicRef:'#missing'},
    {$ref:'https://example.invalid/type'}, {$async:true, type:'integer'},
    {$defs:{hidden:{$ref:'https://example.invalid/schema'}}}, {$schema:'wrong'},
    {$defs:{other:{$schema:'wrong'}}}, {$defs:{hidden:{$ref:'#/$defs/missing'}}}
  ]) assert.throws(() => describeType(withSchema(bad), binding), /schema/);
  const local = withSchema({$ref:'#/$defs/n', $defs:{n:{type:'integer', maximum:2}}});
  validate(local, binding, 2);
  assert.throws(() => validate(local, binding, 3), /schema|description/);
  const named = withSchema({$ref:'#count', $defs:{n:{$anchor:'count',type:'integer',maximum:2}}});
  validate(named, binding, 2);
  assert.throws(() => validate(named, binding, 3), /schema|description/);
  // A literal property called $ref does not request a schema dependency.
  describeType(withSchema({type:'object',properties:{$ref:{type:'string'}}}), binding);
  validate(withSchema({type:'integer', maximum:3}), binding, 3);
});

test('TYPE-04 REVIEW-03 merge outcomes and choices have closed shapes before replay', () => {
  const binding = {pin:{id:'fixture'},settings:{}};
  const submission = {kind:'edit', request:{baseVersion:1}, base:present(1),
    edits:[1,1], proposed:present(3)};
  const history = [{state:present(1), kind:'initialize'}];
  const original = structuredClone({submission,history});
  const choice = {id:'one',label:'One',effectiveEdits:[1]};
  const outcomes = [
    {kind:'Apply',effectiveEdits:[1,1]},
    {kind:'Partial',effectiveEdits:[1],unresolvedIndices:[1],reason:'Overlap'},
    {kind:'NeedsReview',reason:'Overlap',choices:[choice]}
  ];
  const evaluate = result => reconcile({
    receipt:{packages:[{id:'fixture',apiVersion:'2.0.0',settingsSchema:emptySettings}]},
    run(_pin,op,a,b) {
      if (op === 'apply') return a+b;
      if (op === 'describe') return {$schema:dialect,type:'integer'};
      if (op === 'validate') return Number.isInteger(a);
      if (op === 'merge') return result;
      throw Error(op);
    }
  },binding,submission,history);
  // The original unmarked format still requires an effective edit in a Partial.
  assert.throws(()=>evaluate({...outcomes[1],effectiveEdits:[]}));
  for (const result of outcomes) {
    assert.equal(evaluate(result).kind, result.kind);
    assert.throws(() => evaluate({...result,extra:1}), /reconciliation/);
  }
  assert.throws(() => evaluate({...outcomes[2],choices:[{...choice,extra:1}]}), /reconciliation/);
  assert.deepEqual({submission,history}, original);
});

test('INPUT-13 strict schemas permit one checked visible length annotation without enforcing code points',async()=>{
  const {matchesSchema}=await import('../host/types/schema.js');
  const base={$schema:'https://json-schema.org/draft/2020-12/schema',type:'string'};
  const bounds={minimum:1,maximum:1,unicode:'17.0.0'};
  const schema=overrides=>({...base,'x-pims-graphemeLength':{...bounds,...overrides}});
  assert.ok(matchesSchema(schema({}),'👩‍💻'));
  assert.ok(matchesSchema(schema({}),'ab')); // The type enforces length.
  assert.equal(matchesSchema(schema({}),1),false);
  for (const bad of [{minimum:2},{minimum:-1},{minimum:0.5},{maximum:'1'},{extra:true},{unicode:'16.0.0'}]) {
    assert.equal(matchesSchema(schema(bad)),false);
  }
  assert.equal(matchesSchema({...schema({}),type:'number'}),false);
  assert.equal(matchesSchema({...base,'x-pims-other':bounds}),false);
  assert.equal(matchesSchema({...base,$defs:{bad:schema({minimum:2})}}),false);
});

test('INPUT-13 bounds stand alone, labels and custom measurements are optional',async()=>{
  const {matchesSchema}=await import('../host/types/schema.js');
  const schema=(rule,type='string')=>({$schema:'https://json-schema.org/draft/2020-12/schema',
    type,'x-pims-length':rule});
  assert.ok(matchesSchema(schema({maximum:0}),'still type enforced'));
  assert.ok(matchesSchema(schema({minimum:2,unit:'tracks'},'array'),[]));
  assert.ok(matchesSchema(schema({maximum:8,measurement:'custom.pages@2'},'object'),{}));
  assert.ok(matchesSchema(schema({minimum:1,maximum:1,unit:'characters',measurement:'unicode-grapheme-17.0.0'}),'👩‍💻'));
  for (const bad of [null,[],{}, {unit:'tracks'},{maximum:-1},{maximum:0.5},{minimum:2,maximum:1},
    {maximum:'1'},{maximum:2**53},{minimum:0,unit:' '},{maximum:1,unit:7},
    {maximum:1,measurement:'a\nb'},{maximum:1,measurement:{}},{maximum:1,extra:true}]) {
    assert.equal(matchesSchema(schema(bad)),false,JSON.stringify(bad));
  }
  assert.equal(matchesSchema({...schema({minimum:1}),$defs:{unused:schema({maximum:-1})}}),false);
});

test('INPUT-13 optional sandboxed length uses the signed type with its settings and cannot break a read',async t=>{
  const dir=workingDirectory(t);
  const method=body=>release(dir,{code:source.replace('export default {',
    'export default {measureLength(value,settings){'+body+'},')});
  const good=await method('return value+settings.limit;');
  const bad=await Promise.all([release(dir),...['return -1;','return 0.5;','return "3";',
    'throw Error("private");','return 2**53;','return {count:3};'].map(method)]);
  await mount(dir,[good,...bad]);
  const types=await loadTypes(dir);
  assert.equal(types.measureLength(good.pin,2,{limit:4}),6);
  assert.equal(types.measureLength(good.pin,0,{limit:0}),0);
  for(const {pin} of bad) assert.equal(types.measureLength(pin,2,{limit:4}),undefined);
  assert.throws(()=>types.measureLength({...good.pin,digest:bad[0].pin.digest},2,{limit:4}),/Exact type/);
});
