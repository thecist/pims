import { randomBytes } from 'node:crypto';
import { writeFile, mkdir } from 'node:fs/promises';
await mkdir('.scratch', { recursive: true });
try {
  await writeFile('.env', 'PIMS_DEMO_DB_PASSWORD=' + randomBytes(32).toString('hex') + '\n', {
    flag: 'wx',
    mode: 0o600
  });
  console.log('Created a local demo database credential in the ignored .env file.');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log('Using the existing .env file. Compose requires PIMS_DEMO_DB_PASSWORD.');
}
