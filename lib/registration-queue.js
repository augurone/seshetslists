import { randomUUID } from 'node:crypto';

import { canManageQueuedList } from './list-access.js';
import { invitation } from './mail.js';
import { invitationLifetime } from './recipients.js';
import { logRegistration } from './registration-mail.js';

export const saveRegistration = async (client, event, { id: adminId = '' } = {}, { previewMail = false } = {}) => {
    const { recipientId: id = '' } = event;
    const jobId = randomUUID();

    // Resends can reuse the confirmation nonce. Only the newest job may claim
    // the invitation for this membership, regardless of queue delivery order.
    await client.query(`UPDATE registration_jobs SET state = 'cancelled', retry_at = NULL,
        cancel_reason = 'Superseded by a newer invitation.'
        WHERE log_id IN (SELECT id FROM registration_mail_log WHERE recipient_id = ?)
        AND state IN ('queued', 'retry_scheduled', 'sending')`, [id]);
    const logId = await logRegistration(client, event);
    await client.query("INSERT INTO registration_jobs (id, log_id, admin_id, preview) VALUES (?, ?, NULLIF(?, ''), ?)",
        [jobId, logId, adminId, Number(previewMail)]);

    return { kind: 'registration', id, jobId };
};

const load = async (client, { id = '', jobId = '' } = {}) => {
    const { rows: [row = false] = [] } = await client.query(`SELECT j.*, j.retry_at - unixepoch() AS wait,
        m.source, m.resend, m.sender_email AS original_sender, current.message_id, current.attempted_at < unixepoch() - 120 AS stale,
        r.id AS recipient_id, r.status, r.email_id, r.nonce, e.address AS email, r.invited_at > unixepoch() - ${invitationLifetime} AS valid,
        l.id AS list_id, l.name, l.description, l.sender_email, l.reply_to, l.public_signup,
        a.id AS active_admin, EXISTS (SELECT 1 FROM app_coowner WHERE admin_id = a.id) AS coowner
        FROM registration_jobs j JOIN registration_mail_log m ON m.id = j.log_id
        JOIN registration_mail_log current ON current.id = coalesce(j.retry_log_id, j.log_id)
        JOIN recipients r ON r.id = m.recipient_id AND r.list_id = m.list_id
        JOIN emails e ON e.id = r.email_id JOIN lists l ON l.id = m.list_id
        LEFT JOIN admin_accounts a ON a.id = j.admin_id AND a.removed_at IS NULL AND a.password_hash IS NOT NULL
        WHERE j.id = ? AND r.id = ?`, [jobId, id]);

    return row;
};

const prepare = async (client, config, row) => {
    const { status = '', valid = false, source = '', public_signup: open = false, list_id: listId = '',
        sender_email: sender = '', original_sender: original = '', recipient_id: id = '', email_id: emailId = '', nonce = '', email = '' } = row;

    if (status !== 'pending' || !valid) return { cancel: 'This invitation is no longer active.' };

    if (source === 'signup' && !open) return { cancel: 'Public signup has closed.' };

    if (sender !== original) return { cancel: 'The sending mailbox for this list has changed.' };

    if (!await canManageQueuedList(client, config, row)) return { cancel: 'The administrator no longer manages this list.' };

    const compose = () => invitation(config, { ...row, id: listId }, { id, email_id: emailId, nonce, email });

    return { mailbox: row, compose };
};

const begin = async (client, row, retry) => {
    const { id = '', state = '', log_id: initial = 0, list_id: listId = '', sender_email: sender = '', recipient_id: recipientId = '', source = '', resend = false } = row;

    if (state !== 'retry_scheduled') {
        await client.query('UPDATE registration_mail_log SET attempted_at = unixepoch() WHERE id = ?', [initial]);

        return row;
    }

    const logId = await logRegistration(client, { listId, sender, recipientId, publicSignup: source === 'signup', resend });

    if (!retry) {
        // Preserve the quota-only entry. The first SMTP attempt becomes
        // the job's primary receipt, leaving its retry slot available.
        await client.query('UPDATE registration_jobs SET log_id = ? WHERE id = ?', [logId, id]);

        return { ...row, log_id: logId };
    }

    await client.query('UPDATE registration_jobs SET retry_log_id = ? WHERE id = ?', [logId, id]);

    return { ...row, retry_log_id: logId };
};

const record = async (client, { log_id: initial = 0, retry_log_id: retried = 0, recipient_id: id = '' } = {},
    { status = '', notice = '', smtpResponse = '', messageId = '', current = false } = {}) => {
    if (status === 'cancelled') return;

    await client.query(`UPDATE registration_mail_log SET status = ?, detail = NULLIF(?, ''),
        smtp_response = coalesce(NULLIF(?, ''), smtp_response), message_id = coalesce(NULLIF(?, ''), message_id) WHERE id = ?`,
    [status, notice, smtpResponse, messageId, retried || initial]);

    if (current && ['accepted', 'preview'].includes(status)) {
        await client.query("UPDATE recipients SET invite_sent_at = unixepoch() WHERE id = ? AND status = 'pending'", [id]);
    }
};

export const registrationMailJob = { load, prepare, begin, record };
