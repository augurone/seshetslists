import { readFile } from 'node:fs/promises';

import { databaseQueries, openTursoClient } from './db.js';
import { isHostedVercel } from './environment.js';
import { createHandler } from './handler.js';
import { previewTransport, smtpTransport } from './mail.js';
import { localMailingQueue, pauseUnattributedMailings } from './mailing-queue.js';
import { pauseOverflowRecipients } from './recipient-limits.js';
import { readConfig } from './security.js';
import { createService } from './service.js';

const openLocalDatabase = async (url = '') => {
    const { createClient } = await import('@libsql/client');

    if (typeof createClient !== 'function') throw new Error('The local database driver is unavailable.');

    const client = createClient({ url, concurrency: 1 });

    try {
        await client.execute('PRAGMA foreign_keys = ON');
        const { rows: activeStates = [] } = await client.execute("SELECT 1 FROM sqlite_schema WHERE name = 'inactive_recipients'");
        const { rows: initiators = [] } = await client.execute("SELECT 1 FROM sqlite_schema WHERE name = 'mailing_job_initiators'");

        await client.executeMultiple(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));

        if (!activeStates.length) await client.execute(pauseOverflowRecipients);

        if (!initiators.length) await client.batch(pauseUnattributedMailings, 'write');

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
    const service = createService(database, config, transportFactory);
    const sendBatch = job => service.sendBatch(job);
    const noteQueueFailure = (job, retry) => service.noteQueueFailure(job, retry);
    const hostedQueue = typeof enqueueMailing === 'function';
    const localQueue = hostedQueue ? false : localMailingQueue(sendBatch, noteQueueFailure);
    const enqueue = (job, key) => {
        if (localQueue) return localQueue.enqueue(job, key);

        if (typeof enqueueMailing === 'function') return enqueueMailing(job, key);

        throw new Error('The mailing queue is unavailable.');
    };

    return {
        origin,
        handler: createHandler({ database, config, transportFactory, service, enqueueMailing: enqueue }),
        sendBatch,
        noteQueueFailure,
        close() {
            if (localQueue) localQueue.close();

            client.close();
        }
    };
};
