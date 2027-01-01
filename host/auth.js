import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, decodeJwt, jwtVerify } from 'jose';
import { trustedIssuers } from './config.js';
import { ApiError, forbidden, unauthenticated } from './errors.js';

export const permissions = ['read:view', 'write:view', 'manage:grants', 'configure:action', 'run:action',
  'configure:delivery', 'subscribe:view', 'deliver:job'];
// Accept the early API names, including sessions issued before a store upgrade.
const aliases = new Map([['tables:read','read:view'],['tables:write','write:view'],['grants:manage','manage:grants']]);
const canonical = scope => aliases.get(scope) ?? scope;
export function hasScope(session, scope) {
  return session.scopes.some(value => canonical(value) === scope ||
    (scope === 'read:view' && canonical(value) === 'write:view'));
}
const digest = (token) => createHash('sha256').update(token).digest();

export function verifier(config) {
  const sources = new Map(trustedIssuers(config).map(entry => [entry.issuer, {
    ...entry, keys: createRemoteJWKSet(new URL(entry.jwksUrl), { timeoutDuration: 4000 })
  }]));
  return async (token) => {
    try {
      // An unverified claim can only select a preconfigured verifier, never a URL.
      const source = sources.get(decodeJwt(token).iss);
      if (!source) throw new Error('Unknown issuer');
      const { issuer, audience, tokenUse, keys } = source;
      const { payload } = await jwtVerify(token, keys, {
        issuer,
        audience,
        algorithms: ['RS256'],
        requiredClaims: ['exp', 'sub']
      });
      if (tokenUse !== undefined && payload.token_use !== tokenUse) {
        throw new Error('Unexpected token use');
      }
      if (typeof payload.sub !== 'string' || !payload.sub.trim() || payload.sub.length > 255) {
        throw new Error('Invalid subject');
      }
      return payload;
    } catch (error) {
      if (error.code === 'ERR_JWKS_TIMEOUT' || (error instanceof TypeError && error.cause)) {
        throw new ApiError(503, 'temporarily_unavailable', 'The configured issuer is unavailable.');
      }
      throw new ApiError(
        400,
        'invalid_grant',
        'The external token could not be verified for this host.'
      );
    }
  };
}

export async function exchange(store, verify, input) {
  const scopes = [...new Set((input.scope ?? 'read:view').trim().split(/\s+/).map(canonical))];
  if (scopes.includes('deliver:job') && scopes.length !== 1)
    throw new ApiError(400, 'invalid_scope', 'Delivery requires a separate session.');
  if (scopes.some((scope) => !permissions.includes(scope))) {
    throw new ApiError(400, 'invalid_scope', 'Unknown PIMS scope.');
  }
  const claims = await verify(input.subject_token);
  const now = Math.floor(Date.now() / 1000);
  const ttl = Math.min(900, Math.floor(claims.exp) - now);
  if (ttl <= 0) throw new ApiError(400, 'invalid_grant', 'The external token has expired.');
  const token = randomBytes(32).toString('base64url');
  await store.newSession({
    digest: digest(token),
    issuer: claims.iss,
    subject: claims.sub,
    scopes,
    tableId: input.resource?.startsWith('urn:pims:table:') ? input.resource.split(':')[3].toLowerCase() : null,
    viewId: input.resource?.startsWith('urn:pims:view:') ? input.resource.split(':')[3].toLowerCase() : null,
    expires: new Date((now + ttl) * 1000)
  });
  return {
    access_token: token,
    issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    token_type: 'Bearer',
    expires_in: ttl,
    scope: scopes.join(' ')
  };
}

export function bearerDigest(request) {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '');
  if (!match) throw unauthenticated();
  return digest(match[1]);
}

export function authorize(store, scope) {
  return async (request) => {
    const session = await store.session(bearerDigest(request));
    if (!session) throw unauthenticated();
    if (!hasScope(session,scope)) throw forbidden();
    request.principal = session;
  };
}
