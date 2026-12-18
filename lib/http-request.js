import { maxImageRequestBytes } from '../public/message-limits.js';
import { requestError } from './security.js';

export const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', ...headers } });

const parseJson = (raw = '') => {
    try {
        return JSON.parse(raw);
    } catch {
        throw requestError(400, 'Invalid request.');
    }
};

export const jsonInput = (raw = '', limit = 160_000) => {
    if (Buffer.byteLength(raw) > limit) throw requestError(413, 'The request is too large.');

    const input = parseJson(raw);

    if (!input || typeof input !== 'object' || Array.isArray(input)) throw requestError(400, 'Invalid request.');

    return input;
};

export const readBoundedBody = async (request, { limit = 0, tooLarge = '', missing = '' } = {}) => {
    const { headers = new Headers(), body = false } = request;

    if (Number(headers.get('content-length')) > limit) throw requestError(413, tooLarge);

    if (!body) throw requestError(400, missing);

    const chunks = [];
    let length = 0;

    // eslint-disable-next-line resilient/prefer-prototype-methods -- Stop pulling the request body as soon as the byte limit is exceeded.
    for await (const chunk of body) {
        const { byteLength = 0 } = chunk;

        length += byteLength;

        if (length > limit) throw requestError(413, tooLarge);

        // eslint-disable-next-line resilient/prefer-safe-transformations -- This reader owns the bounded buffer and appends each chunk once.
        chunks.push(chunk);
    }

    return { buffer: Buffer.concat(chunks, length), length };
};

const readMailingForm = async (buffer, { headers = new Headers() } = {}) => {
    try {
        const response = new Response(buffer, { headers });

        return await response.formData();
    } catch {
        throw requestError(400, 'Invalid message upload.');
    }
};

export const mailingInput = async (request, { limit = 300_000, requestLimit = maxImageRequestBytes + 100_000 } = {}) => {
    const { buffer = Buffer.alloc(0) } = await readBoundedBody(request, {
        limit: requestLimit,
        tooLarge: 'This request is too large to process.',
        missing: 'Invalid message upload.'
    });
    const form = await readMailingForm(buffer, request);
    const payload = form.get('message');

    if (typeof payload !== 'string') throw requestError(400, 'Invalid message upload.');

    return { ...jsonInput(payload, limit), files: form.getAll('images') };
};

const configuredOrigin = () => requestError(403, "Open Seshet's Lists at its configured address and try again.");

export const validateOrigin = ({ headers = new Headers() } = {}, { appOrigin = '', urlOrigin = '', previewBranchOrigin = '' } = {}) => {
    const origin = headers.get('origin') ?? '';
    const allowed = origin === appOrigin || (origin === urlOrigin && origin === previewBranchOrigin);

    if (!origin || !allowed) throw configuredOrigin();
};

export const validatePostType = ({ headers = new Headers() } = {}, action = '') => {
    const contentType = headers.get('content-type') ?? '';
    const [mediaType = ''] = contentType.split(';');
    const type = mediaType.trim();
    const upload = ['create-mailing', 'prepare-image', 'v1-mailing-send'].includes(action) && type === 'multipart/form-data';

    if (type !== 'application/json' && !upload) throw configuredOrigin();

    return upload;
};

export const validatePost = (request, { action = '', ...origins } = {}) => {
    validateOrigin(request, origins);

    return validatePostType(request, action);
};

export const requireActor = async (accounts, request) => {
    const actor = await accounts.actor(request);
    const { role = '' } = actor;

    if (!role) throw requestError(401, 'Sign in again to continue.');

    return actor;
};

export const recordAttempt = async (database, key = '', maxAttempts = 0, { onLimit } = {}) => {
    const { rows: [attempt = false] = [] } = await database.query(`INSERT INTO request_attempts (client) VALUES (?1)
        ON CONFLICT (client) DO UPDATE SET
          attempts = CASE WHEN request_attempts.window_started <= (unixepoch() - 900) THEN 1
            ELSE request_attempts.attempts + 1 END,
          window_started = CASE WHEN request_attempts.window_started <= (unixepoch() - 900) THEN unixepoch()
            ELSE request_attempts.window_started END RETURNING attempts`, [key]);

    if (!attempt) throw new Error('The request attempt was not recorded.');

    const { attempts = 0 } = attempt;

    if (attempts === maxAttempts + 1 && typeof onLimit === 'function') await onLimit();

    if (attempts > maxAttempts) throw requestError(429, 'Too many attempts. Try again in 15 minutes.');
};
