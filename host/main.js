import { readConfig } from './config.js';
import { PostgresStore } from './store.js';
import { buildApp } from './app.js';
import { loadTypes } from './types/registry.js';

const config = readConfig();
const types = await loadTypes(process.env.PIMS_TYPES_DIR, process.env.PIMS_TYPES_FINGERPRINT ?? '')
  .catch(() => {
    console.error('Host refused type installation. Check the fingerprint and run npm run types:verify.');
    process.exit(1);
  });
const { fingerprint, packages } = types.receipt;
console.log('Verified PIMS types ' + JSON.stringify({ fingerprint, count: packages.length }));
const store = new PostgresStore(config, types);
try {
  await store.ready();
  const app = await buildApp(config, store, types);
  const address = await app.listen(config.listen);
  console.log('PIMS host listening at ' + address);
  async function stop() {
    await app.close();
    await store.close();
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
} catch {
  console.error(
    'Host startup failed. Verify database connectivity, bootstrap, config and listen address.'
  );
  await store.close();
  process.exitCode = 1;
}
