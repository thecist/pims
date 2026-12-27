import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {exportJWK, generateKeyPair, SignJWT} from 'jose';
import {approvalConfig, approvalLink, verifyDecision} from '../host/approval.js';

test('AUTH-06/07 only the configured independent signer and exact audience can confirm', async () => {
  const first = await generateKeyPair('EdDSA'), second = await generateKeyPair('EdDSA');
  const settings = {origin:'https://approve.example',hostOrigin:'https://host.example',
    publicKey:await exportJWK(first.publicKey)};
  for (const origin of ['http://bad.example','javascript:alert(1)','https://u:p@host.example',
      'https://approve.example/path', settings.hostOrigin]) {
    assert.throws(()=>approvalConfig({...settings,origin}));
  }
  assert.throws(()=>approvalConfig({...settings,publicKey:{...settings.publicKey,d:'secret'}}));
  const config = approvalConfig(settings);
  const now = Math.floor(Date.now()/1000);
  const id = randomUUID();
  const body = {iss:settings.origin, aud:config.reply, jti:id, provider:'https://accounts.example',
    subject:'owner',digest:'example',decision:'approve',iat:now,exp:now+60};
  const sign = (key, fields={},typ='approval+jwt') => new SignJWT({...body,...fields})
    .setProtectedHeader({alg:'EdDSA',typ}).sign(key);
  const receipt = await sign(first.privateKey);
  assert.equal((await verifyDecision(config,receipt)).id, id);
  for (const f of [{iss:'other'}, {aud:'other'}, {aud:[body.aud,'other']}, {exp:now-1},
      {decision:'edit'}, {jti:'foo'}, {iat:now+30}]) {
    await assert.rejects(verifyDecision(config,await sign(first.privateKey,f)), {status:403});
  }
  await assert.rejects(verifyDecision(config,await sign(first.privateKey,{},'JWT')), {status:403});
  await assert.rejects(verifyDecision(config,await sign(second.privateKey)), {status:403});
  const alternative = approvalConfig({...settings,origin:'https://other.example',
    publicKey:await exportJWK(second.publicKey)});
  await assert.rejects(verifyDecision(alternative,receipt), {status:403});
  assert.equal((await verifyDecision(alternative,await sign(second.privateKey,{iss:alternative.service}))).id,id);
  assert.throws(()=>approvalLink(null), {status:503});
});

test('AUTH-05/07 existing names with invisible characters can be reviewed and revoked', () => {
  const site = {service:'https://approve.example',reply:'https://host.example/decision'};
  const id = randomUUID(), workspace = randomUUID(), grantId = randomUUID();
  const resource = {tableId:id,id,name:'Family 👨‍👩‍👧\nA\\B'};
  const owner = {issuer:'https://accounts.example',subject:'owner'};
  const rule = {permission:'read:view',effect:'allow',expiresAt:null};
  const read = scope => {
    const link = approvalLink(site,randomUUID(),resource,scope,owner,new Date(Date.now()+60000),workspace);
    const doc = JSON.parse(Buffer.from(new URL(link.url).hash.slice(1),'base64url'));
    assert.deepEqual(doc.account,owner);
    assert.equal(doc.resource.workspace,workspace);
    for (const label of [doc.resource.name,...doc.entries.map(e=>e.account)]) {
      assert.doesNotMatch(label,/[\p{Cc}\p{Cf}\p{Cs}]/u);
    }
    return doc;
  };
  const name = 'Family 👨\\u{200D}👩\\u{200D}👧\\u{A}A\\\\B';
  const add = read({action:'grant',grants:[{...rule,subject:'ada'}]});
  assert.equal(add.resource.name,name);
  assert.equal(add.resource.id,id);
  const remove = read({action:'revoke',grants:[{...rule,subject:'ada\u200D',id:grantId}]});
  assert.equal(remove.resource.name,name);
  assert.equal(remove.entries[0].account,'Account · ada\\u{200D}');
  assert.equal(remove.entries[0].reference,grantId);
  const group = read({action:'removeMembers',groupId:randomUUID(),name:'Editors',members:['ada'],
    grants:[{...rule,tableName:resource.name,tableId:id,id:grantId}]});
  assert.equal(group.entries[1].account,'Group rule · '+name+' ('+id+')');
  assert.equal(group.entries[1].reference,grantId);
  assert.equal(resource.name,'Family 👨‍👩‍👧\nA\\B');
});
