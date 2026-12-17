import nodemailer from 'nodemailer';
import { embedImages, plainMessageHtml } from './message-content.js';
import { emailImageDimensions } from './message-images.js';
import { confirmationToken, unsubscribeToken } from './security.js';

export const quotaNotice = 'This mailbox has reached its sending budget. Resume after an hour, when capacity is available.';

export async function reserveSmtpAttempt(client, sender) {
  const { rows: [mailbox] } = await client.query(
    'SELECT (paused_until > unixepoch()) AS paused FROM senders WHERE email = ?1', [sender]);
  if (mailbox?.paused) return false;
  const { rows: [usage] } = await client.query(`SELECT count(*) AS total FROM smtp_attempts
    WHERE sender_email = ?1 AND attempted_at > (unixepoch() - 3600)`, [sender]);
  if (usage.total >= 93) return false;
  await client.query('INSERT INTO smtp_attempts (sender_email) VALUES (?1)', [sender]);
  return true;
}

export async function respectProviderQuota(database, sender, result) {
  if (result.quota) {
    await database.query('UPDATE senders SET paused_until = unixepoch() + 3600 WHERE email = ?1', [sender]);
  }
}

export function smtpTransport({ host, port, security }, email, password) {
  return nodemailer.createTransport({
    host, port, secure: security === 'tls', requireTLS: security === 'starttls',
    auth: { user: email, pass: password },
    pool: true, maxConnections: 1, maxRequeues: 0,
    connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 10000,
    disableFileAccess: true, disableUrlAccess: true
  });
}

export function previewTransport() {
  return {
    async sendMail({ from, to, replyTo, envelope, subject, text, attachments = [] }) {
      const files = attachments.map(file => `${file.filename} (${file.contentType}, ${file.content.length} bytes)`);
      const attachmentLine = files.length ? `\nAttachments: ${files.join(', ')}` : '';
      console.log(`\nEmail preview\nFrom: ${from.address}\nReply-To: ${replyTo}\nTo: ${to}\nSMTP recipient: ${envelope.to.join(', ')}\nSubject: ${subject}${attachmentLine}\n\n${text}\n`);
      return { accepted: envelope.to };
    },
    close() {}
  };
}

export function unsubscribeLink(config, listId, recipient) {
  const url = new URL('/unsubscribe', config.origin);
  url.searchParams.set('token', unsubscribeToken(config, { ...recipient, list_id: listId }));
  return url.href;
}

function listAddresses(name, mailbox, replyTo, recipient) {
  return {
    from: { name, address: mailbox },
    to: mailbox,
    replyTo,
    envelope: { from: mailbox, to: [recipient] }
  };
}

const emailHref = url => url.replaceAll('&', '&amp;').replaceAll('"', '&quot;');

export function invitation(config, list, recipient) {
  const confirmation = new URL(`/confirm/${confirmationToken(config, recipient)}`, config.origin).href;
  const privacy = unsubscribeLink(config, list.id, recipient);
  const introduction = `Confirm your subscription to ${list.name}.\n\n${list.description}`;
  const footer = 'If you did not request this subscription, you can ignore this message.';
  return {
    ...listAddresses(list.name, list.sender_email, list.reply_to, recipient.email),
    subject: `Confirm your subscription to ${list.name}`,
    text: `${introduction}\n\nConfirm your subscription\n${confirmation}\n\nPrivacy and unsubscribe\n${privacy}\n\n${footer}`,
    html: `${plainMessageHtml(introduction)}<p><a href="${emailHref(confirmation)}">Confirm your subscription</a></p>` +
      `<p><a href="${emailHref(privacy)}">Privacy and unsubscribe</a></p><p>${footer}</p>`
  };
}

export function adminAccountEmail(config, from, replyTo, account, token, reset) {
  const url = new URL('/', config.origin);
  url.search = new URLSearchParams({ action: 'admin-account', token });
  return {
    ...listAddresses("Seshet’s Lists", from, replyTo, account.email), to: account.email,
    subject: reset ? "Reset your Seshet’s Lists password" : "Your invitation to Seshet’s Lists",
    text: `Hi ${account.name},\n\n${reset ? 'Follow this link to reset your administrator password.' : `${config.ownerName} invited you to administer mailing lists. Follow this link to set your password.`}\n\n${url.href}\n\n` +
      (reset ? 'This link expires in one hour. If you did not request a reset, you can ignore this email.' : 'This invitation expires in two days.')
  };
}

export async function mailingContent(html, files, senderEmail) {
  const attachments = files.map(file => ({ filename: file.name, contentType: file.type, content: Buffer.from(file.data) }));
  if (!html?.includes('<img ')) return { html, attachments };

  const domain = senderEmail.split('@').at(-1);
  const images = new Map(await Promise.all(files.map(async (file, index) => [String(file.position), {
    cid: `${file.id}@${domain}`, ...await emailImageDimensions(attachments[index].content)
  }])));
  const embedded = embedImages(html, images);
  for (const [index, file] of files.entries()) {
    const position = String(file.position);
    if (embedded.positions.has(position)) Object.assign(attachments[index], { cid: images.get(position).cid, contentDisposition: 'inline' });
  }
  return { html: embedded.html, attachments };
}

export function announcement(config, mailing, recipient) {
  const unsubscribePage = unsubscribeLink(config, mailing.list_id, recipient);
  const unsubscribeHref = emailHref(unsubscribePage);
  return {
    ...listAddresses(mailing.list_name, mailing.sender_email, mailing.reply_to, recipient.email),
    subject: mailing.subject,
    text: `${mailing.body}\n\n—\nUnsubscribe from this list or all lists\n${unsubscribePage}`,
    html: mailing.html ? `${mailing.html}<hr style="clear:both"><p><a href="${unsubscribeHref}">Unsubscribe from this list or all lists</a></p>` : undefined,
    attachments: mailing.attachments,
    headers: { 'List-Unsubscribe': `<${unsubscribePage}>` }
  };
}

export async function sendMessage(transport, message) {
  try {
    const result = await transport.sendMail(message);
    if (result.accepted?.length === 1) return { status: 'accepted' };
    return { status: 'failed', notice: 'The SMTP server rejected the recipient.' };
  } catch (error) {
    if (/quota exceeded/i.test(error.response ?? '')) {
      return { status: 'pending', quota: true, notice: 'The SMTP server reported that the mailbox quota was exceeded. Wait one hour before resuming.' };
    }
    if (error.responseCode >= 500 && /^RCPT(?:\b|$)/i.test(error.command ?? '')) {
      return { status: 'failed', recipientRejected: true, notice: 'The SMTP server rejected the recipient.' };
    }
    if (error.code === 'EAUTH') {
      return { status: 'pending', notice: 'The SMTP server rejected the mailbox login. Check its password in MAIL_SENDERS.' };
    }
    if (error.responseCode >= 400 && error.responseCode < 500) {
      return { status: 'pending', notice: 'The SMTP server temporarily deferred a message. Resume the mailing later.' };
    }
    if (Number.isInteger(error.responseCode)) {
      return { status: 'failed', notice: 'The SMTP server rejected a message. Check the sender mailbox before resuming.' };
    }
    return { status: 'unknown', notice: 'The SMTP connection ended without a delivery result. Check the mailbox before sending again.' };
  }
}
