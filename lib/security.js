import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

import { bounceSettings } from './bounce-settings.js';
import { environmentProfile, isHostedVercel } from './environment.js';

const requestErrorBrand = Symbol('request-error');

export const requestError = (status = 500, message = '', code = '') => {
    // eslint-disable-next-line resilient/prefer-safe-transformations -- A freshly constructed native Error owns its stack and HTTP status.
    return Object.assign(new Error(message), { status, [requestErrorBrand]: true, ...(code ? { code } : {}) });
};

export const isRequestError = value => Boolean(value && Object.hasOwn(value, requestErrorBrand));

export const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const textField = (value, label = '', max = 0, multiline = false) => {
    const clean = typeof value === 'string' ? value.trim() : '';

    if (!clean || clean.length > max) throw requestError(400, `${label} must have 1–${max} characters.`);

    const invalidControl = Array.from(clean).some((character) => {
        const code = character.charCodeAt(0);

        if (multiline && [9, 10, 13].includes(code)) return false;

        return code < 32 || code === 127;
    });

    if (invalidControl) throw requestError(400, `${label} must have 1–${max} characters.`);

    return clean;
};

export const normalizeEmail = (value = '') => {
    if (typeof value !== 'string') return '';

    const email = value.trim().toLowerCase();
    const [local = ''] = email.split('@');
    const pattern = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

    return email.length <= 254 && local.length <= 64 && pattern.test(email) ? email : '';
};

export const emailField = (value, label = 'Email address') => {
    const email = normalizeEmail(value);

    if (!email) throw requestError(400, `Enter a valid ${label.toLowerCase()}.`);

    return email;
};

const readAddressJson = (fallback, key = '', raw = JSON.stringify(fallback)) => {
    try {
        return JSON.parse(raw);
    } catch {
        throw new Error(`${key} contains invalid JSON. Put single quotes around multiline JSON in your environment file.`);
    }
};

const readSenders = (raw) => {
    const input = readAddressJson({}, 'MAIL_SENDERS', raw);

    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new Error('MAIL_SENDERS must be a JSON object mapping mailbox addresses to passwords.');
    }

    const pairs = Object.entries(input).map(([value = '', password = ''] = []) => {
        const email = normalizeEmail(value);

        if (!email || typeof password !== 'string' || !password.trim()) {
            throw new Error('MAIL_SENDERS must contain distinct email addresses and their mailbox passwords.');
        }

        return [email, password];
    });
    const senders = new Map(pairs);

    if (senders.size !== pairs.length) throw new Error('MAIL_SENDERS must contain distinct email addresses and their mailbox passwords.');

    return senders;
};

const readForwarders = (raw) => {
    const input = readAddressJson([], 'MAIL_REPLY_FORWARDERS', raw);

    if (!Array.isArray(input)) throw new Error('MAIL_REPLY_FORWARDERS must be a JSON array of email addresses.');

    const addresses = input.map(normalizeEmail);

    if (addresses.includes('')) throw new Error('MAIL_REPLY_FORWARDERS contains an invalid email address.');

    return new Set(addresses);
};

const readAddressConfig = (read, fallback) => {
    if (typeof read !== 'function') throw new TypeError('Address settings require a reader.');

    try {
        return { value: read(), error: '' };
    } catch (error) {
        const { message = 'Could not read the mail addresses.' } = error;

        return { value: fallback, error: message };
    }
};

const configUrl = (value = '', key = '') => {
    try {
        return new URL(value);
    } catch {
        throw new Error(`Set ${key} to a valid URL.`);
    }
};

const readSmtpSettings = ({ SMTP_HOST: smtpHost = '', SMTP_PORT: smtpPort = '', SMTP_SECURITY: smtpSecurity = '' } = {}) => {
    const host = (smtpHost ?? '').trim() || 'smtp.dreamhost.com';
    const hostnameLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
    const hostname = host.replace(/\.$/, '');
    const labels = hostname.split('.');

    if (!isIP(host) && (host.length > 253 || !labels.every(label => hostnameLabel.test(label)))) {
        throw new Error('Set SMTP_HOST to a hostname or IP address.');
    }

    const portValue = (smtpPort ?? '').trim();
    const requestedPort = Number(portValue);

    if (portValue && (!/^\d+$/.test(portValue) || requestedPort < 1 || requestedPort > 65535)) {
        throw new Error('Set SMTP_PORT to a port from 1 to 65535.');
    }

    const requestedSecurity = (smtpSecurity ?? '').trim();
    const security = requestedSecurity.toLowerCase() || (requestedPort === 465 ? 'tls' : 'starttls');

    if (security !== 'tls' && security !== 'starttls') throw new Error('Set SMTP_SECURITY to starttls or tls.');

    const port = requestedPort || (security === 'tls' ? 465 : 587);

    return { host, port, security };
};

const resolveOrigin = (appOrigin, {
    VERCEL_ENV: environment = '',
    VERCEL_URL: previewHost = '',
    VERCEL_BRANCH_URL: branchHost = '',
    VERCEL_PROJECT_PRODUCTION_URL: productionHost = ''
} = {}, { vercel = false, production = false } = {}) => {
    const preview = environment === 'preview';
    const vercelHost = preview ? previewHost || branchHost : productionHost;
    const previewBranchOrigin = preview && !appOrigin && branchHost ? `https://${branchHost}` : '';
    const vercelOrigin = vercel && vercelHost ? `https://${vercelHost}` : '';
    const originValue = appOrigin || vercelOrigin;

    if (vercel && !originValue) {
        throw new Error('Enable Vercel system environment variables or set APP_ORIGIN to the public HTTPS origin.');
    }

    const url = configUrl(originValue, 'APP_ORIGIN');
    const { origin = '', protocol = '', hostname = '' } = url;
    const allowedLocalOrigin = !production && protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname);

    if (origin !== originValue || (protocol !== 'https:' && !allowedLocalOrigin)) {
        throw new Error('APP_ORIGIN must be the public HTTPS origin, with no trailing slash.');
    }

    const { href: privacyUrl = '' } = new URL('/privacy', url);

    return { origin, previewBranchOrigin, privacyUrl };
};

export const readConfig = (env = {}, runtime = env) => {
    const {
        APP_ORIGIN: appOrigin = '',
        ADMIN_PASSWORD: password = '',
        APP_SECRET: secret = '',
        OWNER_EMAIL: ownerAddress = '',
        OWNER_NAME: owner = '',
        MAIL_TRANSPORT: transport = 'smtp',
        DREAMHOST_SENDERS: legacySenders = '{}',
        MAIL_SENDERS: senderAddresses = legacySenders,
        DREAMHOST_REPLY_FORWARDERS: legacyForwarders = '[]',
        MAIL_REPLY_FORWARDERS: replyAddresses = legacyForwarders,
        EVENT_PUBLISHER_LIST_ID: publisherList = '',
        EVENT_PUBLISHER_TOKEN: publisherToken = ''
    } = env;
    const vercel = isHostedVercel(runtime);
    const production = environmentProfile(runtime) === 'production';
    const origin = resolveOrigin(appOrigin, runtime, { vercel, production });

    if (!password || !password.trim()) throw new Error('Set ADMIN_PASSWORD.');

    if (production && password.length < 16) throw new Error('Set ADMIN_PASSWORD to at least 16 characters for production.');

    if (!secret || secret.length < 32 || secret === password) {
        throw new Error('Set APP_SECRET to a separate value of at least 32 characters.');
    }

    const ownerEmail = normalizeEmail(ownerAddress);

    if (ownerAddress && !ownerEmail) throw new Error('Set OWNER_EMAIL to a valid address.');

    const mailTransport = transport ?? 'smtp';

    if (mailTransport !== 'smtp' && mailTransport !== 'preview') throw new Error('Set MAIL_TRANSPORT to smtp or preview.');

    const smtp = readSmtpSettings(env);
    const { value: senders = new Map(), error: senderError = '' } = readAddressConfig(() => readSenders(senderAddresses ?? legacySenders), new Map());
    const { value: forwarders = new Set(), error: forwarderError = '' } = readAddressConfig(() => readForwarders(replyAddresses ?? legacyForwarders), new Set());
    const errors = [senderError, forwarderError].filter(Boolean);
    const addressConfigError = errors.join(' ');
    const ownerName = (owner ?? '').trim() || 'App owner';

    return {
        ...origin, vercel, production, password, secret, senders, forwarders, smtp, bounces: bounceSettings(env, runtime, smtp),
        previewMail: mailTransport === 'preview', ownerEmail, ownerName, addressConfigError, publisherList, publisherToken
    };
};

const signature = (secret = '', value = '') => {
    const hash = createHmac('sha256', secret);

    hash.update(value);

    return hash.digest('base64url');
};

const sameDigest = (left = '', right = '') => {
    const a = Buffer.from(left);
    const b = Buffer.from(right);

    return a.length === b.length && timingSafeEqual(a, b);
};

export const reviewedImageProof = ({ secret = '' } = {}, draftId = '', { name = '', type = '', data = Buffer.alloc(0) } = {}) => {
    const digest = createHash('sha256');

    digest.update(data);

    const hash = digest.digest('base64url');

    return signature(secret, JSON.stringify(['reviewed-image', draftId, name, type, hash]));
};

export const reviewedImageMatches = (config, draftId = '', file, proof = '') => typeof proof === 'string' && /^[\w-]{43}$/.test(proof) && sameDigest(proof, reviewedImageProof(config, draftId, file));

export const passwordMatches = ({ secret = '', password = '' } = {}, candidate = '') => typeof candidate === 'string' && Boolean(candidate.length) && candidate.length <= 1024 &&
        sameDigest(signature(secret, candidate), signature(secret, password));

export const sessionToken = ({ secret = '', password = '' } = {}) => {
    const expiry = Math.floor(Date.now() / 1000) + 43200;
    const bytes = randomBytes(16);
    const id = bytes.toString('base64url');
    const proof = signature(secret, `session:${password}:${expiry}:${id}`);

    return `${expiry}.${id}.${proof}`;
};

const authorization = ({ headers = new Headers() } = {}) => headers.get('authorization') ?? '';

export const signedIn = ({ secret = '', password = '' } = {}, request = {}) => {
    const header = authorization(request);
    const match = header.match(/^Bearer (\d+)\.([\w-]{22})\.([\w-]{43})$/i);

    if (!match) return false;

    const [, expiry = '', id = '', proof = ''] = match;

    return Number(expiry) > Date.now() / 1000 &&
        sameDigest(proof, signature(secret, `session:${password}:${expiry}:${id}`));
};

export const adminSessionToken = ({ secret = '' } = {}, { id = '', session_version: version = '' } = {}) => {
    const expires = Math.floor(Date.now() / 1000) + 43200;
    const proof = signature(secret, `admin:${id}:${version}:${expires}`);

    return `admin.${id}.${expires}.${proof}`;
};

export const adminSessionClaims = (request = {}) => {
    const header = authorization(request);
    const match = header.match(/^Bearer admin\.([a-f0-9-]{36})\.(\d{1,12})\.([\w-]{43})$/i);

    if (!match) return {};

    const [, id = '', expires = '', proof = ''] = match;

    if (!uuidPattern.test(id) || Number(expires) <= Date.now() / 1000) return {};

    return { id, expires, proof };
};

export const adminSessionMatches = (
    { secret = '' } = {},
    { id = '', session_version: version = '' } = {},
    { proof = '', expires = '' } = {}
) => sameDigest(proof, signature(secret, `admin:${id}:${version}:${expires}`));

export const confirmationToken = ({ secret = '' } = {}, { id = '', nonce = '' } = {}) => `${id}.${nonce}.${signature(secret, `confirm:${id}:${nonce}`)}`;

export const readConfirmationToken = ({ secret = '' } = {}, token = '') => {
    const [id = '', nonce = '', proof = '', ...extra] = typeof token === 'string' && token.length < 130 ? token.split('.') : [];

    if (!uuidPattern.test(id) || !uuidPattern.test(nonce) || !proof || extra.length ||
        !sameDigest(proof, signature(secret, `confirm:${id}:${nonce}`))) {
        throw requestError(400, 'This link is invalid.');
    }

    return [id, nonce];
};

export const unsubscribeToken = ({ secret = '' } = {}, { id = '', email_id = '', list_id = '' } = {}) => {
    const claims = `${email_id}.${list_id}.${id}`;

    return `${claims}.${signature(secret, `unsubscribe:${claims}`)}`;
};

export const readUnsubscribeToken = ({ secret = '' } = {}, token = '') => {
    const parts = typeof token === 'string' && token.length < 160 ? token.split('.') : [];
    const [emailId = '', listId = '', recipientId = '', proof = ''] = parts;

    if (parts.length !== 4 || ![emailId, listId, recipientId].every(id => uuidPattern.test(id)) ||
        !sameDigest(proof, signature(secret, `unsubscribe:${emailId}.${listId}.${recipientId}`))) {
        throw requestError(400, 'This link is invalid.');
    }

    return { emailId, listId, recipientId };
};

export const clientIp = ({ vercel = false } = {}, { headers = new Headers() } = {}) => {
    const header = vercel ? 'x-forwarded-for' : 'x-seshets-lists-client-ip';
    const addresses = headers.get(header) ?? '';
    const [first = ''] = addresses.split(',');
    const value = first.trim();

    return isIP(value) ? value : '';
};

export const throttleKey = ({ secret = '', ...config } = {}, request = {}, scope = '') => signature(secret, `${scope}:${clientIp(config, request) || 'unknown'}`);
