import {
    applyRestoredRecipientLimits, backupMailingId, backupManifest, checkBackupReferences, clearBackupTarget, prepareBackupRecord,
    requireEmptyBackupTarget, restoreColumns, tableNames, withOptionalBackupTables
} from './backup.js';
import { requireId } from './list-access.js';
import { requestError } from './security.js';

export const backupBatchBytes = 1_000_000;
const maxUploadBytes = 72 * 1024 * 1024;
const sessionExpiry = 'unixepoch() + 3600';

const getJob = async (client) => {
    const { rows: [job = {}] = [] } = await client.query(`SELECT id, owner, manifest, bytes, completed
        FROM backup_restore_job WHERE slot = 1 AND expires_at > unixepoch()`);

    return job;
};

const activeJob = async (client, id, owner) => {
    const job = await getJob(client);
    const { id: activeId = '', owner: jobOwner = '' } = job;

    if (activeId !== id || jobOwner !== owner) throw requestError(409, 'This restore session has expired or is no longer active.');

    return job;
};

const receivedRows = async (client) => {
    const { rows = [] } = await client.query('SELECT table_name, count(*) AS count FROM backup_restore_rows GROUP BY table_name');

    return Object.fromEntries(rows.map(({ table_name: table = '', count = 0 } = {}) => [table, count]));
};

const copyTable = (table) => {
    const names = restoreColumns(table);
    const fields = names.map(name => name === 'data' ? 'image' : `json_extract(record, '$.${name}')`);

    return { sql: `INSERT INTO ${table} (${names.join(', ')})
        SELECT ${fields.join(', ')} FROM backup_restore_rows WHERE table_name = ? ORDER BY position`, args: [table] };
};

const tableCount = (counts, table) => {
    const { [table]: count = 0 } = counts;

    return count;
};

const sameManifest = ({ manifest = '{}' } = {}, counts = {}) => {
    const previous = withOptionalBackupTables(JSON.parse(manifest), 0);

    return tableNames.every(table => tableCount(previous, table) === tableCount(counts, table));
};

const startUpload = async (client, input, id, owner) => {
    const manifest = backupManifest(input, count => Number.isSafeInteger(count) && count >= 0 && count <= 500_000, 0);
    const job = await getJob(client);
    const { id: activeId = '', owner: jobOwner = '', completed = false } = job;

    if (activeId === id && jobOwner === owner && sameManifest(job, manifest)) return { id };

    if (activeId && !completed) throw requestError(409, 'A backup restore is already in progress.');

    await requireEmptyBackupTarget(client);

    const { tables = {} } = input;

    await client.batch([
        'DELETE FROM backup_restore_rows',
        'DELETE FROM backup_restore_job',
        { sql: `INSERT INTO backup_restore_job (slot, id, owner, manifest, expires_at) VALUES (1, ?, ?, ?, ${sessionExpiry})`,
            args: [id, owner, JSON.stringify(tables)] }
    ]);

    return { id };
};

const countUploadedImages = async (client, table, records = [], { mailing_attachments: expected = 0 } = {}) => {
    if (!['mailing_html', 'mailing_portable_text'].includes(table)) return new Map();

    const { mailing_attachments: received = 0 } = await receivedRows(client);

    if (received !== expected) throw requestError(409, 'Upload the backup images before the message content.');

    const ids = records.map(record => backupMailingId(record ?? {}));
    const { rows = [] } = await client.query(`SELECT image_mailing_id, count(*) AS count FROM backup_restore_rows
        WHERE image_mailing_id IN (SELECT value FROM json_each(?)) GROUP BY image_mailing_id`, [JSON.stringify(ids)]);

    return new Map(rows.map(({ image_mailing_id: id = '', count = 0 } = {}) => [id, count]));
};

const stageStatement = (table, position, source, attachmentCounts) => {
    const count = attachmentCounts.get(backupMailingId(source ?? {})) ?? 0;
    const { data: image = false, ...record } = prepareBackupRecord(table, source, count);

    const args = [table, position, JSON.stringify(record)];

    if (!image) {
        return { sql: 'INSERT INTO backup_restore_rows (table_name, position, record) VALUES (?, ?, ?)', args };
    }

    return {
        sql: 'INSERT INTO backup_restore_rows (table_name, position, record, image, image_mailing_id) VALUES (?, ?, ?, ?, ?)',
        args: [...args, image, backupMailingId(record)]
    };
};

const stageRows = async (client, { table = '', start = -1, records = [] } = {}, { completed = false, bytes = 0 } = {}, expected = {}, requestBytes = 0) => {
    if (completed || !tableNames.includes(table) || !Number.isSafeInteger(start) || start < 0 || !Array.isArray(records) || !records.length || records.length > 200) {
        throw requestError(400, 'Invalid backup batch.');
    }

    const next = start + records.length;

    if (next > tableCount(expected, table)) throw requestError(400, 'Invalid backup batch.');

    const { rows: [{ count: current = 0 } = {}] = [] } = await client.query('SELECT count(*) AS count FROM backup_restore_rows WHERE table_name = ?', [table]);

    if (next <= current) return { received: current };

    if (start !== current) throw requestError(409, 'This backup batch arrived out of order.');

    if (bytes + requestBytes > maxUploadBytes) throw requestError(413, 'This backup exceeds the web restore size limit.');

    const attachmentCounts = await countUploadedImages(client, table, records, expected);
    const statements = records.map((source, index) => stageStatement(table, start + index, source, attachmentCounts));

    await client.batch([...statements, {
        sql: `UPDATE backup_restore_job SET bytes = bytes + ?, expires_at = ${sessionExpiry} WHERE slot = 1`,
        args: [requestBytes]
    }]);

    return { received: next };
};

const cancelUpload = async (client, completed) => {
    if (!completed) await client.batch(['DELETE FROM backup_restore_rows', 'DELETE FROM backup_restore_job']);

    return { cancelled: !completed };
};

const finishUpload = async (client, manifest, expected) => {
    const received = await receivedRows(client);

    if (tableNames.some(table => tableCount(received, table) !== tableCount(expected, table))) {
        throw requestError(409, 'The backup is incomplete. Upload every batch before restoring.');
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
        const { code = '' } = error;

        if (code.startsWith('SQLITE_CONSTRAINT')) throw requestError(400, 'The backup contains invalid, duplicate, or missing records.');

        throw error;
    }

    return { restored: expected };
};

export const backupUpload = (database, action, input, { id: actorId = '' } = {}, requestBytes = 0) => {
    const { id: session = '' } = input;
    const id = requireId(session);
    const owner = actorId || 'primary';

    return database.transaction(async (client) => {
        if (action === 'start-backup-restore') return startUpload(client, input, id, owner);

        const job = await activeJob(client, id, owner);
        const { completed = false, manifest: stored = '{}' } = job;
        const manifest = JSON.parse(stored);
        const expected = withOptionalBackupTables(manifest, 0);

        if (action === 'cancel-backup-restore') return cancelUpload(client, completed);

        if (action === 'stage-backup-rows') return stageRows(client, input, job, expected, requestBytes);

        if (action === 'finish-backup-restore' && completed) return { restored: expected };

        return finishUpload(client, manifest, expected);
    });
};
