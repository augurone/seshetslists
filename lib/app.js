import { readFile } from 'node:fs/promises';
import { databaseQueries, openTursoClient } from './db.js';
import { isHostedVercel } from './environment.js';
import { createHandler } from './handler.js';
import { dreamHostTransport, previewTransport } from './mail.js';
import { readConfig } from './security.js';

export async function createApp(env, runtime = process.env) {
  const config = readConfig(env, runtime);
  const mailTransport = env.MAIL_TRANSPORT ?? 'smtp';
  if (mailTransport !== 'smtp' && mailTransport !== 'preview') {
    throw new Error('Set MAIL_TRANSPORT to smtp or preview.');
  }
  config.previewMail = mailTransport === 'preview';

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
      await client.executeMultiple(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
    } catch (error) {
      client.close();
      throw error;
    }
  } else {
    client = openTursoClient(env);
  }

  return {
    origin: config.origin,
    handler: createHandler({
      database: databaseQueries(client, { local }),
      config,
      transportFactory: config.previewMail ? previewTransport : dreamHostTransport
    }),
    close: () => client.close()
  };
}
