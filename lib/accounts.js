import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { accessibleList, pendingListAdmin, requireId, requireOwner } from './list-access.js';
import { adminAccountEmail, quotaNotice, reserveSmtpAttempt, respectProviderQuota, sendMessage } from './mail.js';
import { adminSessionClaims, adminSessionMatches, adminSessionToken, normalizeEmail, passwordMatches,
  RequestError, sessionToken, signedIn, uuidPattern } from './security.js';

const derivePassword = promisify(scrypt);
const hashLink = token => createHash('sha256').update(token).digest('hex');
const tokenPattern = /^[\w-]{43}$/;
const credentialPattern = /^([a-f0-9]{32})\.([a-f0-9]{128})$/;
const adminInvitationLifetime = 2 * 24 * 60 * 60;

function profile(account) {
  return { role: account.coowner ? 'owner' : 'admin', primary: false, id: account.id, name: account.name, email: account.email };
}

function ownerProfile(config) {
  return { role: 'owner', primary: true, id: null, name: config.ownerName, email: config.ownerEmail };
}

async function validPassword(account, candidate) {
  if (typeof candidate !== 'string' || !candidate.length || candidate.length > 1024) return false;
  const match = account?.password_hash?.match(credentialPattern);
  const derived = await derivePassword(candidate, Buffer.from(match?.[1] ?? '00'.repeat(16), 'hex'), 64);
  return Boolean(match && timingSafeEqual(derived, Buffer.from(match[2], 'hex')));
}

export function createAccounts(database, config, transportFactory) {
  function sender() {
    if (config.addressConfigError) throw new RequestError(503, config.addressConfigError);
    const from = [...config.senders.keys()].sort()[0];
    const replyTo = [...config.forwarders].sort()[0];
    if (!from || !replyTo) throw new RequestError(503, 'Configure a From mailbox and Reply-to forwarder to send account emails.');
    return { from, replyTo };
  }

  async function issueLink(client, account, mailbox, duration, membership) {
    await client.query('INSERT INTO senders (email) VALUES (?1) ON CONFLICT DO NOTHING', [mailbox.from]);
    if (!await reserveSmtpAttempt(client, mailbox.from)) throw new RequestError(429, quotaNotice);
    const token = randomBytes(32).toString('base64url');
    await client.query(`UPDATE admin_accounts SET link_hash = ?2, link_expires = unixepoch() + ?3 WHERE id = ?1`,
      [account.id, hashLink(token), duration]);
    return { ...mailbox, account, token, membership };
  }

  async function deliver(invite, reset) {
    const { from, replyTo, account, token, membership } = invite;
    const transport = transportFactory(from, config.senders.get(from));
    try {
      const result = await sendMessage(transport, adminAccountEmail(config, from, replyTo, account, token, reset, membership));
      await respectProviderQuota(database, from, result);
      return result;
    } finally {
      transport.close();
    }
  }

  async function deliverInvitation(invite) {
    const result = await deliver(invite, false);
    if (result.status !== 'accepted') throw new RequestError(503, result.notice ?? 'The SMTP server did not accept the account email.');
    return { id: invite.account.id };
  }

  async function accountForLink(token) {
    if (typeof token !== 'string' || !tokenPattern.test(token)) throw new RequestError(400, 'This account link is invalid or expired.');
    const { rows: [account] } = await database.query(`SELECT id, name, email, password_hash FROM admin_accounts
      WHERE link_hash = ?1 AND link_expires > unixepoch() AND removed_at IS NULL`, [hashLink(token)]);
    if (!account) throw new RequestError(400, 'This account link is invalid or expired.');
    return account;
  }

  async function inviteAccount(inputName, resolveInvite, { canReinviteRemoved, canResend = false }) {
    const name = typeof inputName === 'string' ? inputName.trim() : '';
    if (!name || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)) throw new RequestError(400, 'Enter an administrator name of up to 100 characters.');
    const invite = await database.transaction(async client => {
      const { address, list, recipient } = await resolveInvite(client);
      const email = normalizeEmail(address);
      if (!email) throw new RequestError(400, 'Enter a valid administrator email.');
      if (email === config.ownerEmail) throw new RequestError(409, 'This address already belongs to the app owner.');
      const mailbox = sender();
      const { rows: [account] } = await client.query(`INSERT INTO admin_accounts (id, email, name, session_version)
        VALUES (?1, ?2, ?3, ?4) ON CONFLICT (email) DO UPDATE SET name = excluded.name, removed_at = NULL
        WHERE (admin_accounts.removed_at IS NOT NULL AND ?5)
          OR (admin_accounts.removed_at IS NULL AND admin_accounts.password_hash IS NULL AND ?6)
        RETURNING id, email, name`, [randomUUID(), email, name, randomUUID(), Number(canReinviteRemoved), Number(canResend)]);
      if (!account) {
        const { rows: [existing] } = await client.query('SELECT removed_at, password_hash IS NOT NULL AS active FROM admin_accounts WHERE email = ?1', [email]);
        if (existing.removed_at !== null) throw new RequestError(403, 'An app owner can invite this former administrator again.');
        if (!existing.active) throw new RequestError(409, 'This administrator already has an invitation.');
        throw new RequestError(409, 'This administrator already has an active account.');
      }
      if (list && list.admin_id !== account.id) {
        await client.query(`INSERT INTO list_coadmins (list_id, admin_id) VALUES (?1, ?2)
          ON CONFLICT (list_id, admin_id) DO NOTHING`, [list.id, account.id]);
      }
      return issueLink(client, account, mailbox, adminInvitationLifetime, list ? { list, recipient } : undefined);
    });
    return deliverInvitation(invite);
  }

  return {
    async actor(request) {
      if (signedIn(config, request)) return ownerProfile(config);
      const claims = adminSessionClaims(request);
      if (!claims) return null;
      const { rows: [account] } = await database.query(`SELECT id, name, email, session_version,
        EXISTS (SELECT 1 FROM app_coowner WHERE admin_id = admin_accounts.id) AS coowner FROM admin_accounts
        WHERE id = ?1 AND removed_at IS NULL AND password_hash IS NOT NULL`, [claims.id]);
      return account && adminSessionMatches(config, account, claims) ? profile(account) : null;
    },

    async login(input) {
      const email = normalizeEmail(input.email);
      if (!input.email || (email && email === config.ownerEmail)) {
        if (passwordMatches(config, input.password)) return { signed_in: true, token: sessionToken(config), user: ownerProfile(config) };
      } else {
        const { rows: [account] } = await database.query(`SELECT id, name, email, password_hash, session_version,
          EXISTS (SELECT 1 FROM app_coowner WHERE admin_id = admin_accounts.id) AS coowner FROM admin_accounts
          WHERE email = ?1 AND removed_at IS NULL`, [email]);
        if (await validPassword(account, input.password)) return { signed_in: true, token: adminSessionToken(config, account), user: profile(account) };
      }
      throw new RequestError(401, 'Incorrect email or password.');
    },

    async list() {
      const { rows } = await database.query(`SELECT id, name, email, created_at,
        EXISTS (SELECT 1 FROM app_coowner WHERE admin_id = admin_accounts.id) AS coowner,
        CASE WHEN password_hash IS NULL THEN 'invited' ELSE 'active' END AS status
        FROM admin_accounts WHERE removed_at IS NULL ORDER BY lower(name), email`);
      return { admins: rows };
    },

    invite(input) {
      return inviteAccount(input.name, () => ({ address: input.email }), { canReinviteRemoved: true, canResend: true });
    },

    promoteMember(input, actor) {
      return inviteAccount(input.name, async client => {
        const list = input.list_id === undefined ? null : await accessibleList(client, input.list_id, actor, config, true);
        if (!list) requireOwner(actor);
        const { rows: [member] } = await client.query(`SELECT r.id, r.email_id, e.address FROM recipients r
          JOIN emails e ON e.id = r.email_id WHERE r.id = ?1 AND (?2 IS NULL OR r.list_id = ?2)`, [requireId(input.recipient_id), list?.id ?? null]);
        if (!member) throw new RequestError(404, 'This member is no longer on the list.');
        return { address: member.address, list, recipient: member };
      }, { canReinviteRemoved: actor.role === 'owner' });
    },

    async resendPromotion(input, actor) {
      const invite = await database.transaction(async client => {
        const list = await accessibleList(client, input.list_id, actor, config, true);
        const { rows: [member] } = await client.query(`SELECT a.id, a.email, a.name, r.id AS recipient_id, r.email_id FROM recipients r
          JOIN emails e ON e.id = r.email_id JOIN admin_accounts a ON a.email = e.address
          WHERE r.list_id = ?1 AND r.id = ?2 AND ${pendingListAdmin}`, [list.id, requireId(input.recipient_id)]);
        if (!member) throw new RequestError(409, 'This recipient has no pending administrator invitation for this list.');
        const { recipient_id, email_id, ...account } = member;
        return issueLink(client, account, sender(), adminInvitationLifetime, { list, recipient: { id: recipient_id, email_id } });
      });
      return deliverInvitation(invite);
    },

    async remove(input, actor) {
      const id = typeof input.id === 'string' && uuidPattern.test(input.id) ? input.id : null;
      if (!id) throw new RequestError(400, 'Choose an administrator account.');
      await database.transaction(async client => {
        const { rows: [slot] } = await client.query('SELECT admin_id FROM app_coowner WHERE admin_id = ?1', [id]);
        if (slot && !actor.primary) throw new RequestError(403, 'Only the app owner can remove the co-owner.');
        const result = await client.query(`UPDATE admin_accounts SET removed_at = unixepoch(), password_hash = NULL,
          link_hash = NULL, link_expires = NULL, session_version = ?2 WHERE id = ?1 AND removed_at IS NULL`, [id, randomUUID()]);
        if (!result.rowCount) throw new RequestError(404, 'Administrator not found.');
        await client.query('UPDATE list_administration SET admin_id = NULL WHERE admin_id = ?1', [id]);
        await client.query('DELETE FROM list_coadmins WHERE admin_id = ?1', [id]);
        await client.query('DELETE FROM app_coowner WHERE admin_id = ?1', [id]);
      });
      return { removed: true };
    },

    async setCoowner(input, actor) {
      if (!actor.primary) throw new RequestError(403, 'Only the app owner can fill the co-owner slot.');
      await database.transaction(async client => {
        if (input.admin_id === null) {
          await client.query('DELETE FROM app_coowner WHERE slot = 1');
          return;
        }
        if (typeof input.admin_id !== 'string' || !uuidPattern.test(input.admin_id)) throw new RequestError(400, 'Choose an administrator for the co-owner slot.');
        const { rows: [account] } = await client.query('SELECT id FROM admin_accounts WHERE id = ?1 AND removed_at IS NULL', [input.admin_id]);
        if (!account) throw new RequestError(404, 'Administrator not found.');
        await client.query('INSERT INTO app_coowner (slot, admin_id) VALUES (1, ?1) ON CONFLICT (slot) DO UPDATE SET admin_id = excluded.admin_id', [account.id]);
      });
      return { updated: true };
    },

    async requestReset(email) {
      if (!email) return { reason: 'invalid_email' };
      if (email === config.ownerEmail) return { reason: 'owner_password_is_configured', detail: 'The app owner uses ADMIN_PASSWORD.' };
      let linkGenerated = false;
      try {
        const attempt = await database.transaction(async client => {
          const { rows: [account] } = await client.query(`SELECT id, email, name, removed_at,
            password_hash IS NOT NULL AS password_set, COALESCE(link_expires, 0) > unixepoch() + 3300 AS recent_reset
            FROM admin_accounts WHERE email = ?1`, [email]);
          if (!account) return { reason: 'no_admin_account' };
          if (account.removed_at !== null) return { reason: 'admin_removed' };
          if (!account.password_set) return { reason: 'invitation_not_accepted' };
          if (account.recent_reset) return { reason: 'reset_recently_requested' };
          let mailbox;
          try {
            mailbox = sender();
          } catch (error) {
            if (error instanceof RequestError) return { reason: 'mail_not_configured', detail: error.message };
            throw error;
          }
          return { reset: await issueLink(client, account, mailbox, 3600) };
        });
        if (attempt.reason) return attempt;
        linkGenerated = true;
        const result = await deliver(attempt.reset, true);
        if (result.status === 'accepted') return { reason: config.previewMail ? 'preview_logged' : 'email_accepted', linkGenerated };
        return { reason: 'email_' + result.status, linkGenerated, detail: result.notice };
      } catch (error) {
        if (!linkGenerated && error instanceof RequestError && error.status === 429) {
          return { reason: 'mailbox_sending_limit', detail: quotaNotice };
        }
        console.error('Administrator password reset failed', error.code ?? error.name);
        return { reason: 'internal_error', linkGenerated };
      }
    },

    async page(token) {
      const account = await accountForLink(token);
      return { name: account.name, email: account.email, reset: Boolean(account.password_hash) };
    },

    async setPassword(input) {
      const account = await accountForLink(input.token);
      const password = input.password;
      const minimum = config.production ? 16 : 1;
      if (typeof password !== 'string' || password.trim().length < minimum || password.length > 1024) {
        throw new RequestError(400, `Enter a password with at least ${minimum} ${minimum === 1 ? 'character' : 'characters'}.`);
      }
      const salt = randomBytes(16);
      const derived = await derivePassword(password, salt, 64);
      const { rows: [updated] } = await database.query(`UPDATE admin_accounts SET password_hash = ?3,
        session_version = ?4, link_hash = NULL, link_expires = NULL
        WHERE id = ?1 AND link_hash = ?2 AND link_expires > unixepoch() AND removed_at IS NULL
        RETURNING id, name, email, session_version,
        EXISTS (SELECT 1 FROM app_coowner WHERE admin_id = admin_accounts.id) AS coowner`, [account.id, hashLink(input.token), `${salt.toString('hex')}.${derived.toString('hex')}`, randomUUID()]);
      if (!updated) throw new RequestError(409, 'This account link has already been used or expired.');
      return { signed_in: true, token: adminSessionToken(config, updated), user: profile(updated) };
    }
  };
}
