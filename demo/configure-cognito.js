import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';

const [pool, client, owner] = process.argv.slice(2);
const match = /^([a-z]{2}(?:-[a-z]+)+-\d+)_[a-zA-Z0-9]+$/.exec(pool ?? '');
if (!match || !/^[a-z0-9]{1,128}$/.test(client ?? '') ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(owner ?? '')) {
  throw Error('Usage: node demo/configure-cognito.js POOL_ID APP_CLIENT_ID VERIFIED_OWNER_SUB');
}
const configPath = 'config/local.cognito.json';
const envPath = '.env.cognito';
if (existsSync(configPath) || existsSync(envPath)) {
  throw Error('Cognito settings already exist. Keep them with the existing database.');
}

const issuer = 'https://cognito-idp.' + match[1] + '.amazonaws.com/' + pool;
const config = {
  listen: { host: '0.0.0.0', port: 8080 },
  databaseUrlEnv: 'PIMS_DATABASE_URL',
  workspaceId: randomUUID(),
  ownerIssuer: issuer,
  issuers: [{ issuer, jwksUrl: issuer + '/.well-known/jwks.json', audience: client, tokenUse: 'id' }]
};
writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
writeFileSync(envPath,
  'PIMS_DEMO_DB_PASSWORD=' + randomBytes(32).toString('hex') + '\nPIMS_OWNER_SUB=' + owner + '\n',
  { flag: 'wx', mode: 0o600 });
console.log('Created a separate workspace configuration. Keep both files private across restarts.');
