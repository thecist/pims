import http from 'node:http';
import { readFile } from 'node:fs/promises';
const files = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']]
]);
const server = http.createServer(async (req, res) => {
  const entry = files.get((req.url ?? '').split('?', 1)[0]);
  if (!entry || req.method !== 'GET') {
    res.writeHead(404).end();
    return;
  }
  const bytes = await readFile(new URL(entry[0], import.meta.url));
  res.writeHead(200, {
    'Content-Type': entry[1] + '; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      "default-src 'self'; connect-src https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
  });
  res.end(bytes);
});
server.listen(
  Number(process.env.PIMS_RENDERER_PORT ?? 4173),
  process.env.PIMS_RENDERER_BIND ?? '127.0.0.1',
  () => console.log('Local PIMS renderer ready.')
);
