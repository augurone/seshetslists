import { readFile } from 'node:fs/promises';

import { restoreBackup } from '../lib/backup.js';
import { databaseQueries, openTursoClient } from '../lib/db.js';
import { loadEnvironment } from '../lib/environment.js';

const { argv = [] } = process;
const args = argv.slice(2);
const file = args.find(argument => argument !== '--local');

if (!file) throw new Error('Usage: npm run db:restore -- /path/to/backup.json [--local]');

const local = args.includes('--local');
const env = loadEnvironment(local ? 'local' : 'production');
const { TURSO_DATABASE_URL: databaseUrl = '' } = env;

if (local && !databaseUrl.startsWith('file:')) throw new Error('Set TURSO_DATABASE_URL to the new file: database for local restore.');

const backup = JSON.parse(await readFile(file, 'utf8'));
const client = local ? (await import('@libsql/client')).createClient({ url: databaseUrl, concurrency: 1 }) : openTursoClient(env);

try {
    await client.execute('PRAGMA foreign_keys = ON');
    await client.executeMultiple(await readFile(new URL('../lib/schema.sql', import.meta.url), 'utf8'));
    const { restored: { lists = 0, recipients = 0, mailings = 0 } = {} } = await restoreBackup(databaseQueries(client, { local }), backup);

    process.stdout.write(`Restored ${lists} lists, ${recipients} memberships, and ${mailings} mailings.\n`);
} finally {
    client.close();
}
