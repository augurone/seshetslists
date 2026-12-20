import { readFile } from 'node:fs/promises';

import { databaseQueries, openTursoClient } from './db.js';
import { isHostedVercel } from './environment.js';
import { createHandler } from './handler.js';
import { previewTransport, smtpTransport } from './mail.js';
import { localMailingQueue, mailingQueueMigrations } from './mailing-queue.js';
import { restoreLocalEmails } from './queued-email.js';
import { pauseOverflowRecipients } from './recipient-limits.js';
import { readConfig } from './security.js';
import { createService } from './service.js';

const installLocalSchema = async (client) => {
    const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
    const tx = await client.transaction('write');

    try {
        const { rows = [] } = await tx.execute("SELECT name FROM sqlite_schema WHERE type = 'table'");
        const existing = new Set(rows.map(({ name = '' }) => name));
        const queue = mailingQueueMigrations(existing);
        await tx.executeMultiple(schema);

        if (!existing.has('inactive_recipients')) await tx.execute(pauseOverflowRecipients);

        if (queue.length) await tx.batch(queue);

        await tx.commit();
    } finally {
        tx.close();
    }
};

const openLocalDatabase = async (url = '') => {
    const { createClient } = await import('@libsql/client');

    if (typeof createClient !== 'function') throw new Error('The local database driver is unavailable.');

    const client = createClient({ url, concurrency: 1 });

    try {
        await client.execute('PRAGMA foreign_keys = ON');
        await installLocalSchema(client);

        return client;
    } catch (error) {
        client.close();
        throw error;
    }
};

export const createApp = async (env = {}, { ...runtime } = process.env, { enqueueMailing } = {}) => {
    const config = readConfig(env, runtime);
    const { TURSO_DATABASE_URL: databaseUrl = '' } = env;
    const local = databaseUrl.startsWith('file:');

    if (local && isHostedVercel(runtime)) throw new Error('Set TURSO_DATABASE_URL to your hosted Turso URL for a Vercel deployment.');

    const client = local ? await openLocalDatabase(databaseUrl) : openTursoClient(env);
    const database = databaseQueries(client, { local });
    const { origin = '', previewMail = false, smtp = {} } = config;
    const transportFactory = previewMail ? previewTransport : (email, password) => smtpTransport(smtp, email, password);
    let localQueue = false;
    const enqueue = (job, key) => {
        if (localQueue) return localQueue.enqueue(job, key);

        if (typeof enqueueMailing === 'function') return enqueueMailing(job, key);

        throw new Error('The mailing queue is unavailable.');
    };
    const service = createService(database, config, transportFactory, { enqueueMailing: enqueue });
    const { bounces: { scheduled: checkBounces = false } = {} } = service;
    const sendBatch = job => service.sendBatch(job);
    const noteQueueFailure = (job, retry) => service.noteQueueFailure(job, retry);

    if (typeof enqueueMailing !== 'function') localQueue = localMailingQueue(sendBatch, noteQueueFailure);

    if (local && localQueue) await restoreLocalEmails(database, localQueue);

    return {
        origin,
        handler: createHandler({ database, config, service, enqueueMailing: enqueue }),
        checkBounces,
        sendBatch,
        noteQueueFailure,
        close() {
            if (localQueue) localQueue.close();

            client.close();
        }
    };
};
