import { timingSafeEqual } from 'node:crypto';

const scheduledChecksEnabled = ({ VERCEL_ENV: target = '', CRON_SECRET: secret = '' } = {}) => target === 'production' && secret.length >= 16;

export const validBounceSchedule = ({ headers = new Headers() } = {}, env) => {
    if (!scheduledChecksEnabled(env)) return false;

    const { CRON_SECRET: secret = '' } = env;
    const token = Buffer.from(headers.get('authorization') ?? '');
    const expected = Buffer.from(`Bearer ${secret}`);

    return token.length === expected.length && timingSafeEqual(token, expected);
};

// A custom SMTP provider must never have its passwords sent to DreamHost by default.
export const bounceSettings = ({
    BOUNCE_IMAP_HOST: hostname = '', BOUNCE_IMAP_FOLDER: name = ''
} = {}, runtime, { host: smtpHost = '' } = {}) => {
    const { VERCEL_ENV: target = '' } = runtime;
    const dreamHost = smtpHost.toLowerCase() === 'smtp.dreamhost.com';
    const host = hostname.trim().toLowerCase() || (dreamHost ? 'imap.dreamhost.com' : '');
    const folder = name.trim() || 'INBOX';

    return { host, folder, automatic: scheduledChecksEnabled(runtime), previewDeployment: target === 'preview' };
};

export const mailboxSettings = ({
    previewMail = false, senders = new Map(), bounces: { host = '', folder = 'INBOX', automatic = false, previewDeployment = false } = {}
} = {}) => {
    const disabled = reason => ({ enabled: false, automatic: false, reason, addresses: [] });

    if (previewMail || previewDeployment) return disabled('Bounce checks are off in preview mode.');

    if (!host || !/^[a-z0-9.-]+$/.test(host)) return disabled('Set BOUNCE_IMAP_HOST to your incoming mail server.');

    if (folder.length > 255 || /[\r\n\0]/.test(folder)) return disabled('Check BOUNCE_IMAP_FOLDER.');

    if (!senders.size) return disabled('Set up a sending mailbox to check for bounces.');

    const addresses = [...senders.keys()].toSorted();
    const reason = automatic ? '' : 'Daily checks require CRON_SECRET in Vercel Production.';

    return { enabled: true, addresses, host, port: 993, folder, automatic, reason };
};
