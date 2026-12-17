import { randomUUID } from 'node:crypto';
import { maxMessageImages, recipientOverageMessage } from '../public/message-limits.js';
import { accessibleList, listAccess, listAccessFields, listAccessJoins, pendingListAdmin, requireId, requireOwner, selectedIds } from './list-access.js';
import { announcement, invitation, mailingContent, quotaNotice, reserveSmtpAttempt, respectProviderQuota, sendMessage, unsubscribeLink } from './mail.js';
import { mailingDelayNotice, mailingRetryDelay } from './mailing-queue.js';
import { formatMessage, plainMessageHtml } from './message-content.js';
import { optimizeImages, reviewedImages } from './message-images.js';
import { activeRecipientLimit, recipientIsActive, storedRecipientLimit } from './recipient-limits.js';
import { normalizeEmail, readConfirmationToken, readUnsubscribeToken, RequestError } from './security.js';

const invitationLifetime = 7 * 24 * 60 * 60;
const mailingQuotaNotice = 'The mailbox has reached its sending limit.';
const uncertainDeliveryNotice = 'A delivery outcome is unknown. Review Activity and the sending mailbox before resuming.';
const revokedMailingNotice = 'Sending paused because the administrator who queued it no longer manages this list. A current list manager can resume.';
const hasAdminAccount = `(e.address = ?2 OR EXISTS (SELECT 1 FROM admin_accounts a
  WHERE a.email = e.address AND a.removed_at IS NULL)) AS has_admin_account`;
const canResendAdminInvite = `EXISTS (SELECT 1 FROM admin_accounts a
  WHERE a.email = e.address AND ${pendingListAdmin}) AS can_resend_admin_invite`;
const expiredPublicSignup = `r.status = 'pending' AND r.invited_at IS NOT NULL
  AND r.invited_at <= (unixepoch() - ${invitationLifetime})
  AND EXISTS (SELECT 1 FROM public_signup_memberships p WHERE p.recipient_id = r.id)`;

async function confirmMembership(client, id, ip, replacementNonce = null) {
  await client.query(`UPDATE recipients SET status = 'confirmed', confirmed_at = unixepoch(),
    confirmed_ip = ?2, nonce = COALESCE(?3, nonce) WHERE id = ?1`, [id, ip, replacementNonce]);
  await client.query('DELETE FROM public_signup_memberships WHERE recipient_id = ?1', [id]);
}

function confirmedByOwner(member) {
  // Confirmation through an email link always records a client IP.
  return member?.status === 'confirmed' && member.confirmed_at !== null && member.confirmed_ip === null;
}

async function rosterCounts(database, id) {
  const { rows: [counts] } = await database.query(`SELECT count(*) AS total,
    count(*) FILTER (WHERE ${recipientIsActive}) AS active FROM recipients r
    WHERE r.list_id = ?1 AND NOT (${expiredPublicSignup})`, [id]);
  return counts;
}

function textField(value, label, max, multiline = false) {
  const clean = typeof value === 'string' ? value.trim() : '';
  const invalid = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  if (!clean || clean.length > max || invalid.test(clean)) {
    throw new RequestError(400, `${label} must have 1–${max} characters.`);
  }
  return clean;
}

function emailField(value, label) {
  const email = normalizeEmail(value);
  if (!email) throw new RequestError(400, `Enter a valid ${label.toLowerCase()}.`);
  return email;
}

async function getPublicList(database, id) {
  const { rows: [list] } = await database.query('SELECT * FROM lists WHERE id = ?1 AND public_signup', [requireId(id)]);
  if (!list) throw new RequestError(404, 'This list’s signup form is unavailable.');
  return list;
}

function signupUrl(config, id) {
  const url = new URL('/subscribe', config.origin);
  url.searchParams.set('list', id);
  return url.href;
}

async function deleteMatchingMemberships(client, membership, args) {
  await client.query(`UPDATE deliveries SET recipient_id = NULL,
    status = CASE status WHEN 'pending' THEN 'skipped' WHEN 'sending' THEN 'unknown' ELSE status END
    WHERE recipient_id IN (SELECT id FROM recipients WHERE ${membership})`, args);
  await client.query(`DELETE FROM public_signup_memberships WHERE recipient_id IN (
    SELECT id FROM recipients WHERE ${membership}
  )`, args);
  await client.query(`DELETE FROM inactive_recipients WHERE recipient_id IN (
    SELECT id FROM recipients WHERE ${membership}
  )`, args);
  return client.query(`DELETE FROM recipients WHERE ${membership}`, args);
}

async function removeExpiredPublicSignups(client, listId) {
  const { rows } = await client.query(`SELECT r.id, r.email_id FROM recipients r
    WHERE r.list_id = ?1 AND (${expiredPublicSignup})`, [listId]);
  if (!rows.length) return;
  await deleteMatchingMemberships(client, `id IN (${placeholders(rows)})`, rows.map(row => row.id));
  await client.query(`DELETE FROM emails WHERE id IN (${placeholders(rows)})
    AND NOT EXISTS (SELECT 1 FROM recipients WHERE email_id = emails.id)`, rows.map(row => row.email_id));
}

function deleteMemberships(client, emailId, recipientId) {
  return deleteMatchingMemberships(client, 'email_id = ?1 AND (?2 IS NULL OR id = ?2)', [emailId, recipientId]);
}

function placeholders(values) {
  return values.map(() => '?').join(', ');
}

async function insertList(client, actor, { name, description, sender_email, reply_to, public_signup }) {
  const id = randomUUID();
  await client.query(`INSERT INTO lists (id, name, description, sender_email, reply_to, public_signup)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6)`, [id, name, description, sender_email, reply_to, Number(public_signup)]);
  await client.query('INSERT INTO list_administration (list_id, created_by, admin_id) VALUES (?1, ?2, ?2)', [id, actor.id]);
  return { id };
}

async function getMailingList(database, id) {
  const { rows: [mailing] } = await database.query('SELECT list_id FROM mailings WHERE id = ?1', [requireId(id)]);
  if (!mailing) throw new RequestError(404, 'Mailing not found.');
  return mailing.list_id;
}

async function updatePrimaryAdmin(client, listId, adminId) {
  await client.query(`INSERT INTO list_administration (list_id, admin_id) VALUES (?1, ?2)
    ON CONFLICT (list_id) DO UPDATE SET admin_id = excluded.admin_id`, [listId, adminId]);
  await client.query('DELETE FROM list_coadmins WHERE list_id = ?1 AND admin_id = ?2', [listId, adminId]);
}

async function activeAdminId(client, value) {
  if (value === null) return null;
  const id = requireId(value);
  const { rows } = await client.query('SELECT id FROM admin_accounts WHERE id = ?1 AND removed_at IS NULL', [id]);
  if (!rows.length) throw new RequestError(404, 'Administrator not found.');
  return id;
}

async function deleteList(client, id) {
  const { rows: [busy] } = await client.query('SELECT id FROM mailings WHERE list_id = ?1 AND lease_until > unixepoch() LIMIT 1', [id]);
  if (busy) throw new RequestError(409, 'A mailing is sending. Wait for it to finish before deleting this list.');
  for (const table of ['deliveries', 'mailing_attachments', 'mailing_html', 'mailing_job_initiators', 'mailing_jobs']) {
    await client.query(`DELETE FROM ${table} WHERE mailing_id IN (SELECT id FROM mailings WHERE list_id = ?1)`, [id]);
  }
  await deleteMatchingMemberships(client, 'list_id = ?1', [id]);
  for (const table of ['mailings', 'list_coadmins', 'list_administration']) {
    await client.query(`DELETE FROM ${table} WHERE list_id = ?1`, [id]);
  }
  await client.query('DELETE FROM lists WHERE id = ?1', [id]);
}

async function removeMailingJob(client, mailingId, jobId) {
  await client.query(`DELETE FROM mailing_job_initiators WHERE mailing_id = ?1
    AND EXISTS (SELECT 1 FROM mailing_jobs WHERE mailing_id = ?1 AND id = ?2)`, [mailingId, jobId]);
  await client.query('DELETE FROM mailing_jobs WHERE mailing_id = ?1 AND id = ?2', [mailingId, jobId]);
}

async function requireQueuedMailingAccess(client, config, mailing, jobId) {
  const { rows: [initiator] } = await client.query(`SELECT i.admin_id, a.id AS active_admin,
    EXISTS (SELECT 1 FROM app_coowner WHERE admin_id = a.id) AS coowner
    FROM mailing_jobs j JOIN mailing_job_initiators i ON i.mailing_id = j.mailing_id
    LEFT JOIN admin_accounts a ON a.id = i.admin_id AND a.removed_at IS NULL AND a.password_hash IS NOT NULL
    WHERE j.mailing_id = ?1 AND j.id = ?2`, [mailing.id, jobId]);
  if (!initiator || (initiator.admin_id !== null && !initiator.active_admin)) throw new RequestError(403, revokedMailingNotice);
  if (initiator.admin_id === null) return;
  const actor = { id: initiator.admin_id, role: initiator.coowner ? 'owner' : 'admin' };
  const list = await accessibleList(client, mailing.list_id, actor, config);
  if (!list.can_manage) throw new RequestError(403, revokedMailingNotice);
}

async function unsubscribeState(database, { emailId, listId, recipientId }) {
  const { rows: [row] } = await database.query(`SELECT (SELECT name FROM lists WHERE id = ?2) AS name,
    EXISTS(SELECT 1 FROM emails WHERE id = ?1) AS has_email,
    EXISTS(SELECT 1 FROM recipients WHERE id = ?3 AND email_id = ?1 AND list_id = ?2) AS has_membership`,
  [emailId, listId, recipientId]);
  return { name: row.name, status: row.has_membership ? 'subscribed' : 'unsubscribed', all_unsubscribed: !row.has_email };
}

const mailingSummary = `SELECT m.id, m.list_id, m.subject, m.sender_email, m.reply_to, m.created_at, m.notice,
  count(d.id) AS total,
  count(*) FILTER (WHERE d.status IN ('pending', 'sending')) AS remaining,
  count(*) FILTER (WHERE d.status = 'accepted') AS accepted,
  count(*) FILTER (WHERE d.status = 'failed') AS failed,
  count(*) FILTER (WHERE d.status = 'unknown') AS unknown,
  count(*) FILTER (WHERE d.status = 'skipped') AS skipped
  FROM mailings m LEFT JOIN deliveries d ON d.mailing_id = m.id`;

async function deliveryRows(database, id) {
  const { rows } = await database.query(`SELECT e.address AS email, d.status FROM deliveries d
    LEFT JOIN recipients r ON r.id = d.recipient_id LEFT JOIN emails e ON e.id = r.email_id
    WHERE d.mailing_id = ?1 ORDER BY e.address IS NULL, e.address, d.id`, [id]);
  return rows;
}

async function savedAttachments(database, id) {
  const { rows } = await database.query(`SELECT id, position, name, type, data FROM mailing_attachments
    WHERE mailing_id = ?1 ORDER BY position`, [id]);
  return rows;
}

async function copiedAttachments(database, listId, ids) {
  if (!Array.isArray(ids) || ids.length > maxMessageImages || ids.length !== new Set(ids).size) {
    throw new RequestError(400, `Attach up to ${maxMessageImages} images per message.`);
  }
  if (!ids.length) return [];
  const { rows } = await database.query(`SELECT a.id, a.name, a.type, a.data FROM mailing_attachments a
    JOIN mailings m ON m.id = a.mailing_id
    WHERE m.list_id = ? AND a.id IN (${ids.map(() => '?').join(', ')})`, [listId, ...ids.map(requireId)]);
  if (rows.length !== ids.length) throw new RequestError(404, 'An attachment is unavailable on this list.');
  const byId = new Map(rows.map(row => [row.id, row]));
  return ids.map(id => byId.get(id));
}

function matchingAttachments(left, right) {
  return left.length === right.length && left.every((file, index) => {
    const other = right[index];
    return file.name === other.name && file.type === other.type && Buffer.from(file.data).equals(Buffer.from(other.data));
  });
}

export function createService(database, config, transportFactory) {
  function addressesConfigured(sender, reply) {
    return config.senders.has(sender) && config.forwarders.has(reply);
  }

  function requireConfiguredAddresses(sender, reply) {
    if (config.addressConfigError) throw new RequestError(503, config.addressConfigError);
    if (!config.senders.has(sender)) throw new RequestError(422, 'The From mailbox is missing from MAIL_SENDERS.');
    if (!config.forwarders.has(reply)) throw new RequestError(422, 'The Reply-to address is missing from MAIL_REPLY_FORWARDERS.');
  }

  function openMailbox({ sender_email, reply_to }) {
    requireConfiguredAddresses(sender_email, reply_to);
    return transportFactory(sender_email, config.senders.get(sender_email));
  }

  async function sendInvitation({ list_id, email: input }, publicSignup, actor) {
    const email = emailField(input, 'Recipient email');
    const invitationData = await database.transaction(async client => {
      const list = publicSignup ? await getPublicList(client, list_id) : await accessibleList(client, list_id, actor, config, true);
      if (publicSignup && !addressesConfigured(list.sender_email, list.reply_to)) {
        throw new RequestError(503, 'Signups for this list are paused. Try again later.');
      }
      requireConfiguredAddresses(list.sender_email, list.reply_to);
      await removeExpiredPublicSignups(client, list.id);
      const { rows: [member] } = await client.query(`SELECT r.id, r.status, r.nonce,
        r.invited_at > (unixepoch() - 300) AS recent, r.invite_sent_at > (unixepoch() - 3600) AS recent_sent
        FROM recipients r JOIN emails e ON e.id = r.email_id WHERE r.list_id = ?1 AND e.address = ?2`, [list.id, email]);
      if (publicSignup && member && (member.status === 'confirmed' || member.recent || member.recent_sent)) return null;
      if (member?.status === 'confirmed') throw new RequestError(409, 'This recipient is already confirmed.');
      if (member?.recent) throw new RequestError(429, 'Wait five minutes before sending another invitation.');
      const counts = member ? null : await rosterCounts(client, list.id);
      if (counts && counts.total >= storedRecipientLimit) {
        throw new RequestError(409, 'This list has no room for another address.');
      }
      if (!await reserveSmtpAttempt(client, list.sender_email)) {
        throw new RequestError(429, publicSignup ? 'Signups are busy. Try again later.' : quotaNotice);
      }
      await client.query('INSERT INTO emails (id, address) VALUES (?1, ?2) ON CONFLICT (address) DO NOTHING', [randomUUID(), email]);
      const { rows: [recipient] } = await client.query(`INSERT INTO recipients (id, list_id, email_id, nonce, invited_at)
        VALUES (?1, ?2, (SELECT id FROM emails WHERE address = ?3), ?4, unixepoch())
        ON CONFLICT (list_id, email_id) DO UPDATE SET invited_at = excluded.invited_at
        RETURNING id, email_id, nonce`, [member?.id ?? randomUUID(), list.id, email, member?.nonce ?? randomUUID()]);
      if (counts && counts.active >= activeRecipientLimit) {
        await client.query('INSERT INTO inactive_recipients (recipient_id) VALUES (?1)', [recipient.id]);
      }
      if (publicSignup && !member) {
        await client.query('INSERT INTO public_signup_memberships (recipient_id) VALUES (?1)', [recipient.id]);
      } else if (!publicSignup) {
        await client.query('DELETE FROM public_signup_memberships WHERE recipient_id = ?1', [recipient.id]);
      }
      return { recipient: { ...recipient, email }, list };
    });
    if (!invitationData) return {};
    const { recipient, list } = invitationData;
    const transport = openMailbox(list);
    try {
      const result = await sendMessage(transport, invitation(config, list, recipient));
      await respectProviderQuota(database, list.sender_email, result);
      if (result.status !== 'accepted') {
        throw new RequestError(502, publicSignup ? 'The confirmation email could not be sent. Try again later.' : result.notice);
      }
      await database.query('UPDATE recipients SET invite_sent_at = unixepoch() WHERE id = ?1 AND nonce = ?2',
        [recipient.id, recipient.nonce]);
      return { id: recipient.id };
    } finally {
      transport.close();
    }
  }

  return {
    async overview(actor) {
      const { rows } = await database.query(`SELECT l.*, ${listAccessFields}, count(r.id) FILTER
        (WHERE r.status = 'confirmed') AS confirmed, count(r.id) FILTER
        (WHERE r.status = 'confirmed' AND (${recipientIsActive})) AS active_confirmed
        FROM lists l ${listAccessJoins} LEFT JOIN recipients r ON r.list_id = l.id GROUP BY l.id ORDER BY lower(l.name), l.id`, [actor.id]);
      return { lists: rows.map(row => listAccess(row, actor, config)), senders: [...config.senders.keys()].sort(), forwarders: [...config.forwarders].sort(),
        active_recipient_limit: activeRecipientLimit, address_config_error: config.addressConfigError };
    },

    async listDetail({ list_id }, actor) {
      const list = await accessibleList(database, list_id, actor, config);
      const { rows } = await database.query(`SELECT r.id, e.address AS email, r.status, r.invite_sent_at, (${recipientIsActive}) AS active,
        r.confirmed_at${list.can_manage ? `, r.confirmed_ip, ${hasAdminAccount}, ${canResendAdminInvite}` : ''}
        FROM recipients r JOIN emails e ON e.id = r.email_id
        WHERE r.list_id = ?1 AND NOT (${expiredPublicSignup}) ORDER BY e.address`, list.can_manage ? [list.id, config.ownerEmail] : [list.id]);
      const recipients = rows.map(row => ({ ...row, active: Boolean(row.active) }));
      const result = { ...list, public_signup: Boolean(list.public_signup), roster_full: recipients.length >= storedRecipientLimit,
        active_recipient_limit: activeRecipientLimit,
        signup_url: list.public_signup ? signupUrl(config, list.id) : null };
      if (!list.can_manage) return { ...result, recipients, mailings: [] };
      const { rows: mailings } = await database.query(`${mailingSummary}
        WHERE m.list_id = ?1 GROUP BY m.id ORDER BY m.created_at DESC LIMIT 50`, [list.id]);
      return { ...result, recipients, mailings };
    },

    async signupPage(id) {
      const list = await getPublicList(database, id);
      const { total } = await rosterCounts(database, list.id);
      const listFull = total >= storedRecipientLimit;
      return { name: list.name, description: list.description, privacy_url: config.privacyUrl, list_full: listFull,
        accepting_signups: !listFull && addressesConfigured(list.sender_email, list.reply_to) };
    },

    async signupQrUrl(id, actor) {
      await accessibleList(database, id, actor, config, true);
      const list = await getPublicList(database, id);
      return signupUrl(config, list.id);
    },

    async deliveryDetails(id, actor) {
      await accessibleList(database, await getMailingList(database, id), actor, config, true);
      return { deliveries: await deliveryRows(database, id) };
    },

    async mailingDetail(id, listId, actor) {
      await accessibleList(database, listId, actor, config, true);
      const { rows: [summary] } = await database.query(`${mailingSummary}
        WHERE m.id = ?1 AND m.list_id = ?2 GROUP BY m.id`, [requireId(id), requireId(listId)]);
      if (!summary) throw new RequestError(404, 'Mailing not found.');
      const [content, files, deliveries] = await Promise.all([
        database.query(`SELECT m.body, h.html FROM mailings m LEFT JOIN mailing_html h ON h.mailing_id = m.id WHERE m.id = ?1`, [id]),
        database.query(`SELECT id, position, name, type, length(data) AS size FROM mailing_attachments WHERE mailing_id = ?1 ORDER BY position`, [id]),
        deliveryRows(database, id)
      ]);
      return { ...summary, ...content.rows[0], attachments: files.rows, deliveries };
    },

    async mailingAttachment(id, actor) {
      const { rows: [mailing] } = await database.query(`SELECT m.list_id FROM mailing_attachments a
        JOIN mailings m ON m.id = a.mailing_id WHERE a.id = ?1`, [requireId(id)]);
      if (!mailing) throw new RequestError(404, 'Attachment not found.');
      await accessibleList(database, mailing.list_id, actor, config, true);
      const { rows: [file] } = await database.query('SELECT type, data FROM mailing_attachments WHERE id = ?1', [id]);
      if (!file) throw new RequestError(404, 'Attachment not found.');
      return file;
    },

    async saveList(input, actor) {
      const name = textField(input.name, 'List name', 80);
      const description = textField(input.description, 'Description', 320, true);
      const sender = emailField(input.sender_email, 'From email');
      const reply = emailField(input.reply_to, 'Reply-to email');
      requireConfiguredAddresses(sender, reply);
      return database.transaction(async client => {
        const list = input.id ? await accessibleList(client, input.id, actor, config, true) : null;
        await client.query('INSERT INTO senders (email) VALUES (?1) ON CONFLICT DO NOTHING', [sender]);
        if (!list) return insertList(client, actor, { name, description, sender_email: sender, reply_to: reply, public_signup: input.public_signup === true });
        const publicSignup = typeof input.public_signup === 'boolean' ? Number(input.public_signup) : null;
        await client.query(`UPDATE lists SET name = ?2, description = ?3, sender_email = ?4, reply_to = ?5,
          public_signup = COALESCE(?6, public_signup) WHERE id = ?1`, [list.id, name, description, sender, reply, publicSignup]);
        return { id: list.id };
      });
    },

    duplicateList(input, actor) {
      return database.transaction(async client => {
        const list = await accessibleList(client, input.id, actor, config);
        return insertList(client, actor, { ...list, name: `${list.name.slice(0, 73).trimEnd()} (copy)`, public_signup: false });
      });
    },

    deleteList(input, actor) {
      return database.transaction(async client => {
        const list = await accessibleList(client, input.id, actor, config, true);
        await deleteList(client, list.id);
        return { removed: 1 };
      });
    },

    async listTeam(id, actor) {
      const list = await accessibleList(database, id, actor, config, true);
      const { rows } = await database.query(`SELECT a.id, a.name, a.email,
        EXISTS(SELECT 1 FROM list_coadmins c WHERE list_id = ?1 AND admin_id = a.id) AS coadmin
        FROM admin_accounts a WHERE a.removed_at IS NULL ORDER BY lower(a.name), a.email`, [list.id]);
      return { admin_id: list.admin_id, admins: rows };
    },

    saveListTeam(input, actor) {
      return database.transaction(async client => {
        const list = await accessibleList(client, input.id, actor, config, true);
        let primary = list.admin_id;
        if (Object.hasOwn(input, 'admin_id')) {
          requireOwner(actor);
          primary = await activeAdminId(client, input.admin_id);
          await updatePrimaryAdmin(client, list.id, primary);
        }
        if (Array.isArray(input.coadmins)) {
          const ids = input.coadmins.length ? selectedIds(input.coadmins).filter(id => id !== primary) : [];
          if (ids.length) {
            const { rows } = await client.query(`SELECT id FROM admin_accounts WHERE removed_at IS NULL AND id IN (${placeholders(ids)})`, ids);
            if (rows.length !== ids.length) throw new RequestError(404, 'One of the selected administrators is unavailable.');
          }
          await client.query('DELETE FROM list_coadmins WHERE list_id = ?1', [list.id]);
          for (const id of ids) await client.query('INSERT INTO list_coadmins (list_id, admin_id) VALUES (?1, ?2)', [list.id, id]);
        }
        return { id: list.id };
      });
    },

    bulkLists(input, actor) {
      requireOwner(actor);
      const ids = selectedIds(input.ids);
      if (!['update', 'delete'].includes(input.operation)) throw new RequestError(400, 'Choose a list action.');
      return database.transaction(async client => {
        const { rows: lists } = await client.query(`SELECT id, sender_email, reply_to FROM lists WHERE id IN (${placeholders(ids)})`, ids);
        if (lists.length !== ids.length) throw new RequestError(404, 'One of the selected lists no longer exists.');
        if (input.operation === 'delete') {
          for (const id of ids) await deleteList(client, id);
          return { removed: ids.length };
        }
        const sender = Object.hasOwn(input, 'sender_email') ? emailField(input.sender_email, 'From email') : null;
        const reply = Object.hasOwn(input, 'reply_to') ? emailField(input.reply_to, 'Reply-to email') : null;
        const signup = typeof input.public_signup === 'boolean' ? Number(input.public_signup) : null;
        const changingAdmin = Object.hasOwn(input, 'admin_id');
        if (!sender && !reply && signup === null && !changingAdmin) throw new RequestError(400, 'Choose a setting to change.');
        const admin = changingAdmin ? await activeAdminId(client, input.admin_id) : null;
        if (sender || reply) {
          for (const list of lists) requireConfiguredAddresses(sender ?? list.sender_email, reply ?? list.reply_to);
        }
        if (sender) await client.query('INSERT INTO senders (email) VALUES (?1) ON CONFLICT DO NOTHING', [sender]);
        await client.query(`UPDATE lists SET sender_email = COALESCE(?, sender_email), reply_to = COALESCE(?, reply_to),
          public_signup = COALESCE(?, public_signup) WHERE id IN (${placeholders(ids)})`, [sender, reply, signup, ...ids]);
        if (changingAdmin) for (const id of ids) await updatePrimaryAdmin(client, id, admin);
        return { updated: ids.length };
      });
    },

    invite(input, actor) {
      return sendInvitation(input, false, actor);
    },

    async subscribe(input) {
      await sendInvitation(input, true);
      return { submitted: true };
    },

    approveMembership({ list_id, id: value }, actor) {
      requireOwner(actor);
      const id = requireId(value);
      return database.transaction(async client => {
        const list = await accessibleList(client, list_id, actor, config, true);
        const { rows: [member] } = await client.query('SELECT status FROM recipients WHERE id = ?1 AND list_id = ?2', [id, list.id]);
        if (!member) throw new RequestError(404, 'Recipient not found.');
        if (member.status === 'pending') await confirmMembership(client, id, null, randomUUID());
        return { status: 'confirmed' };
      });
    },

    async removeRecipient({ list_id, id }, actor) {
      return database.transaction(async client => {
        await accessibleList(client, list_id, actor, config, true);
        const { rows: [member] } = await client.query('SELECT email_id FROM recipients WHERE id = ?1 AND list_id = ?2',
          [requireId(id), requireId(list_id)]);
        if (!member) throw new RequestError(404, 'Recipient not found.');
        await deleteMemberships(client, member.email_id, id);
        return { id };
      });
    },

    setRecipientActive({ list_id, id: value, active }, actor) {
      const id = requireId(value);
      if (typeof active !== 'boolean') throw new RequestError(400, 'Choose whether this recipient is active.');
      return database.transaction(async client => {
        const list = await accessibleList(client, list_id, actor, config, true);
        const { rows: [recipient] } = await client.query(`SELECT (${recipientIsActive}) AS active FROM recipients r
          WHERE r.id = ?1 AND r.list_id = ?2 AND NOT (${expiredPublicSignup})`, [id, list.id]);
        if (!recipient) throw new RequestError(404, 'Recipient not found.');
        if (Boolean(recipient.active) === active) return { id, active };
        if (active) {
          await client.query('DELETE FROM inactive_recipients WHERE recipient_id = ?1', [id]);
        } else {
          await client.query('INSERT INTO inactive_recipients (recipient_id) VALUES (?1)', [id]);
          await client.query("UPDATE deliveries SET status = 'skipped' WHERE recipient_id = ?1 AND status = 'pending'", [id]);
        }
        return { id, active };
      });
    },

    importRecipients(input, actor) {
      const raw = typeof input.emails === 'string' ? input.emails : '';
      const addresses = [...new Set(raw.split(/[,\n]/).map(value => value.trim()).filter(Boolean).map(value => emailField(value, 'Recipient email')))];
      if (!addresses.length) throw new RequestError(400, 'Enter at least one email address.');
      if (addresses.length > storedRecipientLimit) throw new RequestError(400, 'This import contains too many addresses for one list.');
      return database.transaction(async client => {
        const list = await accessibleList(client, input.list_id, actor, config, true);
        await removeExpiredPublicSignups(client, list.id);
        const { rows } = await client.query(`SELECT e.address, (${recipientIsActive}) AS active FROM recipients r
          JOIN emails e ON e.id = r.email_id WHERE r.list_id = ?1`, [list.id]);
        const known = new Set(rows.map(row => row.address));
        const added = addresses.filter(address => !known.has(address));
        if (rows.length + added.length > storedRecipientLimit) throw new RequestError(409, 'This list does not have room for all the addresses in this import.');
        const activeSpots = Math.max(0, activeRecipientLimit - rows.filter(row => row.active).length);
        for (const [index, address] of added.entries()) {
          const id = randomUUID();
          await client.query('INSERT INTO emails (id, address) VALUES (?1, ?2) ON CONFLICT (address) DO NOTHING', [randomUUID(), address]);
          await client.query(`INSERT INTO recipients (id, list_id, email_id, nonce)
            VALUES (?1, ?2, (SELECT id FROM emails WHERE address = ?3), ?4)`, [id, list.id, address, randomUUID()]);
          if (index >= activeSpots) await client.query('INSERT INTO inactive_recipients (recipient_id) VALUES (?1)', [id]);
        }
        await client.query(`DELETE FROM public_signup_memberships WHERE recipient_id IN (
          SELECT r.id FROM recipients r JOIN emails e ON e.id = r.email_id
          WHERE r.list_id = ? AND e.address IN (${placeholders(addresses)})
        )`, [list.id, ...addresses]);
        const inactive = Math.max(0, added.length - activeSpots);
        return { added: added.length, existing: addresses.length - added.length, ...(inactive ? { inactive } : {}) };
      });
    },

    bulkRemoveRecipients(input, actor) {
      const ids = selectedIds(input.ids);
      return database.transaction(async client => {
        const list = await accessibleList(client, input.list_id, actor, config, true);
        const result = await deleteMatchingMemberships(client, `list_id = ? AND id IN (${placeholders(ids)})`, [list.id, ...ids]);
        return { removed: result.rowCount };
      });
    },

    async allRecipients(actor, offset = 0) {
      requireOwner(actor);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new RequestError(400, 'Invalid page.');
      const { rows } = await database.query(`SELECT e.id, e.address AS email, count(r.id) AS lists, min(r.id) AS recipient_id,
        json_group_array(json_object('id', l.id, 'name', l.name)) FILTER (WHERE r.status = 'confirmed') AS confirmed_lists,
        ${hasAdminAccount} FROM emails e
        LEFT JOIN recipients r ON r.email_id = e.id AND NOT (${expiredPublicSignup})
        LEFT JOIN lists l ON l.id = r.list_id
        GROUP BY e.id ORDER BY e.address LIMIT 101 OFFSET ?1`, [offset, config.ownerEmail]);
      const recipients = rows.slice(0, 100).map(({ confirmed_lists, ...row }) => {
        const lists = JSON.parse(confirmed_lists).sort((a, b) => a.name.localeCompare(b.name));
        return { ...row, confirmed: lists.length, confirmed_lists: lists };
      });
      return { recipients, more: rows.length > 100, offset };
    },

    purgeRecipients(input, actor) {
      requireOwner(actor);
      const ids = selectedIds(input.ids);
      return database.transaction(async client => {
        await deleteMatchingMemberships(client, `email_id IN (${placeholders(ids)})`, ids);
        const result = await client.query(`DELETE FROM emails WHERE id IN (${placeholders(ids)})`, ids);
        return { removed: result.rowCount };
      });
    },

    async confirmationPage(token) {
      const [id, nonce] = readConfirmationToken(config, token);
      const { rows: [row] } = await database.query(`SELECT l.name, l.description, r.status, r.id, r.email_id, r.list_id,
        r.nonce, r.confirmed_at, r.confirmed_ip,
        r.invited_at > (unixepoch() - ${invitationLifetime}) AS invitation_valid FROM recipients r
        JOIN lists l ON l.id = r.list_id WHERE r.id = ?1`, [id]);
      if (confirmedByOwner(row)) return { status: 'approved' };
      if (!row || row.nonce !== nonce) throw new RequestError(404, 'This subscription link is no longer active.');
      return { name: row.name, description: row.description, status: row.status, invitation_valid: row.invitation_valid,
        privacy_url: unsubscribeLink(config, row.list_id, row) };
    },

    async confirm(token, ip) {
      const [id, nonce] = readConfirmationToken(config, token);
      if (!ip) throw new RequestError(400, 'Your network address is unavailable. Try opening the link directly.');
      return database.transaction(async client => {
        const { rows: [member] } = await client.query(`SELECT status, nonce, confirmed_at, confirmed_ip,
          invited_at > (unixepoch() - ${invitationLifetime}) AS invitation_valid
          FROM recipients WHERE id = ?1`, [id]);
        if (confirmedByOwner(member)) throw new RequestError(409, 'Subscription approved by admin.');
        if (member?.nonce !== nonce || (member.status === 'pending' && !member.invitation_valid)) {
          throw new RequestError(409, 'This invitation is no longer active. Ask the list owner for a new one.');
        }
        if (member.status === 'confirmed') return { status: 'confirmed' };
        await confirmMembership(client, id, ip);
        return { status: 'confirmed' };
      });
    },

    unsubscribePage(token) {
      return unsubscribeState(database, readUnsubscribeToken(config, token));
    },

    async unsubscribe(token, scope = 'list') {
      if (scope !== 'list' && scope !== 'all') throw new RequestError(400, 'Choose this list or all lists.');
      const claims = readUnsubscribeToken(config, token);
      return database.transaction(async client => {
        await deleteMemberships(client, claims.emailId, scope === 'all' ? null : claims.recipientId);
        if (scope === 'all') await client.query('DELETE FROM emails WHERE id = ?1', [claims.emailId]);
        return unsubscribeState(client, claims);
      });
    },

    async createMailing(input, actor) {
      const id = requireId(input.id);
      await accessibleList(database, input.list_id, actor, config, true);
      const recipientIds = input.recipient_ids === undefined ? null : selectedIds(input.recipient_ids);
      if (recipientIds && recipientIds.length > activeRecipientLimit) {
        throw new RequestError(400, recipientOverageMessage(recipientIds.length - activeRecipientLimit));
      }
      const subject = textField(input.subject, 'Subject', 160);
      const copied = await copiedAttachments(database, input.list_id, input.attachment_ids ?? []);
      const files = input.files ?? [];
      const attachmentCount = copied.length + (Array.isArray(files) ? files.length : 0);
      if (attachmentCount > maxMessageImages) throw new RequestError(400, `Insert up to ${maxMessageImages} images per message.`);
      const markup = input.html === undefined && attachmentCount
        ? plainMessageHtml(textField(input.body, 'Message', 24000, true)) : input.html;
      const { html, text } = markup === undefined ? { html: null, text: input.body } : formatMessage(markup, attachmentCount);
      const body = textField(text, 'Message', 24000, true);
      const optimized = input.image_proofs === undefined ? await optimizeImages(files, copied.length, input.image_formats)
        : await reviewedImages(config, id, files, input.image_proofs);
      const attachments = [...copied, ...optimized];
      return database.transaction(async client => {
        const list = await accessibleList(client, input.list_id, actor, config, true);
        requireConfiguredAddresses(list.sender_email, list.reply_to);
        const { rowCount } = await client.query(`INSERT INTO mailings
          (id, list_id, list_name, sender_email, reply_to, subject, body) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
          ON CONFLICT (id) DO NOTHING`, [id, list.id, list.name, list.sender_email, list.reply_to, subject, body]);
        if (!rowCount) {
          const { rows: [existing] } = await client.query(`SELECT m.list_id, m.subject, m.body, h.html
            FROM mailings m LEFT JOIN mailing_html h ON h.mailing_id = m.id WHERE m.id = ?1`, [id]);
          if (existing.list_id !== list.id || existing.subject !== subject || existing.body !== body || existing.html !== html ||
              !matchingAttachments(await savedAttachments(client, id), attachments)) {
            throw new RequestError(409, 'This mailing ID belongs to a different message. Check your list activity.');
          }
          if (recipientIds) {
            const { rows } = await client.query('SELECT recipient_id FROM deliveries WHERE mailing_id = ?1', [id]);
            const saved = new Set(rows.map(row => row.recipient_id));
            if (saved.size !== recipientIds.length || !recipientIds.every(recipientId => saved.has(recipientId))) {
              throw new RequestError(409, 'This mailing already has a different recipient selection. Check Activity before sending again.');
            }
          }
          return { id };
        }
        const selection = recipientIds ? `AND r.id IN (${placeholders(recipientIds)})` : '';
        const deliveries = await client.query(`INSERT INTO deliveries (mailing_id, recipient_id)
          SELECT ?1, r.id FROM recipients r WHERE r.list_id = ?2 AND r.status = 'confirmed'
          AND (${recipientIsActive}) ${selection} ORDER BY r.created_at, r.rowid`, [id, list.id, ...(recipientIds ?? [])]);
        if (recipientIds && deliveries.rowCount !== recipientIds.length) {
          throw new RequestError(409, 'Some reviewed recipients are no longer eligible. Close this review and review the message again.');
        }
        if (!deliveries.rowCount) throw new RequestError(409, 'Choose at least one active, confirmed recipient before sending.');
        if (deliveries.rowCount > activeRecipientLimit) {
          throw new RequestError(409, recipientOverageMessage(deliveries.rowCount - activeRecipientLimit));
        }
        if (html !== null) await client.query('INSERT INTO mailing_html (mailing_id, html) VALUES (?1, ?2)', [id, html]);
        for (const [position, file] of attachments.entries()) {
          await client.query(`INSERT INTO mailing_attachments (id, mailing_id, position, name, type, data)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6)`, [randomUUID(), id, position, file.name, file.type, file.data]);
        }
        return { id };
      });
    },

    queueMailing(id, actor) {
      return database.transaction(async client => {
        await accessibleList(client, await getMailingList(client, id), actor, config, true);
        const { rows: [job] } = await client.query(`INSERT INTO mailing_jobs (mailing_id, id) VALUES (?1, ?2)
          ON CONFLICT (mailing_id) DO UPDATE SET id = CASE WHEN EXISTS (
            SELECT 1 FROM mailing_job_initiators WHERE mailing_id = ?1 AND admin_id IS ?3
          ) THEN mailing_jobs.id ELSE excluded.id END RETURNING id`, [id, randomUUID(), actor.id]);
        await client.query(`INSERT INTO mailing_job_initiators (mailing_id, admin_id) VALUES (?1, ?2)
          ON CONFLICT (mailing_id) DO UPDATE SET admin_id = excluded.admin_id, retry_at = NULL, retried = 0
          WHERE mailing_job_initiators.admin_id IS NOT excluded.admin_id`, [id, actor.id]);
        return { id, jobId: job.id };
      });
    },

    noteQueueFailure({ id, jobId }, retryScheduled) {
      const notice = retryScheduled ? mailingDelayNotice : 'Background sending paused. Resume from Activity to try again.';
      return database.transaction(async client => {
        const { rows: [current] } = await client.query('SELECT id FROM mailing_jobs WHERE mailing_id = ?1 AND id = ?2', [id, jobId]);
        if (!current) return 'stopped';
        const recorded = await client.query(`UPDATE mailings SET lease_id = NULL, lease_until = NULL,
          notice = CASE WHEN ?3 THEN coalesce(notice, ?2) ELSE ?2 END
          WHERE id = ?1 AND (lease_until IS NULL OR lease_until < unixepoch())`, [id, notice, Number(retryScheduled)]);
        if (!recorded.rowCount) return 'busy';
        const uncertain = await client.query("UPDATE deliveries SET status = 'unknown' WHERE mailing_id = ?1 AND status = 'sending'", [id]);
        const { rows: [waiting] } = await client.query("SELECT 1 FROM deliveries WHERE mailing_id = ?1 AND status = 'pending' LIMIT 1", [id]);
        if (uncertain.rowCount || !waiting) {
          await client.query('UPDATE mailings SET notice = ?2 WHERE id = ?1', [id, uncertain.rowCount ? uncertainDeliveryNotice : null]);
        } else if (retryScheduled) return 'delayed';
        await removeMailingJob(client, id, jobId);
        return 'stopped';
      });
    },

    async sendBatch({ id, jobId }) {
      const lease = randomUUID();
      const { mailing, busyDelay } = await database.transaction(async client => {
        const { rows: [mailing] } = await client.query(`UPDATE mailings SET lease_id = ?2, lease_until = unixepoch() + 120, notice = NULL
          WHERE id = ?1 AND (lease_until IS NULL OR lease_until < unixepoch())
          AND EXISTS (SELECT 1 FROM mailing_jobs WHERE mailing_id = ?1 AND id = ?3)
          AND NOT EXISTS (SELECT 1 FROM mailing_job_initiators WHERE mailing_id = ?1 AND retry_at > unixepoch())
          AND EXISTS (SELECT 1 FROM deliveries WHERE mailing_id = ?1 AND status IN ('pending', 'sending'))
          RETURNING *`, [id, lease, jobId]);
        if (mailing) return { mailing };
        const { rows: [busy] } = await client.query(`SELECT max(coalesce(m.lease_until + 1, 0), coalesce(i.retry_at, 0)) - unixepoch() AS retry_after
          FROM mailings m
          JOIN mailing_jobs j ON j.mailing_id = m.id
          LEFT JOIN mailing_job_initiators i ON i.mailing_id = j.mailing_id
          WHERE m.id = ?1 AND j.id = ?2`, [id, jobId]);
        if (busy?.retry_after > 0) return { busyDelay: busy.retry_after };
        await removeMailingJob(client, id, jobId);
        return {};
      });
      if (!mailing) return { remaining: 0, retryAfterSeconds: busyDelay };
      let transport;
      let notice = null;
      let retryAfterSeconds;
      let remaining;
      let madeProgress = false;
      try {
        const abandoned = await database.query("UPDATE deliveries SET status = 'unknown' WHERE mailing_id = ?1 AND status = 'sending'", [id]);
        if (abandoned.rowCount) throw new RequestError(409, uncertainDeliveryNotice);
        await requireQueuedMailingAccess(database, config, mailing, jobId);
        requireConfiguredAddresses(mailing.sender_email, mailing.reply_to);
        const { rows: pending } = await database.query(`SELECT id FROM deliveries
          WHERE mailing_id = ?1 AND status = 'pending' ORDER BY id LIMIT 15`, [id]);
        if (pending.length) {
          const { rows: [content] } = await database.query('SELECT html FROM mailing_html WHERE mailing_id = ?1', [id]);
          Object.assign(mailing, await mailingContent(content?.html, await savedAttachments(database, id), mailing.sender_email));
        }
        const started = Date.now();
        for (const delivery of pending) {
          if (Date.now() - started > 25000) break;
          transport ??= openMailbox(mailing);
          const recipient = await database.transaction(async client => {
            await requireQueuedMailingAccess(client, config, mailing, jobId);
            const { rows: [member] } = await client.query(`SELECT r.id, r.email_id, e.address AS email,
              (r.status = 'confirmed' AND (${recipientIsActive})) AS eligible FROM deliveries d
              JOIN recipients r ON r.id = d.recipient_id JOIN emails e ON e.id = r.email_id
              WHERE d.id = ?1 AND d.status = 'pending'`, [delivery.id]);
            if (!member) return undefined;
            if (member.eligible && !await reserveSmtpAttempt(client, mailing.sender_email)) return null;
            await client.query('UPDATE deliveries SET status = ?2 WHERE id = ?1',
              [delivery.id, member.eligible ? 'sending' : 'skipped']);
            return member;
          });
          if (recipient === null) {
            notice = mailingQuotaNotice;
            retryAfterSeconds = mailingRetryDelay;
            break;
          }
          if (!recipient?.eligible) continue;
          const result = await sendMessage(transport, announcement(config, mailing, recipient));
          await database.query('UPDATE deliveries SET status = ?2 WHERE id = ?1', [delivery.id, result.status]);
          if (result.status === 'accepted' || result.recipientRejected) madeProgress = true;
          await respectProviderQuota(database, mailing.sender_email, result);
          if (result.notice && !result.recipientRejected) {
            if (result.quota || result.retryable) retryAfterSeconds = mailingRetryDelay;
            notice = result.quota ? mailingQuotaNotice : result.notice;
            break;
          }
        }
      } catch (error) {
        if (error instanceof RequestError) notice = error.message;
        else {
          notice = 'A sending error occurred.';
          retryAfterSeconds = mailingRetryDelay;
          console.error('Mailing batch stopped', error.code ?? error.name);
        }
      } finally {
        transport?.close();
        remaining = await database.transaction(async client => {
          const released = await client.query('UPDATE mailings SET lease_id = NULL, lease_until = NULL WHERE id = ?1 AND lease_id = ?2', [id, lease]);
          if (!released.rowCount) return 0;
          const uncertain = await client.query("UPDATE deliveries SET status = 'unknown' WHERE mailing_id = ?1 AND status = 'sending'", [id]);
          if (uncertain.rowCount) {
            notice = uncertainDeliveryNotice;
            retryAfterSeconds = undefined;
          }
          const { rows: [summary] } = await client.query(`SELECT count(*) AS remaining FROM deliveries
            WHERE mailing_id = ?1 AND status = 'pending'`, [id]);
          if (summary.remaining && retryAfterSeconds !== undefined) {
            const retry = await client.query(`UPDATE mailing_job_initiators SET retry_at = unixepoch() + ?3, retried = 1
              WHERE mailing_id = ?1 AND (retried = 0 OR ?4)
              AND EXISTS (SELECT 1 FROM mailing_jobs WHERE mailing_id = ?1 AND id = ?2)`,
            [id, jobId, retryAfterSeconds, Number(madeProgress)]);
            if (retry.rowCount) notice = `${mailingDelayNotice} ${notice}`;
            else {
              retryAfterSeconds = undefined;
              notice += ' Automatic retry stopped. Review Activity before resuming.';
            }
          } else if (madeProgress && summary.remaining && !notice) {
            await client.query(`UPDATE mailing_job_initiators SET retry_at = NULL, retried = 0 WHERE mailing_id = ?1
              AND EXISTS (SELECT 1 FROM mailing_jobs WHERE mailing_id = ?1 AND id = ?2)`, [id, jobId]);
          }
          if (!summary.remaining || (notice && retryAfterSeconds === undefined)) {
            await removeMailingJob(client, id, jobId);
          }
          await client.query('UPDATE mailings SET notice = ?2 WHERE id = ?1', [id, notice]);
          return summary.remaining;
        }).catch(async error => {
          // A rollback restores the lease. Release only the lease taken by this invocation.
          await database.query('UPDATE mailings SET lease_id = NULL, lease_until = NULL WHERE id = ?1 AND lease_id = ?2', [id, lease])
            .catch(releaseError => console.error('Could not release mailing lease', releaseError.code ?? releaseError.name));
          throw error;
        });
      }
      return { remaining, notice, retryAfterSeconds: remaining ? retryAfterSeconds : undefined };
    }
  };
}
