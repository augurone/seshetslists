import { registrationBounce, withBounce } from './bounce-report.js';
import { requireOwner } from './list-access.js';
import { requestError } from './security.js';

// The log refers to the live membership so removal also anonymizes old attempts.
export const logRegistration = async (client, {
    listId = '', sender = '', recipientId = '', publicSignup = false, resend = false, skipped = ''
} = {}) => {
    const { rows: [{ id = 0 } = {}] = [] } = await client.query(`INSERT INTO registration_mail_log
        (list_id, sender_email, recipient_id, source, resend, status, detail)
        VALUES (?, ?, NULLIF(?, ''), ?, ?, ?, NULLIF(?, '')) RETURNING id`,
    [listId, sender, recipientId, publicSignup ? 'signup' : 'invitation', Number(resend), skipped ? 'skipped' : 'sending', skipped]);

    return id;
};

// Queue state overlays the original log format. A retry gets its own receipt,
// leaving the first attempt's SMTP response intact.
// Cancelling future work can't recall a message already handed to SMTP.
// A claimed attempt still needs its receipt or the usual unknown outcome.
const cancelled = `j.state = 'cancelled' AND m.id = coalesce(j.retry_log_id, j.log_id)
    AND (j.attempted_at IS NULL OR m.status <> 'sending')`;
const registrationStatus = `CASE
    WHEN ${cancelled} THEN 'cancelled'
    WHEN j.state IN ('queued', 'retry_scheduled') AND m.id = coalesce(j.retry_log_id, j.log_id) THEN j.state
    WHEN m.status = 'sending' AND m.attempted_at < unixepoch() - 120 THEN 'unknown'
    ELSE m.status END`;

export const invitationDelivery = `(SELECT ${registrationStatus}
    FROM registration_mail_log m JOIN registration_jobs j ON j.log_id = m.id OR j.retry_log_id = m.id
    WHERE m.recipient_id = r.id ORDER BY m.id DESC LIMIT 1)`;

export const registrationEvents = `SELECT m.id, m.list_id, m.attempted_at, l.name AS list_name, m.sender_email,
        e.address AS email, m.source, m.resend, m.smtp_response, m.message_id, j.retry_log_id = m.id AS retry,
        CASE WHEN j.state = 'retry_scheduled' THEN j.retry_at END AS retry_at,
        CASE WHEN ${cancelled} THEN j.cancel_reason ELSE m.detail END AS detail,
        ${registrationStatus} AS status, ${registrationBounce}
        FROM registration_mail_log m JOIN lists l ON l.id = m.list_id
        LEFT JOIN registration_jobs j ON j.log_id = m.id OR j.retry_log_id = m.id
        LEFT JOIN recipients r ON r.id = m.recipient_id LEFT JOIN emails e ON e.id = r.email_id`;

export const registrationMail = async (database, actor, offset = 0) => {
    requireOwner(actor);

    if (!Number.isSafeInteger(offset) || offset < 0) throw requestError(400, 'Invalid page.');

    // A worker can claim an earlier request after a later one has already sent.
    const { rows = [] } = await database.query(`${registrationEvents}
        ORDER BY m.attempted_at DESC, m.id DESC LIMIT 101 OFFSET ?`, [offset]);
    const events = rows.slice(0, 100).map(({ resend = 0, retry = 0, ...row } = {}) => ({
        ...withBounce(row), resend: Boolean(resend), retry: Boolean(retry)
    }));

    return { events, offset, more: rows.length > 100 };
};
