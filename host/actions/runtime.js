import { createHash } from 'node:crypto';
import { DefaultIntrinsics, Scope, newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import wasm from '@jitl/quickjs-wasmfile-release-sync';
import { invalid } from '../errors.js';
import { matchesSchema } from '../types/schema.js';
import { canAutoApprove } from '../types/fields.js';

export const object = x => !!x && typeof x==='object' && !Array.isArray(x);
export function requireShape(condition){
  if(!condition)throw invalid('Check the action, its inputs and the selected records.');
}
export function keys(o,names){
  return object(o) && Object.keys(o).length===names.length && names.every(k=>Object.hasOwn(o,k));
}
export const identifier = s => typeof s==='string' && /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/.test(s) &&
  !['prototype','constructor','toString','valueOf','hasOwnProperty'].includes(s);
export const text = s => typeof s==='string' && !!s.trim() && s.trim()===s && s.length<=100 &&
  !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(s);
const canonical = o => Array.isArray(o)?o.map(canonical):object(o)?
  Object.fromEntries(Object.keys(o).sort().map(k=>[k,canonical(o[k])])):o;
export const digest = o => 'sha256:'+createHash('sha256').update(JSON.stringify(canonical(o))).digest('hex');
const dialect='https://json-schema.org/draft/2020-12/schema';
export const inputSchema=properties=>({$schema:dialect,type:'object',properties,
  required:Object.keys(properties),additionalProperties:false});

// A small, closed JSON Schema subset. No external references or user regexes.
function field(schema,depth=0){
  requireShape(depth<5 && object(schema));
  if(schema.type==='object'){
    requireShape(keys(schema,['type','properties','required','additionalProperties']) &&
      schema.additionalProperties===false && Array.isArray(schema.required));
    fields(schema.properties,depth+1);
    requireShape(schema.required.length===Object.keys(schema.properties).length &&
      Object.keys(schema.properties).every(k=>schema.required.includes(k)));
    return;
  }
  const names={string:['maxLength','minLength'],integer:['minimum','maximum'],number:['minimum','maximum'],boolean:[]};
  requireShape(Object.hasOwn(names,schema.type) && Object.keys(schema).every(k=>k==='type'||
    (names[schema.type].includes(k)&&Number.isFinite(schema[k]))));
}
function fields(props,depth=0){
  requireShape(object(props) && Object.keys(props).length<=24);
  for(const [key,value] of Object.entries(props)){requireShape(identifier(key));field(value,depth);}
}
export function validatePackage(pkg){
  requireShape(keys(pkg,['name','version','capabilities','inputs','operation','source']) &&
    text(pkg.name) && typeof pkg.version==='string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(pkg.version) &&
    identifier(pkg.operation) && Array.isArray(pkg.capabilities) &&
    (pkg.capabilities.length===1 || (pkg.capabilities.length===2 && pkg.capabilities[1]==='preview:cell')) &&
    pkg.capabilities[0]==='propose:cell' && typeof pkg.source==='string' && pkg.source.length>0 &&
    Buffer.byteLength(JSON.stringify(pkg))<=32768);
  fields(pkg.inputs);
  requireShape(matchesSchema(inputSchema(pkg.inputs)));
}
export function checkInputs(properties,data){
  requireShape(keys(data,Object.keys(properties)) && Buffer.byteLength(JSON.stringify(data))<=32768 &&
    matchesSchema(inputSchema(properties),data));
}

function actionContext({name,bindings,approval,override}){
  const inputSources=Object.fromEntries(Object.entries(bindings).map(([k,b])=>[k,b.source]));
  const automatic=['Apply','Partial','Return'].filter(kind=>canAutoApprove(override??approval,{kind}));
  return {name,inputSources,approval:{source:override?'registration':'field',automatic}};
}

// Only summaries of checked offers cross the boundary. A resolution is
// never a new binding to the field's value, history or effective edits.
function outcome(preview,policy){
  const summary=({id,kind,label,reason,unresolvedIndices})=>({id,kind,label,reason,unresolvedIndices});
  const choices=preview.resolutions ?? preview.choices ?? (preview.kind==='NeedsReview'?[]:[preview]);
  const resolutions=choices.map(summary);
  const selected=preview.resolutions ? resolutions.find(x=>x.id===preview.selectedId) :
    preview.kind==='NeedsReview' ? null : resolutions[0];
  return {selected:selected??null,resolutions,reason:preview.reason??selected?.reason??null,
    canAutoApprove:canAutoApprove(policy,preview)};
}

export async function runFunction(pkg,inputs,registration){
  return (await runRegistered(pkg,inputs,registration))?.input;
}

// Each invocation runs in a fresh, bounded WASM runtime with no native callbacks,
// module loader, ambient host state, network, credentials or direct DB handles.
// Only the host can turn a returned typed input into a single proposal.
let engine;
export async function runRegistered(pkg,inputs,registration,evaluate){
  validatePackage(pkg);
  if(inputs!==undefined)checkInputs(pkg.inputs,inputs);
  const js=await (engine??=newQuickJSWASMModuleFromVariant(wasm));
  try{
    return Scope.withScope(scope=>{
      let deadline=performance.now()+250;
      const runtime=scope.manage(js.newRuntime({memoryLimitBytes:16*1024*1024,
        maxStackSizeBytes:512*1024,interruptHandler:()=>performance.now()>deadline}));
      const context=scope.manage(runtime.newContext({intrinsics:{...DefaultIntrinsics,Date:false,TypedArrays:false}}));
      function evalGuest(source,type){
        const r=context.evalCode(source,'guest',{type});
        if(r.error){r.error.dispose();throw Error();}
        return scope.manage(r.value);
      }
      evalGuest('delete Math.random','global');
      function call(fn,...args){
        const result=context.callFunction(fn,context.undefined,...args);
        if(result.error){result.error.dispose();throw Error();}
        return scope.manage(result.value);
      }
      // Capture these before evaluating package code. No in-process host
      // objects or callbacks are ever installed in the guest.
      const snapshot=evalGuest(`(() => {
        const freeze=Object.freeze,values=Object.values,parse=JSON.parse;
        function immutable(v) {
          if (v && typeof v==='object') {
            const parts=values(v);
            for(let i=0;i<parts.length;i++)immutable(parts[i]);
            freeze(v);
          }
          return v;
        }
        return (json,change) => {
          const v=parse(json);
          if(change)return immutable({...v,submit:()=>'submit',submitForReview:()=>'review',cancel:()=>'cancel'});
          return immutable(v);
        };
      })()`,'global');
      function copy(value,change=false){
        const json=JSON.stringify(value);
        if(Buffer.byteLength(json)>32768)throw Error();
        return call(snapshot,scope.manage(context.newString(json)),change?context.true:context.false);
      }
      const stringify=evalGuest('((encode)=>(v)=>{if(v?.then)throw Error();return encode(v)})(JSON.stringify)','global');
      function read(handle){
        const output=call(stringify,handle);
        if(context.typeof(output)!=='string')throw Error();
        const bytes=context.getString(output);
        if(Buffer.byteLength(bytes)>32768)throw Error();
        return JSON.parse(bytes);
      }
      const extras=registration ? [copy(actionContext(registration))] : [];
      const arg=inputs===undefined ? undefined :
        evalGuest('JSON.parse('+JSON.stringify(JSON.stringify(inputs))+')','global');
      const module=evalGuest(pkg.source,'module');
      const fn=scope.manage(context.getProp(module,'default'));
      if(context.typeof(fn)!=='function')throw Error();
      const decide=pkg.capabilities.includes('preview:cell') && scope.manage(context.getProp(module,'decide'));
      if(decide && context.typeof(decide)!=='function')throw Error();
      if(inputs===undefined)return;
      let input=read(call(fn,arg,...extras));
      for(let i=0;i<4;i++){
        if(!object(input)||input.kind!==pkg.operation||Object.hasOwn(input,'__proto__'))throw Error();
        if(!decide)return {input};
        // The type runs under its own separate limits. Only guest time
        // counts against the one shared action budget across alternatives.
        const start=performance.now();
        const expected=evaluate(input);
        deadline+=performance.now()-start;
        const change=outcome(expected.preview,registration.override??registration.approval);
        const next=read(call(decide,copy(change,true),copy(inputs),...extras));
        if(next==='submit'||next==='review')return {input,reviewOnly:next==='review',expected};
        if(next==='cancel')throw Error();
        input=next;
      }
      throw Error('Too many alternatives');
    });
  }catch{throw invalid('The action could not produce its declared operation.');}
}
