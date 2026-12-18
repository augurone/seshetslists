import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { canManageQueuedList, pendingListAdmin } from './list-access.js';
import { adminAccountEmail } from './mail.js';
import { expiredPublicSignup } from './recipients.js';
import { recordPasswordRecovery } from './recovery-log.js';
import { requestError } from './security.js';

export const hashLink = (token = '') => {
    const hash = createHash('sha256');

    hash.update(token);

    return hash.digest('hex');
};

const accountSender = ({ addressConfigError = '', senders = new Map(), forwarders = new Set() } = {}) => {
    if (addressConfigError) throw requestError(503, addressConfigError);

    const [from = ''] = Array.from(senders.keys()).toSorted();
    const [replyTo = ''] = Array.from(forwarders).toSorted();

    if (!from || !replyTo) throw requestError(503, 'Configure a From mailbox and Reply-to forwarder to send account emails.');

    return { from, replyTo };
};

export const saveAccountMail = async (client, config, {
    account: { id = '' } = {}, actor: { id: initiator = '' } = {}, recipientId = '', reset = false
} = {}) => {
    const { from = '', replyTo = '' } = accountSender(config);
    const { previewMail = false } = config;
    const jobId = randomUUID();

    // The most recent request owns the account's one-time link. Retire both
    // the previous link and its worker before publishing the replacement.
    await client.batch([
        { sql: 'INSERT INTO senders (email) VALUES (?) ON CONFLICT DO NOTHING', args: [from] },
        { sql: 'UPDATE admin_accounts SET link_hash = NULL, link_expires = NULL WHERE id = ?', args: [id] },
        { sql: 'DELETE FROM account_mail_jobs WHERE admin_id = ?', args: [id] },
        { sql: `INSERT INTO account_mail_jobs (id, admin_id, reset, recipient_id, initiator_id, sender_email, reply_to, preview)
            VALUES (?, ?, ?, NULLIF(?, ''), NULLIF(?, ''), ?, ?, ?)`,
        args: [jobId, id, Number(reset), recipientId, initiator, from, replyTo, Number(previewMail)] }
    ]);

    return { kind: 'account', id, jobId };
};

const load = async (client, { id = '', jobId = '' } = {}) => {
    const { rows: [row = false] = [] } = await client.query(`SELECT j.*, j.attempted_at < unixepoch() - 120 AS stale,
        coalesce(j.retry_at, j.requested_at) - unixepoch() AS wait,
        a.email, a.name, a.removed_at, a.password_hash IS NOT NULL AS active,
        r.email_id, l.id AS list_id, l.name AS list_name,
        (j.recipient_id IS NULL OR (e.address = a.email AND ${pendingListAdmin} AND NOT (${expiredPublicSignup}))) AS target_valid,
        actor.id AS active_admin, EXISTS (SELECT 1 FROM app_coowner WHERE admin_id = actor.id) AS coowner
        FROM account_mail_jobs j JOIN admin_accounts a ON a.id = j.admin_id
        LEFT JOIN admin_accounts actor ON actor.id = j.initiator_id AND actor.removed_at IS NULL AND actor.password_hash IS NOT NULL
        LEFT JOIN recipients r ON r.id = j.recipient_id LEFT JOIN emails e ON e.id = r.email_id
        LEFT JOIN lists l ON l.id = r.list_id WHERE j.id = ? AND j.admin_id = ?`, [jobId, id]);

    return row;
};

const prepare = async (client, config, row) => {
    const { ownerEmail = '' } = config;
    const { admin_id: id = '', email = '', name = '', active = false, removed_at: removed = 0, reset = false, wait = 0,
        target_valid: target = false, initiator_id: initiator = '', active_admin: activeAdmin = '', coowner = false,
        sender_email: from = '', reply_to: replyTo = '',
        list_id: listId = '', list_name: listName = '', recipient_id: recipient = '', email_id: emailId = '' } = row;

    // A delayed worker must not issue fresh links from forgotten requests.
    // Give every scheduled attempt one link lifetime from its due time.
    const duration = reset ? 3600 : 2 * 24 * 3600;

    if (wait <= -duration) return { cancel: 'This account email request has expired.' };

    if (removed || email === ownerEmail || Boolean(active) !== Boolean(reset)) return { cancel: 'This account request is no longer active.' };

    const authorized = listId ? await canManageQueuedList(client, config, { ...row, admin_id: initiator })
        : !initiator || (activeAdmin && coowner);

    if (!target || !authorized) return { cancel: 'This administrator invitation is no longer authorized.' };

    const membership = listId ? { list: { id: listId, name: listName }, recipient: { id: recipient, email_id: emailId } } : {};
    const compose = async () => {
        // Only the worker sees the token. Start the lifetime after quota has
        // been reserved, including when a deferred request gets its one retry.
        const token = randomBytes(32).toString('base64url');

        await client.query('UPDATE admin_accounts SET link_hash = ?, link_expires = unixepoch() + ? WHERE id = ?', [hashLink(token), duration, id]);

        return adminAccountEmail(config, from, replyTo, { name, email }, token, Boolean(reset), membership);
    };

    return { mailbox: { sender_email: from, reply_to: replyTo }, compose };
};

const record = async (client, { id = '', admin_id: adminId = '', reset = false, email = '' } = {}, {
    status = '', notice = '', smtpResponse = '', messageId = '', submitted = false, publicationFailed = false
} = {}) => {
    // A queue-only outcome has no new SMTP receipt. A real submission always
    // replaces the previous receipt, even when the new response is unknown.
    const { rowCount = 0 } = await client.query(`UPDATE account_mail_jobs SET status = ?1, detail = NULLIF(?2, ''),
        smtp_response = CASE WHEN ?3 THEN NULLIF(?4, '') ELSE smtp_response END,
        message_id = CASE WHEN ?3 THEN NULLIF(?5, '') ELSE message_id END WHERE id = ?6 AND admin_id = ?7`,
    [status, notice, Number(submitted), smtpResponse, messageId, id, adminId]);

    // A replacement owns the current link. The earlier submission still
    // belongs in the recovery log when its SMTP response arrives late.
    if (rowCount && ['deferred', 'failed', 'cancelled', 'skipped'].includes(status)) {
        await client.query('UPDATE admin_accounts SET link_hash = NULL, link_expires = NULL WHERE id = ?', [adminId]);
    }

    // The HTTP request already records queue_unavailable if publishing failed.
    if (!reset || publicationFailed || (!rowCount && !submitted)) return;

    const reason = status === 'preview' ? 'preview_logged' : `email_${status}`;

    await recordPasswordRecovery(client, email, { reason, linkGenerated: submitted, detail: notice });
};

export const accountMail = { load, prepare, record };
