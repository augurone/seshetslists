import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { createApp } from '../lib/app.js';
import { loadEnvironment } from '../lib/environment.js';

const files = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/subscribe', ['index.html', 'text/html; charset=utf-8']],
  ['/privacy', ['index.html', 'text/html; charset=utf-8']],
  ['/unsubscribe', ['index.html', 'text/html; charset=utf-8']],
  ['/favicon.ico', ['favicon.ico', 'image/x-icon']],
  ['/styles.css', ['../dist/styles.css', 'text/css; charset=utf-8']],
  ['/editor.js', ['../dist/editor.js', 'text/javascript; charset=utf-8']],
  ['/image-defaults.js', ['image-defaults.js', 'text/javascript; charset=utf-8']],
  ['/draft-storage.js', ['draft-storage.js', 'text/javascript; charset=utf-8']],
  ['/message-limits.js', ['message-limits.js', 'text/javascript; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']]
]);

export function startServer({ handler, port = 3000 }) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (['/api/mail', '/api/subscribe', '/api/unsubscribe'].includes(url.pathname)) {
        const headers = new Headers(req.headers);
        headers.set('x-seshets-lists-client-ip', req.socket.remoteAddress);
        const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Readable.toWeb(req);
        const response = await handler(new Request(url, { method: req.method, headers, body, duplex: 'half' }));
        res.writeHead(response.status, Object.fromEntries(response.headers));
        if (response.body) await pipeline(Readable.fromWeb(response.body), res);
        else res.end();
        return;
      }
      const file = /^\/confirm\/[^/]+\/?$/.test(url.pathname) ? files.get('/') : files.get(url.pathname);
      if (!file) {
        res.writeHead(404).end('Not found');
        return;
      }
      const contents = await readFile(new URL(`../public/${file[0]}`, import.meta.url));
      res.writeHead(200, { 'Content-Type': file[1], 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; img-src 'self' blob:; base-uri 'none'; object-src 'none'; form-action 'self'; frame-ancestors 'none'" });
      res.end(contents);
    } catch (error) {
      console.error('Development server request failed', error.name);
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      res.writeHead(500).end('Request failed');
    }
  });
  return server.listen(port, '127.0.0.1', () => console.log(`Local http://localhost:${server.address().port}`));
}

async function runLocal() {
  const env = loadEnvironment();
  if (process.argv.includes('--preview-only')) {
    env.MAIL_TRANSPORT ??= 'preview';
    if (env.MAIL_TRANSPORT !== 'preview') {
      throw new Error('Set MAIL_TRANSPORT=preview for the demo, or use npm run dev for live SMTP.');
    }
  }
  const app = await createApp(env);
  const port = Number(env.PORT?.trim() || new URL(app.origin).port || 3000);
  const server = startServer({ handler: app.handler, port });
  server.on('close', app.close);
  if (env.MAIL_TRANSPORT === 'preview') console.log('Mail preview is enabled. Links appear in the email previews below.');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await runLocal();
}
