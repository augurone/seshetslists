import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { environmentProfile, isHostedVercel } from './environment.js';

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function normalizeEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const [local] = email.split('@');
  const pattern = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  return email.length <= 254 && local.length <= 64 && pattern.test(email) ? email : null;
}

function readAddressJson(raw, fallback, key) {
  try {
    return raw === undefined ? fallback : JSON.parse(raw);
  } catch {
    throw new Error(`${key} contains invalid JSON. Put single quotes around multiline JSON in your environment file.`);
  }
}

function readSenders(raw) {
  const input = readAddressJson(raw, {}, 'MAIL_SENDERS');
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('MAIL_SENDERS must be a JSON object mapping mailbox addresses to passwords.');
  }
  const senders = new Map();
  for (const [value, password] of Object.entries(input)) {
    const email = normalizeEmail(value);
    if (!email || typeof password !== 'string' || !password.trim() || senders.has(email)) {
      throw new Error('MAIL_SENDERS must contain distinct email addresses and their mailbox passwords.');
    }
    senders.set(email, password);
  }
  return senders;
}

function readForwarders(raw) {
  const input = readAddressJson(raw, [], 'MAIL_REPLY_FORWARDERS');
  if (!Array.isArray(input)) throw new Error('MAIL_REPLY_FORWARDERS must be a JSON array of email addresses.');
  const addresses = input.map(normalizeEmail);
  if (addresses.includes(null)) throw new Error('MAIL_REPLY_FORWARDERS contains an invalid email address.');
  return new Set(addresses);
}

function configUrl(value, key) {
  try {
    return new URL(value ?? '');
  } catch {
    throw new Error(`Set ${key} to a valid URL.`);
  }
}

function readSmtpSettings(env) {
  const host = env.SMTP_HOST?.trim() || 'smtp.dreamhost.com';
  const hostnameLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
  if (!isIP(host) && (host.length > 253 || !host.replace(/\.$/, '').split('.').every(label => hostnameLabel.test(label)))) {
    throw new Error('Set SMTP_HOST to a hostname or IP address.');
  }
  const portValue = env.SMTP_PORT?.trim();
  if (portValue && (!/^\d+$/.test(portValue) || Number(portValue) < 1 || Number(portValue) > 65535)) {
    throw new Error('Set SMTP_PORT to a port from 1 to 65535.');
  }
  const security = env.SMTP_SECURITY?.trim().toLowerCase() || (Number(portValue) === 465 ? 'tls' : 'starttls');
  if (security !== 'tls' && security !== 'starttls') throw new Error('Set SMTP_SECURITY to starttls or tls.');
  const port = portValue ? Number(portValue) : (security === 'tls' ? 465 : 587);
  return { host, port, security };
}

export function readConfig(env, runtime = env) {
  const vercel = isHostedVercel(runtime);
  const production = environmentProfile(runtime) === 'production';
  const preview = runtime.VERCEL_ENV === 'preview';
  const vercelHost = preview ? runtime.VERCEL_URL || runtime.VERCEL_BRANCH_URL : runtime.VERCEL_PROJECT_PRODUCTION_URL;
  const previewBranchOrigin = preview && !env.APP_ORIGIN && runtime.VERCEL_BRANCH_URL
    ? `https://${runtime.VERCEL_BRANCH_URL}` : undefined;
  const originValue = env.APP_ORIGIN || (vercel && vercelHost ? `https://${vercelHost}` : undefined);
  if (vercel && !originValue) {
    throw new Error('Enable Vercel system environment variables or set APP_ORIGIN to the public HTTPS origin.');
  }
  const origin = configUrl(originValue, 'APP_ORIGIN');
  if (origin.origin !== originValue || (origin.protocol !== 'https:' &&
      (production || origin.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)))) {
    throw new Error('APP_ORIGIN must be the public HTTPS origin, with no trailing slash.');
  }
  if (!env.ADMIN_PASSWORD?.trim()) {
    throw new Error('Set ADMIN_PASSWORD.');
  }
  if (production && env.ADMIN_PASSWORD.length < 16) {
    throw new Error('Set ADMIN_PASSWORD to at least 16 characters for production.');
  }
  if ((env.APP_SECRET?.length ?? 0) < 32 || env.APP_SECRET === env.ADMIN_PASSWORD) {
    throw new Error('Set APP_SECRET to a separate value of at least 32 characters.');
  }
  const ownerEmail = env.OWNER_EMAIL ? normalizeEmail(env.OWNER_EMAIL) : null;
  if (env.OWNER_EMAIL && !ownerEmail) throw new Error('Set OWNER_EMAIL to a valid address.');
  const mailTransport = env.MAIL_TRANSPORT ?? 'smtp';
  if (mailTransport !== 'smtp' && mailTransport !== 'preview') throw new Error('Set MAIL_TRANSPORT to smtp or preview.');
  const smtp = readSmtpSettings(env);
  let senders = new Map();
  let forwarders = new Set();
  const addressErrors = [];
  try {
    senders = readSenders(env.MAIL_SENDERS ?? env.DREAMHOST_SENDERS);
  } catch (error) {
    addressErrors.push(error.message);
  }
  try {
    forwarders = readForwarders(env.MAIL_REPLY_FORWARDERS ?? env.DREAMHOST_REPLY_FORWARDERS);
  } catch (error) {
    addressErrors.push(error.message);
  }
  return { origin: origin.origin, previewBranchOrigin, privacyUrl: new URL('/privacy', origin).href, vercel,
    password: env.ADMIN_PASSWORD, secret: env.APP_SECRET, senders, forwarders, smtp, previewMail: mailTransport === 'preview',
    ownerEmail, ownerName: env.OWNER_NAME?.trim() || 'App owner', production,
    addressConfigError: addressErrors.join(' ') || undefined };
}

function signature(secret, value) {
  return createHmac('sha256', secret).update(value).digest('base64url');
}

function sameDigest(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function reviewedImageProof(config, draftId, { name, type, data }) {
  const hash = createHash('sha256').update(data).digest('base64url');
  return signature(config.secret, JSON.stringify(['reviewed-image', draftId, name, type, hash]));
}

export function reviewedImageMatches(config, draftId, file, proof) {
  return typeof proof === 'string' && /^[\w-]{43}$/.test(proof) && sameDigest(proof, reviewedImageProof(config, draftId, file));
}

export function passwordMatches(config, candidate) {
  return typeof candidate === 'string' && candidate.length <= 1024 &&
    sameDigest(signature(config.secret, candidate), signature(config.secret, config.password));
}

export function sessionToken(config) {
  const expiry = Math.floor(Date.now() / 1000) + 43200;
  const id = randomBytes(16).toString('base64url');
  const proof = signature(config.secret, `session:${config.password}:${expiry}:${id}`);
  return `${expiry}.${id}.${proof}`;
}

export function signedIn(config, request) {
  const match = request.headers.get('authorization')?.match(/^Bearer (\d+)\.([\w-]{22})\.([\w-]{43})$/i);
  if (!match) return false;
  const [, expiry, id, proof] = match;
  return Number(expiry) > Date.now() / 1000 &&
    sameDigest(proof, signature(config.secret, `session:${config.password}:${expiry}:${id}`));
}

export function adminSessionToken(config, account) {
  const expires = Math.floor(Date.now() / 1000) + 43200;
  const proof = signature(config.secret, `admin:${account.id}:${account.session_version}:${expires}`);
  return `admin.${account.id}.${expires}.${proof}`;
}

export function adminSessionClaims(request) {
  const match = request.headers.get('authorization')?.match(/^Bearer admin\.([a-f0-9-]{36})\.(\d{1,12})\.([\w-]{43})$/i);
  if (!match || !uuidPattern.test(match[1]) || Number(match[2]) <= Date.now() / 1000) return null;
  return { id: match[1], expires: match[2], proof: match[3] };
}

export function adminSessionMatches(config, account, claims) {
  return sameDigest(claims.proof, signature(config.secret, `admin:${account.id}:${account.session_version}:${claims.expires}`));
}

export function confirmationToken(config, { id, nonce }) {
  return `${id}.${nonce}.${signature(config.secret, `confirm:${id}:${nonce}`)}`;
}

export function readConfirmationToken(config, token) {
  const [id, nonce, proof, ...extra] = typeof token === 'string' && token.length < 130 ? token.split('.') : [];
  if (!uuidPattern.test(id ?? '') || !uuidPattern.test(nonce ?? '') || !proof || extra.length ||
      !sameDigest(proof, signature(config.secret, `confirm:${id}:${nonce}`))) {
    throw new RequestError(400, 'This link is invalid.');
  }
  return [id, nonce];
}

export function unsubscribeToken(config, { id, email_id, list_id }) {
  const claims = `${email_id}.${list_id}.${id}`;
  return `${claims}.${signature(config.secret, `unsubscribe:${claims}`)}`;
}

export function readUnsubscribeToken(config, token) {
  const parts = typeof token === 'string' && token.length < 160 ? token.split('.') : [];
  const [emailId, listId, recipientId, proof] = parts;
  if (parts.length !== 4 || ![emailId, listId, recipientId].every(id => uuidPattern.test(id)) ||
      !sameDigest(proof, signature(config.secret, `unsubscribe:${emailId}.${listId}.${recipientId}`))) {
    throw new RequestError(400, 'This link is invalid.');
  }
  return { emailId, listId, recipientId };
}

export function clientIp(config, request) {
  const header = config.vercel ? 'x-forwarded-for' : 'x-seshets-lists-client-ip';
  const value = request.headers.get(header)?.split(',')[0].trim();
  return value && isIP(value) ? value : null;
}

export function throttleKey(config, request, scope) {
  return signature(config.secret, `${scope}:${clientIp(config, request) ?? 'unknown'}`);
}
