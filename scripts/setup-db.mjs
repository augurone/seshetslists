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

export function requirePersistentDeploymentDatabase(hostname, deploymentId) {
  const branchId = /^dpl-([a-z0-9]+)-vercel-icfg-[^.]+\..+\.turso\.io$/.exec(hostname)?.[1];
  if (branchId && deploymentId?.toLowerCase().startsWith(`dpl_${branchId}`)) {
    throw new Error('Turso supplied a database created for this deployment. Disable automatic database branching and configure TURSO_DATABASE_URL and TURSO_AUTH_TOKEN for a persistent database.');
  }
}

function missingSchemaObjects(expected, live) {
  const existing = new Map(live.map(object => [object.name, object]));
  const changed = expected.filter(({ name, type, sql }) => {
    const object = existing.get(name);
    return object && (object.type !== type || object.sql !== sql);
  });
  if (changed.length) {
    throw new Error(`Existing Turso schema needs a migration for: ${changed.map(object => object.name).join(', ')}.`);
  }
  return expected.filter(({ name }) => !existing.has(name));
}

async function installMissingSchema(client, expected) {
  const tx = await client.transaction('write');
  try {
    // Recheck under the write lock so a concurrent build can finish setup first.
    const missing = missingSchemaObjects(expected, (await tx.execute(schemaObjects)).rows);
    if (!missing.length) return [];
    const statements = missing.map(object => object.sql);
    if (missing.some(object => object.name === 'inactive_recipients')) statements.push(pauseOverflowRecipients);
    if (missing.some(object => object.name === 'mailing_job_initiators')) statements.push(...pauseUnattributedMailings);
    await tx.batch(statements);
    const remaining = missingSchemaObjects(expected, (await tx.execute(schemaObjects)).rows);
    if (remaining.length) throw new Error(`Turso schema setup did not create: ${remaining.map(object => object.name).join(', ')}.`);
    await tx.commit();
    return missing.map(object => object.name);
  } finally {
    tx.close();
  }
}

export async function applyMissingSchema(client, schema) {
  const template = createClient({ url: 'file::memory:' });
  try {
    await template.executeMultiple(schema);
    const { rows: expected } = await template.execute(schemaObjects);
    for (let attempt = 0; ; attempt++) {
      try {
        const { rows: live } = await client.execute(schemaObjects);
        if (!missingSchemaObjects(expected, live).length) return [];
        return await installMissingSchema(client, expected);
      } catch (error) {
        if (attempt === 6 || !/^SQLITE_BUSY(?:_|$)/.test(error.code ?? '')) throw error;
        await delay(100 * 2 ** attempt);
      }
    }
  } finally {
    template.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const schema = await readFile(new URL('../lib/schema.sql', import.meta.url), 'utf8');
  const env = loadEnvironment('production');
  const client = openTursoClient(env);
  try {
    const hostname = new URL(env.TURSO_DATABASE_URL).hostname;
    console.log(`Checking Turso schema on ${hostname}.`);
    requirePersistentDeploymentDatabase(hostname, env.VERCEL_DEPLOYMENT_ID);
    const created = await applyMissingSchema(client, schema);
    console.log(created.length ? `Created Turso schema objects: ${created.join(', ')}.` : 'Turso schema is up to date.');
  } finally {
    client.close();
  }
}
