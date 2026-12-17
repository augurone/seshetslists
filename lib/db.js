import { createClient } from '@libsql/client/web';

export function openTursoClient(env) {
  const url = env.TURSO_DATABASE_URL;
  const authToken = env.TURSO_AUTH_TOKEN;
  if (!url || !authToken) throw new Error('Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN.');
  return createClient({ url: url.replace(/^libsql:/i, 'https:'), authToken });
}

export function databaseQueries(client, { local = false } = {}) {
  let pending = Promise.resolve();

  function run(work) {
    if (!local) return work();
    // The local in-memory database has one connection. Keep it available for the whole transaction.
    const result = pending.then(work);
    pending = result.catch(() => {});
    return result;
  }

  async function query(connection, sql, args) {
    const { rows, rowsAffected } = await connection.execute({ sql, args });
    return { rows, rowCount: rowsAffected };
  }

  function transaction(mode, work) {
    return run(async () => {
      const tx = await client.transaction(mode);
      try {
        const result = await work({ query: (sql, args = []) => query(tx, sql, args), batch: statements => tx.batch(statements) });
        await tx.commit();
        return result;
      } finally {
        tx.close();
      }
    });
  }

  return {
    query: (sql, args = []) => run(() => query(client, sql, args)),
    transaction: work => transaction('write', work),
    snapshot: work => transaction('read', work)
  };
}
