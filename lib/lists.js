import { randomUUID } from 'node:crypto';

import { placeholders } from './db.js';
import { accessibleList, canViewRoster, listAccess, listAccessFields, listAccessJoins, requireId, requireOwner, selectedIds } from './list-access.js';
import { requireConfiguredAddresses } from './mail.js';
import { mailingState } from './mailing-queue.js';
import { listMailings } from './mailings.js';
import { activeRecipientLimit, recipientIsActive, storedRecipientLimit } from './recipient-limits.js';
import { deleteMatchingMemberships, listRecipients } from './recipients.js';
import { emailField, requestError, textField } from './security.js';
import { signupUrl } from './subscriptions.js';

const latestMailingAttention = async (database, lists) => {
    const managed = lists.filter(({ can_manage: manage = false }) => manage).map(({ id = '' }) => id);

    if (!managed.length) return new Map();

    const { rows = [] } = await database.query(`SELECT l.id, (
        SELECT m.id FROM mailings m WHERE m.list_id = l.id
        AND (CASE ${mailingState}
            WHEN 'paused' THEN 1
            WHEN 'awaiting_queue' THEN m.created_at <= unixepoch() - 300
            ELSE 0 END)
        ORDER BY m.created_at DESC, m.id DESC LIMIT 1
        ) AS mailing_id FROM lists l WHERE l.id IN (${placeholders(managed)})`, managed);

    return new Map(rows.map(({ id = '', mailing_id: mailingId = '' } = {}) => [id, mailingId]));
};

export const overview = async (database, config, { actor = {} } = {}) => {
    const { id = '' } = actor;
    const { senders = new Map(), forwarders = new Set(), addressConfigError = '' } = config;
    const { rows = [] } = await database.query(`SELECT l.*, ${listAccessFields}, count(r.id) FILTER
        (WHERE r.status = 'confirmed') AS confirmed, count(r.id) FILTER
        (WHERE r.status = 'confirmed' AND (${recipientIsActive})) AS active_confirmed
        FROM lists l ${listAccessJoins} LEFT JOIN recipients r ON r.list_id = l.id GROUP BY l.id ORDER BY lower(l.name), l.id`, [id]);

    const lists = rows.map(row => listAccess(row, actor, config));
    const attention = await latestMailingAttention(database, lists);

    return {
        lists: lists.map((list) => {
            const { id: listId = '' } = list;
            const mailingId = attention.get(listId);

            return mailingId ? { ...list, attention_mailing_id: mailingId } : list;
        }),
        senders: [...senders.keys()].toSorted(),
        forwarders: [...forwarders].toSorted(),
        active_recipient_limit: activeRecipientLimit,
        address_config_error: addressConfigError
    };
};

export const listDetail = (database, config, { id = '', actor = {}, includeMailings = true } = {}) => database.snapshot(async (client) => {
    const list = await accessibleList(client, id, actor, config);
    const { can_manage: canManage = false, public_signup: signup = false } = list;
    const recipients = canViewRoster(list) ? await listRecipients(client, list, config) : [];
    const mailings = canManage && includeMailings ? await listMailings(client, id) : [];

    return {
        ...list, public_signup: Boolean(signup), roster_full: recipients.length >= storedRecipientLimit,
        active_recipient_limit: activeRecipientLimit,
        ...(signup ? { signup_url: signupUrl(config, id) } : {}),
        recipients, mailings
    };
});

const setRosterPrivacy = (client, id, privateRoster) => {
    if (privateRoster === true) return client.query('INSERT INTO private_list_rosters (list_id) VALUES (?) ON CONFLICT DO NOTHING', [id]);

    return client.query('DELETE FROM private_list_rosters WHERE list_id = ?', [id]);
};

const insertList = async (client, { id: actorId = '', primary = false } = {}, {
    name = '', description = '', sender_email: sender = '', reply_to: reply = '', public_signup: signup = false, roster_private: privateRoster = false
} = {}) => {
    const id = randomUUID();
    const adminId = primary ? '' : requireId(actorId);

    await client.batch([
        { sql: `INSERT INTO lists (id, name, description, sender_email, reply_to, public_signup) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
            args: [id, name, description, sender, reply, Number(signup)] },
        { sql: `INSERT INTO list_administration (list_id, created_by, admin_id)
            VALUES (?1, NULLIF(?2, ''), NULLIF(?2, ''))`, args: [id, adminId] }
    ]);

    if (privateRoster) await setRosterPrivacy(client, id, true);

    return { id };
};

const ensureSender = (client, email) => client.query('INSERT INTO senders (email) VALUES (?1) ON CONFLICT DO NOTHING', [email]);
const signupValue = value => typeof value === 'boolean' ? Number(value) : -1;

export const saveList = (database, config, { actor = {}, input = {} } = {}) => {
    const {
        id = '', name: title = '', description: about = '', sender_email: from = '', reply_to: replyTo = '', public_signup: signup = '',
        roster_private: privateRoster = false
    } = input;
    const name = textField(title, 'List name', 80);
    const description = textField(about, 'Description', 320, true);
    const sender = emailField(from, 'From email');
    const reply = emailField(replyTo, 'Reply-to email');
    const details = { name, description, sender_email: sender, reply_to: reply, public_signup: signup === true, roster_private: privateRoster === true };

    if (Object.hasOwn(input, 'roster_private') && typeof privateRoster !== 'boolean') {
        throw requestError(400, 'Choose whether to hide the recipient roster.');
    }

    requireConfiguredAddresses(config, details);

    return database.transaction(async (client) => {
        if (id) await accessibleList(client, id, actor, config, true);

        await ensureSender(client, sender);

        if (!id) return insertList(client, actor, details);

        await client.query(`UPDATE lists SET name = ?2, description = ?3, sender_email = ?4, reply_to = ?5,
            public_signup = COALESCE(NULLIF(?6, -1), public_signup) WHERE id = ?1`, [id, name, description, sender, reply, signupValue(signup)]);

        if (Object.hasOwn(input, 'roster_private')) await setRosterPrivacy(client, id, privateRoster);

        return { id };
    });
};

export const duplicateList = (database, config, { actor = {}, input: { id = '' } = {} } = {}) => database.transaction(async (client) => {
    const list = await accessibleList(client, id, actor, config);
    const { name = '' } = list;
    const shortened = name.slice(0, 73);

    return insertList(client, actor, { ...list, name: `${shortened.trimEnd()} (copy)`, public_signup: false });
});

// An announcement attempt can start later than the batch lease. Cancelled
// invitations need a claim time because even unclaimed logs start as 'sending'.
export const sendingLists = `SELECT list_id FROM mailings WHERE lease_until > unixepoch()
    UNION ALL SELECT b.list_id FROM smtp_receipts s
    JOIN deliveries d ON d.id = s.delivery_id JOIN mailings b ON b.id = d.mailing_id
    WHERE s.status = 'sending' AND s.attempted_at >= unixepoch() - 120
    UNION ALL SELECT m.list_id FROM registration_jobs j
    JOIN registration_mail_log m ON m.id = coalesce(j.retry_log_id, j.log_id)
    WHERE m.attempted_at >= unixepoch() - 120
        AND (j.state = 'sending' OR (j.state = 'cancelled' AND j.attempted_at IS NOT NULL AND m.status = 'sending'))`;

const deleteListRows = async (client, id) => {
    const { rows: [busy = false] = [] } = await client.query(`SELECT 1 FROM (${sendingLists}) WHERE list_id = ?1 LIMIT 1`, [id]);

    if (busy) throw requestError(409, 'An email is sending. Wait for it to finish before deleting this list.');

    const mailTables = ['deliveries', 'mailing_attachments', 'mailing_html', 'mailing_job_initiators', 'mailing_jobs'];
    const listTables = ['mailings', 'list_coadmins', 'list_administration', 'lists'];

    await client.batch(mailTables.map(table => ({ sql: `DELETE FROM ${table} WHERE mailing_id IN (SELECT id FROM mailings WHERE list_id = ?1)`, args: [id] })));
    await deleteMatchingMemberships(client, 'list_id = ?1', [id]);
    await client.batch(listTables.map(table => ({ sql: `DELETE FROM ${table} WHERE ${table === 'lists' ? 'id' : 'list_id'} = ?1`, args: [id] })));
};

export const deleteList = (database, config, { actor = {}, input: { id = '' } = {} } = {}) => database.transaction(async (client) => {
    await accessibleList(client, id, actor, config, true);
    await deleteListRows(client, id);

    return { removed: 1 };
});

const activeAdminId = async (client, value) => {
    if (value === '' || value === null) return '';

    const id = requireId(value);
    const { rows = [] } = await client.query('SELECT id FROM admin_accounts WHERE id = ?1 AND removed_at IS NULL', [id]);

    if (!rows.length) throw requestError(404, 'Administrator not found.');

    return id;
};

const setPrimaryAdmin = (client, listId, adminId) => client.batch([
    { sql: `INSERT INTO list_administration (list_id, admin_id) VALUES (?1, NULLIF(?2, ''))
        ON CONFLICT (list_id) DO UPDATE SET admin_id = excluded.admin_id`, args: [listId, adminId] },
    { sql: 'DELETE FROM list_coadmins WHERE list_id = ?1 AND admin_id = ?2', args: [listId, adminId] }
]);

const replaceCoadmins = async (client, { listId = '', selected = [], primary = '' } = {}) => {
    const ids = selected.length ? selectedIds(selected).filter(id => id !== primary) : [];
    const { rows = [] } = ids.length ? await client.query(`SELECT id FROM admin_accounts WHERE removed_at IS NULL
        AND id IN (${placeholders(ids)})`, ids) : {};

    if (rows.length !== ids.length) throw requestError(404, 'One of the selected administrators is unavailable.');

    const assignments = ids.map(id => ({ sql: 'INSERT INTO list_coadmins (list_id, admin_id) VALUES (?1, ?2)', args: [listId, id] }));

    await client.batch([{ sql: 'DELETE FROM list_coadmins WHERE list_id = ?1', args: [listId] }, ...assignments]);
};

export const listTeam = async (database, config, { id = '', actor = {} } = {}) => {
    const { admin_id: adminId = '' } = await accessibleList(database, id, actor, config, true);
    const { rows: admins = [] } = await database.query(`SELECT a.id, a.name, a.email,
        EXISTS(SELECT 1 FROM list_coadmins c WHERE list_id = ?1 AND admin_id = a.id) AS coadmin
        FROM admin_accounts a WHERE a.removed_at IS NULL ORDER BY lower(a.name), a.email`, [id]);

    return { admin_id: adminId, admins };
};

export const saveListTeam = (database, config, { actor = {}, input = {} } = {}) => database.transaction(async (client) => {
    const { id = '', admin_id: selected = '', coadmins = false } = input;
    const { admin_id: current = '' } = await accessibleList(client, id, actor, config, true);
    const changingPrimary = Object.hasOwn(input, 'admin_id');

    if (changingPrimary) requireOwner(actor);

    const primary = changingPrimary ? await activeAdminId(client, selected) : current;

    if (changingPrimary) await setPrimaryAdmin(client, id, primary);

    if (Array.isArray(coadmins)) await replaceCoadmins(client, { listId: id, selected: coadmins, primary });

    return { id };
});

const updateLists = async (client, config, { input = {}, ids = [], lists = [] } = {}) => {
    const { sender_email: from = '', reply_to: replyTo = '', public_signup: signup = '', admin_id: manager = '' } = input;
    const sender = Object.hasOwn(input, 'sender_email') ? emailField(from, 'From email') : '';
    const reply = Object.hasOwn(input, 'reply_to') ? emailField(replyTo, 'Reply-to email') : '';
    const publicSignup = signupValue(signup);
    const changingAdmin = Object.hasOwn(input, 'admin_id');

    if (!sender && !reply && publicSignup < 0 && !changingAdmin) {
        throw requestError(400, 'Choose a setting to change.');
    }

    const admin = changingAdmin ? await activeAdminId(client, manager) : '';

    if (sender || reply) {
        lists.forEach(({ sender_email: previousSender = '', reply_to: previousReply = '' } = {}) => {
            requireConfiguredAddresses(config, { sender_email: sender || previousSender, reply_to: reply || previousReply });
        });
    }

    if (sender) await ensureSender(client, sender);

    await client.query(`UPDATE lists SET sender_email = COALESCE(NULLIF(?, ''), sender_email), reply_to = COALESCE(NULLIF(?, ''), reply_to),
        public_signup = COALESCE(NULLIF(?, -1), public_signup) WHERE id IN (${placeholders(ids)})`,
    [sender, reply, publicSignup, ...ids]);

    if (!changingAdmin) return { updated: ids.length };

    await ids.reduce(async (previous, id) => {
        await previous;
        await setPrimaryAdmin(client, id, admin);
    }, Promise.resolve());

    return { updated: ids.length };
};

export const bulkLists = (database, config, { actor = {}, input = {} } = {}) => {
    requireOwner(actor);

    const { ids: selection = [], operation = '' } = input;
    const ids = selectedIds(selection);

    if (!['update', 'delete'].includes(operation)) throw requestError(400, 'Choose a list action.');

    return database.transaction(async (client) => {
        const { rows: lists = [] } = await client.query(`SELECT id, sender_email, reply_to FROM lists WHERE id IN (${placeholders(ids)})`, ids);

        if (lists.length !== ids.length) throw requestError(404, 'One of the selected lists no longer exists.');

        if (operation === 'update') return updateLists(client, config, { input, ids, lists });

        await ids.reduce(async (previous, id) => {
            await previous;
            await deleteListRows(client, id);
        }, Promise.resolve());

        return { removed: ids.length };
    });
};
