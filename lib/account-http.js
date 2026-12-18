import { json, jsonInput, readBoundedBody, recordAttempt, requireActor, validateOrigin, validatePost } from './http-request.js';
import { requireOwner } from './list-access.js';
import { recordPasswordRecovery } from './recovery-log.js';
import { isRequestError, normalizeEmail, requestError, throttleKey } from './security.js';

const routes = [
    [/^session$/, { GET: 'session', POST: 'login', DELETE: 'logout' }],
    [/^admin-account$/, { GET: 'admin-account', POST: 'admin-account' }],
    [/^admin-account\/password-reset$/, { POST: 'reset-admin-password' }],
    [/^admins$/, { GET: 'admin-users', POST: 'invite-admin' }],
    [/^admins\/co-owner$/, { PUT: 'set-coowner' }],
    [/^admins\/([^/]+)$/, { DELETE: 'remove-admin' }]
];

const reads = new Set(['session', 'admin-account', 'admin-users']);
const publicWrites = new Set(['login', 'admin-account', 'reset-admin-password']);
const ownerWrites = new Set(['invite-admin', 'remove-admin', 'set-coowner']);

export const legacyAccountAction = (action, method) => method === 'GET' ? reads.has(action)
    : method === 'POST' && (publicWrites.has(action) || ownerWrites.has(action) || action === 'logout');

export const accountRoute = ({ pathname = '', searchParams = new URLSearchParams() } = {}, method = '') => {
    const aliases = searchParams.getAll('v1_list_path');
    const [alias = ''] = aliases;
    const direct = pathname.startsWith('/api/v1/') ? pathname.slice('/api/v1/'.length) : '';
    const rewritten = pathname === '/api/mail' && aliases.length === 1 ? alias : '';
    const path = (direct || rewritten).replace(/\/$/, '');
    const [pattern = false, actions = {}] = routes.find(([match = /^(?!)$/]) => match.test(path)) ?? [];

    if (!pattern) return {};

    const [, id = ''] = pattern.exec(path) ?? [];
    const { [method]: action = '' } = actions;

    return { action: Object.hasOwn(actions, method) ? action : 'method-not-allowed', id, versioned: true };
};

const resetAdminPassword = async ({ database = {}, config = {}, accounts = {}, request = {}, input: { email: address = '' } = {} } = {}) => {
    const email = normalizeEmail(address);
    const key = throttleKey(config, request, 'reset-admin-password');
    const onLimit = () => recordPasswordRecovery(database, email, { reason: 'request_rate_limited' });

    await recordAttempt(database, key, 8, { onLimit });
    const outcome = await accounts.requestReset(email);

    await recordPasswordRecovery(database, email, outcome);
    const { previewMail = false } = config;

    return { submitted: true, preview_mail: previewMail === true };
};

const accountRead = async (accounts, request, action, searchParams) => {
    if (action === 'admin-account') return accounts.page(searchParams.get('token') ?? '');

    if (action === 'session') {
        const actor = await accounts.actor(request);
        const { role = '' } = actor;

        return role ? { signed_in: true, user: actor } : { signed_in: false };
    }

    requireOwner(await requireActor(accounts, request));

    return accounts.list();
};

const accountInput = async (request) => {
    const limit = 160_000;
    const { buffer = Buffer.alloc(0) } = await readBoundedBody(request, {
        limit, tooLarge: 'The request is too large.', missing: 'Invalid request.'
    });

    return jsonInput(buffer.toString('utf8'), limit);
};

const errorCodes = new Map([[401, 'unauthenticated'], [403, 'forbidden'], [404, 'not_found'], [405, 'method_not_allowed'],
    [409, 'conflict'], [413, 'request_too_large'], [429, 'rate_limited'], [503, 'service_unavailable']]);

export const accountHandler = ({ database = {}, config = {}, accounts = {} } = {}) => {
    const { origin: appOrigin = '', previewBranchOrigin = '' } = config;
    const writes = {
        async login(input, request) {
            const key = throttleKey(config, request, 'login');

            await recordAttempt(database, key, 10);
            const session = await accounts.login(input);

            await database.query('DELETE FROM request_attempts WHERE client = ?1', [key]);

            return session;
        },
        async 'admin-account'(input, request) {
            await recordAttempt(database, throttleKey(config, request, 'admin-account'), 12);

            return accounts.setPassword(input);
        },
        'reset-admin-password': (input, request) => resetAdminPassword({ database, config, accounts, request, input }),
        'invite-admin': (input, _request, actor) => accounts.invite(input, actor),
        'remove-admin': (input, _request, actor) => accounts.remove(input, actor),
        'set-coowner': (input, _request, actor) => accounts.setCoowner(input, actor),
        logout: () => ({ signed_in: false })
    };

    return async (request, { origin: urlOrigin = '', searchParams = new URLSearchParams() }, { action = '', id = '', versioned = false }) => {
        try {
            const { method = '' } = request;

            if (action === 'method-not-allowed') throw requestError(405, 'This method is not supported.');

            if (method === 'GET') return json(await accountRead(accounts, request, action, searchParams));

            const bodyless = method === 'DELETE';
            const validate = bodyless ? validateOrigin : validatePost;

            validate(request, { appOrigin, urlOrigin, previewBranchOrigin });
            const actor = publicWrites.has(action) ? {} : await requireActor(accounts, request);

            if (ownerWrites.has(action)) requireOwner(actor);

            const input = bodyless ? { id } : await accountInput(request);
            const { [action]: write = false } = writes;

            if (typeof write !== 'function') throw requestError(405, 'This method is not supported.');

            return json(await write(input, request, actor));
        } catch (error) {
            if (!versioned || !isRequestError(error)) throw error;

            const { message = '', status = 500 } = error;

            return json({ error: message, code: errorCodes.get(status) || 'invalid_request' }, status);
        }
    };
};
