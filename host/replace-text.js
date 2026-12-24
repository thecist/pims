import { readFileSync } from 'node:fs';
import { readConfig } from './config.js';
import { ApiError } from './errors.js';
import { PostgresStore } from './store.js';
import { loadTypes } from './types/registry.js';
import { transitionString } from './transition-string.js';

async function main(args) {
  const [tableId, fieldId, file, flag, confirm] = args;
  if (process.stdin.isTTY || !(args.length === 3 ||
      (args.length === 5 && flag === '--discard-old-history' && /^sha256:[a-f0-9]{64}$/.test(confirm)))) {
    console.error('Usage: pipe an owner session to node host/replace-text.js TABLE FIELD BINDING.json [--discard-old-history sha256:…]');
    process.exitCode = 1;
    return;
  }
  const token = readFileSync(0,'utf8').trim();
  const binding = JSON.parse(readFileSync(file,'utf8'));
  const config = readConfig();
  const types = await loadTypes(process.env.PIMS_TYPES_DIR, process.env.PIMS_TYPES_FINGERPRINT ?? '');
  const store = new PostgresStore(config,types);
  try {
    await store.ready();
    const result = await transitionString(store,token,{tableId,fieldId,binding,confirm});
    console.log(JSON.stringify(result));
  } finally {
    await store.close();
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error instanceof ApiError ? error.message :
    'Replacement failed. Check host configuration, verified installation, database and binding.');
  process.exitCode = 1;
});
