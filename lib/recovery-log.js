export const recordPasswordRecovery = async (database, email, { reason = '', linkGenerated = false, detail = '' } = {}) => {
    try {
        await database.query(`INSERT INTO password_recovery_log (email, reason, link_generated, detail) VALUES (NULLIF(?, ''), ?, ?, NULLIF(?, ''))`,
            [email ?? '', reason, Number(linkGenerated), detail ?? '']);
    } catch (error) {
        const { code = '', name = 'Error' } = error;

        process.stderr.write(`Password recovery log write failed ${code || name}\n`);
    }
};

export const exportPasswordRecoveryLog = async (database) => {
    const { rows: [{ last_id: snapshotId = 0 } = {}] = [] }
        = await database.query('SELECT COALESCE(max(id), 0) AS last_id FROM password_recovery_log');
    const encoder = new TextEncoder();
    let cursor = 0;

    return new ReadableStream({
        start(controller) {
            controller.enqueue(encoder.encode('{"version":1,"events":[\n'));
        },
        async pull(controller) {
            const { rows = [] } = await database.query(
                `SELECT id, requested_at, email, reason, link_generated, detail FROM password_recovery_log
                  WHERE id > ? AND id <= ? ORDER BY id LIMIT 128`, [cursor, snapshotId]);

            if (!rows.length) {
                controller.enqueue(encoder.encode('\n]}\n'));
                controller.close();

                return;
            }

            const events = rows.map(({ id = 0, requested_at = 0, link_generated = 0, ...event } = {}) => ({
                id, requested_at: new Date(requested_at * 1000).toISOString(), ...event, link_generated: Boolean(link_generated)
            }));
            const serialized = events.map(event => JSON.stringify(event));
            const separator = cursor ? ',\n' : '';
            const { id: lastId = 0 } = rows.at(-1);

            cursor = lastId;
            controller.enqueue(encoder.encode(separator + serialized.join(',\n')));
        }
    });
};
