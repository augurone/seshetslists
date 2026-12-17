import nodemailer from 'nodemailer';
import { embedImages, plainMessageHtml } from './message-content.js';
import { emailImageDimensions } from './message-images.js';
import { mailingRetryDelay } from './mailing-queue.js';
import { confirmationToken, unsubscribeToken } from './security.js';

export const quotaNotice = 'This mailbox has reached its sending budget. Try again in 60 minutes.';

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
    await database.query('UPDATE senders SET paused_until = unixepoch() + ?2 WHERE email = ?1', [sender, mailingRetryDelay]);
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

const escapeEmailHtml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');

function withUnsubscribeFooter(message, url, listName) {
  const prompt = listName
    ? `Check confirmation email to unsubscribe from ${listName}, or `
    : 'Check your confirmation email to unsubscribe from a list, or ';
  const ending = listName ? '.' : ' for unsubscribe help.';
  return {
    ...message,
    text: `${message.text}\n\n---\n${prompt}click here${ending}\n${url}`,
    html: `${message.html ?? plainMessageHtml(message.text)}<hr style="clear:both">` +
      `<p>${escapeEmailHtml(prompt)}<a href="${escapeEmailHtml(url)}">click here</a>${ending}</p>`
  };
}

export function invitation(config, list, recipient) {
  const confirmation = new URL(`/confirm/${confirmationToken(config, recipient)}`, config.origin).href;
  const introduction = `Confirm your subscription to ${list.name}.\n\n${list.description}`;
  const footer = 'If you did not request this subscription, you can ignore this message.';
  return withUnsubscribeFooter({
    ...listAddresses(list.name, list.sender_email, list.reply_to, recipient.email),
    subject: `Confirm your subscription to ${list.name}`,
    text: `${introduction}\n\nConfirm your subscription\n${confirmation}\n\n${footer}`,
    html: `${plainMessageHtml(introduction)}<p><a href="${escapeEmailHtml(confirmation)}">Confirm your subscription</a></p><p>${footer}</p>`
  }, unsubscribeLink(config, list.id, recipient), list.name);
}

export function adminAccountEmail(config, from, replyTo, account, token, reset, membership) {
  const url = new URL('/', config.origin);
  url.search = new URLSearchParams({ action: 'admin-account', token });
  const instruction = reset ? 'Follow this link to reset your administrator password.'
    : `${config.ownerName} invited you to administer mailing lists. Follow this link to set your password.`;
  const introduction = `Hi ${account.name},\n\n${instruction}`;
  const expiry = reset ? 'This link expires in one hour. If you did not request a reset, you can ignore this email.'
    : 'This invitation expires in two days.';
  const unsubscribePage = membership ? unsubscribeLink(config, membership.list.id, membership.recipient) : config.privacyUrl;
  return withUnsubscribeFooter({
    ...listAddresses("Seshet’s Lists", from, replyTo, account.email), to: account.email,
    subject: reset ? "Reset your Seshet’s Lists password" : "Your invitation to Seshet’s Lists",
    text: `${introduction}\n\n${url.href}\n\n${expiry}`,
    html: `${plainMessageHtml(introduction)}<p><a href="${escapeEmailHtml(url.href)}">${reset ? 'Reset your password' : 'Set your password'}</a></p>${plainMessageHtml(expiry)}`
  }, unsubscribePage, membership?.list.name);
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
  return withUnsubscribeFooter({
    ...listAddresses(mailing.list_name, mailing.sender_email, mailing.reply_to, recipient.email),
    subject: mailing.subject,
    text: mailing.body,
    html: mailing.html,
    attachments: mailing.attachments,
    headers: { 'List-Unsubscribe': `<${unsubscribePage}>` }
  }, unsubscribePage, mailing.list_name);
}

export async function sendMessage(transport, message) {
  try {
    const result = await transport.sendMail(message);
    if (result.accepted?.length === 1) return { status: 'accepted' };
    return { status: 'failed', notice: 'The SMTP server rejected the recipient.' };
  } catch (error) {
    const response = error.response ?? '';
    if (/quota exceeded/i.test(response)) {
      return { status: 'pending', quota: true, notice: 'The SMTP server reported that the mailbox quota was exceeded. Wait 60 minutes before resuming.' };
    }
    if (error.code === 'EAUTH') {
      return { status: 'pending', notice: 'The SMTP server rejected the mailbox login. Check its password in MAIL_SENDERS.' };
    }
    if (error.responseCode >= 500 && /^5\d{2}[ -]5\.7\.\d+\b/m.test(response)) {
      return { status: 'pending', notice: 'The SMTP server refused the message under its security or delivery policy. Review the sending mailbox before resuming.' };
    }
    if (error.responseCode >= 500 && /^RCPT(?:\b|$)/i.test(error.command ?? '')) {
      return { status: 'failed', recipientRejected: true, notice: 'The SMTP server rejected the recipient.' };
    }
    if (error.code === 'EDNS' || (error.originalCode ?? error.code) === 'ECONNREFUSED' ||
        ['CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT'].includes(error.timeoutType)) {
      return { status: 'pending', retryable: true, notice: 'The SMTP connection could not be established.' };
    }
    if (error.responseCode >= 400 && error.responseCode < 500) {
      return { status: 'pending', retryable: true, notice: 'The SMTP server temporarily deferred a message.' };
    }
    if (Number.isInteger(error.responseCode)) {
      return { status: 'failed', notice: 'The SMTP server rejected a message. Check the sender mailbox before resuming.' };
    }
    return { status: 'unknown', notice: 'The SMTP connection ended without a delivery result. Check the mailbox before sending again.' };
  }
}
