import { readFileSync } from 'node:fs';

export function readConfig(path = process.env.PIMS_CONFIG ?? 'config/host.example.json') {
  const config = JSON.parse(readFileSync(path, 'utf8'));
  const { identity, listen, workspaceId, rendererOrigins, databaseUrlEnv } = config;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(workspaceId)) {
    throw new Error('Set workspaceId to the stable UUID of the default workspace.');
  }
  if (
    !listen?.host ||
    !Number.isInteger(listen.port) ||
    !identity?.audience ||
    !Array.isArray(rendererOrigins) ||
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(databaseUrlEnv)
  ) {
    throw new Error('Check listen, identity, rendererOrigins and databaseUrlEnv in the host config.');
  }
  for (const value of [identity.issuer, identity.jwksUrl]) {
    const url = new URL(value);
    if (
      url.username ||
      url.password ||
      url.hash ||
      (url.protocol !== 'https:' &&
        !(config.allowInsecureDevelopment === true && url.protocol === 'http:'))
    ) {
      throw new Error('Configure HTTPS issuer and JWKS URLs. HTTP requires explicit development mode.');
    }
  }
  for (const origin of rendererOrigins) {
    const url = new URL(origin);
    if (url.origin !== origin || !['https:', 'http:'].includes(url.protocol)) {
      throw new Error('rendererOrigins must contain exact HTTP(S) origins.');
    }
  }
  if (
    config.manifestMaxBytes !== undefined &&
    (!Number.isSafeInteger(config.manifestMaxBytes) || config.manifestMaxBytes < 1)
  ) {
    throw new Error('manifestMaxBytes must be a positive integer.');
  }
  const databaseUrl = process.env[databaseUrlEnv];
  if (!databaseUrl)
    throw new Error('Set the database connection environment variable named in the host config.');
  return { ...config, databaseUrl };
}
