import { readFileSync } from 'node:fs';

// The legacy object remains valid on its own. Never silently ignore a trust list.
export function trustedIssuers(config) {
  const list = config.issuers === undefined ? [config.identity] : config.issuers;
  if ((config.issuers !== undefined && config.identity !== undefined) ||
      !Array.isArray(list) || !list.length || list.some(entry => !entry) ||
      new Set(list.map(entry => entry.issuer)).size !== list.length) {
    throw new Error('Configure a nonempty issuers array with unique issuers or one legacy identity.');
  }
  return list;
}

// PostgreSQL unnests these arrays in parallel. A session must match one exact pair.
export function trustedPairs(config) {
  const entries = trustedIssuers(config);
  return [entries.map(entry => entry.issuer), entries.map(entry => entry.audience)];
}

export function readConfig(path = process.env.PIMS_CONFIG ?? 'config/host.example.json') {
  const config = JSON.parse(readFileSync(path, 'utf8'));
  const { listen, workspaceId, databaseUrlEnv } = config;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(workspaceId)) {
    throw new Error('Set workspaceId to the stable UUID of the default workspace.');
  }
  if (
    !listen?.host ||
    !Number.isInteger(listen.port) ||
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(databaseUrlEnv)
  ) {
    throw new Error('Check listen and databaseUrlEnv in the host config.');
  }
  const entries = trustedIssuers(config);
  for (const { issuer, jwksUrl, audience, tokenUse } of entries) {
    if (typeof audience !== 'string' || !audience.trim() ||
        (tokenUse !== undefined && tokenUse !== 'id')) {
      throw new Error('Each issuer needs a nonempty audience and optionally tokenUse "id".');
    }
    for (const value of [issuer, jwksUrl]) {
      const url = new URL(value);
      if (typeof value !== 'string' || value !== value.trim() || url.username || url.password ||
          url.hash || (url.protocol !== 'https:' &&
            !(config.allowInsecureDevelopment === true && url.protocol === 'http:'))) {
        throw new Error('Configure HTTPS issuer and JWKS URLs. HTTP requires explicit development mode.');
      }
    }
  }
  if (config.ownerIssuer !== undefined && !entries.some(e => e.issuer === config.ownerIssuer)) {
    throw new Error('ownerIssuer must name a configured issuer.');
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
