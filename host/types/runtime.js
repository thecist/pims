import { posix } from 'node:path';
import { readFileSync } from 'node:fs';
import { DefaultIntrinsics, Scope, newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import wasm from '@jitl/quickjs-wasmfile-release-sync';
import { sha256 } from './trust.js';

export async function createEngine() {
  const engine = await newQuickJSWASMModuleFromVariant(wasm);
  const binary = new URL(import.meta.resolve('@jitl/quickjs-wasmfile-release-sync/wasm'));
  const digest = sha256(readFileSync(binary));
  return createDriver(engine, digest, { posix, Buffer, DefaultIntrinsics, Scope });
}

// Keep the guest rules portable. Offline tooling supplies its own platform bindings.
export function createDriver(engine, digest, { posix, Buffer, DefaultIntrinsics, Scope }) {
  const operations = ['describe', 'validate', 'interpret', 'apply', 'diff', 'merge'];
  const intrinsics = { ...DefaultIntrinsics, Date: false, TypedArrays: false };
  const maxMessage = 1024 * 1024;

  function resolveModule(base, name) {
    if (!name.startsWith('./') && !name.startsWith('../')) throw new Error('Local imports only.');
    const path = posix.join(posix.dirname(base), name);
    if (path.startsWith('../') || path.includes('\\')) throw new Error('Invalid module path.');
    return path;
  }

  function evaluate(context, code, mode) {
    const result = context.evalCode(code, 'pims-driver', { type: mode });
    if (result.error) {
      result.error.dispose();
      throw new Error('Type execution failed or exceeded its limits.');
    }
    return result.value;
  }

  function run(modules, entry, operation, args, rejectionProbe = false, rejections) {
    // Optional display metadata never joins the six mandatory methods.
    if (operation !== 'inspect' && operation !== 'measureLength' && !operations.includes(operation)) {
      throw new Error('Unsupported type operation.');
    }
    const input = JSON.stringify(args);
    if (Buffer.byteLength(input) > maxMessage) throw new Error('Type input too large.');
    return Scope.withScope(scope => {
      const deadline = performance.now() + 250;
      const runtime = scope.manage(engine.newRuntime({
        memoryLimitBytes: 16 * 1024 * 1024,
        maxStackSizeBytes: 512 * 1024,
        interruptHandler: () => performance.now() > deadline
      }));
      runtime.setModuleLoader(name => {
        if (!modules.has(name)) throw new Error('Module missing from signed archive.');
        return modules.get(name);
      }, resolveModule);
      const context = scope.manage(runtime.newContext({ intrinsics }));
      evaluate(context, 'delete Math.random', 'global').dispose();
      const call = operation === 'inspect'
        ? 'machine.settingsSchema'
        : 'machine[' + JSON.stringify(operation) + '](...JSON.parse(' + JSON.stringify(input) + '))';
      // The rejection travels separately from the returned edit. Never
      // stringify arbitrary exceptions or send VM diagnostics to a client.
      const declared = rejections === 'pims.rejection.v1' &&
        (operation === 'interpret' || (operation === 'validate' && args[2] === true));
      const execute = declared ? [
        'let output, rejection;',
        'try { output = ' + call + '; } catch (e) {',
        '  if (!e || Object.getPrototypeOf(e) !== Object.prototype ||',
        '      Object.keys(e).length !== 2 || !Object.hasOwn(e,"kind") || !Object.hasOwn(e,"message") ||',
        '      e.kind !== "pims.rejection.v1" || typeof e.message !== "string") throw Error();',
        '  rejection = e.message;',
        '}',
        'export { rejection };'
      ] : [rejectionProbe
        ? 'const output = (() => { try { ' + call + '; return false; } catch { return true; } })();'
        : 'const output = ' + call + ';'];
      const code = [
        'import machine from ' + JSON.stringify(entry) + ';',
        'for (const method of ' + JSON.stringify(operations) + ') {',
        '  if (typeof machine[method] !== "function") throw Error("Missing operation");',
        '}',
        ...execute,
        'if (typeof output?.then === "function") throw Error("Synchronous types only");',
        'export default JSON.stringify(output);'
      ].join('\n');
      const module = scope.manage(evaluate(context, code, 'module'));
      if (declared) {
        const reason = scope.manage(context.getProp(module, 'rejection'));
        if (context.typeof(reason) === 'string') {
          const message = context.getString(reason);
          if (!message.trim() || message.length > 256 || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(message)) {
            throw new Error('Invalid type rejection.');
          }
          if (rejectionProbe) return true;
          throw Object.assign(new Error(message), {code:'type_rejected'});
        }
        if (rejectionProbe) return false;
      }
      const result = scope.manage(context.getProp(module, 'default'));
      if (context.typeof(result) !== 'string') throw new Error('Expected a JSON type result.');
      const json = context.getString(result);
      if (Buffer.byteLength(json) > maxMessage) throw new Error('Type result too large.');
      return JSON.parse(json);
    });
  }
  return { digest, run, operations };
}
