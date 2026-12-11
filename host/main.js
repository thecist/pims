import { readConfig } from './config.js';
import { PostgresStore } from './store.js';
import { buildApp } from './app.js';

const config = readConfig();
const store = new PostgresStore(config);
try {
  await store.ready();
  const app = await buildApp(config, store);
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
