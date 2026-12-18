import { randomUUID } from 'node:crypto';

import { receiptBounce, withBounce } from './bounce-report.js';
import { requireOwner } from './list-access.js';
import { validMessageId } from './mail.js';
import { smtpRetryDelay } from './mailing-queue.js';
import { registrationEvents } from './registration-mail.js';
import { requestError } from './security.js';

// Allocate the MIME Message-ID in the same transaction as the claim. A bounce
// can still identify the attempt if SMTP accepts it and the worker then stops.
export const beginSmtpAttempt = async (client, {
    deliveryId = 0, registrationLogId = 0, adminId = '', listId = '', reset = false, sender = '', preview = false, retry = false
} = {}) => {
    const [, domain = ''] = sender.split('@');
    const messageId = preview ? '' : `<${randomUUID()}@${domain}>`;

    if (registrationLogId && messageId) await client.query('UPDATE registration_mail_log SET message_id = ? WHERE id = ?', [messageId, registrationLogId]);

    if (registrationLogId) return { messageId, preview };

    const accountKind = reset ? 'password_reset' : 'admin_invitation';
    const { rows: [{ id: receiptId = 0, retry: repeated = 0 } = {}] = [] } = await client.query(`INSERT INTO smtp_receipts
        (kind, delivery_id, admin_id, list_id, sender_email, message_id, retry)
        VALUES (?1, NULLIF(?2, 0), NULLIF(?3, ''), NULLIF(?4, ''), ?5, NULLIF(?6, ''),
            CASE WHEN ?2 = 0 THEN ?7 ELSE EXISTS (SELECT 1 FROM smtp_receipts WHERE delivery_id = ?2) END)
        RETURNING id, retry`, [deliveryId ? 'announcement' : accountKind, deliveryId, adminId, listId, sender, messageId, Number(retry)]);

    return { receiptId, messageId, preview, retry: Boolean(repeated) };
};

export const reportStatus = (status, scheduled, preview) => {
    if (scheduled) return 'deferred';

    if (status === 'pending') return 'failed';

    return preview && status === 'accepted' ? 'preview' : status;
};

export const finishSmtpAttempt = async (client, { receiptId = 0, preview = false } = {}, result = {}) => {
    // The registration workflow updates its existing per-attempt row.
    if (!receiptId) return;

    const { status = '', notice = '', smtpResponse = '', messageId = '' } = result;
    const outcome = reportStatus(status, smtpRetryDelay(result) >= 0, preview);

    await client.query(`UPDATE smtp_receipts SET status = ?, detail = NULLIF(?, ''), smtp_response = NULLIF(?, ''),
        message_id = coalesce(NULLIF(?, ''), message_id) WHERE id = ?`,
    [outcome, notice, preview ? '' : smtpResponse, preview ? '' : messageId, receiptId]);
};

const receiptStatus = `CASE WHEN s.status = 'sending' AND s.attempted_at < unixepoch() - 120 THEN 'unknown' ELSE s.status END`;

export const deliveryAttempts = async (database, mailingId) => {
    const { rows = [] } = await database.query(`SELECT s.delivery_id, s.attempted_at, s.retry, ${receiptStatus} AS status,
        s.detail, s.smtp_response, s.message_id, ${receiptBounce} FROM deliveries d JOIN smtp_receipts s ON s.delivery_id = d.id
        WHERE d.mailing_id = ? ORDER BY s.id DESC`, [mailingId]);

    return Map.groupBy(rows, ({ delivery_id: id = 0 } = {}) => id);
};

const searchId = (value = '') => {
    const text = typeof value === 'string' ? value.trim().replace(/^message-id\s*:\s*/i, '') : '';
    const id = text.startsWith('<') ? text : `<${text}>`;

    if (!validMessageId(id)) throw requestError(400, 'Enter the original Message-ID, with or without angle brackets.');

    return id;
};

export const findSmtpReceipts = async (database, actor, { message_id: value = '', offset = 0 } = {}) => {
    requireOwner(actor);
    const messageId = searchId(value);

    if (!Number.isSafeInteger(offset) || offset < 0) throw requestError(400, 'Invalid page.');

    // Join live recipients rather than retaining a separate copy of their address.
    const { rows = [] } = await database.query(`SELECT * FROM (
        SELECT m.id, 'registration' AS kind, m.list_id, NULL AS mailing_id, NULL AS subject,
            m.list_name, m.sender_email, m.email, m.attempted_at, m.source, m.resend, m.retry, m.retry_at,
            m.status, m.detail, m.smtp_response, m.message_id, m.bounce_json
        FROM (${registrationEvents} WHERE m.message_id = ?1) m
        UNION ALL
        SELECT s.id, s.kind, coalesce(b.list_id, s.list_id), b.id, b.subject, coalesce(b.list_name, l.name), s.sender_email,
            coalesce(e.address, a.email), s.attempted_at, NULL, 0, s.retry, NULL, ${receiptStatus}, s.detail, s.smtp_response, s.message_id, ${receiptBounce}
        FROM smtp_receipts s
        LEFT JOIN deliveries d ON d.id = s.delivery_id LEFT JOIN mailings b ON b.id = d.mailing_id
        LEFT JOIN recipients r ON r.id = d.recipient_id LEFT JOIN emails e ON e.id = r.email_id
        LEFT JOIN admin_accounts a ON a.id = s.admin_id AND a.removed_at IS NULL
        LEFT JOIN lists l ON l.id = s.list_id
        WHERE s.message_id = ?1
    ) ORDER BY attempted_at DESC, kind, id DESC LIMIT 101 OFFSET ?2`, [messageId, offset]);
    const events = rows.slice(0, 100).map(({ retry = 0, resend = 0, ...row } = {}) => ({
        ...withBounce(row), retry: Boolean(retry), resend: Boolean(resend)
    }));

    return { events, offset, more: rows.length > 100 };
};
