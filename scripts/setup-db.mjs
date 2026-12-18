import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { createClient } from '@libsql/client';

import { openTursoClient } from '../lib/db.js';
import { loadEnvironment } from '../lib/environment.js';
import { pauseUnattributedMailings } from '../lib/mailing-queue.js';
import { pauseOverflowRecipients } from '../lib/recipient-limits.js';

const schemaObjects = `SELECT name, type, sql FROM sqlite_schema
    WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY rowid`;

export const requirePersistentDeploymentDatabase = (hostname = '', deploymentId = '') => {
    const match = /^dpl-([a-z0-9]+)-vercel-icfg-[^.]+\..+\.turso\.io$/.exec(hostname);
    const [, branchId = ''] = match ?? [];
    const deployment = (deploymentId ?? '').toLowerCase();

    if (branchId && deployment.startsWith(`dpl_${branchId}`)) {
        throw new Error(
            'Turso supplied a database created for this deployment. Disable automatic database branching and configure TURSO_DATABASE_URL and TURSO_AUTH_TOKEN for a persistent database.'
        );
    }
};

const names = (rows = []) => rows.map(({ name = '' } = {}) => name);

const missingSchemaObjects = (expected = [], live = []) => {
    const existing = new Map(live.map((object) => {
        const { name = '' } = object;

        return [name, object];
    }));
    const changed = expected.filter(({ name = '', type = '', sql = '' } = {}) => {
        const object = existing.get(name);

        if (!object) return false;

        const { type: existingType = '', sql: existingSql = '' } = object;

        return existingType !== type || existingSql !== sql;
    });

    if (changed.length) throw new Error(`Existing Turso schema needs a migration for: ${names(changed).join(', ')}.`);

    return expected.filter(({ name = '' } = {}) => !existing.has(name));
};

const installMissingSchema = async (client, expected = []) => {
    const tx = await client.transaction('write');

    try {
        // Recheck under the write lock so a concurrent build can finish setup first.
        const { rows: live = [] } = await tx.execute(schemaObjects);
        const missing = missingSchemaObjects(expected, live);

        if (!missing.length) return [];

        const created = names(missing);
        const statements = missing.map(({ sql = '' } = {}) => sql);
        const inactive = created.includes('inactive_recipients') ? [pauseOverflowRecipients] : [];
        const initiators = created.includes('mailing_job_initiators') ? pauseUnattributedMailings : [];

        await tx.batch([...statements, ...inactive, ...initiators]);
        const { rows: installed = [] } = await tx.execute(schemaObjects);
        const remaining = missingSchemaObjects(expected, installed);

        if (remaining.length) throw new Error(`Turso schema setup did not create: ${names(remaining).join(', ')}.`);

        await tx.commit();

        return created;
    } finally {
        tx.close();
    }
};

const installWithRetry = async (client, expected = [], attempt = 0) => {
    try {
        const { rows: live = [] } = await client.execute(schemaObjects);

        if (!missingSchemaObjects(expected, live).length) return [];

        return await installMissingSchema(client, expected);
    } catch (error) {
        const { code = '' } = error;

        if (attempt === 6 || !/^SQLITE_BUSY(?:_|$)/.test(code)) throw error;

        await delay(100 * 2 ** attempt);

        return installWithRetry(client, expected, attempt + 1);
    }
};

export const applyMissingSchema = async (client, schema = '') => {
    const template = createClient({ url: 'file::memory:' });

    try {
        await template.executeMultiple(schema);
        const { rows: expected = [] } = await template.execute(schemaObjects);

        return await installWithRetry(client, expected);
    } finally {
        template.close();
    }
};

const { argv: [, entry = ''] = [] } = process;

if (entry && pathToFileURL(entry).href === import.meta.url) {
    const schema = await readFile(new URL('../lib/schema.sql', import.meta.url), 'utf8');
    const env = loadEnvironment('production');
    const { TURSO_DATABASE_URL: url = '', VERCEL_DEPLOYMENT_ID: deployment = '' } = env;
    const client = openTursoClient(env);

    try {
        const { hostname = '' } = new URL(url);

        process.stdout.write(`Checking Turso schema on ${hostname}.\n`);
        requirePersistentDeploymentDatabase(hostname, deployment);

        const created = await applyMissingSchema(client, schema);
        const message = created.length ? `Created Turso schema objects: ${created.join(', ')}.` : 'Turso schema is up to date.';

        process.stdout.write(`${message}\n`);
    } finally {
        client.close();
    }
}
