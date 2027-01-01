import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runFunction} from '../host/actions/runtime.js';
import {canAutoApprove} from '../host/types/fields.js';

const original=JSON.parse(readFileSync(new URL('../host/actions/log-time.json',import.meta.url),'utf8'));
const inputs={minutes:25};
const registration=(approval,source='fixed',name='Pomodoro')=>({
  name,approval,bindings:{minutes:{source,value:25,fieldId:'private',path:['private']}},
  workspace:'private',rowId:'private'
});
const sample={...original,source:`export default function run(inputs, ctx) {
  return {kind:'adjust',milliseconds:inputs.minutes*60000,observed:ctx}
}`};

test('ACTION-02, ACTION-05: the same action sees each registration without private binding details',async()=>{
  for(const [source,name] of [['fixed','Pomodoro'],['caller','Timesheet'],['record','Timer']]) {
    const {observed}=await runFunction(sample,inputs,registration('automatic',source,name));
    assert.deepEqual(observed,{name,inputSources:{minutes:source},
      approval:{source:'field',automatic:['Apply']}});
  }
});

test('REVIEW-09, REVIEW-11: automatic kinds follow the field, a missing selection still needs review',async()=>{
  const kinds=['Apply','Partial','Return'];
  const choices=Array.from({length:8},(_,mask)=>({automatic:kinds.filter((_,i)=>mask&(1<<i))}));
  for(const policy of ['manual','automatic','allowPartial',...choices]) {
    const {observed}=await runFunction(sample,inputs,registration(policy));
    const resolutions=kinds.map(kind=>({kind,id:kind.toLowerCase()}));
    for(const {kind,id} of resolutions) {
      assert.equal(observed.approval.automatic.includes(kind),
        canAutoApprove(policy,{resolutions,selectedId:id}));
    }
    assert.equal(canAutoApprove(policy,{resolutions,selectedId:null}),false);
  }
});

test('ACTION-02: guest cannot change the registration snapshot or inject it through inputs',async()=>{
  const cfg=registration({automatic:['Apply']});
  const before=structuredClone(cfg);
  const editing={...original,source:`export default function run(_,ctx) {
    for (const part of [ctx,ctx.inputSources,ctx.approval,ctx.approval.automatic]) {
      if (!Object.isFrozen(part)) throw Error();
    }
    let blocked=false;
    try {ctx.approval.automatic.push('Return')} catch {blocked=true}
    return {kind:'adjust',milliseconds:blocked ? 1 : 0}
  }`};
  assert.equal((await runFunction(editing,inputs,cfg)).milliseconds,1);
  await assert.rejects(runFunction(original,{...inputs,approval:'automatic'},cfg));
  assert.deepEqual(cfg,before);
});

test('ACTION-01: installation and the original LogTime action still work',async()=>{
  await runFunction(original);
  assert.deepEqual(await runFunction(original,inputs,registration('manual')),
    {kind:'adjust',milliseconds:1500000});
});

test('ACTION-08/09 preview requires explicit declaration and a synchronous decision function',async()=>{
  for(const capabilities of [['preview:cell'],['preview:cell','propose:cell'],
    ['propose:cell','propose:cell'],['propose:cell','preview:cell']]){
    await assert.rejects(runFunction({...original,capabilities}),e=>e.status===400);
  }
  const legacy={...original,source:original.source+';export function decide(){throw Error()}'};
  assert.deepEqual(await runFunction(legacy,inputs,registration('manual')),
    {kind:'adjust',milliseconds:1500000});
});
