import { buffer } from 'node:stream/consumers';

import { Headers, Splitter } from '@zone-eu/mailsplit';

import { validMessageId } from './mail.js';
import { normalizeEmail } from './security.js';

const maxSourceBytes = 256 * 1024;
const maxHeadSize = 64 * 1024;
// eslint-disable-next-line resilient/no-null-assignment -- The parser contract distinguishes null (not a DSN) from a report with no matching ID.
const noReport = null;
const returnedTypes = ['text/rfc822-headers', 'message/rfc822', 'message/global-headers', 'message/global'];
const reportTypes = ['delivery-status', 'global-delivery-status'];

const partBody = async (chunks, part) => {
    const values = chunks.filter(({ type = '', node = false } = {}) => type === 'body' && node === part).map(({ value = Buffer.alloc(0) } = {}) => value);

    return buffer(part.getDecoder().end(Buffer.concat(values)));
};

const originalId = async (chunks, parts, fields) => {
    const returned = parts.filter(({ contentType = '' }) => returnedTypes.includes(contentType));

    if (returned.length > 1) return '';

    // Treat a returned message as opaque bytes. Its body can contain other
    // messages, confirmation links and credentials, even in a partial fetch.
    const [part = false] = returned;
    const bytes = part ? await partBody(chunks, part) : Buffer.alloc(0);
    const [head = ''] = bytes.subarray(0, maxHeadSize + 4).toString('latin1').split(/(?:^|\r?\n)\r?\n/, 1);

    if (head.length > maxHeadSize) return '';

    const ids = fields.flatMap(headers => [...headers.getDecoded('Original-Message-ID'), ...headers.getDecoded('X-Original-Message-ID')]);
    const original = new Headers(head).getDecoded('Message-ID');
    const candidates = new Set([...ids, ...original].map(({ value = '' }) => value.trim()));
    const [id = ''] = candidates;

    return candidates.size === 1 && validMessageId(id) ? id : '';
};

const recipientAddress = (headers, key) => {
    if (headers.get(key).length !== 1) return '';

    const [, value = ''] = /^(?:rfc822|utf-8)\s*;\s*(.+)$/i.exec(headers.getFirst(key)) ?? [];
    const address = value.startsWith('<') && value.endsWith('>') ? value.slice(1, -1) : value;

    return normalizeEmail(address);
};

// A missing address allows an ID-only match. An ambiguous or malformed
// address must not silently disable the consistency check.
const reportedRecipient = (headers) => {
    const keys = ['Original-Recipient', 'Final-Recipient'].filter(key => headers.hasHeader(key));
    const addresses = new Set(keys.map(key => recipientAddress(headers, key)));
    const [recipient = ''] = addresses;

    return addresses.has('') || addresses.size > 1 ? { recipient: '', recipientConflict: true } : { recipient };
};

// Diagnostic-Code and the human-readable MIME part can echo any message content.
// Only fixed descriptions derived from structured DSN fields leave the parser.
const reason = (action = '', code = '') => {
    if (action === 'delivered') return 'Delivered';

    if (/^[45]\.2\.2$/.test(code)) return 'Mailbox full';

    if (action === 'delayed') return 'Delivery delayed';

    if (['5.1.1', '5.2.1'].includes(code)) return 'Mailbox unavailable';

    if (code.startsWith('5.7.')) return 'Blocked by delivery policy';

    if (code.endsWith('.4.7')) return 'Delivery time expired';

    return 'Delivery failed';
};

const readReport = async (chunks = []) => {
    const [root = {}] = chunks;
    const { contentType = '', _parsedContentType: { params: { 'report-type': report = '' } = {} } = {} } = root;

    if (contentType !== 'multipart/report' || !reportTypes.includes(report.toLowerCase())) return noReport;

    const parts = chunks.filter(({ type = '', parentNode = false } = {}) => type === 'node' && parentNode === root);
    const reports = parts.filter(({ contentType: type = '' }) => reportTypes.some(name => type === `message/${name}`));

    if (reports.length !== 1) return noReport;

    const [part = false] = reports;
    const body = await partBody(chunks, part);

    if (body.length > maxHeadSize) return noReport;

    // We send one envelope recipient per attempt. Never pick a recipient from
    // a report containing several different outcomes.
    const fields = body.toString('latin1').trim().split(/\r?\n(?:\r?\n)+/, 3).map(block => new Headers(block));
    const outcome = fields.at(-1);

    if (fields.length > 2 || fields.flatMap(headers => headers.get('Action')).length !== 1) return noReport;

    const action = outcome.getFirst('Action').toLowerCase();

    if (!['failed', 'delayed', 'delivered'].includes(action)) return noReport;

    const [, statusCode = ''] = /^([245]\.\d{1,3}\.\d{1,3})(?:\s|$)/.exec(outcome.getFirst('Status')) ?? [];
    const messageId = await originalId(chunks, parts, fields);

    return { messageId, ...reportedRecipient(outcome), action, statusCode, diagnostic: reason(action, statusCode) };
};

export const parseBounce = async (source) => {
    if (!Buffer.isBuffer(source) || source.length > maxSourceBytes) return noReport;

    try {
        const splitter = new Splitter({ ignoreEmbedded: true, maxHeadSize, maxChildNodes: 32 });

        return await readReport(await splitter.end(source).toArray());
    } catch {
        // A malformed or over-limit message must not block the next mailbox item.
        return noReport;
    }
};
