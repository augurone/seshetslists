import { createClient } from '@libsql/client/web';

export const openTursoClient = ({ TURSO_DATABASE_URL: url = '', TURSO_AUTH_TOKEN: authToken = '' } = {}) => {
    if (!url || !authToken) throw new Error('Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN.');

    return createClient({ url: url.replace(/^libsql:/i, 'https:'), authToken });
};

export const placeholders = (values = []) => values.map(() => '?').join(', ');

const query = async (connection, sql = '', args = []) => {
    const { rows = [], rowsAffected: rowCount = 0 } = await connection.execute({ sql, args });

    return { rows, rowCount };
};

const settle = async (result) => {
    try {
        await result;

        return true;
    } catch {
        // The caller receives the rejection. The next operation can still run.
        return false;
    }
};

// Keep a complete transaction together, including the wait for commit.
// Use one queue per database consumer that needs a single writer.
export const serializedDatabase = (database) => {
    let pending = Promise.resolve();

    const run = (work) => {
        if (typeof work !== 'function') throw new TypeError('A database operation must be a function.');

        const previous = pending;
        const execute = async () => {
            await previous;

            return work();
        };
        const result = execute();

        pending = settle(result);

        return result;
    };

    return {
        query: (sql, args) => run(() => database.query(sql, args)),
        transaction: work => run(() => database.transaction(work)),
        snapshot: work => run(() => database.snapshot(work))
    };
};

export const databaseQueries = (client, { local = false } = {}) => {
    const transaction = async (mode = 'read', work) => {
        if (typeof work !== 'function') throw new TypeError('A transaction must be a function.');

        const tx = await client.transaction(mode);

        try {
            const result = await work({ query: (sql, args) => query(tx, sql, args), batch: statements => tx.batch(statements) });

            await tx.commit();

            return result;
        } finally {
            tx.close();
        }
    };

    const database = {
        query: (sql, args) => query(client, sql, args),
        transaction: work => transaction('write', work),
        snapshot: work => transaction('read', work)
    };

    return local ? serializedDatabase(database) : database;
};
