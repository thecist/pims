import { readConfig } from './config.js';
import { PostgresStore } from './store.js';

const [subject, name] = process.argv.slice(2);
if (!subject?.trim()) {
  console.error('Usage: npm run bootstrap -- <verified-owner-subject> [workspace-name]');
  process.exit(2);
}
const store = new PostgresStore(readConfig());
try {
  await store.bootstrap(subject, name);
  console.log('Workspace bootstrapped.');
} catch (error) {
  console.error(
    error.status
      ? error.message
      : 'Bootstrap failed. Check connectivity, database privileges and the storage format.'
  );
  process.exitCode = 1;
} finally {
  await store.close();
}
