import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import { openTursoClient } from '../lib/db.js';
import { loadEnvironment } from '../lib/environment.js';
import { pauseOverflowRecipients } from '../lib/recipient-limits.js';

const schemaObjects = `SELECT name, type, sql FROM sqlite_schema
  WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY rowid`;

export function requirePersistentDeploymentDatabase(hostname, deploymentId) {
  const branchId = /^dpl-([a-z0-9]+)-vercel-icfg-[^.]+\..+\.turso\.io$/.exec(hostname)?.[1];
  if (branchId && deploymentId?.toLowerCase().startsWith(`dpl_${branchId}`)) {
    throw new Error('Turso supplied a database created for this deployment. Disable automatic database branching and configure TURSO_DATABASE_URL and TURSO_AUTH_TOKEN for a persistent database.');
  }
}

export async function applyMissingSchema(client, schema) {
  const template = createClient({ url: 'file::memory:' });
  try {
    await template.executeMultiple(schema);
    const [expected, live] = await Promise.all([template.execute(schemaObjects), client.execute(schemaObjects)]);
    const existing = new Map(live.rows.map(object => [object.name, object]));
    const changed = expected.rows.filter(({ name, type, sql }) => {
      const object = existing.get(name);
      return object && (object.type !== type || object.sql !== sql);
    });
    if (changed.length) {
      throw new Error(`Existing Turso schema needs a migration for: ${changed.map(object => object.name).join(', ')}.`);
    }
    const missing = expected.rows.filter(({ name }) => !existing.has(name));
    if (missing.length) {
      const statements = missing.map(object => object.sql);
      if (missing.some(object => object.name === 'inactive_recipients')) statements.push(pauseOverflowRecipients);
      await client.batch(statements, 'write');
    }
    return missing.map(object => object.name);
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
