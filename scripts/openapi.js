import { writeFile } from 'node:fs/promises';
import { buildApp } from '../host/app.js';

const app = await buildApp(
  { identity: { jwksUrl: 'https://issuer.example/jwks' }, rendererOrigins: [] },
  {}
);
try {
  await writeFile(
    new URL('../docs/openapi.json', import.meta.url),
    JSON.stringify(app.swagger(), null, 2) + '\n'
  );
} finally {
  await app.close();
}
