// Development fixture. This program is excluded from the host image.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const kid = randomUUID();
const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
const issuer = process.env.DEMO_ISSUER ?? 'http://127.0.0.1:4100';
const audience = 'pims-local-demo';
const subjects = ['owner', 'reader', 'projects-api'];
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const landing = readFileSync(new URL('./identity.html', import.meta.url), 'utf8');
http
  .createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(landing);
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url === '/.well-known/jwks.json')
      return res.end(JSON.stringify({ keys: [jwk] }));
    const sub = req.url.slice('/token/'.length);
    if (req.method !== 'POST' || !req.url.startsWith('/token/') || !subjects.includes(sub))
      return res.writeHead(404).end();
    const iat = Math.floor(Date.now() / 1000);
    const payload =
      encode({ alg: 'RS256', kid, typ: 'JWT' }) +
      '.' +
      encode({ iss: issuer, aud: audience, sub, iat, exp: iat + 900 });
    const signature = sign('RSA-SHA256', Buffer.from(payload), privateKey).toString('base64url');
    res.end(JSON.stringify({ token: payload + '.' + signature }));
  })
  .listen(Number(process.env.DEMO_PORT ?? 4100), process.env.DEMO_BIND ?? '127.0.0.1');
