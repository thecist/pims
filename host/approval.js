import { createHash, createPublicKey } from 'node:crypto';
import { jwtVerify } from 'jose';
import { ApiError, forbidden, invalid } from './errors.js';
import { uuid } from './ids.js';

function origin(value) {
  const url = new URL(value);
  if (value !== url.origin || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))) {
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

// Legacy resource names and recipients may contain invisible formatting.
// Escape those code points for the review page, leaving durable values intact.
const label = value => value.replace(/[\\\p{Cc}\p{Cf}\p{Cs}]/gu, char =>
  char === '\\' ? '\\\\' : '\\u{' + char.codePointAt(0).toString(16).toUpperCase() + '}');

function description(resource,scope) {
  const describeRule = g => g.effect.toUpperCase()+' '+g.permission+
    (g.registrationName?' · '+label(g.registrationName):'');
  if (scope.groupId) {
    const action = {createGroup:'Create group',addMembers:'Add members to group',
      removeMembers:'Remove members from group'}[scope.action];
    const membership = scope.action==='removeMembers'?'Remove from group':'Join group';
    const entries = scope.members.map(subject=>({account:'Account · '+label(subject),access:membership,expires:null}));
    if (!entries.length) entries.push({account:'Group · '+label(scope.name),access:'Create empty group',expires:null});
    for (const g of scope.grants) {
      const target = g.tableId ? label(g.tableName)+' ('+g.tableId+')' : 'All workspace views, including future views';
      entries.push({account:'Group rule · '+target,reference:g.id,expires:g.expiresAt,
        access:(scope.action==='removeMembers'?'Stops applying via group · ':'Applies via group · ')+
          describeRule(g)});
    }
    return {action,entries,name:label(scope.name),id:scope.groupId};
  }
  const change = scope.action==='grant'?'Add rules':'Remove rules';
  const target = resource.tableId?'this view':'all workspace views, including future views';
  return {action:change+' for '+target,name:label(resource.name),id:resource.id,
    entries:scope.grants.map(g=>({
      account:g.groupId?'Group · '+label(g.groupName)+' ('+g.groupId+') · current and future members':'Account · '+label(g.subject),
      access:describeRule(g),expires:g.expiresAt,
      ...(g.id ? {reference:g.id} : {})
    }))};
}

export function approvalLink(config, id, resource, scope, owner, deadline, workspaceId) {
  const { service, reply } = requireApproval(config);
  const shown = description(resource,scope);
  const request = {
    id, reply, until: deadline.toISOString(), account: { issuer: owner.issuer, subject: owner.subject },
    action:shown.action, entries:shown.entries,
    resource: { name:shown.name, id:shown.id, workspace:workspaceId }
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
