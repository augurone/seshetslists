export async function recordPasswordRecovery(database, email, { reason, linkGenerated = false, detail = null }) {
  try {
    await database.query('INSERT INTO password_recovery_log (email, reason, link_generated, detail) VALUES (?, ?, ?, ?)',
      [email, reason, Number(linkGenerated), detail]);
  } catch (error) {
    console.error('Password recovery log write failed', error.code ?? error.name);
  }
}

export async function exportPasswordRecoveryLog(database) {
  const { rows: [snapshot] } = await database.query('SELECT COALESCE(max(id), 0) AS last_id FROM password_recovery_log');
  const encoder = new TextEncoder();
  let cursor = 0;
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('{"version":1,"events":[\n'));
    },
    async pull(controller) {
      const { rows } = await database.query(
        `SELECT id, requested_at, email, reason, link_generated, detail FROM password_recovery_log
          WHERE id > ? AND id <= ? ORDER BY id LIMIT 128`, [cursor, snapshot.last_id]);
      if (!rows.length) {
        controller.enqueue(encoder.encode('\n]}\n'));
        controller.close();
        return;
      }
      const events = rows.map(({ id, requested_at, link_generated, ...event }) => ({
        id, requested_at: new Date(requested_at * 1000).toISOString(), ...event, link_generated: Boolean(link_generated)
      }));
      const separator = cursor ? ',\n' : '';
      cursor = rows.at(-1).id;
      controller.enqueue(encoder.encode(separator + events.map(event => JSON.stringify(event)).join(',\n')));
    }
  });
}
