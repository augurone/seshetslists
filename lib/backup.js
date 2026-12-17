import { randomUUID } from 'node:crypto';
import { formatMessage } from './message-content.js';
import { pauseOverflowRecipients, storedRecipientLimit } from './recipient-limits.js';
import { RequestError } from './security.js';

const format = 'seshets-lists';
const version = 1;
const tables = {
  senders: 'email paused_until',
  admin_accounts: 'id email name password_hash removed_at created_at',
  app_coowner: 'slot admin_id',
  lists: 'id name description sender_email reply_to public_signup created_at',
  list_administration: 'list_id created_by admin_id',
  list_coadmins: 'list_id admin_id',
  emails: 'id address',
  recipients: 'id list_id email_id nonce status invited_at invite_sent_at confirmed_at confirmed_ip created_at',
  public_signup_memberships: 'recipient_id',
  inactive_recipients: 'recipient_id',
  mailings: 'id list_id list_name sender_email reply_to subject body created_at notice',
  mailing_html: 'mailing_id html',
  mailing_attachments: 'id mailing_id position name type data',
  deliveries: 'id mailing_id recipient_id status',
  smtp_attempts: 'sender_email attempted_at'
};
export const tableNames = Object.keys(tables);
export const columnsFor = table => tables[table].split(' ');
export const restoreColumns = table => table === 'admin_accounts' ? [...columnsFor(table), 'session_version'] : columnsFor(table);

export async function purgeDatabase(database) {
  await database.transaction(async client => {
    const { rows: [mailing] } = await client.query('SELECT id FROM mailings WHERE lease_until > unixepoch() LIMIT 1');
    if (mailing) throw new RequestError(409, 'A mailing is sending. Wait for it to finish before purging the database.');

    // The backup table order follows foreign key dependencies. Delete the dependent rows first.
    await client.batch([
      'DELETE FROM mailing_job_initiators',
      'DELETE FROM mailing_jobs',
      ...tableNames.toReversed().map(table => `DELETE FROM ${table}`),
      'DELETE FROM request_attempts',
      'DELETE FROM password_recovery_log',
      'DELETE FROM backup_restore_rows',
      'DELETE FROM backup_restore_job'
    ]);
  });
  return { purged: true };
}

export const withOptionalBackupTables = (tables, empty) => ({ public_signup_memberships: empty, inactive_recipients: empty, ...tables });

export function backupManifest(input, valueIsValid, emptyTable) {
  const tables = withOptionalBackupTables(input?.tables, emptyTable);
  if (input?.format !== format || input.version !== version || !input.tables || typeof input.tables !== 'object' ||
      Object.keys(tables).length !== tableNames.length || !tableNames.every(table => valueIsValid(tables[table]))) {
    throw new RequestError(400, 'Choose a supported Seshet’s Lists JSON backup.');
  }
  return tables;
}

export function exportBackup(database) {
  const stream = new TransformStream();
  const writer = stream.writable.getWriter();
  const encoder = new TextEncoder();
  const write = value => writer.write(encoder.encode(value));

  async function exportData() {
    try {
      await database.snapshot(async client => {
        await write(`{"format":"${format}","version":${version},"exported_at":"${new Date().toISOString()}","tables":{`);
        for (const [index, table] of tableNames.entries()) {
          const columns = columnsFor(table);
          await write(`${index ? ',' : ''}\n"${table}":[`);
          let cursor = null;
          let first = true;
          for (;;) {
            const { rows } = await client.query(`SELECT rowid AS backup_rowid, ${columns.join(', ')} FROM ${table}
              WHERE (?1 IS NULL OR rowid > ?1) ORDER BY rowid LIMIT ${table === 'mailing_attachments' ? 4 : 32}`, [cursor]);
            if (!rows.length) break;
            for (const row of rows) {
              cursor = row.backup_rowid;
              const record = Object.fromEntries(columns.map(column => [column, row[column]]));
              if (table === 'mailing_attachments') record.data = Buffer.from(record.data).toString('base64');
              await write(`${first ? '' : ','}\n${JSON.stringify(record)}`);
              first = false;
            }
          }
          await write('\n]');
        }
        await write('\n}}\n');
      });
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => {});
    }
  }
  void exportData();
  return stream.readable;
}

function attachmentBytes(value) {
  if (typeof value !== 'string' || !/^[a-z0-9+/]*={0,2}$/i.test(value) || value.length > 700_000) {
    throw new RequestError(400, 'The backup contains invalid image data.');
  }
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.toString('base64') !== value) throw new RequestError(400, 'The backup contains invalid image data.');
  return bytes;
}

export function prepareBackupRecord(table, source, attachmentCount) {
  const columns = columnsFor(table);
  if (!source || typeof source !== 'object' || Object.keys(source).length !== columns.length ||
      !columns.every(column => Object.hasOwn(source, column) &&
        (source[column] === null || typeof source[column] === 'string' || Number.isSafeInteger(source[column])))) {
    throw new RequestError(400, `Invalid records in ${table}.`);
  }
  const record = { ...source };
  if (table === 'admin_accounts') record.session_version = randomUUID();
  if (table === 'mailing_attachments') record.data = attachmentBytes(record.data);
  if (table === 'mailing_html') {
    if (typeof record.html !== 'string') throw new RequestError(400, 'The backup contains invalid message content.');
    record.html = formatMessage(record.html, attachmentCount, { appendImages: false }).html;
  }
  if (table === 'deliveries' && record.status === 'sending') record.status = 'unknown';
  return record;
}

export async function requireEmptyBackupTarget(client) {
  const { rows: [state] } = await client.query(`SELECT EXISTS(SELECT 1 FROM lists) OR EXISTS(SELECT 1 FROM emails)
    OR EXISTS(SELECT 1 FROM admin_accounts) AS occupied`);
  if (state.occupied) throw new RequestError(409, 'Restore into an empty database.');
}

export const clearBackupTarget = ['DELETE FROM smtp_attempts', 'DELETE FROM senders', 'DELETE FROM request_attempts'];

export async function checkBackupReferences(client) {
  const { rows: violations } = await client.query('PRAGMA foreign_key_check');
  if (violations.length) throw new RequestError(400, 'The backup contains records with missing references.');
}

export async function applyRestoredRecipientLimits(client, hasActiveStates) {
  const { rows } = await client.query('SELECT list_id FROM recipients GROUP BY list_id HAVING count(*) > ?1 LIMIT 1', [storedRecipientLimit]);
  if (rows.length) throw new RequestError(400, 'The backup contains a list with too many stored addresses.');
  if (!hasActiveStates) await client.query(pauseOverflowRecipients);
}

export async function restoreBackup(database, backup) {
  const tables = backupManifest(backup, Array.isArray, []);
  const attachmentCounts = new Map();
  for (const file of tables.mailing_attachments) {
    attachmentCounts.set(file?.mailing_id, (attachmentCounts.get(file?.mailing_id) ?? 0) + 1);
  }
  return database.transaction(async client => {
    await requireEmptyBackupTarget(client);
    for (const statement of clearBackupTarget) await client.query(statement);
    const restored = {};
    for (const table of tableNames) {
      const names = restoreColumns(table);
      for (const source of tables[table]) {
        const record = prepareBackupRecord(table, source, attachmentCounts.get(source?.mailing_id) ?? 0);
        await client.query(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, names.map(name => record[name]));
      }
      restored[table] = tables[table].length;
    }
    await checkBackupReferences(client);
    await applyRestoredRecipientLimits(client, Object.hasOwn(backup.tables, 'inactive_recipients'));
    return { restored };
  });
}
