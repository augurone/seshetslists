import { json, jsonInput, readBoundedBody, recordAttempt, validatePost } from './http-request.js';
import { clientIp, isRequestError, requestError, throttleKey } from './security.js';

const actions = new Set(['subscribe', 'confirm', 'unsubscribe']);

export const legacySubscriptionAction = (action, method) => actions.has(action) && ['GET', 'POST'].includes(method);

export const publicSubscriptionRoute = ({ pathname = '', searchParams = new URLSearchParams() } = {}) => {
    const aliases = searchParams.getAll('v1_list_path');
    const [alias = ''] = aliases;
    const direct = pathname.startsWith('/api/v1/') ? pathname.slice('/api/v1/'.length) : '';
    const rewritten = pathname === '/api/mail' && aliases.length === 1 ? alias : '';
    const action = (direct || rewritten).replace(/\/$/, '');

    return actions.has(action) ? action : '';
};

const read = (service, action, searchParams) => {
    const token = searchParams.get('token') ?? '';

    if (action === 'confirm') return service.confirmationPage(token);

    if (action === 'unsubscribe') return service.unsubscribePage(token);

    return service.signupPage(searchParams.get('list') ?? '');
};

const errorCodes = new Map([[403, 'forbidden'], [404, 'not_found'], [405, 'method_not_allowed'], [409, 'conflict'],
    [413, 'request_too_large'], [429, 'rate_limited'], [502, 'delivery_failed'], [503, 'service_unavailable']]);

export const publicSubscriptionHandler = ({ database = {}, config = {}, service = {} } = {}) => {
    const { origin: appOrigin = '', previewBranchOrigin = '' } = config;

    return async (request, { origin: urlOrigin = '', searchParams = new URLSearchParams() }, action, versioned = false) => {
        try {
            const { method = '' } = request;

            if (method === 'GET') return json(await read(service, action, searchParams));

            if (method !== 'POST') throw requestError(405, 'This method is not supported.');

            validatePost(request, { appOrigin, urlOrigin, previewBranchOrigin });
            const limit = 160_000;
            const { buffer = Buffer.alloc(0) } = await readBoundedBody(request, {
                limit, tooLarge: 'The request is too large.', missing: 'Invalid request.'
            });
            const input = jsonInput(buffer.toString('utf8'), limit);
            const { token = '', scope = 'list' } = input;

            if (action === 'confirm') return json(await service.confirm(token, clientIp(config, request)));

            if (action === 'unsubscribe') return json(await service.unsubscribe(token, scope));

            await recordAttempt(database, throttleKey(config, request, 'subscribe'), 20);

            return json(await service.subscribe(input));
        } catch (error) {
            if (!versioned || !isRequestError(error)) throw error;

            const { message = '', status = 500 } = error;

            return json({ error: message, code: errorCodes.get(status) || 'invalid_request' }, status);
        }
    };
};
