import QRCode from 'qrcode';

import { json, jsonInput, readBoundedBody, requireActor, validateOrigin, validatePost } from './http-request.js';
import { isRequestError, requestError } from './security.js';

const routes = [
    [/^lists$/, 'lists'],
    [/^lists\/bulk$/, 'bulk-lists'],
    [/^lists\/([^/]+)$/, 'list'],
    [/^lists\/([^/]+)\/duplicate$/, 'duplicate'],
    [/^lists\/([^/]+)\/admins$/, 'admins'],
    [/^lists\/([^/]+)\/signup-qr$/, 'signup-qr'],
    [/^lists\/([^/]+)\/memberships$/, 'memberships'],
    [/^lists\/([^/]+)\/memberships\/import$/, 'import'],
    [/^lists\/([^/]+)\/memberships\/bulk-remove$/, 'bulk-remove'],
    [/^lists\/([^/]+)\/memberships\/([^/]+)$/, 'membership'],
    [/^lists\/([^/]+)\/memberships\/([^/]+)\/approve$/, 'approve'],
    [/^lists\/([^/]+)\/memberships\/([^/]+)\/admin-invitation$/, 'promotion'],
    [/^lists\/([^/]+)\/memberships\/([^/]+)\/admin-invitation\/resend$/, 'resend-promotion'],
    [/^recipients$/, 'recipients'],
    [/^registration-mail$/, 'registration-mail'],
    [/^smtp-receipts$/, 'smtp-receipts'],
    [/^bounces$/, 'bounces'],
    [/^bounces\/check$/, 'check-bounces'],
    [/^recipients\/purge$/, 'purge-recipients'],
    [/^recipients\/([^/]+)\/admin-invitation$/, 'owner-promotion'],
    [/^me\/subscriptions$/, 'subscriptions'],
    [/^me\/subscriptions\/([^/]+)$/, 'subscription']
];

export const listMembershipRoute = ({ pathname = '', searchParams = new URLSearchParams() } = {}) => {
    const aliases = searchParams.getAll('v1_list_path');
    const [alias = ''] = aliases;
    const direct = pathname.startsWith('/api/v1/') ? pathname.slice('/api/v1/'.length) : '';
    const rewritten = pathname === '/api/mail' && aliases.length === 1 ? alias : '';
    const path = (direct || rewritten).replace(/\/$/, '');
    const [pattern = false, resource = ''] = routes.find(([match = /^(?!)$/]) => match.test(path)) ?? [];

    if (!pattern) return {};

    const [, listId = '', membershipId = ''] = pattern.exec(path) ?? [];

    if (resource === 'owner-promotion') return { resource, membershipId: listId };

    return { resource, listId, membershipId };
};

export const listOverviewResponse = async (service, {
    previewMail = false, smtp: { host = '', port = 0, security = '' } = {}
}, actor) => {
    const lists = await service.overview(actor);
    const { role = '' } = actor;
    const ownerSettings = role === 'owner' ? { smtp: { host, port, security } } : {};

    return json({ ...lists, user: actor, preview_mail: previewMail === true, ...ownerSettings });
};

export const signupQrResponse = async (service, listId, actor) => {
    const link = await service.signupQrUrl(listId, actor);
    const png = await QRCode.toBuffer(link, { width: 768, margin: 4, errorCorrectionLevel: 'M' });

    return new Response(png, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' } });
};

const endpoints = new Map([
    ['GET lists', { run: ({ service = {}, config = {}, actor = {} }) => listOverviewResponse(service, config, actor) }],
    ['POST lists', { body: true, run: async ({ service = {}, input = {}, actor = {} }) => json(await service.saveList({ ...input, id: '' }, actor), 201) }],
    ['POST bulk-lists', { body: true, run: async ({ service = {}, input = {}, actor = {} }) => json(await service.bulkLists(input, actor)) }],
    ['GET list', { run: async ({ service = {}, listId = '', actor = {} }) => json(await service.listDetail({ list_id: listId, includeMailings: false }, actor)) }],
    ['PUT list', { body: true, run: async ({ service = {}, input = {}, listId = '', actor = {} }) => json(await service.saveList({ ...input, id: listId }, actor)) }],
    ['DELETE list', { run: async ({ service = {}, listId = '', actor = {} }) => json(await service.deleteList({ id: listId }, actor)) }],
    ['POST duplicate', { run: async ({ service = {}, listId = '', actor = {} }) => json(await service.duplicateList({ id: listId }, actor), 201) }],
    ['GET admins', { run: async ({ service = {}, listId = '', actor = {} }) => json(await service.listTeam(listId, actor)) }],
    ['PUT admins', { body: true, run: async ({ service = {}, input = {}, listId = '', actor = {} }) => json(await service.saveListTeam({ ...input, id: listId }, actor)) }],
    ['GET signup-qr', { run: ({ service = {}, listId = '', actor = {} }) => signupQrResponse(service, listId, actor) }],
    ['GET memberships', { run: async ({ service = {}, listId = '', actor = {} }) => json(await service.memberships(listId, actor)) }],
    ['POST memberships', { body: true, run: async ({ service = {}, input = {}, listId = '', actor = {} }) => json(
        await service.invite({ ...input, list_id: listId }, actor), 201
    ) }],
    ['POST import', { body: true, run: async ({ service = {}, input = {}, listId = '', actor = {} }) => json(await service.importRecipients({ ...input, list_id: listId }, actor)) }],
    ['POST bulk-remove', { body: true, run: async ({ service = {}, input = {}, listId = '', actor = {} }) => json(
        await service.bulkRemoveRecipients({ ...input, list_id: listId }, actor)
    ) }],
    ['PATCH membership', { body: true, run: async ({ service = {}, input = {}, listId = '', membershipId = '', actor = {} }) => json(
        await service.setRecipientActive({ ...input, list_id: listId, id: membershipId }, actor)
    ) }],
    ['DELETE membership', { run: async ({ service = {}, listId = '', membershipId = '', actor = {} }) => json(await service.removeRecipient({ list_id: listId, id: membershipId }, actor)) }],
    ['POST approve', { run: async ({ service = {}, listId = '', membershipId = '', actor = {} }) => json(await service.approveMembership({ list_id: listId, id: membershipId }, actor)) }],
    ['POST promotion', { body: true, run: async ({ accounts = {}, input = {}, listId = '', membershipId = '', actor = {} }) => json(
        await accounts.promoteMember({ ...input, list_id: listId, recipient_id: membershipId }, actor)
    ) }],
    ['POST resend-promotion', { run: async ({ accounts = {}, listId = '', membershipId = '', actor = {} }) => json(
        await accounts.resendPromotion({ list_id: listId, recipient_id: membershipId }, actor)
    ) }],
    ['GET recipients', { run: async ({ service = {}, searchParams = new URLSearchParams(), actor = {} }) => json(
        await service.allRecipients(actor, Number(searchParams.get('offset') ?? 0))
    ) }],
    ['GET registration-mail', { run: async ({ service = {}, searchParams = new URLSearchParams(), actor = {} }) => json(
        await service.registrationMail(actor, Number(searchParams.get('offset') ?? 0))
    ) }],
    ['GET smtp-receipts', { run: async ({ service = {}, searchParams = new URLSearchParams(), actor = {} }) => json(
        await service.smtpReceipts({ message_id: searchParams.get('message_id') ?? '', offset: Number(searchParams.get('offset') ?? 0) }, actor)
    ) }],
    ['GET bounces', { run: async ({ service = {}, searchParams = new URLSearchParams(), actor = {} }) => json(
        await service.bounces.report(actor, Number(searchParams.get('offset') ?? 0))
    ) }],
    ['POST check-bounces', { run: async ({ service = {}, actor = {}, accounts = {}, request = {} }) => {
        const counts = await service.bounces.check(actor);
        // The mailbox check can outlast a session or a change in owner permissions.
        const report = await service.bounces.report(await requireActor(accounts, request));

        return json({ ...report, ...counts });
    } }],
    ['POST purge-recipients', { body: true, run: async ({ service = {}, input = {}, actor = {} }) => json(await service.purgeRecipients(input, actor)) }],
    ['POST owner-promotion', { body: true, run: async ({ accounts = {}, input = {}, membershipId = '', actor = {} }) => {
        const { name = '' } = input;

        return json(await accounts.promoteMember({ name, recipient_id: membershipId }, actor));
    } }],
    ['GET subscriptions', { run: async ({ service = {}, actor = {} }) => json(await service.ownSubscriptions(actor)) }],
    ['POST subscription', { run: async ({ service = {}, listId = '', actor = {} }) => json(await service.subscribeSelf(listId, actor)) }],
    ['DELETE subscription', { run: async ({ service = {}, listId = '', actor = {} }) => json(await service.unsubscribeSelf(listId, actor)) }]
]);

const errorCodes = new Map([[401, 'unauthenticated'], [403, 'forbidden'], [404, 'not_found'], [405, 'method_not_allowed'],
    [409, 'conflict'], [413, 'request_too_large'], [429, 'rate_limited'], [502, 'delivery_failed']]);

const mutationInput = async (request, origins, body) => {
    if (!body) {
        validateOrigin(request, origins);

        return {};
    }

    validatePost(request, origins);

    const limit = 160_000;
    const { buffer = Buffer.alloc(0) } = await readBoundedBody(request, {
        limit, tooLarge: 'The request is too large.', missing: 'Invalid request.'
    });

    return jsonInput(buffer.toString('utf8'), limit);
};

export const listMembershipHandler = ({ config = {}, accounts = {}, service = {} } = {}) => {
    const { origin: appOrigin = '', previewBranchOrigin = '' } = config;

    return async (request, { origin: urlOrigin = '', searchParams = new URLSearchParams() }, route) => {
        try {
            const { method = '' } = request;
            const { resource = '' } = route;
            const { run = false, body = false } = endpoints.get(`${method} ${resource}`) ?? {};

            if (!run) throw requestError(405, 'This method is not supported.');

            const actor = await requireActor(accounts, request);
            const input = method === 'GET' ? {} : await mutationInput(request, { appOrigin, urlOrigin, previewBranchOrigin }, body);

            return await run({ service, config, accounts, request, actor, input, searchParams, ...route });
        } catch (error) {
            const { message = '', status = 500, code = '', name = 'Error' } = error;

            if (isRequestError(error)) return json({ error: message, code: code || errorCodes.get(status) || 'invalid_request' }, status);

            process.stderr.write(`Seshet's Lists request failed ${code || name}\n`);

            return json({ error: "Seshet's Lists could not complete the request. Check the database configuration and try again.", code: 'server_error' }, 500);
        }
    };
};
