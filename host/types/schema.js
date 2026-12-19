import { readFileSync } from 'node:fs';
import { DefaultIntrinsics, Scope, newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import wasm from '@jitl/quickjs-wasmfile-release-sync';

const dialect = 'https://json-schema.org/draft/2020-12/schema';
const engine = await newQuickJSWASMModuleFromVariant(wasm);
const bundle = readFileSync(new URL(import.meta.resolve('ajv-dist/dist/ajv2020.min.js')), 'utf8');

// Only this trusted checker runs in the validator VM. Never generate host code
// from a package's schemas or give a package access to the checker.
function checker() {
  const ajv = new globalThis.ajv2020({
    strict: true, allowUnionTypes: true, ownProperties: true, addUsedSchema: false, logger: false
  });
  // Ajv resolves anchor references but strict mode needs the keyword declared.
  ajv.addKeyword({keyword: '$anchor', schemaType: 'string'});
  // Initialize the built-in metaschemas before timing any untrusted input.
  ajv.compile({$schema: 'https://json-schema.org/draft/2020-12/schema', type: 'null'});
  const cache = new Map();

  // Inspect schema positions, including unused definitions. A property named
  // "$ref" or a literal object in an enum is ordinary data.
  function localReferences(root) {
    const refs = [], anchors = new Set(), queue = [root];
    for (const part of queue) {
      if (!part || typeof part !== 'object') continue;
      if (part.$schema !== undefined && part.$schema !== root.$schema) return false;
      for (const [key, value] of Object.entries(part)) {
        switch (key) {
          case '$async': return false;
          case '$ref': case '$dynamicRef': refs.push(value); break;
          case '$anchor': case '$dynamicAnchor': anchors.add(value); break;
          case '$defs': case 'definitions': case 'properties': case 'patternProperties':
          case 'dependentSchemas': case 'dependencies':
            queue.push(...Object.values(value)); break;
          case 'allOf': case 'anyOf': case 'oneOf': case 'prefixItems':
            queue.push(...value); break;
          case 'if': case 'then': case 'else': case 'not': case 'contains': case 'items':
          case 'propertyNames': case 'additionalProperties': case 'unevaluatedProperties':
          case 'unevaluatedItems': case 'contentSchema': queue.push(value); break;
        }
      }
    }
    return refs.every(ref => {
      if (typeof ref !== 'string' || !ref.startsWith('#')) return false;
      const target = decodeURIComponent(ref.slice(1));
      if (!target) return true;
      if (!target.startsWith('/')) return anchors.has(target);
      let node = root;
      for (const part of target.slice(1).split('/')) {
        const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
        if (!node || typeof node !== 'object' || !Object.hasOwn(node, key)) return false;
        node = node[key];
      }
      return typeof node === 'boolean' || (node !== null && typeof node === 'object' && !Array.isArray(node));
    });
  }

  return (source, sample) => {
    let test = cache.get(source);
    if (!test) {
      const schema = JSON.parse(source);
      if (!localReferences(schema)) return false;
      test = ajv.compile(schema);
      ajv.removeSchema(schema);
      if (test.$async) return false;
      if (cache.size >= 16) cache.delete(cache.keys().next().value);
      cache.set(source, test);
    }
    return sample === undefined || test(JSON.parse(sample)) === true;
  };
}

let validator;
function createValidator() {
  // Give the trusted bundle time to initialize. Each untrusted request gets
  // the same interrupt budget as a type operation.
  let deadline = performance.now() + 2000;
  const runtime = engine.newRuntime({
    memoryLimitBytes: 16 * 1024 * 1024, maxStackSizeBytes: 512 * 1024,
    interruptHandler: () => performance.now() > deadline
  });
  const context = runtime.newContext({intrinsics:{...DefaultIntrinsics, Date:false, TypedArrays:false}});
  let fn;
  function dispose() {
    fn?.dispose();
    context.dispose();
    runtime.dispose();
  }
  try {
    fn = context.unwrapResult(context.evalCode(bundle + '\n;(' + checker.toString() + ')()'));
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    dispose,
    check(args) {
      deadline = performance.now() + 250;
      return Scope.withScope(scope => {
        const inputs = args.map(arg => scope.manage(context.newString(JSON.stringify(arg))));
        const result = scope.manage(context.unwrapResult(context.callFunction(fn, context.undefined, ...inputs)));
        return context.dump(result) === true;
      });
    }
  };
}

// With no sample, check just the schema. An explicit JSON null is a sample.
export function matchesSchema(schema, ...sample) {
  if (schema?.$schema !== dialect || Array.isArray(schema)) return false;
  validator ??= createValidator();
  try {
    return validator.check([schema, ...sample]);
  } catch {
    // Never reuse a validator after a compilation failure or interrupt.
    validator.dispose();
    validator = undefined;
    return false;
  }
}
