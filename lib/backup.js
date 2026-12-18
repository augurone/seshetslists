import { randomUUID } from 'node:crypto';

import { sendingLists } from './lists.js';
import { mailingSource } from './mailing-source.js';
import { formatMessage } from './message-content.js';
import { normalizePortableText } from './portable-text-content.js';
import { pauseOverflowRecipients, storedRecipientLimit } from './recipient-limits.js';
import { requestError } from './security.js';

const format = 'seshets-lists';
const version = 1;
const tables = {
    senders: 'email paused_until',
    admin_accounts: 'id email name password_hash removed_at created_at',
    app_coowner: 'slot admin_id',
    lists: 'id name description sender_email reply_to public_signup created_at',
    list_administration: 'list_id created_by admin_id',
    list_coadmins: 'list_id admin_id',
    private_list_rosters: 'list_id',
    emails: 'id address',
    recipients: 'id list_id email_id nonce status invited_at invite_sent_at confirmed_at confirmed_ip created_at',
    public_signup_memberships: 'recipient_id',
    inactive_recipients: 'recipient_id',
    mailings: 'id list_id list_name sender_email reply_to subject body created_at notice',
    mailing_html: 'mailing_id html',
    mailing_attachments: 'id mailing_id position name type data',
    mailing_portable_text: 'mailing_id content asset_keys intent_digest',
    mailing_sources: 'mailing_id system resource_type resource_id publication_id url',
    deliveries: 'id mailing_id recipient_id status',
    smtp_attempts: 'sender_email attempted_at'
};
export const tableNames = Object.keys(tables);
export const columnsFor = (table = '') => {
    const { [table]: columns = '' } = tables;

    return columns.split(' ');
};
export const restoreColumns = (table = '') => {
    const columns = columnsFor(table);

    return table === 'admin_accounts' ? [...columns, 'session_version'] : columns;
};

export const purgeDatabase = async (database) => {
    await database.transaction(async (client) => {
        // Removing or reinviting an admin can delete the job before SMTP returns.
        const { rows: [mailing = false] = [] } = await client.query(`SELECT 1 FROM (${sendingLists})
            UNION ALL SELECT 1 FROM account_mail_jobs WHERE state = 'sending' AND attempted_at >= unixepoch() - 120
            UNION ALL SELECT 1 FROM smtp_receipts WHERE admin_id IS NOT NULL AND status = 'sending'
                AND attempted_at >= unixepoch() - 120 LIMIT 1`);

        if (mailing) throw requestError(409, 'An email is sending. Wait for it to finish before purging the database.');

        // The backup table order follows foreign key dependencies. Delete the dependent rows first.
        const dependentTables = tableNames.toReversed().map(table => `DELETE FROM ${table}`);

        await client.batch([
            'DELETE FROM mailing_job_initiators',
            'DELETE FROM mailing_jobs',
            'DELETE FROM bounce_poll_generation',
            'DELETE FROM bounce_mailboxes',
            'DELETE FROM bounce_notices',
            'DELETE FROM registration_jobs',
            'DELETE FROM registration_mail_log',
            'DELETE FROM smtp_receipts',
            'DELETE FROM account_mail_jobs',
            ...dependentTables,
            'DELETE FROM request_attempts',
            'DELETE FROM password_recovery_log',
            'DELETE FROM backup_restore_rows',
            'DELETE FROM backup_restore_job'
        ]);
    });

    return { purged: true };
};

export const withOptionalBackupTables = (tables = {}, empty) => ({
    public_signup_memberships: empty, inactive_recipients: empty, mailing_portable_text: empty, mailing_sources: empty,
    private_list_rosters: empty, ...tables
});

export const backupManifest = (input, valueIsValid, emptyTable) => {
    const { format: archiveFormat = '', version: archiveVersion = 0, tables: source = false } = input ?? {};

    if (archiveFormat !== format || archiveVersion !== version || !source || typeof source !== 'object' || typeof valueIsValid !== 'function') {
        throw requestError(400, 'Choose a supported Seshet’s Lists JSON backup.');
    }

    const archiveTables = withOptionalBackupTables(source, emptyTable);
    const entries = Object.entries(archiveTables);
    const valid = entries.every(([table = '', value = false] = []) => tableNames.includes(table) && valueIsValid(value));

    if (entries.length !== tableNames.length || !valid) {
        throw requestError(400, 'Choose a supported Seshet’s Lists JSON backup.');
    }

    return archiveTables;
};

const missingCell = Symbol('missing backup column');

const backupCell = (row, column) => {
    const { [column]: value = missingCell } = row;

    if (value === missingCell) throw new TypeError(`A backup record is missing the ${column} column.`);

    return value;
};

const archivedRow = (table, columns, row) => {
    const record = Object.fromEntries(columns.map(column => [column, backupCell(row, column)]));

    if (table !== 'mailing_attachments') return record;

    const { data = [] } = record;
    const bytes = Buffer.from(data);

    return { ...record, data: bytes.toString('base64') };
};

const writeTable = async (client, writer, encoder, table, prefix) => {
    const columns = columnsFor(table);
    const limit = table === 'mailing_attachments' ? 4 : 32;

    await writer.write(encoder.encode(`${prefix}\n"${table}":[`));

    const writePage = async (cursor = []) => {
        const where = cursor.length ? 'WHERE rowid > ?' : '';
        const { rows = [] } = await client.query(`SELECT rowid AS backup_rowid, ${columns.join(', ')} FROM ${table}
            ${where} ORDER BY rowid LIMIT ${limit}`, cursor);

        if (!rows.length) return;

        // The stream provides backpressure. Write rows in order and buffer one page at a time.
        await rows.reduce(async (previous, row, index) => {
            await previous;

            const comma = cursor.length || index ? ',' : '';
            const record = archivedRow(table, columns, row);

            await writer.write(encoder.encode(`${comma}\n${JSON.stringify(record)}`));
        }, Promise.resolve());

        const { backup_rowid: last = 0 } = rows.at(-1);

        await writePage([last]);
    };

    await writePage();
    await writer.write(encoder.encode('\n]'));
};

export const exportBackup = (database) => {
    const { readable = false, writable = false } = new TransformStream();

    if (!readable || !writable) throw new TypeError('Could not open a backup stream.');

    const writer = writable.getWriter();
    const encoder = new TextEncoder();

    const exportData = async () => {
        try {
            await database.snapshot(async (client) => {
                const now = new Date();
                const header = `{"format":"${format}","version":${version},"exported_at":"${now.toISOString()}","tables":{`;

                await writer.write(encoder.encode(header));
                await tableNames.reduce(async (previous, table, index) => {
                    await previous;
                    await writeTable(client, writer, encoder, table, index ? ',' : '');
                }, Promise.resolve());
                await writer.write(encoder.encode('\n}}\n'));
            });
            await writer.close();
        } catch (error) {
            // The reader can cancel the download while a snapshot is being streamed.
            await writer.abort(error).catch(() => false);
        }
    };

    void exportData();

    return readable;
};

const invalidAttachment = () => requestError(400, 'The backup contains invalid image data.');

const attachmentBytes = (value) => {
    if (typeof value !== 'string' || !/^[a-z0-9+/]*={0,2}$/i.test(value) || value.length > 700_000) throw invalidAttachment();

    const bytes = Buffer.from(value, 'base64');

    if (!bytes.length || bytes.toString('base64') !== value) throw invalidAttachment();

    return bytes;
};

const validBackupCell = (row, column) => {
    if (!Object.hasOwn(row, column)) return false;

    const { [column]: value = false } = row;

    return value === null || typeof value === 'string' || Number.isSafeInteger(value);
};

export const backupMailingId = ({ mailing_id = '' } = {}) => mailing_id;

const checkPortableRecord = ({ content = '', asset_keys: keys = '', intent_digest: intent = '' }, attachmentCount) => {
    if (typeof content !== 'string' || typeof keys !== 'string' || !/^[\da-f]{64}$/.test(intent)) {
        throw requestError(400, 'The backup contains invalid Portable Text.');
    }

    try {
        const assetKeys = JSON.parse(keys);

        if (!Array.isArray(assetKeys) || assetKeys.length !== attachmentCount) throw requestError(400, 'The backup contains an invalid asset mapping.');

        normalizePortableText(JSON.parse(content), { assetKeys });
    } catch {
        throw requestError(400, 'The backup contains invalid Portable Text or image references.');
    }
};

export const prepareBackupRecord = (table, source, attachmentCount = 0) => {
    const columns = columnsFor(table);

    if (!source || typeof source !== 'object' || Object.keys(source).length !== columns.length ||
        !columns.every(column => validBackupCell(source, column))) {
        throw requestError(400, `Invalid records in ${table}.`);
    }

    const { data = false, html = false, status = '' } = source;

    if (table === 'admin_accounts') return { ...source, session_version: randomUUID() };

    if (table === 'mailing_attachments') return { ...source, data: attachmentBytes(data) };

    if (table === 'deliveries' && status === 'sending') return { ...source, status: 'unknown' };

    if (table === 'mailing_portable_text') checkPortableRecord(source, attachmentCount);

    if (table === 'mailing_sources') return { ...source, ...mailingSource(source) };

    if (table !== 'mailing_html') return source;

    if (typeof html !== 'string') throw requestError(400, 'The backup contains invalid message content.');

    const { html: sanitized = '' } = formatMessage(html, attachmentCount, { appendImages: false, preserveListStart: true });

    return { ...source, html: sanitized };
};

export const requireEmptyBackupTarget = async (client) => {
    const { rows: [{ occupied = true } = {}] = [] } = await client.query(`SELECT EXISTS(SELECT 1 FROM lists) OR EXISTS(SELECT 1 FROM emails)
        OR EXISTS(SELECT 1 FROM admin_accounts) AS occupied`);

    if (occupied) throw requestError(409, 'Restore into an empty database.');
};

export const clearBackupTarget = ['DELETE FROM smtp_attempts', 'DELETE FROM senders', 'DELETE FROM request_attempts'];

export const checkBackupReferences = async (client) => {
    const { rows: violations = [] } = await client.query('PRAGMA foreign_key_check');

    if (violations.length) throw requestError(400, 'The backup contains records with missing references.');
};

export const applyRestoredRecipientLimits = async (client, hasActiveStates = false) => {
    const { rows = [] } = await client.query('SELECT list_id FROM recipients GROUP BY list_id HAVING count(*) > ?1 LIMIT 1', [storedRecipientLimit]);

    if (rows.length) throw requestError(400, 'The backup contains a list with too many stored addresses.');

    if (!hasActiveStates) await client.query(pauseOverflowRecipients);
};

const restoreTable = async (client, table, sources, attachmentCounts) => {
    const names = restoreColumns(table);
    const sql = `INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`;

    // eslint-disable-next-line resilient/prefer-prototype-methods -- Restore each row in order without allocating a promise per row in the archive.
    for (const source of sources) {
        const mailingId = backupMailingId(source ?? {});
        const record = prepareBackupRecord(table, source, attachmentCounts.get(mailingId) ?? 0);

        const values = names.map(name => backupCell(record, name));

        await client.query(sql, values);
    }
};

export const restoreBackup = async (database, backup) => {
    const archive = backupManifest(backup, Array.isArray, []);
    const { mailing_attachments: images = [] } = archive;
    const { tables: manifest = {} } = backup;
    const groupedImages = Map.groupBy(images, file => backupMailingId(file ?? {}));
    const attachmentCounts = new Map(Array.from(groupedImages, ([id = '', files = []] = []) => [id, files.length]));

    return database.transaction(async (client) => {
        await requireEmptyBackupTarget(client);
        await client.batch(clearBackupTarget);
        await tableNames.reduce(async (previous, table) => {
            await previous;
            const { [table]: sources = [] } = archive;

            await restoreTable(client, table, sources, attachmentCounts);
        }, Promise.resolve());
        await checkBackupReferences(client);
        await applyRestoredRecipientLimits(client, Object.hasOwn(manifest, 'inactive_recipients'));

        const restored = Object.fromEntries(tableNames.map(table => [table, archive[table].length]));

        return { restored };
    });
};
