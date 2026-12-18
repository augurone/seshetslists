import { randomUUID } from 'node:crypto';

import { placeholders } from './db.js';
import { accessibleList, pendingListAdmin, requireId, requireOwner, selectedIds } from './list-access.js';
import { activeRecipientLimit, recipientIsActive, storedRecipientLimit } from './recipient-limits.js';
import { invitationDelivery } from './registration-mail.js';
import { emailField, requestError } from './security.js';

export const invitationLifetime = 7 * 24 * 60 * 60;

const hasAdminAccount = `(e.address = ?2 OR EXISTS (SELECT 1 FROM admin_accounts a
    WHERE a.email = e.address AND a.removed_at IS NULL)) AS has_admin_account`;
const canResendAdminInvite = `EXISTS (SELECT 1 FROM admin_accounts a
    WHERE a.email = e.address AND ${pendingListAdmin}) AS can_resend_admin_invite`;
export const expiredPublicSignup = `r.status = 'pending' AND r.invited_at IS NOT NULL
    AND r.invited_at <= (unixepoch() - ${invitationLifetime})
    AND EXISTS (SELECT 1 FROM public_signup_memberships p WHERE p.recipient_id = r.id)`;

export const listRecipients = async (database, { id = '', can_manage: manage = false } = {}, { ownerEmail = '' } = {}) => {
    const extra = manage ? `, r.confirmed_ip, ${hasAdminAccount}, ${canResendAdminInvite},
        coalesce(${invitationDelivery}, '') AS invite_delivery` : '';
    const args = manage ? [id, ownerEmail] : [id];
    const { rows = [] } = await database.query(`SELECT r.id, e.address AS email, r.status, r.invite_sent_at, (${recipientIsActive}) AS active,
        r.confirmed_at${extra} FROM recipients r JOIN emails e ON e.id = r.email_id
        WHERE r.list_id = ?1 AND NOT (${expiredPublicSignup}) ORDER BY e.address`, args);

    return rows.map(({ active = false, ...row } = {}) => ({ ...row, active: Boolean(active) }));
};

export const subscriptionsForEmail = async (database, email) => {
    const { rows = [] } = await database.query(`SELECT r.id, r.list_id, l.name, r.status, (${recipientIsActive}) AS active
        FROM recipients r JOIN emails e ON e.id = r.email_id JOIN lists l ON l.id = r.list_id
        WHERE e.address = ?1 AND NOT (${expiredPublicSignup}) ORDER BY lower(l.name), l.id`, [email]);

    const subscriptions = rows.map(({ active = false, ...membership } = {}) => ({ ...membership, active: Boolean(active) }));

    return { subscriptions };
};

export const rosterCounts = async (client, id) => {
    const { rows: [{ total = 0, active = 0 } = {}] = [] } = await client.query(`SELECT count(*) AS total,
        count(*) FILTER (WHERE ${recipientIsActive}) AS active FROM recipients r
        WHERE r.list_id = ?1 AND NOT (${expiredPublicSignup})`, [id]);

    return { total, active };
};

export const ensureEmail = (client, address, id = randomUUID()) => client.query(
    'INSERT INTO emails (id, address) VALUES (?1, ?2) ON CONFLICT (address) DO NOTHING', [id, address]
);

export const deleteMatchingMemberships = async (client, condition, args) => {
    await client.batch([
        { sql: `UPDATE registration_jobs SET state = 'cancelled', retry_at = NULL, cancel_reason = 'Membership removed.'
            WHERE log_id IN (SELECT id FROM registration_mail_log WHERE recipient_id IN (SELECT id FROM recipients WHERE ${condition}))
            AND state IN ('queued','retry_scheduled','sending')`, args },
        // The worker or its recovery callback must settle an in-flight delivery and its receipt together.
        { sql: `UPDATE deliveries SET recipient_id = NULL,
            status = CASE status WHEN 'pending' THEN 'skipped' ELSE status END
            WHERE recipient_id IN (SELECT id FROM recipients WHERE ${condition})`, args },
        { sql: `DELETE FROM public_signup_memberships WHERE recipient_id IN (SELECT id FROM recipients WHERE ${condition})`, args },
        { sql: `DELETE FROM inactive_recipients WHERE recipient_id IN (SELECT id FROM recipients WHERE ${condition})`, args }
    ]);

    return client.query(`DELETE FROM recipients WHERE ${condition}`, args);
};

export const deleteMemberships = (client, emailId, recipientId = '') => deleteMatchingMemberships(
    client, "email_id = ?1 AND (NULLIF(?2, '') IS NULL OR id = ?2)", [emailId, recipientId]
);

export const removeExpiredPublicSignups = async (client, listId, keepDirectoryIds = false) => {
    // Release every expired spot before inserting new memberships. Backups
    // include every stored row, even those hidden from the active roster.
    const { rows = [] } = await client.query(`SELECT r.id, r.email_id FROM recipients r
        WHERE r.list_id = ?1 AND (${expiredPublicSignup})`, [listId]);

    if (!rows.length) return;

    await deleteMatchingMemberships(client, `id IN (${placeholders(rows)})`, rows.map(({ id = '' } = {}) => id));

    // An owner can invite several directory entries in successive requests.
    if (keepDirectoryIds) return;

    await client.query(`DELETE FROM emails WHERE id IN (${placeholders(rows)})
        AND NOT EXISTS (SELECT 1 FROM recipients WHERE email_id = emails.id)`, rows.map(({ email_id: emailId = '' } = {}) => emailId));
};

export const removeRecipient = (database, config, { actor = {}, input: { list_id: listId = '', id: memberId = '' } = {} } = {}) => database.transaction(async (client) => {
    await accessibleList(client, listId, actor, config, true);

    const id = requireId(memberId);
    const { rows: [{ email_id: emailId = '' } = {}] = [] } = await client.query('SELECT email_id FROM recipients WHERE id = ?1 AND list_id = ?2', [id, listId]);

    if (!emailId) throw requestError(404, 'Recipient not found.');

    await deleteMemberships(client, emailId, id);

    return { id };
});

const pauseRecipient = (client, id) => client.batch([
    { sql: 'INSERT INTO inactive_recipients (recipient_id) VALUES (?1)', args: [id] },
    { sql: "UPDATE deliveries SET status = 'skipped' WHERE recipient_id = ?1 AND status = 'pending'", args: [id] }
]);

export const setRecipientActive = (database, config, { actor = {}, input = {} } = {}) => {
    const { list_id: listId = '', id: memberId = '', active = '' } = input;
    const id = requireId(memberId);

    if (typeof active !== 'boolean') throw requestError(400, 'Choose whether this recipient is active.');

    return database.transaction(async (client) => {
        await accessibleList(client, listId, actor, config, true);

        const { rows: [member = false] = [] } = await client.query(`SELECT (${recipientIsActive}) AS active FROM recipients r
            WHERE r.id = ?1 AND r.list_id = ?2 AND NOT (${expiredPublicSignup})`, [id, listId]);

        if (!member) throw requestError(404, 'Recipient not found.');

        const { active: stored = false } = member;

        if (Boolean(stored) === active) return { id, active };

        if (active) await client.query('DELETE FROM inactive_recipients WHERE recipient_id = ?1', [id]);

        if (!active) await pauseRecipient(client, id);

        return { id, active };
    });
};

const importAddresses = (raw) => {
    const text = typeof raw === 'string' ? raw : '';
    const input = text.split(/[,\n]/);
    const addresses = input.map(value => value.trim()).filter(Boolean);

    return [...new Set(addresses.map(address => emailField(address, 'Recipient email')))];
};

const insertMembers = async (client, { listId = '', added = [], activeSpots = 0 } = {}) => {
    // eslint-disable-next-line resilient/prefer-prototype-methods -- Each sequential insert preserves list order and keeps remote SQL requests bounded.
    for (const [index = 0, address = ''] of added.entries()) {
        const id = randomUUID();

        await ensureEmail(client, address);
        await client.query(`INSERT INTO recipients (id, list_id, email_id, nonce)
            VALUES (?1, ?2, (SELECT id FROM emails WHERE address = ?3), ?4)`, [id, listId, address, randomUUID()]);

        if (index >= activeSpots) await client.query('INSERT INTO inactive_recipients (recipient_id) VALUES (?1)', [id]);
    }
};

export const importRecipients = (database, config, { actor = {}, input: { emails = '', list_id: listId = '' } = {} } = {}) => {
    const addresses = importAddresses(emails);

    if (!addresses.length) throw requestError(400, 'Enter at least one email address.');

    if (addresses.length > storedRecipientLimit) throw requestError(400, 'This import contains too many addresses for one list.');

    return database.transaction(async (client) => {
        await accessibleList(client, listId, actor, config, true);
        await removeExpiredPublicSignups(client, listId);

        const { rows = [] } = await client.query(`SELECT e.address, (${recipientIsActive}) AS active FROM recipients r
            JOIN emails e ON e.id = r.email_id WHERE r.list_id = ?1`, [listId]);
        const known = new Set(rows.map(({ address = '' } = {}) => address));
        const added = addresses.filter(address => !known.has(address));

        if (rows.length + added.length > storedRecipientLimit) throw requestError(409, 'This list does not have room for all the addresses in this import.');

        const sending = rows.filter(({ active: enabled = false } = {}) => enabled);
        const { length: active = 0 } = sending;
        const activeSpots = Math.max(0, activeRecipientLimit - active);

        await insertMembers(client, { listId, added, activeSpots });
        await client.query(`DELETE FROM public_signup_memberships WHERE recipient_id IN (
            SELECT r.id FROM recipients r JOIN emails e ON e.id = r.email_id
            WHERE r.list_id = ? AND e.address IN (${placeholders(addresses)})
        )`, [listId, ...addresses]);

        const inactive = Math.max(0, added.length - activeSpots);

        return { added: added.length, existing: addresses.length - added.length, ...(inactive ? { inactive } : {}) };
    });
};

export const bulkRemoveRecipients = (database, config, { actor = {}, input: { ids: selection = [], list_id: listId = '' } = {} } = {}) => {
    const ids = selectedIds(selection);

    return database.transaction(async (client) => {
        await accessibleList(client, listId, actor, config, true);

        const { rowCount: removed = 0 } = await deleteMatchingMemberships(client, `list_id = ? AND id IN (${placeholders(ids)})`, [listId, ...ids]);

        return { removed };
    });
};

const compareListNames = ({ name: left = '' } = {}, { name: right = '' } = {}) => left.localeCompare(right);

export const allRecipients = async (database, { ownerEmail = '' } = {}, { actor = {}, offset = 0 } = {}) => {
    requireOwner(actor);

    if (!Number.isSafeInteger(offset) || offset < 0) throw requestError(400, 'Invalid page.');

    const { rows = [] } = await database.query(`SELECT e.id, e.address AS email, count(r.id) AS lists, min(r.id) AS recipient_id,
        json_group_array(json_object('id', l.id, 'name', l.name)) FILTER (WHERE r.status = 'confirmed') AS confirmed_lists,
        json_group_array(json_object('id', l.id, 'name', l.name)) FILTER (WHERE r.status = 'pending') AS pending_lists,
        ${hasAdminAccount} FROM emails e LEFT JOIN recipients r ON r.email_id = e.id AND NOT (${expiredPublicSignup})
        LEFT JOIN lists l ON l.id = r.list_id GROUP BY e.id ORDER BY e.address LIMIT 101 OFFSET ?1`, [offset, ownerEmail]);
    const recipients = rows.slice(0, 100).map(({ confirmed_lists: joined = '[]', pending_lists: waiting = '[]', ...row } = {}) => {
        const confirmed = JSON.parse(joined).toSorted(compareListNames);
        const pending = JSON.parse(waiting).toSorted(compareListNames);

        return { ...row, confirmed: confirmed.length, confirmed_lists: confirmed, pending_lists: pending };
    });

    return { recipients, more: rows.length > 100, offset };
};

export const purgeRecipients = (database, { actor = {}, input: { ids: selection = [] } = {} } = {}) => {
    requireOwner(actor);

    const ids = selectedIds(selection);
    const slots = placeholders(ids);

    return database.transaction(async (client) => {
        await deleteMatchingMemberships(client, `email_id IN (${slots})`, ids);

        const { rowCount: removed = 0 } = await client.query(`DELETE FROM emails WHERE id IN (${slots})`, ids);

        return { removed };
    });
};
