import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

import { createApp } from '../lib/app.js';
import { environmentProfile, loadEnvironment } from '../lib/environment.js';

const files = new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/subscribe', ['index.html', 'text/html; charset=utf-8']],
    ['/privacy', ['index.html', 'text/html; charset=utf-8']],
    ['/unsubscribe', ['index.html', 'text/html; charset=utf-8']],
    ['/favicon.ico', ['favicon.ico', 'image/x-icon']],
    ['/styles.css', ['../dist/styles.css', 'text/css; charset=utf-8']],
    ['/editor.js', ['../dist/editor.js', 'text/javascript; charset=utf-8']],
    ['/image-controls.js', ['image-controls.js', 'text/javascript; charset=utf-8']],
    ['/image-defaults.js', ['image-defaults.js', 'text/javascript; charset=utf-8']],
    ['/access-actions.js', ['access-actions.js', 'text/javascript; charset=utf-8']],
    ['/backup-restore.js', ['backup-restore.js', 'text/javascript; charset=utf-8']],
    ['/bulk-invitations.js', ['bulk-invitations.js', 'text/javascript; charset=utf-8']],
    ['/compose-actions.js', ['compose-actions.js', 'text/javascript; charset=utf-8']],
    ['/compose-drafts.js', ['compose-drafts.js', 'text/javascript; charset=utf-8']],
    ['/dom.js', ['dom.js', 'text/javascript; charset=utf-8']],
    ['/controller-events.js', ['controller-events.js', 'text/javascript; charset=utf-8']],
    ['/controller-state.js', ['controller-state.js', 'text/javascript; charset=utf-8']],
    ['/dashboard.js', ['dashboard.js', 'text/javascript; charset=utf-8']],
    ['/click-actions.js', ['click-actions.js', 'text/javascript; charset=utf-8']],
    ['/form-actions.js', ['form-actions.js', 'text/javascript; charset=utf-8']],
    ['/dashboard-shell.js', ['dashboard-shell.js', 'text/javascript; charset=utf-8']],
    ['/draft-storage.js', ['draft-storage.js', 'text/javascript; charset=utf-8']],
    ['/message-limits.js', ['message-limits.js', 'text/javascript; charset=utf-8']],
    ['/requests.js', ['requests.js', 'text/javascript; charset=utf-8']],
    ['/sent-images.js', ['sent-images.js', 'text/javascript; charset=utf-8']],
    ['/subscriber-views.js', ['subscriber-views.js', 'text/javascript; charset=utf-8']],
    ['/ui.js', ['ui.js', 'text/javascript; charset=utf-8']],
    ['/list-views.js', ['list-views.js', 'text/javascript; charset=utf-8']],
    ['/mailing-views.js', ['mailing-views.js', 'text/javascript; charset=utf-8']],
    ['/mail-activity.js', ['mail-activity.js', 'text/javascript; charset=utf-8']],
    ['/smtp-receipts.js', ['smtp-receipts.js', 'text/javascript; charset=utf-8']],
    ['/owner-views.js', ['owner-views.js', 'text/javascript; charset=utf-8']],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8']]
]);

const apiPaths = ['/api/mail', '/api/subscribe', '/api/unsubscribe'];
const contentSecurityPolicy = "default-src 'self'; img-src 'self' blob:; base-uri 'none'; object-src 'none'; form-action 'self'; frame-ancestors 'none'";

const reply = (response, status, message) => {
    response.writeHead(status);
    response.end(message);
};

const serveApi = async (handler, req, res, url) => {
    if (typeof handler !== 'function') throw new TypeError('The development server needs a request handler.');

    const { headers: incoming = {}, method = 'GET', socket: { remoteAddress = '' } = {} } = req;
    const headers = { ...incoming, 'x-seshets-lists-client-ip': remoteAddress };

    const payload = ['GET', 'HEAD'].includes(method) ? {} : { body: Readable.toWeb(req), duplex: 'half' };
    const { status = 500, headers: outgoing = {}, body = false } = await handler(new Request(url, { method, headers, ...payload }));

    res.writeHead(status, Object.fromEntries(outgoing));

    if (body) {
        await pipeline(Readable.fromWeb(body), res);

        return;
    }

    res.end();
};

const serveFile = async (res, pathname = '') => {
    const route = /^\/confirm\/[^/]+\/?$/.test(pathname) ? '/' : pathname;
    const file = files.get(route);

    if (!file) {
        reply(res, 404, 'Not found');

        return;
    }

    const [name = '', contentType = 'application/octet-stream'] = file;
    const contents = await readFile(new URL(`../public/${name}`, import.meta.url));

    res.writeHead(200, {
        'Content-Type': contentType,
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': contentSecurityPolicy
    });
    res.end(contents);
};

const requestFailed = (res, { name = 'Error' } = {}) => {
    const { headersSent = false, destroyed = false } = res;

    process.stderr.write(`Development server request failed ${name}\n`);

    if (headersSent || destroyed) {
        res.destroy();

        return;
    }

    reply(res, 500, 'Request failed');
};

export const startServer = ({ handler, port = 3000 } = {}) => {
    const server = createServer(async (req, res) => {
        try {
            const { url: path = '/', headers: { host = 'localhost' } = {} } = req;
            const url = new URL(path, `http://${host}`);
            const { pathname = '/' } = url;

            const serving = apiPaths.includes(pathname) || pathname.startsWith('/api/v1/')
                ? serveApi(handler, req, res, url)
                : serveFile(res, pathname);

            await serving;
        } catch (error) {
            requestFailed(res, error);
        }
    });

    return server.listen(port, '127.0.0.1', () => {
        const address = server.address();

        if (!address || typeof address === 'string') return;

        const { port: listeningPort = 3000 } = address;

        process.stdout.write(`Local http://localhost:${listeningPort}\n`);
    });
};

const previewEnvironment = (env) => {
    const { MAIL_TRANSPORT: mode } = env;
    const transport = mode ?? 'preview';

    if (transport !== 'preview') {
        throw new Error('Set MAIL_TRANSPORT=preview for the demo, or use npm run dev for live SMTP.');
    }

    return { ...env, MAIL_TRANSPORT: transport };
};

const { argv: [, entry = '', ...options] = [] } = process;

const runLocal = async () => {
    const { env: runtime = {} } = process;
    const environment = loadEnvironment(environmentProfile(runtime), runtime);
    const env = options.includes('--preview-only') ? previewEnvironment(environment) : environment;
    const { handler = false, origin = '', close = false } = await createApp(env);
    const { PORT: configuredPort = '', MAIL_TRANSPORT: mode = '' } = env;
    const { port: originPort = '' } = new URL(origin);
    const port = Number(configuredPort.trim() || originPort || 3000);
    const server = startServer({ handler, port });

    if (typeof close === 'function') server.on('close', close);

    if (mode === 'preview') process.stdout.write('Mail preview is enabled. Links appear in the email previews below.\n');
};

if (entry && pathToFileURL(entry).href === import.meta.url) {
    await runLocal();
}
