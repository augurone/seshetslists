import { randomUUID } from 'node:crypto';

import { accessibleList, requireId, requireOwner } from './list-access.js';
import { addressesConfigured, requireConfiguredAddresses, unsubscribeLink } from './mail.js';
import { publishEmail } from './queued-email.js';
import { activeRecipientLimit, storedRecipientLimit } from './recipient-limits.js';
import {
    deleteMatchingMemberships, deleteMemberships, ensureEmail, expiredPublicSignup, invitationLifetime, removeExpiredPublicSignups, rosterCounts, subscriptionsForEmail
} from './recipients.js';
import { logRegistration } from './registration-mail.js';
import { saveRegistration } from './registration-queue.js';
import { emailField, isRequestError, normalizeEmail, readConfirmationToken, readUnsubscribeToken, requestError } from './security.js';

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

const registerInvitation = (database, config, {
    listId = '', address = '', directoryId = '', publicSignup = false, anonymous = false, actor = {}
} = {}) => database.transaction(async (client) => {
    const list = publicSignup ? await publicList(client, listId) : await accessibleList(client, listId, actor, config, true);
    const { sender_email: sender = '' } = list;

    if (publicSignup && !addressesConfigured(config, list)) throw requestError(503, 'Signups for this list are paused. Try again later.');

    requireConfiguredAddresses(config, list);
    await removeExpiredPublicSignups(client, listId, Boolean(directoryId));

    // The address is shared. Only the destination list can supply a membership,
    // confirmation or resend cooldown for this invitation.
    const lookup = directoryId ? 'e.id' : 'e.address';
    const { rows: [member = {}] = [] } = await client.query(`SELECT e.id AS email_id, e.address, r.id, r.status, r.invited_at IS NOT NULL AS resend,
        r.invited_at > (unixepoch() - 300) AS recent, r.invite_sent_at > (unixepoch() - 3600) AS recent_sent,
        EXISTS (SELECT 1 FROM registration_mail_log m JOIN registration_jobs j ON m.id = coalesce(j.retry_log_id, j.log_id)
            WHERE m.recipient_id = r.id AND j.state = 'sending' AND m.attempted_at >= unixepoch() - 120) AS sending
        FROM emails e LEFT JOIN recipients r ON r.email_id = e.id AND r.list_id = ?1 WHERE ${lookup} = ?2`, [listId, directoryId || address]);
    const { email_id: savedId = '', address: email = address, id: existing = '', status = '', resend = false,
        recent = false, sending = false, recent_sent: acceptedRecently = false } = member;

    if (directoryId && !savedId) throw requestError(404, 'Recipient not found.');

    // A full public form must give the same response for every address.
    // Managers and signed-in recipients can still resend an existing invitation.
    const { total = 0, active = 0 } = existing && !anonymous ? {} : await rosterCounts(client, listId);

    if (total >= storedRecipientLimit) throw requestError(409, 'This list has no room for another address.');

    const event = { listId, sender, publicSignup, resend };
    const skip = async (skipped, error = false) => {
        await logRegistration(client, { ...event, recipientId: existing, skipped });

        // Return the error so the skipped entry commits before the caller responds.
        return { error };
    };

    if (status === 'confirmed') {
        const detail = 'This recipient is already confirmed.';

        return skip(detail, publicSignup ? false : requestError(409, detail));
    }

    if (publicSignup && acceptedRecently) return skip('A confirmation email was sent within the last hour.');

    if (recent || sending) {
        const detail = sending ? 'An invitation is already being sent. Wait for it to finish.' : 'Wait five minutes before sending another invitation.';

        return skip(detail, publicSignup ? false : requestError(429, detail, 'invitation_cooldown'));
    }

    const emailId = savedId || randomUUID();

    if (!savedId) await ensureEmail(client, email, emailId);

    // Resends preserve working links, but must never revive an expired one.
    const { rows: [recipient = {}] = [] } = await client.query(`INSERT INTO recipients (id, list_id, email_id, nonce, invited_at)
        VALUES (?1, ?2, ?3, ?4, unixepoch())
        ON CONFLICT (list_id, email_id) DO UPDATE SET invited_at = excluded.invited_at,
        nonce = CASE WHEN recipients.invited_at <= excluded.invited_at - ${invitationLifetime} THEN excluded.nonce ELSE recipients.nonce END
        RETURNING id`, [existing || randomUUID(), listId, emailId, randomUUID()]);
    const { id = '' } = recipient;

    if (!existing && active >= activeRecipientLimit) await client.query('INSERT INTO inactive_recipients (recipient_id) VALUES (?1)', [id]);

    await noteInvitationSource(client, id, publicSignup, Boolean(existing));

    return { job: await saveRegistration(client, { ...event, recipientId: id }, actor, config) };
});

export const invite = async (database, config, enqueueMailing, { input = {}, publicSignup = false, selfService = false, actor = {} } = {}) => {
    const { list_id: listId = '', email = '', email_id: emailId = '' } = input;
    const fromDirectory = !publicSignup && Object.hasOwn(input, 'email_id');

    if (fromDirectory) requireOwner(actor);

    if (fromDirectory && Object.hasOwn(input, 'email')) throw requestError(400, 'Choose one recipient.');

    const target = fromDirectory ? { directoryId: requireId(emailId) } : { address: emailField(email, 'Recipient email') };
    const { job = false, error = false } = await registerInvitation(database, config, {
        listId, ...target, publicSignup, anonymous: publicSignup && !selfService, actor
    });

    if (error) throw error;

    if (!job) return {};

    await publishEmail(database, enqueueMailing, job);
    const { id = '' } = job;

    return { id, status: 'pending', delivery: 'queued' };
};

export const subscribe = async (database, config, enqueueMailing, { input = {} } = {}) => {
    try {
        await invite(database, config, enqueueMailing, { input, publicSignup: true });
    } catch (error) {
        // A queue outage must not distinguish a new signup from a suppressed
        // request. The failed publication is already visible to the owner.
        if (!isRequestError(error)) throw error;

        const { status = 0, code = '' } = error;

        if (status !== 503 || code !== 'queue_unavailable') throw error;
    }

    return { submitted: true };
};

const sessionEmail = ({ email: address = '' } = {}) => {
    const email = normalizeEmail(address);

    if (!email) throw requestError(403, 'This session does not have an email address for managing subscriptions.');

    return email;
};

export const ownSubscriptions = (database, actor) => subscriptionsForEmail(database, sessionEmail(actor));

export const subscribeSelf = async (database, config, enqueueMailing, listId, actor) => {
    const email = sessionEmail(actor);

    await invite(database, config, enqueueMailing, { input: { list_id: listId, email }, publicSignup: true, selfService: true });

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
    { sql: `UPDATE registration_jobs SET state = 'cancelled', retry_at = NULL, cancel_reason = 'Membership confirmed.'
        WHERE log_id IN (SELECT id FROM registration_mail_log WHERE recipient_id = ?1) AND state IN ('queued','retry_scheduled','sending')`, args: [id] },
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

        const { rows: [{ status = '' } = {}] = [] } = await client.query(`SELECT r.status FROM recipients r
            WHERE r.id = ?1 AND r.list_id = ?2 AND NOT (${expiredPublicSignup})`, [id, listId]);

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
