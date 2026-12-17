import { readFile } from 'node:fs/promises';
import { restoreBackup } from '../lib/backup.js';
import { databaseQueries, openTursoClient } from '../lib/db.js';
import { loadEnvironment } from '../lib/environment.js';

const args = process.argv.slice(2);
const file = args.find(argument => argument !== '--local');
if (!file) throw new Error('Usage: npm run db:restore -- /path/to/backup.json [--local]');
const local = args.includes('--local');
const env = loadEnvironment(local ? 'local' : 'production');
if (local && !env.TURSO_DATABASE_URL?.startsWith('file:')) throw new Error('Set TURSO_DATABASE_URL to the new file: database for local restore.');
const backup = JSON.parse(await readFile(file, 'utf8'));
const client = local ? (await import('@libsql/client')).createClient({ url: env.TURSO_DATABASE_URL, concurrency: 1 }) : openTursoClient(env);
try {
  await client.execute('PRAGMA foreign_keys = ON');
  await client.executeMultiple(await readFile(new URL('../lib/schema.sql', import.meta.url), 'utf8'));
  const { restored } = await restoreBackup(databaseQueries(client, { local }), backup);
  console.log(`Restored ${restored.lists} lists, ${restored.recipients} memberships, and ${restored.mailings} mailings.`);
} finally {
  client.close();
}
