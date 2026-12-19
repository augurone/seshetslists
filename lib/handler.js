import { maxMessageImages } from '../public/message-limits.js';
import { accountHandler, accountRoute, legacyAccountAction } from './account-http.js';
import { createAccounts } from './accounts.js';
import { json, jsonInput, mailingInput, readBoundedBody, requireActor, validatePost } from './http-request.js';
import { listMembershipHandler, listMembershipRoute, listOverviewResponse, signupQrResponse } from './list-membership-http.js';
import { previewAnnouncementHtml } from './mail.js';
import { publishSavedMailing } from './mailing-queue.js';
import { legacyMaintenanceAction, maintenanceHandler, maintenanceRoute } from './maintenance-http.js';
import { formatMessage } from './message-content.js';
import { prepareImage } from './message-images.js';
import { portableMailingHandler, portableRoute } from './portable-mailing-http.js';
import { legacySubscriptionAction, publicSubscriptionHandler, publicSubscriptionRoute } from './public-subscription-http.js';
import { isRequestError, requestError, textField } from './security.js';

const reviewMailing = async (service, actor, { list_id: id = '', subject: title = '', html: markup = '', image_count: imageCount = 0 } = {}) => {
    if (!Number.isInteger(imageCount) || imageCount < 0 || imageCount > maxMessageImages) {
        throw requestError(400, `Insert up to ${maxMessageImages} images per message.`);
    }

    const list = await service.listDetail({ list_id: id }, actor);
    const { can_manage: manage = false, name = '' } = list;

    if (!manage) throw requestError(403, 'This mailing list is read-only for your account.');

    const subject = textField(title, 'Subject', 160);
    const { html = '', text = '' } = formatMessage(markup, imageCount);

    textField(text, 'Message', 24000, true);

    return json({ list, subject, html: previewAnnouncementHtml(html, name) });
};

const requestAction = ({ pathname = '', searchParams = new URLSearchParams() } = {}) => {
    if (['/api/unsubscribe', '/api/subscribe'].includes(pathname)) return pathname.slice(5);

    return searchParams.get('action') ?? '';
};

const missingAction = () => requestError(404, 'This action was not found.');
const noCache = 'private, no-store';
const getHandler = ({ config = {}, accounts = {}, service = {} } = {}) => {
    return async (action = '', request, params = new URLSearchParams()) => {
        const actor = await requireActor(accounts, request);

        const id = params.get('id') ?? '';
        const listId = params.get('list') ?? '';

        if (action === 'signup-qr') return signupQrResponse(service, id, actor);

        if (action === 'overview') return listOverviewResponse(service, config, actor);

        if (action === 'list') return json(await service.listDetail({ list_id: id }, actor));

        if (action === 'list-team') return json(await service.listTeam(id, actor));

        if (action === 'all-recipients') return json(await service.allRecipients(actor, Number(params.get('offset') ?? 0)));

        if (action === 'deliveries') return json(await service.deliveryDetails(id, actor));

        if (action === 'mailing-detail') return json(await service.mailingDetail(id, listId, actor));

        if (action === 'mailing-attachment') {
            const { data = Buffer.alloc(0), type = '' } = await service.mailingAttachment({ id, actor });
            const { byteLength = 0 } = data;

            return new Response(data, { headers: {
                'Content-Type': type, 'Content-Length': String(byteLength),
                'Cache-Control': noCache, 'X-Content-Type-Options': 'nosniff'
            } });
        }

        throw missingAction();
    };
};

const publishMailing = async ({ service = {}, enqueueMailing = false, input = {}, actor = {}, create = false } = {}) => {
    const { id = '' } = create ? await service.createMailing(input, actor) : input;
    await publishSavedMailing({ service, enqueueMailing, id, actor, create });

    return json({ id }, 202);
};

const unavailableQueue = () => { throw new Error('The queue publisher is unavailable.'); };

const postHandler = ({ config = {}, accounts = {}, service = {}, enqueueMailing = unavailableQueue } = {}) => {
    const { origin: appOrigin = '', previewBranchOrigin = '' } = config;
    const mutations = {
        'save-list': (input, actor) => service.saveList(input, actor),
        invite: (input, actor) => service.invite(input, actor),
        'approve-membership': (input, actor) => service.approveMembership(input, actor),
        'remove-recipient': (input, actor) => service.removeRecipient(input, actor),
        'duplicate-list': (input, actor) => service.duplicateList(input, actor),
        'delete-list': (input, actor) => service.deleteList(input, actor),
        'save-list-team': (input, actor) => service.saveListTeam(input, actor),
        'bulk-lists': (input, actor) => service.bulkLists(input, actor),
        'import-recipients': (input, actor) => service.importRecipients(input, actor),
        'set-recipient-active': (input, actor) => service.setRecipientActive(input, actor),
        'bulk-remove-recipients': (input, actor) => service.bulkRemoveRecipients(input, actor),
        'purge-recipients': (input, actor) => service.purgeRecipients(input, actor)
    };

    return async (action = '', request, urlOrigin = '') => {
        const upload = validatePost(request, { action, appOrigin, previewBranchOrigin, urlOrigin });
        const actor = await requireActor(accounts, request);

        if (action === 'review-mailing') {
            const limit = 300_000;
            const { buffer = Buffer.alloc(0) } = await readBoundedBody(request, {
                limit, tooLarge: 'This request is too large to process.', missing: 'Invalid message preview.'
            });

            return reviewMailing(service, actor, jsonInput(buffer.toString('utf8'), limit));
        }

        const input = upload ? await mailingInput(request) : jsonInput(await request.text());

        if (action === 'prepare-image') return prepareImage(config, upload, input);

        if (action === 'promote-member') return json(await accounts.promoteMember(input, actor));

        if (action === 'resend-promotion') return json(await accounts.resendPromotion(input, actor));

        if (action === 'create-mailing' || action === 'resume-mailing') {
            return publishMailing({ service, enqueueMailing, input, actor, create: action === 'create-mailing' });
        }

        if (!Object.hasOwn(mutations, action)) throw missingAction();

        const { [action]: mutate } = mutations;

        if (typeof mutate !== 'function') throw missingAction();

        return json(await mutate(input, actor));
    };
};

const unavailableTransport = () => { throw new Error('The mail transport is unavailable.'); };

export const createHandler = ({ database = {}, config = {}, transportFactory = unavailableTransport, service = {}, enqueueMailing = unavailableQueue } = {}) => {
    const accounts = createAccounts(database, config, transportFactory);
    const account = accountHandler({ database, config, accounts });
    const maintenance = maintenanceHandler({ database, config, accounts });
    const subscription = publicSubscriptionHandler({ database, config, service });
    const get = getHandler({ config, service, accounts });
    const post = postHandler({ config, service, accounts, enqueueMailing });
    const v1Lists = listMembershipHandler({ config, service, accounts });
    const v1 = portableMailingHandler({ database, config, service, accounts, enqueueMailing });

    return async (request) => {
        const { url = '', method = '' } = request;

        try {
            const parsed = new URL(url);
            const accountPath = accountRoute(parsed, method);

            if (Object.hasOwn(accountPath, 'action')) return await account(request, parsed, accountPath);

            const maintenancePath = maintenanceRoute(parsed, method);

            if (Object.hasOwn(maintenancePath, 'action')) return await maintenance(request, parsed, maintenancePath);

            const publicAction = publicSubscriptionRoute(parsed);

            if (publicAction) return await subscription(request, parsed, publicAction, true);

            const list = listMembershipRoute(parsed);

            if (Object.hasOwn(list, 'resource')) return await v1Lists(request, parsed, list);

            const route = portableRoute(parsed);

            if (Object.hasOwn(route, 'action')) return await v1(request, parsed, route);

            const { origin = '', searchParams = new URLSearchParams() } = parsed;
            const action = requestAction(parsed);

            if (legacyAccountAction(action, method)) return await account(request, parsed, { action });

            if (legacyMaintenanceAction(action, method)) return await maintenance(request, parsed, { action });

            if (legacySubscriptionAction(action, method)) return await subscription(request, parsed, action);

            if (method === 'GET') return await get(action, request, searchParams);

            if (method === 'POST') return await post(action, request, origin);

            throw requestError(405, 'This method is not supported.');
        } catch (error) {
            const { message = '', status = 500, code = '', name = 'Error' } = error;

            if (isRequestError(error)) return json({ error: message }, status);

            process.stderr.write(`Seshet's Lists request failed ${code || name}\n`);

            return json({ error: "Seshet's Lists could not complete the request. Check the database configuration and try again." }, 500);
        }
    };
};
