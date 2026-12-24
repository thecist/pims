import { createHash, createPublicKey } from 'node:crypto';
import { jwtVerify } from 'jose';
import { ApiError, forbidden, invalid } from './errors.js';
import { uuid } from './ids.js';

function origin(value) {
  const url = new URL(value);
  if (value !== url.origin || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    throw Error('Expected HTTPS origin or HTTP loopback.');
  }
  return value;
}

// The host has a verification key only. No login credentials, page assets,
// redirect handlers for the identity provider or approval signing keys live here.
export function approvalConfig(settings) {
  if (!settings) return null;
  const service = origin(settings.origin);
  const reply = origin(settings.hostOrigin) + '/v1/sharing-decisions';
  const key = settings.publicKey;
  if (new URL(reply).origin === service || key?.kty !== 'OKP' || key.crv !== 'Ed25519' ||
      typeof key.x !== 'string' || key.d !== undefined) throw Error('Invalid approval configuration.');
  return { service, reply, key: createPublicKey({ key: { kty:key.kty, crv:key.crv, x:key.x }, format:'jwk' }) };
}

export function requireApproval(config) {
  if (!config) throw new ApiError(503, 'approval_unavailable', 'Sharing approval is not configured.');
  return config;
}

export function approvalLink(config, id, table, scope, owner, deadline, workspaceId) {
  const { service, reply } = requireApproval(config);
  const request = {
    id, reply, until: deadline.toISOString(), account: { issuer: owner.issuer, subject: owner.subject },
    action: scope.action === 'grant' ? 'Grant read access' : 'Revoke read access',
    resource: { name: table.name, id: table.id, workspace: workspaceId },
    entries: scope.grants.map(g => ({
      account: g.subject, access: g.permission, expires: g.expiresAt,
      ...(g.id ? { reference: g.id } : {})
    }))
  };
  const bytes = Buffer.from(JSON.stringify(request));
  // Binding to the exact bytes makes edited descriptions and truncated lists unusable.
  // The fragment travels via the browser, outside HTTP paths and referrers.
  if (bytes.length > 48000) throw invalid('The entire request must fit in one approval link.');
  return {
    url: service + '/#' + bytes.toString('base64url'),
    digest: createHash('sha256').update(bytes).digest('base64url')
  };
}

export async function verifyDecision(config, receipt) {
  const { service, reply, key } = requireApproval(config);
  try {
    const { payload: p } = await jwtVerify(receipt, key, {
      algorithms: ['EdDSA'], typ: 'approval+jwt', issuer: service, audience: reply,
      requiredClaims: ['exp', 'iat', 'jti'], maxTokenAge: '15m'
    });
    if (p.aud !== reply || typeof p.digest !== 'string' ||
        !['approve','cancel'].includes(p.decision) || typeof p.subject !== 'string' ||
        typeof p.provider !== 'string') throw forbidden();
    return { id:uuid(p.jti), digest:p.digest, issuer:p.provider, subject:p.subject, decision:p.decision };
  } catch {
    throw forbidden();
  }
}
