import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

import { hashLink, saveAccountMail } from './account-mail.js';
import { accessibleList, pendingListAdmin, requireId, requireOwner } from './list-access.js';
import { publishEmail } from './queued-email.js';
import { expiredPublicSignup } from './recipients.js';
import {
    adminSessionClaims, adminSessionMatches, adminSessionToken, isRequestError, normalizeEmail, passwordMatches, requestError,
    sessionToken, signedIn, uuidPattern
} from './security.js';

const derivePassword = promisify(scrypt);
const tokenPattern = /^[\w-]{43}$/;
const credentialPattern = /^([a-f0-9]{32})\.([a-f0-9]{128})$/;

const profile = ({ coowner = false, id = '', name = '', email = '' } = {}) => ({ role: coowner ? 'owner' : 'admin', primary: false, id, name, email });

const adminListing = ({ job_state: state = '', job_status: outcome = '', stale = false, detail = '',
    smtp_response: response = '', message_id: messageId = '', retry_at: retryAt = 0, ...admin } = {}) => {
    if (!state) return admin;

    // A retry in flight still has the previous attempt's result on the job.
    if (state === 'sending') return { ...admin, invitation: { status: stale ? 'unknown' : 'sending' } };

    const status = state === 'finished' ? outcome : state;

    return { ...admin, invitation: { status, detail, smtp_response: response, message_id: messageId, retry_at: retryAt } };
};

const ownerProfile = ({ ownerName: name = '', ownerEmail: email = '' } = {}) => ({
    role: 'owner', primary: true, name, ...(email ? { email } : {})
});

const validPassword = async ({ password_hash: passwordHash = '' } = {}, candidate = '') => {
    if (typeof candidate !== 'string' || !candidate.length || candidate.length > 1024) return false;

    const match = credentialPattern.exec(passwordHash ?? '');
    const parts = match ?? [];
    const [, salt = '00'.repeat(16), expected = ''] = parts;
    const derived = await derivePassword(candidate, Buffer.from(salt, 'hex'), 64);

    return Boolean(expected && timingSafeEqual(derived, Buffer.from(expected, 'hex')));
};

const inviteConflict = async (client, email = '') => {
    const { rows: [existing = {}] = [] } = await client.query(
        'SELECT removed_at, password_hash IS NOT NULL AS active FROM admin_accounts WHERE email = ?1', [email]);
    const { removed_at: removed = 0, active = false } = existing;

    if (removed) throw requestError(403, 'An app owner can invite this former administrator again.');

    if (!active) throw requestError(409, 'This administrator already has an invitation.');

    throw requestError(409, 'This administrator already has an active account.');
};

const assignInvite = async (client, list = {}, { id: recipientId = '' } = {}, { id = '' } = {}) => {
    const { id: listId = '', admin_id: administrator = '' } = list;

    if (!listId) return '';

    if (administrator !== id) {
        await client.query(`INSERT INTO list_coadmins (list_id, admin_id) VALUES (?1, ?2)
            ON CONFLICT (list_id, admin_id) DO NOTHING`, [listId, id]);
    }

    return recipientId;
};

const ownerRecipientList = Symbol('owner-recipient-list');

const disallowedNameCharacter = (character) => {
    const code = character.codePointAt(0);

    return code < 32 || code === 127;
};

const ownerLogin = (config, password = '') => {
    if (!passwordMatches(config, password)) throw requestError(401, 'Incorrect email or password.');

    return { signed_in: true, token: sessionToken(config), user: ownerProfile(config) };
};

export const createAccounts = (database, config = {}, enqueueMailing) => {
    const { ownerEmail = '', production = false } = config;

    const queueInvitation = async (job) => {
        await publishEmail(database, enqueueMailing, job);
        const { id = '' } = job;

        return { id, delivery: 'queued' };
    };

    const accountForLink = async (token = '') => {
        if (typeof token !== 'string' || !tokenPattern.test(token)) throw requestError(400, 'This account link is invalid or expired.');

        const { rows: [account = false] = [] } = await database.query(`SELECT id, name, email, password_hash FROM admin_accounts
            WHERE link_hash = ?1 AND link_expires > unixepoch() AND removed_at IS NULL`, [hashLink(token)]);

        if (!account) throw requestError(400, 'This account link is invalid or expired.');

        return account;
    };

    const inviteAccount = async (inputName = '', resolveInvite, { actor = {}, canReinviteRemoved = false, canResend = false } = {}) => {
        const name = typeof inputName === 'string' ? inputName.trim() : '';

        if (!name || name.length > 100 || Array.from(name).some(disallowedNameCharacter)) {
            throw requestError(400, 'Enter an administrator name of up to 100 characters.');
        }

        if (typeof resolveInvite !== 'function') throw new TypeError('An administrator invitation requires a target.');

        const invite = await database.transaction(async (client) => {
            const { address = '', list = {}, recipient = {} } = await resolveInvite(client);
            const email = normalizeEmail(address);

            if (!email) throw requestError(400, 'Enter a valid administrator email.');

            if (email === ownerEmail) throw requestError(409, 'This address already belongs to the app owner.');

            const { rows: [account = false] = [] } = await client.query(`INSERT INTO admin_accounts (id, email, name, session_version)
                VALUES (?1, ?2, ?3, ?4) ON CONFLICT (email) DO UPDATE SET name = excluded.name, removed_at = NULL
                WHERE (admin_accounts.removed_at IS NOT NULL AND ?5)
                  OR (admin_accounts.removed_at IS NULL AND admin_accounts.password_hash IS NULL AND ?6)
                RETURNING id`, [randomUUID(), email, name, randomUUID(), Number(canReinviteRemoved), Number(canResend)]);

            if (!account) return inviteConflict(client, email);

            const recipientId = await assignInvite(client, list, recipient, account);

            return saveAccountMail(client, config, { account, actor, recipientId });
        });

        return queueInvitation(invite);
    };

    const promotionList = async (client, listId, actor) => {
        if (listId !== ownerRecipientList) return accessibleList(client, listId, actor, config, true);

        requireOwner(actor);

        return {};
    };

    const resolvePromotion = async (client, { list_id: listId = ownerRecipientList, recipient_id: recipientId = '' } = {}, actor) => {
        const list = await promotionList(client, listId, actor);
        const { id = '' } = list;
        const { rows: [member = false] = [] } = await client.query(`SELECT r.id, e.address FROM recipients r
            JOIN emails e ON e.id = r.email_id WHERE r.id = ?1 AND (?2 = '' OR r.list_id = ?2)
            AND NOT (${expiredPublicSignup})`, [requireId(recipientId), id]);

        if (!member) throw requestError(404, 'This member is no longer on the list.');

        const { address = '' } = member;

        return { address, list, recipient: member };
    };

    const reserveReset = async (client, email = '') => {
        const { rows: [account = false] = [] } = await client.query(`SELECT id, removed_at,
            password_hash IS NOT NULL AS password_set, coalesce(
                (SELECT requested_at > unixepoch() - 300 FROM account_mail_jobs WHERE admin_id = a.id AND reset = 1),
                link_expires > unixepoch() + 3300, 0) AS recent_reset
            FROM admin_accounts a WHERE email = ?1`, [email]);

        if (!account) return { reason: 'no_admin_account' };

        const { removed_at: removed = 0, password_set: passwordSet = false, recent_reset: recentReset = false } = account;

        if (removed) return { reason: 'admin_removed' };

        if (!passwordSet) return { reason: 'invitation_not_accepted' };

        if (recentReset) return { reason: 'reset_recently_requested' };

        return { job: await saveAccountMail(client, config, { account, reset: true }) };
    };

    const resetFailure = (error) => {
        const { message = '', code = '', name = 'Error' } = error;

        if (isRequestError(error)) return { reason: code === 'queue_unavailable' ? code : 'mail_not_configured', detail: message };

        process.stderr.write(`Administrator password reset failed ${code || name}\n`);

        return { reason: 'internal_error' };
    };

    return {
        async actor(request = {}) {
            if (signedIn(config, request)) return ownerProfile(config);

            const claims = adminSessionClaims(request);
            const { id = '' } = claims;

            if (!id) return {};

            const { rows: [account = false] = [] } = await database.query(`SELECT id, name, email, session_version,
                EXISTS (SELECT 1 FROM app_coowner WHERE admin_id = admin_accounts.id) AS coowner FROM admin_accounts
                WHERE id = ?1 AND removed_at IS NULL AND password_hash IS NOT NULL`, [id]);

            return account && adminSessionMatches(config, account, claims) ? profile(account) : {};
        },

        async login({ email: address = '', password = '' } = {}) {
            const email = normalizeEmail(address);

            if (!address || (email && email === ownerEmail)) return ownerLogin(config, password);

            const { rows: [account = {}] = [] } = await database.query(`SELECT id, name, email, password_hash, session_version,
                EXISTS (SELECT 1 FROM app_coowner WHERE admin_id = admin_accounts.id) AS coowner FROM admin_accounts
                WHERE email = ?1 AND removed_at IS NULL`, [email]);

            if (!await validPassword(account, password)) throw requestError(401, 'Incorrect email or password.');

            return { signed_in: true, token: adminSessionToken(config, account), user: profile(account) };
        },

        async list() {
            const { rows = [] } = await database.query(`SELECT a.id, a.name, a.email, a.created_at,
                EXISTS (SELECT 1 FROM app_coowner WHERE admin_id = a.id) AS coowner,
                CASE WHEN a.password_hash IS NULL THEN 'invited' ELSE 'active' END AS status,
                j.state AS job_state, j.status AS job_status, j.attempted_at < unixepoch() - 120 AS stale,
                j.detail, j.smtp_response, j.message_id, j.retry_at
                FROM admin_accounts a LEFT JOIN account_mail_jobs j
                    ON j.admin_id = a.id AND j.reset = 0 AND a.password_hash IS NULL
                WHERE a.removed_at IS NULL ORDER BY lower(a.name), a.email`);

            return { admins: rows.map(adminListing) };
        },

        invite({ name = '', email: address = '' } = {}, actor = {}) {
            return inviteAccount(name, () => ({ address }), { actor, canReinviteRemoved: true, canResend: true });
        },

        promoteMember({ name = '', ...input } = {}, { role = '', ...actor } = {}) {
            return inviteAccount(name, client => resolvePromotion(client, input, { ...actor, role }), { actor, canReinviteRemoved: role === 'owner' });
        },

        async resendPromotion({ list_id: listId = '', recipient_id: recipientId = '' } = {}, actor) {
            const invite = await database.transaction(async (client) => {
                const list = await accessibleList(client, listId, actor, config, true);
                const { id = '' } = list;
                const { rows: [member = false] = [] } = await client.query(`SELECT a.id FROM recipients r
                    JOIN emails e ON e.id = r.email_id JOIN admin_accounts a ON a.email = e.address
                    WHERE r.list_id = ?1 AND r.id = ?2 AND ${pendingListAdmin}
                    AND NOT (${expiredPublicSignup})`, [id, requireId(recipientId)]);

                if (!member) throw requestError(409, 'This recipient has no pending administrator invitation for this list.');

                return saveAccountMail(client, config, { account: member, actor, recipientId });
            });

            return queueInvitation(invite);
        },

        async remove({ id = '' } = {}, { primary = false } = {}) {
            if (typeof id !== 'string' || !uuidPattern.test(id)) throw requestError(400, 'Choose an administrator account.');

            await database.transaction(async (client) => {
                const { rows: slots = [] } = await client.query('SELECT admin_id FROM app_coowner WHERE admin_id = ?1', [id]);

                if (slots.length && !primary) throw requestError(403, 'Only the app owner can remove the co-owner.');

                const { rowCount = 0 } = await client.query(`UPDATE admin_accounts SET removed_at = unixepoch(), password_hash = NULL,
                    link_hash = NULL, link_expires = NULL, session_version = ?2 WHERE id = ?1 AND removed_at IS NULL`, [id, randomUUID()]);

                if (!rowCount) throw requestError(404, 'Administrator not found.');

                await client.query('DELETE FROM account_mail_jobs WHERE admin_id = ?', [id]);
                await client.query('UPDATE list_administration SET admin_id = NULL WHERE admin_id = ?1', [id]);
                await client.query('DELETE FROM list_coadmins WHERE admin_id = ?1', [id]);
                await client.query('DELETE FROM app_coowner WHERE admin_id = ?1', [id]);
            });

            return { removed: true };
        },

        async setCoowner(input = {}, { primary = false } = {}) {
            if (!primary) throw requestError(403, 'Only the app owner can fill the co-owner slot.');

            if (!Object.hasOwn(input, 'admin_id')) throw requestError(400, 'Choose an administrator for the co-owner slot.');

            const { admin_id: id = '' } = input;

            await database.transaction(async (client) => {
                if (id === '' || id === null) {
                    await client.query('DELETE FROM app_coowner WHERE slot = 1');

                    return;
                }

                if (typeof id !== 'string' || !uuidPattern.test(id)) throw requestError(400, 'Choose an administrator for the co-owner slot.');

                const { rows: accounts = [] } = await client.query('SELECT id FROM admin_accounts WHERE id = ?1 AND removed_at IS NULL', [id]);

                if (!accounts.length) throw requestError(404, 'Administrator not found.');

                await client.query('INSERT INTO app_coowner (slot, admin_id) VALUES (1, ?1) ON CONFLICT (slot) DO UPDATE SET admin_id = excluded.admin_id', [id]);
            });

            return { updated: true };
        },

        async requestReset(email = '') {
            if (!email) return { reason: 'invalid_email' };

            if (email === ownerEmail) return { reason: 'owner_password_is_configured', detail: 'The app owner uses ADMIN_PASSWORD.' };

            try {
                const attempt = await database.transaction(client => reserveReset(client, email));
                const { reason = '', job = {} } = attempt;

                if (reason) return attempt;

                await publishEmail(database, enqueueMailing, job);

                return { reason: 'email_queued' };
            } catch (error) {
                return resetFailure(error);
            }
        },

        async page(token = '') {
            const { name = '', email = '', password_hash: passwordHash = '' } = await accountForLink(token);

            return { name, email, reset: Boolean(passwordHash) };
        },

        async setPassword({ token = '', password = '' } = {}) {
            const { id = '' } = await accountForLink(token);
            const minimum = production ? 16 : 1;

            if (typeof password !== 'string' || password.trim().length < minimum || password.length > 1024) {
                throw requestError(400, `Enter a password with at least ${minimum} ${minimum === 1 ? 'character' : 'characters'}.`);
            }

            const salt = randomBytes(16);
            const derived = await derivePassword(password, salt, 64);
            const credential = `${salt.toString('hex')}.${derived.toString('hex')}`;
            const updated = await database.transaction(async (client) => {
                const { rows: [account = false] = [] } = await client.query(`UPDATE admin_accounts SET password_hash = ?3,
                    session_version = ?4, link_hash = NULL, link_expires = NULL
                    WHERE id = ?1 AND link_hash = ?2 AND link_expires > unixepoch() AND removed_at IS NULL
                    RETURNING id, name, email, session_version,
                    EXISTS (SELECT 1 FROM app_coowner WHERE admin_id = admin_accounts.id) AS coowner`, [id, hashLink(token), credential, randomUUID()]);

                if (!account) throw requestError(409, 'This account link has already been used or expired.');

                await client.query('DELETE FROM account_mail_jobs WHERE admin_id = ?', [id]);

                return account;
            });

            return { signed_in: true, token: adminSessionToken(config, updated), user: profile(updated) };
        }
    };
};
