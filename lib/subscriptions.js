import { randomUUID } from 'node:crypto';

import { accessibleList, requireId, requireOwner } from './list-access.js';
import { addressesConfigured, invitation, openMailbox, quotaNotice, requireConfiguredAddresses, reserveSmtpAttempt,
    respectProviderQuota, sendMessage, unsubscribeLink } from './mail.js';
import { activeRecipientLimit, storedRecipientLimit } from './recipient-limits.js';
import { deleteMatchingMemberships, deleteMemberships, ensureEmail, invitationLifetime, removeExpiredPublicSignups, rosterCounts, subscriptionsForEmail } from './recipients.js';
import { emailField, normalizeEmail, readConfirmationToken, readUnsubscribeToken, requestError } from './security.js';

const publicList = async (database, id) => {
    const { rows: [list = false] = [] } = await database.query('SELECT * FROM lists WHERE id = ?1 AND public_signup', [requireId(id)]);

    if (!list) throw requestError(404, 'This list’s signup form is unavailable.');

    return list;
};

export const signupUrl = ({ origin = '' } = {}, id) => {
    const query = new URLSearchParams({ list: id });
    const { href = '' } = new URL(`/subscribe?${query}`, origin);

    return href;
};

export const signupPage = async (database, config, { id = '' } = {}) => {
    const list = await publicList(database, id);
    const { name = '', description = '' } = list;
    const { privacyUrl = '' } = config;
    const { total = 0 } = await rosterCounts(database, id);
    const full = total >= storedRecipientLimit;

    return { name, description, privacy_url: privacyUrl, list_full: full, accepting_signups: !full && addressesConfigured(config, list) };
};

export const signupQrUrl = async (database, config, { id = '', actor = {} } = {}) => {
    await accessibleList(database, id, actor, config, true);
    await publicList(database, id);

    return signupUrl(config, id);
};

const noteInvitationSource = async (client, id, publicSignup, existing) => {
    if (publicSignup && existing) return;

    const sql = publicSignup ? 'INSERT INTO public_signup_memberships (recipient_id) VALUES (?1)'
        : 'DELETE FROM public_signup_memberships WHERE recipient_id = ?1';

    await client.query(sql, [id]);
};

const registerInvitation = (database, config, { listId = '', email = '', publicSignup = false, actor = {} } = {}) => database.transaction(async (client) => {
    const list = publicSignup ? await publicList(client, listId) : await accessibleList(client, listId, actor, config, true);
    const { sender_email: sender = '' } = list;

    if (publicSignup && !addressesConfigured(config, list)) throw requestError(503, 'Signups for this list are paused. Try again later.');

    requireConfiguredAddresses(config, list);
    await removeExpiredPublicSignups(client, listId);

    const { rows: [{ id: existing = '', status = '', nonce = '', recent = false, recent_sent: deliveredRecently = false } = {}] = [] }
        = await client.query(`SELECT r.id, r.status, r.nonce,
            r.invited_at > (unixepoch() - 300) AS recent, r.invite_sent_at > (unixepoch() - 3600) AS recent_sent
            FROM recipients r JOIN emails e ON e.id = r.email_id WHERE r.list_id = ?1 AND e.address = ?2`, [listId, email]);

    if (publicSignup && (status === 'confirmed' || recent || deliveredRecently)) return {};

    if (status === 'confirmed') throw requestError(409, 'This recipient is already confirmed.');

    if (recent) throw requestError(429, 'Wait five minutes before sending another invitation.');

    const { total = 0, active = 0 } = existing ? {} : await rosterCounts(client, listId);

    if (total >= storedRecipientLimit) throw requestError(409, 'This list has no room for another address.');

    if (!await reserveSmtpAttempt(client, sender)) throw requestError(429, publicSignup ? 'Signups are busy. Try again later.' : quotaNotice);

    await ensureEmail(client, email);

    const { rows: [recipient = {}] = [] } = await client.query(`INSERT INTO recipients (id, list_id, email_id, nonce, invited_at)
        VALUES (?1, ?2, (SELECT id FROM emails WHERE address = ?3), ?4, unixepoch())
        ON CONFLICT (list_id, email_id) DO UPDATE SET invited_at = excluded.invited_at RETURNING id, email_id, nonce`,
    [existing || randomUUID(), listId, email, nonce || randomUUID()]);
    const { id = '' } = recipient;

    if (active >= activeRecipientLimit) await client.query('INSERT INTO inactive_recipients (recipient_id) VALUES (?1)', [id]);

    await noteInvitationSource(client, id, publicSignup, Boolean(existing));

    return { recipient: { ...recipient, email }, list };
});

export const invite = async (database, config, transportFactory, { input: { list_id: listId = '', email: address = '' } = {},
    publicSignup = false, actor = {} } = {}) => {
    const email = emailField(address, 'Recipient email');
    const { recipient = false, list = {} } = await registerInvitation(database, config, { listId, email, publicSignup, actor });

    if (!recipient) return {};

    const transport = openMailbox(config, transportFactory, list);
    const { sender_email: sender = '' } = list;
    const { id = '', nonce = '' } = recipient;

    try {
        const result = await sendMessage(transport, invitation(config, list, recipient));
        const { status = '', notice = '' } = result;

        await respectProviderQuota(database, sender, result);

        if (status !== 'accepted') throw requestError(502, publicSignup ? 'The confirmation email could not be sent. Try again later.' : notice);

        await database.query('UPDATE recipients SET invite_sent_at = unixepoch() WHERE id = ?1 AND nonce = ?2', [id, nonce]);

        return { id };
    } finally {
        transport.close();
    }
};

export const subscribe = async (database, config, transportFactory, { input = {} } = {}) => {
    await invite(database, config, transportFactory, { input, publicSignup: true });

    return { submitted: true };
};

const sessionEmail = ({ email: address = '' } = {}) => {
    const email = normalizeEmail(address);

    if (!email) throw requestError(403, 'This session does not have an email address for managing subscriptions.');

    return email;
};

export const ownSubscriptions = (database, actor) => subscriptionsForEmail(database, sessionEmail(actor));

export const subscribeSelf = async (database, config, transportFactory, listId, actor) => {
    const email = sessionEmail(actor);

    await subscribe(database, config, transportFactory, { input: { list_id: listId, email } });

    const { subscriptions = [] } = await subscriptionsForEmail(database, email);
    const { status = 'pending' } = subscriptions.find(({ list_id: id = '' }) => id === listId) ?? {};

    return { list_id: listId, status };
};

export const unsubscribeSelf = (database, list, actor) => {
    const email = sessionEmail(actor);
    const listId = requireId(list);

    return database.transaction(async (client) => {
        await deleteMatchingMemberships(client, 'list_id = ?1 AND email_id = (SELECT id FROM emails WHERE address = ?2)', [listId, email]);

        return { list_id: listId, status: 'unsubscribed' };
    });
};

const approve = (client, { id = '', ip = '', replacementNonce = '' } = {}) => client.batch([
    { sql: `UPDATE recipients SET status = 'confirmed', confirmed_at = unixepoch(),
        confirmed_ip = NULLIF(?2, ''), nonce = COALESCE(NULLIF(?3, ''), nonce) WHERE id = ?1`, args: [id, ip, replacementNonce] },
    { sql: 'DELETE FROM public_signup_memberships WHERE recipient_id = ?1', args: [id] }
]);

const confirmedByOwner = ({ status = '', confirmed_at: at = 0, confirmed_ip: ip = '' } = {}) => status === 'confirmed' && at !== null && ip === null;

export const approveMembership = (database, config, { actor = {}, input: { list_id: listId = '', id: membership = '' } = {} } = {}) => {
    requireOwner(actor);

    const id = requireId(membership);

    return database.transaction(async (client) => {
        await accessibleList(client, listId, actor, config, true);

        const { rows: [{ status = '' } = {}] = [] } = await client.query('SELECT status FROM recipients WHERE id = ?1 AND list_id = ?2', [id, listId]);

        if (!status) throw requestError(404, 'Recipient not found.');

        if (status === 'pending') await approve(client, { id, replacementNonce: randomUUID() });

        return { status: 'confirmed' };
    });
};

export const confirmationPage = async (database, config, { token = '' } = {}) => {
    const [id = '', nonce = ''] = readConfirmationToken(config, token);
    const { rows: [member = {}] = [] } = await database.query(`SELECT l.name, l.description, r.status, r.id, r.email_id, r.list_id,
        r.nonce, r.confirmed_at, r.confirmed_ip, r.invited_at > (unixepoch() - ${invitationLifetime}) AS invitation_valid
        FROM recipients r JOIN lists l ON l.id = r.list_id WHERE r.id = ?1`, [id]);

    if (confirmedByOwner(member)) return { status: 'approved' };

    const { nonce: stored = '', name = '', description = '', status = '', invitation_valid: valid = '', list_id: listId = '' } = member;

    if (stored !== nonce) throw requestError(404, 'This subscription link is no longer active.');

    return { name, description, status, invitation_valid: valid, privacy_url: unsubscribeLink(config, listId, member) };
};

export const confirm = (database, config, { token = '', ip = '' } = {}) => {
    const [id = '', nonce = ''] = readConfirmationToken(config, token);

    if (!ip) throw requestError(400, 'Your network address is unavailable. Try opening the link directly.');

    return database.transaction(async (client) => {
        const { rows: [member = {}] = [] } = await client.query(`SELECT status, nonce, confirmed_at, confirmed_ip,
            invited_at > (unixepoch() - ${invitationLifetime}) AS invitation_valid FROM recipients WHERE id = ?1`, [id]);

        if (confirmedByOwner(member)) throw requestError(409, 'Subscription approved by admin.');

        const { nonce: stored = '', status = '', invitation_valid: valid = false } = member;

        if (stored !== nonce || (status === 'pending' && !valid)) {
            throw requestError(409, 'This invitation is no longer active. Ask the list owner for a new one.');
        }

        if (status !== 'confirmed') await approve(client, { id, ip });

        return { status: 'confirmed' };
    });
};

const unsubscribeState = async (database, { emailId = '', listId = '', recipientId = '' } = {}) => {
    const { rows: [{ name = '', has_email: email = false, has_membership: membership = false } = {}] = [] } = await database.query(
        `SELECT (SELECT name FROM lists WHERE id = ?2) AS name, EXISTS(SELECT 1 FROM emails WHERE id = ?1) AS has_email,
        EXISTS(SELECT 1 FROM recipients WHERE id = ?3 AND email_id = ?1 AND list_id = ?2) AS has_membership`, [emailId, listId, recipientId]
    );

    return { name, status: membership ? 'subscribed' : 'unsubscribed', all_unsubscribed: !email };
};

export const unsubscribePage = (database, config, { token = '' } = {}) => unsubscribeState(database, readUnsubscribeToken(config, token));

export const unsubscribe = (database, config, { token = '', scope = 'list' } = {}) => {
    if (scope !== 'list' && scope !== 'all') throw requestError(400, 'Choose this list or all lists.');

    const claims = readUnsubscribeToken(config, token);
    const { emailId = '', recipientId = '' } = claims;

    return database.transaction(async (client) => {
        const all = scope === 'all';

        await deleteMemberships(client, emailId, all ? '' : recipientId);

        if (all) await client.query('DELETE FROM emails WHERE id = ?1', [emailId]);

        return unsubscribeState(client, claims);
    });
};
