import nodemailer from 'nodemailer';

import { mailingRetryDelay } from './mailing-queue.js';
import { embedImages, plainMessageHtml } from './message-content.js';
import { emailImageDimensions } from './message-images.js';
import { confirmationToken, requestError, unsubscribeToken } from './security.js';

export const reserveSmtpAttempt = async (client, sender = '') => {
    const { rows: [{ paused = false } = {}] = [] } = await client.query(
        'SELECT (paused_until > unixepoch()) AS paused FROM senders WHERE email = ?1', [sender]);

    if (paused) return false;

    const { rows: [{ total = 0 } = {}] = [] } = await client.query(`SELECT count(*) AS total FROM smtp_attempts
        WHERE sender_email = ?1 AND attempted_at > (unixepoch() - 3600)`, [sender]);

    if (total >= 93) return false;

    await client.query('INSERT INTO smtp_attempts (sender_email) VALUES (?1)', [sender]);

    return true;
};

export const respectProviderQuota = async (database, sender = '', { quota = false } = {}) => {
    if (!quota) return;

    await database.query('UPDATE senders SET paused_until = unixepoch() + ?2 WHERE email = ?1', [sender, mailingRetryDelay]);
};

export const addressesConfigured = (
    { senders = new Map(), forwarders = new Set() } = {},
    { sender_email: sender = '', reply_to: reply = '' } = {}
) => senders.has(sender) && forwarders.has(reply);

export const requireConfiguredAddresses = (
    { senders = new Map(), forwarders = new Set(), addressConfigError = '' } = {},
    { sender_email: sender = '', reply_to: reply = '' } = {}
) => {
    if (addressConfigError) throw requestError(503, addressConfigError);

    if (!senders.has(sender)) throw requestError(422, 'The From mailbox is missing from MAIL_SENDERS.');

    if (!forwarders.has(reply)) throw requestError(422, 'The Reply-to address is missing from MAIL_REPLY_FORWARDERS.');
};

export const openMailbox = ({ senders = new Map(), ...config } = {}, createTransport, { sender_email: sender = '', reply_to: reply = '' } = {}) => {
    requireConfiguredAddresses({ senders, ...config }, { sender_email: sender, reply_to: reply });

    if (typeof createTransport !== 'function') throw new TypeError('Mail delivery requires a transport factory.');

    return createTransport(sender, senders.get(sender));
};

export const smtpTransport = ({ host = '', port = 0, security = '' } = {}, email = '', password = '') => nodemailer.createTransport({
    host, port, secure: security === 'tls', requireTLS: security === 'starttls',
    auth: { user: email, pass: password },
    pool: true, maxConnections: 1, maxRequeues: 0,
    connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 10000,
    disableFileAccess: true, disableUrlAccess: true
});

export const previewTransport = () => ({
    async sendMail({
        from: { address = '' } = {},
        to = '', replyTo = '', envelope: { to: recipients = [] } = {}, subject = '', text = '', attachments = []
    } = {}) {
        const files = attachments.map(({ filename = '', contentType = '', content = Buffer.alloc(0) } = {}) => `${filename} (${contentType}, ${content.length} bytes)`);
        const attachmentLine = files.length ? `\nAttachments: ${files.join(', ')}` : '';
        const output = `\nEmail preview\nFrom: ${address}\nReply-To: ${replyTo}\nTo: ${to}\nSMTP recipient: ${recipients.join(', ')}\nSubject: ${subject}`;

        process.stdout.write(`${output}${attachmentLine}\n\n${text}\n\n`);

        return { accepted: recipients };
    },
    close() {}
});

export const unsubscribeLink = (config, listId = '', recipient = {}) => {
    const { origin = '' } = config;
    const query = new URLSearchParams({ token: unsubscribeToken(config, { ...recipient, list_id: listId }) });
    const { href = '' } = new URL(`/unsubscribe?${query}`, origin);

    return href;
};

const listAddresses = (name = '', mailbox = '', replyTo = '', recipient = '') => ({
    from: { name, address: mailbox },
    to: mailbox,
    replyTo,
    envelope: { from: mailbox, to: [recipient] }
});

const escapedCharacters = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escapeEmailHtml = (value = '') => value.replace(/[&<>"]/g, (character) => {
    const { [character]: escaped = character } = escapedCharacters;

    return escaped;
});

const unsubscribeCopy = (listName = '') => ({
    prompt: listName ? `Check confirmation email to unsubscribe from ${listName}, or `
        : 'Check your confirmation email to unsubscribe from a list, or ',
    ending: listName ? '.' : ' for unsubscribe help.'
});

export const previewAnnouncementHtml = (html = '', listName = '') => {
    const { prompt = '', ending = '' } = unsubscribeCopy(listName);

    return `${html}<hr><p>${escapeEmailHtml(prompt)}<u>click here</u>${ending}</p>`;
};

const withUnsubscribeFooter = ({ text = '', html, ...message } = {}, url = '', listName = '') => {
    const { prompt = '', ending = '' } = unsubscribeCopy(listName);

    return {
        ...message,
        text: `${text}\n\n---\n${prompt}click here${ending}\n${url}`,
        html: `${html ?? plainMessageHtml(text)}<hr style="clear:both">`
            + `<p>${escapeEmailHtml(prompt)}<a href="${escapeEmailHtml(url)}">click here</a>${ending}</p>`
    };
};

export const invitation = (config, { id = '', name = '', description = '', sender_email: sender = '', reply_to: replyTo = '' } = {}, recipient = {}) => {
    const { origin = '' } = config;
    const { email = '' } = recipient;
    const token = confirmationToken(config, recipient);
    const { href: confirmation = '' } = new URL(`/confirm/${token}`, origin);
    const introduction = `Confirm your subscription to ${name}.\n\n${description}`;
    const footer = 'If you didn’t ask to join, you can unsubscribe below.';

    return withUnsubscribeFooter({
        ...listAddresses(name, sender, replyTo, email),
        subject: `Confirm your subscription to ${name}`,
        text: `${introduction}\n\nConfirm your subscription\n${confirmation}\n\n${footer}`,
        html: `${plainMessageHtml(introduction)}<p><a href="${escapeEmailHtml(confirmation)}">Confirm your subscription</a></p><p>${footer}</p>`
    }, unsubscribeLink(config, id, recipient), name);
};

const accountUnsubscribe = (config, { list = {}, recipient = {} } = {}) => {
    const { id = '', name = '' } = list;

    if (!id) {
        const { privacyUrl = '' } = config;

        return { page: privacyUrl, listName: '' };
    }

    return { page: unsubscribeLink(config, id, recipient), listName: name };
};

export const adminAccountEmail = (config, from = '', replyTo = '', { name = '', email = '' } = {}, token = '', reset = false, membership) => {
    const { origin = '', ownerName = '' } = config;
    const query = new URLSearchParams({ action: 'admin-account', token });
    const { href = '' } = new URL(`/?${query}`, origin);
    const instruction = reset ? 'Follow this link to reset your administrator password.'
        : `${ownerName} invited you to administer mailing lists. Follow this link to set your password.`;
    const introduction = `Hi ${name},\n\n${instruction}`;
    const expiry = reset ? 'This link expires in one hour. If you did not request a reset, you can ignore this email.'
        : 'This invitation expires in two days.';
    const { page = '', listName = '' } = accountUnsubscribe(config, membership);

    return withUnsubscribeFooter({
        ...listAddresses("Seshet’s Lists", from, replyTo, email),
        to: email,
        subject: reset ? "Reset your Seshet’s Lists password" : "Your invitation to Seshet’s Lists",
        text: `${introduction}\n\n${href}\n\n${expiry}`,
        html: `${plainMessageHtml(introduction)}<p><a href="${escapeEmailHtml(href)}">${reset ? 'Reset your password' : 'Set your password'}</a></p>${plainMessageHtml(expiry)}`
    }, page, listName);
};

const attachmentFor = ({ name = '', type = '', data = Buffer.alloc(0) } = {}) => ({ filename: name, contentType: type, content: Buffer.from(data) });

export const mailingContent = async (html, files = [], senderEmail = '') => {
    const attachments = files.map(attachmentFor);

    if (!html || !html.includes('<img ')) return { html, attachments };

    const [, domain = ''] = senderEmail.split('@');
    const indexedImages = await Promise.all(files.map(async ({ id = '', position = 0 } = {}, index) => {
        const { [index]: { content = Buffer.alloc(0) } = {} } = attachments;

        return [String(position), { cid: `${id}@${domain}`, ...await emailImageDimensions(content) }];
    }));
    const images = new Map(indexedImages);
    const { positions = new Set(), html: embeddedHtml = '' } = embedImages(html, images);
    const embeddedAttachments = attachments.map((attachment, index) => {
        const { [index]: { position = 0 } = {} } = files;
        const key = String(position);

        if (!positions.has(key)) return attachment;

        const image = images.get(key);

        if (!image) throw new Error('Embedded image has no attachment.');

        const { cid = '' } = image;

        return { ...attachment, cid, contentDisposition: 'inline' };
    });

    return { html: embeddedHtml, attachments: embeddedAttachments };
};

export const announcement = (config, {
    list_id: listId = '', list_name: name = '', sender_email: sender = '', reply_to: replyTo = '',
    subject = '', body = '', html = plainMessageHtml(body), attachments = []
} = {}, { email = '', ...membership } = {}) => {
    const unsubscribePage = unsubscribeLink(config, listId, membership);

    return withUnsubscribeFooter({
        ...listAddresses(name, sender, replyTo, email),
        subject, text: body, html, attachments,
        headers: { 'List-Unsubscribe': `<${unsubscribePage}>` }
    }, unsubscribePage, name);
};

// Each envelope has one recipient. Some relays defer address checks until
// DATA, and some return only a three-digit reply with a plain diagnostic.
const recipientReply = (response) => {
    const [, enhanced = ''] = /^[45]\d{2}[ -][45]\.(\d{1,3}\.\d{1,3})\b/m.exec(response) ?? [];

    if (enhanced && !['0.0', '1.0', '2.0'].includes(enhanced)) return /^(?:1\.(?:[1-6]|10)|2\.[12])$/.test(enhanced);

    return /\bmailbox (?:is )?(?:full|unavailable|disabled)\b/i.test(response) ||
        /\b(?:recipient|user|mailbox) (?:not found|does not exist)\b/i.test(response) ||
        /\b(?:user|mailbox) (?:is )?(?:over quota|quota exceeded)\b/i.test(response) ||
        /\b(?:no such (?:user|mailbox|recipient)|user unknown|unknown (?:user|recipient)|recipient address rejected)\b/i.test(response);
};

const classifySmtpFailure = ({
    response = '', code = '', responseCode = Number.NaN, command = '', originalCode = code, timeoutType = ''
} = {}) => {
    if (code === 'EAUTH' && responseCode >= 400 && responseCode < 500) {
        return { status: 'pending', retryable: true, notice: 'The SMTP server temporarily deferred mailbox authentication.' };
    }

    if (code === 'EAUTH') {
        return { status: 'pending', notice: 'The SMTP server rejected the mailbox login. Check its password in MAIL_SENDERS.' };
    }

    const policy = /^[45]\d{2}[ -][45]\.7\.\d+\b/m.test(response) ||
        /\b(?:relay(?:ing)? (?:access )?denied|blocked by policy|policy rejection)\b/i.test(response);

    // A sender refusal leaves the current recipient unsent. The failed
    // attempt is logged, and a manager can resume after fixing the sender.
    const badSender = /^MAIL FROM\b/i.test(command) || /^[45]\d{2}[ -][45]\.1\.[78]\b/m.test(response) ||
        /\b(?:daily|hourly|sender|outbound|sending|authenticated user) recipient quota\b/i.test(response) ||
        /\b(?:sender|outbound|sending|authenticated user) (?:mailbox|quota|address rejected|rejected|(?:is )?over quota)\b/i.test(response);

    // Some relays use a generic policy code even when they explicitly
    // identify the destination mailbox as over quota.
    const recipientQuota = /\brecipient(?: mailbox| storage)? (?:is )?(?:over quota|quota exceeded)\b/i.test(response);
    const destination = /^(?:RCPT|DATA)\b/i.test(command) && !badSender && (recipientQuota || (!policy && recipientReply(response)));
    const temporary = responseCode >= 400 && responseCode < 500;

    if (temporary && destination) {
        return { status: 'pending', retryable: true, recipientDeferred: true, notice: 'The SMTP server temporarily deferred this recipient.' };
    }

    // A permanent sender quota refusal also blocks other jobs on that
    // mailbox, but only a temporary refusal permits an automatic retry.
    const quotaExceeded = /quota exceeded/i.test(response) || (badSender && /\bover quota\b/i.test(response));

    if (quotaExceeded && (temporary || (responseCode >= 500 && badSender))) {
        return { status: 'pending', quota: true, retryable: temporary, notice: 'The SMTP server reported that the mailbox quota was exceeded.' };
    }

    if (responseCode >= 500 && policy && !destination) {
        return { status: 'pending', notice: 'The SMTP server refused the message under its security or delivery policy. Review the sending mailbox before resuming.' };
    }

    if (responseCode >= 500 && badSender) {
        return { status: 'pending', notice: 'The SMTP server rejected the sending address. Check the From mailbox before resuming.' };
    }

    if (responseCode >= 500 && (/^RCPT\b/i.test(command) || destination)) {
        return { status: 'failed', recipientRejected: true, notice: 'The SMTP server rejected the recipient.' };
    }

    if (responseCode >= 500) return { status: 'failed', notice: 'The SMTP server rejected the message. Check the sending mailbox.' };

    if (code === 'EDNS' || (originalCode ?? code) === 'ECONNREFUSED' || ['CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT'].includes(timeoutType)) {
        return { status: 'pending', retryable: true, notice: 'The SMTP connection could not be established.' };
    }

    if (temporary) {
        return { status: 'pending', retryable: true, notice: 'The SMTP server temporarily deferred a message.' };
    }

    if (Number.isInteger(responseCode)) {
        return { status: 'failed', notice: 'The SMTP server rejected a message. Check the sender mailbox before resuming.' };
    }

    return { status: 'unknown', notice: 'The SMTP connection ended without a delivery result. Check the mailbox before sending again.' };
};

// SMTP diagnostics can echo addresses, credentials or message content. Keep only
// the reply codes, a recognized relay queue reference and Nodemailer's Message-ID.
export const validMessageId = (value = '') => typeof value === 'string' && /^<[a-z0-9._+-]{1,128}@[a-z0-9.-]{1,253}>$/i.test(value);

const smtpReceipt = ({ response = '', responseCode = 0, messageId = '' } = {}, { messageId: outbound = '' } = {}) => {
    const reply = typeof response === 'string' ? response.slice(0, 512) : '';
    const [, code = '', enhanced = ''] = /^([245]\d{2})(?:[ -]([245]\.\d{1,3}\.\d{1,3})\b)?/.exec(reply) ?? [];
    const numeric = Number.isInteger(responseCode) && responseCode >= 200 && responseCode < 600 ? String(responseCode) : '';
    const [, queue = ''] = /\bqueued as ([a-z0-9_-]{1,100})(?:\s|$)/i.exec(reply) ?? [];
    const confirmation = [code || numeric, enhanced, code.startsWith('2') && queue ? `queued as ${queue}` : ''].filter(Boolean).join(' ');
    const reference = validMessageId(messageId) ? messageId : outbound;

    return { smtpResponse: confirmation, messageId: validMessageId(reference) ? reference : '' };
};

export const sendMessage = async (transport, message) => {
    try {
        const info = await transport.sendMail(message);
        const { accepted = [] } = info;

        if (accepted && accepted.length === 1) return { status: 'accepted', ...smtpReceipt(info, message) };

        return { status: 'failed', notice: 'The SMTP server rejected the recipient.', ...smtpReceipt(info, message) };
    } catch (error) {
        return { ...classifySmtpFailure(error), ...smtpReceipt(error, message) };
    }
};
