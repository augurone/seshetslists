import { ImapFlow } from 'imapflow';

const sourceLimit = 256 * 1024;

const mailboxError = (code = 'IMAP_FAILED') => {
    // Never include server responses, commands or message content in application errors.
    // eslint-disable-next-line resilient/prefer-safe-transformations -- Attach the public code to a fresh Error.
    return Object.assign(new Error('Could not read the bounce mailbox.'), { code });
};

// A UID stays stable across sessions, but sequence numbers compact after deletions.
// Locate the saved UID first. If it was deleted, find the first greater UID in
// logarithmic probes, without collecting a SEARCH result for the entire inbox.
const nextPosition = async (client, cursor, exists) => {
    if (!cursor) return 1;

    const { seq = 0 } = await client.fetchOne(cursor, { uid: true }, { uid: true });

    if (seq) return seq + 1;

    const locate = async (low, high) => {
        if (low >= high) return low;

        const middle = Math.floor((low + high) / 2);
        const { uid = 0 } = await client.fetchOne(middle, { uid: true });

        if (!uid) throw mailboxError();

        return uid <= cursor ? locate(middle + 1, high) : locate(low, middle);
    };

    return locate(1, exists + 1);
};

// ImapFlow's fetchAll returns each FETCH response separately. A server can
// split one message across rows and interleave unrelated flag updates.
const combineFetchRows = (rows, field) => {
    const groups = Map.groupBy(rows, ({ seq = 0 }) => seq);

    return [...groups.values()].flatMap((parts) => {
        const payloads = parts.filter(({ [field]: content = false }) => Buffer.isBuffer(content));

        if (!payloads.length) return [];

        const uids = new Set(parts.map(({ uid = 0 }) => uid).filter(Boolean));
        const dates = new Set(parts.flatMap(({ internalDate = false }) => internalDate ? [Number(internalDate)] : []));

        if (uids.size !== 1 || dates.size > 1 || payloads.length !== 1) throw mailboxError();

        const [uid = 0] = uids;
        const [internalDate = 0] = dates;
        const [row = {}] = payloads;

        return [{ ...row, uid, internalDate }];
    });
};

const readPage = async (client, { folder = 'INBOX', uidValidity: saved = '', lastUid = 0, limit = 30 } = {}) => {
    await client.connect();
    const { uidValidity: validity = 0, uidNext = 0, exists = 0, readOnly = false } = await client.mailboxOpen(folder, { readOnly: true });

    if (!readOnly || !validity || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw mailboxError();

    const uidValidity = String(validity);
    const cursor = uidValidity === String(saved) ? Number(lastUid) : 0;
    const empty = { uidValidity, lastUid: cursor, more: false, messages: [] };

    if (!exists || (uidNext && cursor >= uidNext - 1)) return empty;

    const start = await nextPosition(client, cursor, exists);

    if (start > exists) return empty;

    // Use a finite sequence range. A UID range such as 123:* also matches the
    // last message when its UID is BELOW 123. Abort on any concurrent expunge.
    const end = Math.min(exists, start + limit - 1);
    // Inspect only Content-Type on ordinary mail. Fetch report content by
    // stable UID so an unrelated message cannot move into a selected slot.
    const rows = await client.fetchAll(`${start}:${end}`, { uid: true, headers: ['Content-Type'] });
    const entries = combineFetchRows(rows, 'headers').toSorted(({ seq: a = 0 }, { seq: b = 0 }) => a - b);

    if (entries.length !== end - start + 1) throw mailboxError();

    const reports = entries.filter(({ seq = 0, uid = 0, headers = Buffer.alloc(0) }, index) => {
        const { uid: previous = cursor } = index ? entries.at(index - 1) : {};
        const type = headers.toString('latin1').toLowerCase();

        if (seq !== start + index || uid <= previous) throw mailboxError();

        return type.includes('multipart/report') && type.includes('delivery-status');
    });
    const { uid: last = 0 } = entries.at(-1) ?? {};
    const query = { uid: true, internalDate: true, source: { start: 0, maxLength: sourceLimit } };
    const range = reports.map(({ uid = 0 }) => uid).join(',');
    const fetched = range ? await client.fetchAll(range, query, { uid: true }) : [];
    const bodies = combineFetchRows(fetched, 'source').toSorted(({ uid: a = 0 }, { uid: b = 0 }) => a - b);

    if (bodies.length !== reports.length) throw mailboxError();

    const messages = bodies.map(({ uid = 0, seq = 0, internalDate = 0, source = false }, index) => {
        const { uid: expectedUid = 0, seq: expectedSeq = 0 } = reports.at(index);
        const receivedAt = Math.floor(internalDate / 1000);

        if (uid !== expectedUid || seq !== expectedSeq || !internalDate || !Number.isFinite(receivedAt)) throw mailboxError();

        return { uid, receivedAt, source };
    });

    return { uidValidity, lastUid: last, more: end < exists, messages };
};

export const readBounceMailbox = async ({
    host = '', port = 993, sender = '', password = '', timeoutMs = 15000, ...page
} = {}) => {
    const client = new ImapFlow({
        host, port, secure: true, tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
        auth: { user: sender, pass: password }, logger: false, disableAutoIdle: true, disableCompression: true,
        connectionTimeout: timeoutMs, greetingTimeout: timeoutMs, socketTimeout: timeoutMs,
        maxLiteralSize: sourceLimit, maxResponseSize: sourceLimit + 16384
    });
    const { promise: interrupted = false, reject = false } = Promise.withResolvers();
    client.on('error', reject);
    client.on('expunge', () => reject(mailboxError()));
    const timer = setTimeout(() => reject(mailboxError('IMAP_TIMEOUT')), timeoutMs);

    try {
        return await Promise.race([readPage(client, page), interrupted]);
    } catch ({ code = '', authenticationFailed = false }) {
        if (authenticationFailed) throw mailboxError('IMAP_AUTH');

        if (['IMAP_TIMEOUT', 'CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'ETIMEDOUT'].includes(code)) throw mailboxError('IMAP_TIMEOUT');

        throw mailboxError();
    } finally {
        clearTimeout(timer);
        client.close();
    }
};
