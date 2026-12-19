import { backupRestorePath, backupRestoresPath } from './requests.js';

const uploadLimit = 64 * 1024 * 1024;
const batchLimit = 900_000;
const batchRecords = 200;
const encoder = new TextEncoder();

const readBackup = async (file) => {
    const { size = 0 } = file ?? {};

    if (!size) throw new Error('Choose a JSON backup.');

    if (size > uploadLimit) throw new Error('Use npm run db:restore for backups larger than 64 MiB.');

    try {
        return JSON.parse(await file.text());
    } catch {
        throw new Error('Choose a valid JSON backup.');
    }
};

const nextBatch = (rows, start) => {
    const candidates = rows.slice(start, start + batchRecords);
    let bytes = 0;
    let count = 0;

    // eslint-disable-next-line resilient/prefer-prototype-methods -- The first record exceeding the byte budget belongs to the next request.
    for (const row of candidates) {
        const { byteLength = 0 } = encoder.encode(JSON.stringify(row));
        const size = byteLength + 1;

        if (size > batchLimit) throw new Error('A record is too large for web restore. Use npm run db:restore for this backup.');

        if (bytes + size > batchLimit) break;

        bytes += size;
        count += 1;
    }

    return candidates.slice(0, count);
};

const restoreRequest = async (request, path, data = {}) => {
    if (typeof request !== 'function') throw new TypeError('Backup restore requires a request function.');

    try {
        return await request('POST', path, data);
    } catch (error) {
        const { status = 0 } = error;

        if (!(error instanceof TypeError) && status < 500) throw error;

        await new Promise(resolve => setTimeout(resolve, 500));

        return request('POST', path, data);
    }
};

const uploadRows = async (request, notify, { path = '', table = '', rows = [], count = 0, uploaded = 0 } = {}) => {
    let start = 0;

    // eslint-disable-next-line resilient/prefer-prototype-methods -- Each batch uses the next offset only after the preceding request settles.
    while (start < rows.length) {
        const records = nextBatch(rows, start);

        await restoreRequest(request, `${path}/batches`, { table, start, records });

        start += records.length;

        if (typeof notify === 'function') notify(`Uploaded ${uploaded + start} of ${count} records.`);
    }

    return uploaded + start;
};

export const restoreBackupFile = async (file, request, notify) => {
    if (typeof request !== 'function' || typeof notify !== 'function') throw new TypeError('Backup restore requires requests and progress reporting.');

    notify('Reading backup…');

    const backup = await readBackup(file);
    const { format = '', version = 0, tables: source = false } = backup ?? {};

    if (!source || typeof source !== 'object' || !Object.values(source).every(Array.isArray)) {
        throw new Error('Choose a supported Seshet’s Lists JSON backup.');
    }

    const id = crypto.randomUUID();
    const path = backupRestorePath(id);
    const { mailing_html: html = [], mailing_portable_text: portable = [], ...otherTables } = source;
    const entries = Object.entries({ ...otherTables, mailing_html: html, mailing_portable_text: portable });
    const manifest = Object.fromEntries(Object.entries(source).map(([name = '', rows = []] = []) => [name, rows.length]));
    const count = Object.values(manifest).reduce((total, rows) => total + rows, 0);

    try {
        await restoreRequest(request, backupRestoresPath, { id, format, version, tables: manifest });
        await entries.reduce(async (previous, [table = '', rows = []] = []) => {
            const uploaded = await previous;

            return uploadRows(request, notify, { path, table, rows, count, uploaded });
        }, Promise.resolve(0));

        notify('Applying the backup…');

        return await restoreRequest(request, `${path}/finish`);
    } catch (error) {
        await request('DELETE', path).catch(() => false);

        throw error;
    }
};
