import {
  applyRestoredRecipientLimits, backupManifest, checkBackupReferences, clearBackupTarget, prepareBackupRecord,
  requireEmptyBackupTarget, restoreColumns, tableNames, withOptionalBackupTables
} from './backup.js';
import { requireId } from './list-access.js';
import { RequestError } from './security.js';

export const backupBatchBytes = 1_000_000;
const maxUploadBytes = 72 * 1024 * 1024;
const sessionExpiry = 'unixepoch() + 3600';

async function activeJob(client, id, owner) {
  const { rows: [job] } = await client.query(`SELECT id, owner, manifest, bytes, completed
    FROM backup_restore_job WHERE slot = 1 AND expires_at > unixepoch()`);
  if (job?.id !== id || job.owner !== owner) throw new RequestError(409, 'This restore session has expired or is no longer active.');
  return job;
}

async function receivedRows(client) {
  const { rows } = await client.query('SELECT table_name, count(*) AS count FROM backup_restore_rows GROUP BY table_name');
  return Object.fromEntries(rows.map(row => [row.table_name, row.count]));
}

function copyTable(table) {
  const names = restoreColumns(table);
  const fields = names.map(name => name === 'data' ? 'image' : `json_extract(record, '$.${name}')`);
  return { sql: `INSERT INTO ${table} (${names.join(', ')})
    SELECT ${fields.join(', ')} FROM backup_restore_rows WHERE table_name = ? ORDER BY position`, args: [table] };
}

export function backupUpload(database, action, input, actor, requestBytes) {
  const id = requireId(input.id);
  const owner = actor.id ?? 'primary';

  return database.transaction(async client => {
    if (action === 'start-backup-restore') {
      const manifest = backupManifest(input, count => Number.isSafeInteger(count) && count >= 0 && count <= 500_000, 0);
      const { rows: [job] } = await client.query(`SELECT id, owner, manifest, completed FROM backup_restore_job
        WHERE slot = 1 AND expires_at > unixepoch()`);
      const counts = JSON.stringify(input.tables);
      if (job?.id === id && job.owner === owner) {
        const previous = withOptionalBackupTables(JSON.parse(job.manifest), 0);
        if (tableNames.every(table => previous[table] === manifest[table])) return { id };
      }
      if (job && !job.completed) throw new RequestError(409, 'A backup restore is already in progress.');
      await requireEmptyBackupTarget(client);
      await client.batch([
        'DELETE FROM backup_restore_rows',
        'DELETE FROM backup_restore_job',
        { sql: `INSERT INTO backup_restore_job (slot, id, owner, manifest, expires_at) VALUES (1, ?, ?, ?, ${sessionExpiry})`,
          args: [id, owner, counts] }
      ]);
      return { id };
    }

    const job = await activeJob(client, id, owner);
    const manifest = JSON.parse(job.manifest);
    const expected = withOptionalBackupTables(manifest, 0);
    if (action === 'cancel-backup-restore') {
      if (!job.completed) await client.batch(['DELETE FROM backup_restore_rows', 'DELETE FROM backup_restore_job']);
      return { cancelled: !job.completed };
    }
    if (action === 'finish-backup-restore' && job.completed) return { restored: expected };

    if (action === 'stage-backup-rows') {
      const { table, start, records } = input;
      if (job.completed || !tableNames.includes(table) || !Number.isSafeInteger(start) || start < 0 ||
          !Array.isArray(records) || !records.length || records.length > 200 || start + records.length > expected[table]) {
        throw new RequestError(400, 'Invalid backup batch.');
      }
      const { rows: [current] } = await client.query('SELECT count(*) AS count FROM backup_restore_rows WHERE table_name = ?', [table]);
      if (start + records.length <= current.count) return { received: current.count };
      if (start !== current.count) throw new RequestError(409, 'This backup batch arrived out of order.');
      if (job.bytes + requestBytes > maxUploadBytes) throw new RequestError(413, 'This backup exceeds the web restore size limit.');

      const attachmentCounts = new Map();
      if (table === 'mailing_html') {
        const counts = await receivedRows(client);
        if ((counts.mailing_attachments ?? 0) !== expected.mailing_attachments) {
          throw new RequestError(409, 'Upload the backup images before the message HTML.');
        }
        const { rows } = await client.query(`SELECT image_mailing_id, count(*) AS count FROM backup_restore_rows
          WHERE image_mailing_id IN (SELECT value FROM json_each(?)) GROUP BY image_mailing_id`,
        [JSON.stringify(records.map(record => record?.mailing_id))]);
        for (const row of rows) attachmentCounts.set(row.image_mailing_id, row.count);
      }

      const statements = records.map((source, index) => {
        const { data: image = null, ...record } = prepareBackupRecord(table, source, attachmentCounts.get(source?.mailing_id) ?? 0);
        return {
          sql: 'INSERT INTO backup_restore_rows (table_name, position, record, image, image_mailing_id) VALUES (?, ?, ?, ?, ?)',
          args: [table, start + index, JSON.stringify(record), image, image ? record.mailing_id : null]
        };
      });
      statements.push({ sql: `UPDATE backup_restore_job SET bytes = bytes + ?, expires_at = ${sessionExpiry} WHERE slot = 1`, args: [requestBytes] });
      await client.batch(statements);
      return { received: current.count + records.length };
    }

    const received = await receivedRows(client);
    if (tableNames.some(table => (received[table] ?? 0) !== expected[table])) {
      throw new RequestError(409, 'The backup is incomplete. Upload every batch before restoring.');
    }

    await requireEmptyBackupTarget(client);
    try {
      await client.batch([...clearBackupTarget, ...tableNames.map(copyTable)]);
      await checkBackupReferences(client);
      await applyRestoredRecipientLimits(client, Object.hasOwn(manifest, 'inactive_recipients'));
      await client.batch([
        'DELETE FROM backup_restore_rows',
        `UPDATE backup_restore_job SET completed = 1, expires_at = ${sessionExpiry} WHERE slot = 1`
      ]);
    } catch (error) {
      if (error.code?.startsWith('SQLITE_CONSTRAINT')) {
        throw new RequestError(400, 'The backup contains invalid, duplicate, or missing records.');
      }
      throw error;
    }
    return { restored: expected };
  });
}
