import { readFile } from 'node:fs/promises';
import { databaseQueries, openTursoClient } from './db.js';
import { isHostedVercel } from './environment.js';
import { createHandler } from './handler.js';
import { previewTransport, smtpTransport } from './mail.js';
import { localMailingQueue, pauseUnattributedMailings } from './mailing-queue.js';
import { pauseOverflowRecipients } from './recipient-limits.js';
import { readConfig } from './security.js';
import { createService } from './service.js';

export async function createApp(env, runtime = process.env, enqueueMailing) {
  const config = readConfig(env, runtime);

  const databaseUrl = env.TURSO_DATABASE_URL;
  const local = databaseUrl?.startsWith('file:') ?? false;
  if (local && isHostedVercel(runtime)) {
    throw new Error('Set TURSO_DATABASE_URL to your hosted Turso URL for a Vercel deployment.');
  }
  let client;
  if (local) {
    const { createClient } = await import('@libsql/client');
    client = createClient({ url: databaseUrl, concurrency: 1 });
    try {
      await client.execute('PRAGMA foreign_keys = ON');
      const { rows: [activeStates] } = await client.execute("SELECT 1 FROM sqlite_schema WHERE name = 'inactive_recipients'");
      const { rows: [initiators] } = await client.execute("SELECT 1 FROM sqlite_schema WHERE name = 'mailing_job_initiators'");
      await client.executeMultiple(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
      if (!activeStates) await client.execute(pauseOverflowRecipients);
      if (!initiators) await client.batch(pauseUnattributedMailings, 'write');
    } catch (error) {
      client.close();
      throw error;
    }
  } else {
    client = openTursoClient(env);
  }

  const database = databaseQueries(client, { local });
  const transportFactory = config.previewMail ? previewTransport : (email, password) => smtpTransport(config.smtp, email, password);
  const service = createService(database, config, transportFactory);
  const localQueue = enqueueMailing ? null : localMailingQueue(service.sendBatch, service.noteQueueFailure);
  return {
    origin: config.origin,
    handler: createHandler({ database, config, transportFactory, service, enqueueMailing: enqueueMailing ?? localQueue.enqueue }),
    sendBatch: service.sendBatch,
    noteQueueFailure: service.noteQueueFailure,
    close() {
      localQueue?.close();
      client.close();
    }
  };
}
