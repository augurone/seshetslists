import { createHash, randomUUID } from 'node:crypto';

import { parseBounce } from './bounce-parser.js';

// The recipient is a consistency check, never an alternative lookup key.
// Keep unmatched notices anonymous. No message bodies or DSN recipients are stored.
const insertNotice = `WITH matches AS (
    SELECT m.id AS registration_id, NULL AS receipt_id, e.address AS email
    FROM registration_mail_log m LEFT JOIN recipients r ON r.id = m.recipient_id LEFT JOIN emails e ON e.id = r.email_id
    WHERE m.message_id = ?2 AND m.sender_email = ?1
    UNION ALL
    SELECT NULL, s.id, coalesce(e.address, a.email) FROM smtp_receipts s
    LEFT JOIN deliveries d ON d.id = s.delivery_id
    LEFT JOIN recipients r ON r.id = d.recipient_id LEFT JOIN emails e ON e.id = r.email_id
    LEFT JOIN admin_accounts a ON a.id = s.admin_id AND a.removed_at IS NULL
    WHERE s.message_id = ?2 AND s.sender_email = ?1
), target AS (
    SELECT max(registration_id) AS registration_id, max(receipt_id) AS receipt_id,
        count(*) = 1 AND NOT ?9 AND (?3 = '' OR max(email) IS NULL OR max(email) = ?3) AS matched FROM matches
)
INSERT INTO bounce_notices (sender_email, message_id, registration_id, receipt_id, fingerprint, received_at, action, status_code, diagnostic)
SELECT ?1, NULLIF(?2, ''), CASE WHEN matched THEN registration_id END, CASE WHEN matched THEN receipt_id END,
    ?4, ?5, ?6, NULLIF(?7, ''), NULLIF(?8, '') FROM target WHERE true
ON CONFLICT(sender_email, fingerprint) DO NOTHING`;

const notice = async (sender, { source = false, receivedAt = 0 } = {}) => {
    const result = await parseBounce(source);

    if (!result) return [];

    const { messageId = '', recipient = '', recipientConflict = false, action = '', statusCode = '', diagnostic = '' } = result;
    const digest = createHash('sha256');
    digest.update(source);
    const time = Number.isSafeInteger(receivedAt) && receivedAt > 0 ? receivedAt : Math.floor(Date.now() / 1000);

    return [{ sql: insertNotice, args: [sender, messageId, recipient, digest.digest('hex'), time, action, statusCode, diagnostic, Number(recipientConflict)] }];
};

export const mailboxKey = ({ host = '', folder = '' } = {}, sender) => JSON.stringify([host, folder, sender]);

export const beginPoll = async (database) => {
    // Concurrent manual and scheduled checks share the token until a purge.
    const { rows: [{ token = '' } = {}] = [] } = await database.query(`INSERT INTO bounce_poll_generation (slot, token)
        VALUES (1, ?) ON CONFLICT(slot) DO UPDATE SET token = bounce_poll_generation.token RETURNING token`, [randomUUID()]);

    return token;
};

export const claimMailbox = async (database, mailbox, token) => {
    const lease = randomUUID();
    // Check the poll token inside the claim. A purge can run even between
    // two claims in the same group while the first IMAP read is underway.
    const { rows: [cursor = false] = [] } = await database.query(`INSERT INTO bounce_mailboxes (mailbox, lease_id, lease_until)
        SELECT ?1, ?2, unixepoch() + 100 FROM bounce_poll_generation WHERE slot = 1 AND token = ?3
        ON CONFLICT(mailbox) DO UPDATE SET lease_id = excluded.lease_id, lease_until = excluded.lease_until
        WHERE lease_until IS NULL OR lease_until < unixepoch()
        RETURNING coalesce(uid_validity, '') AS uidValidity, last_uid AS lastUid`, [mailbox, lease, token]);

    if (cursor) return { mailbox, lease, cursor };

    const { rows: [current = false] = [] } = await database.query('SELECT 1 FROM bounce_poll_generation WHERE token = ?', [token]);

    return current ? { busy: true } : { failed: true, invalidated: true };
};

export const failMailbox = (database, { mailbox = '', lease = '' } = {}, error) => database.query(`UPDATE bounce_mailboxes
    SET lease_until = NULL, lease_id = NULL, error = ? WHERE mailbox = ? AND lease_id = ?`, [error, mailbox, lease]);

// The lease is acquired before IMAP. Only the short database write holds a
// transaction. On rollback the same UIDs will be fetched on the next check.
export const recordPage = async (database, sender, { mailbox = '', lease = '' } = {}, {
    messages = [], uidValidity = '', lastUid = 0, more = false
} = {}) => {
    const statements = (await Promise.all(messages.map(message => notice(sender, message)))).flat();

    return database.transaction(async (client) => {
        const { rowCount = 0 } = await client.query(`UPDATE bounce_mailboxes SET lease_until = NULL, lease_id = NULL, error = NULL,
            last_checked_at = unixepoch(), uid_validity = ?, last_uid = ?, more = ? WHERE mailbox = ? AND lease_id = ?`,
        [uidValidity, lastUid, Number(more), mailbox, lease]);

        if (!rowCount) throw new Error('Mailbox check lost its lease.');

        if (!statements.length) return 0;

        const writes = await client.batch(statements);

        return writes.reduce((sum, { rowsAffected = 0 }) => sum + rowsAffected, 0);
    });
};
