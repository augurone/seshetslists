import { mailingPath } from '../public/requests.js';
import { json, jsonInput, mailingInput, readBoundedBody, requireActor, validateOrigin, validatePost, validatePostType } from './http-request.js';
import { accessibleList } from './list-access.js';
import { previewAnnouncementHtml } from './mail.js';
import { publishSavedMailing } from './mailing-queue.js';
import { prepareImage } from './message-images.js';
import { publisherActor } from './publisher-access.js';
import { isRequestError, requestError } from './security.js';

const maxPortableInputBytes = 2_300_000;

const portableInput = async (request, upload) => {
    const limit = maxPortableInputBytes;
    const input = async () => {
        if (upload) return mailingInput(request, { limit, requestLimit: 4_450_000 });

        const { buffer = Buffer.alloc(0) } = await readBoundedBody(request, {
            limit, tooLarge: 'This request is too large to process.', missing: 'Invalid message request.'
        });

        return { ...jsonInput(buffer.toString('utf8'), limit), files: [] };
    };
    const checkDepth = (value, depth = 0) => {
        if (!value || typeof value !== 'object') return;

        if (depth > 160) throw requestError(400, 'The request is nested too deeply.');

        Object.values(value).forEach(child => checkDepth(child, depth + 1));
    };
    const message = await input();

    checkDepth(message);

    return message;
};

const readActions = new Set(['detail', 'deliveries', 'attachment']);

const archiveRoute = (listId, id, kind, attachmentId) => {
    if (!id) return { listId, action: 'v1-mailing-send' };

    if (id === 'preview' && !kind) return { listId, action: 'v1-mailing-preview' };

    if (attachmentId) return { listId, id, attachmentId, action: 'attachment' };

    return { listId, id, action: kind || 'detail' };
};

export const portableRoute = ({ pathname = '', searchParams = new URLSearchParams() } = {}) => {
    const [, imageListId = ''] = /^\/api\/v1\/lists\/([^/]+)\/images\/prepare\/?$/.exec(pathname) ?? [];

    if (imageListId) return { listId: imageListId, action: 'prepare-image' };

    const match = /^\/api\/v1\/lists\/([^/]+)\/mailings(?:\/([^/]+)(?:\/(resume|deliveries|attachments\/([^/]+)))?)?\/?$/.exec(pathname);

    if (match) {
        const [, listId = '', id = '', kind = '', attachmentId = ''] = match;

        return archiveRoute(listId, id, kind, attachmentId);
    }

    // Vercel can expose the rewrite destination URL to the same function.
    const lists = searchParams.getAll('v1_mailing_list');
    const targets = searchParams.getAll('v1_mailing');
    const [listId = ''] = lists;
    const [target = ''] = targets;

    const rewritten = pathname === '/api/mail' && listId && lists.length === 1 && targets.length === 1;

    if (rewritten && ['preview', 'send'].includes(target)) return { listId, action: `v1-mailing-${target}` };

    if (rewritten && target === 'prepare-image') return { listId, action: target };

    const ids = searchParams.getAll('v1_mailing_id');
    const attachments = searchParams.getAll('v1_attachment_id');
    const [id = ''] = ids;
    const [attachmentId = ''] = attachments;

    const rewrittenMailing = rewritten && id && ids.length === 1 && (readActions.has(target) || target === 'resume');

    if (rewrittenMailing && target === 'attachment' && attachments.length !== 1) return { action: 'not-found' };

    if (rewrittenMailing) return { listId, id, attachmentId, action: target };

    return pathname.startsWith('/api/v1/') ? { action: 'not-found' } : {};
};

const queueResponse = async ({ service = {}, enqueueMailing = false, id = '', listId = '', actor = {}, create = false } = {}) => {
    const statusUrl = mailingPath(listId, id);

    try {
        const state = await publishSavedMailing({ service, enqueueMailing, id, listId, actor, create });

        return json({ id, state, status_url: statusUrl }, state === 'queued' ? 202 : 200);
    } catch (error) {
        const { status = 0, message = '' } = error;

        if (!isRequestError(error) || status !== 503) throw error;

        return json({ error: message, code: 'queue_unavailable', id, status_url: statusUrl }, 503);
    }
};

const preview = async (service, input, actor) => {
    const { list = {}, subject = '', html = '' } = await service.previewPortableMailing(input, actor);
    const { name = '', can_manage: manage = false } = list;

    if (!manage) throw requestError(403, 'This mailing list is read-only for your account.');

    return json({ list, subject, html: previewAnnouncementHtml(html, name) });
};

const errorCodes = new Map([[401, 'unauthenticated'], [403, 'forbidden'], [404, 'not_found'], [409, 'conflict'], [413, 'request_too_large']]);

const readArchive = async (archive, { action = '', listId = '', id = '', attachmentId = '' }, search, actor) => {
    if (action === 'v1-mailing-send') return json(await archive.page({
        listId, limit: search.get('limit') ?? '50', cursor: search.get('cursor') ?? '',
        system: search.get('source_system') ?? '', publication: search.get('publication_id') ?? '', resource: search.get('resource_id') ?? ''
    }, actor));

    if (action === 'detail') return json(await archive.detail({
        listId, id, rendered: search.get('rendered') === '1', summaryOnly: search.get('summary') === '1'
    }, actor));

    if (action === 'deliveries') return json(await archive.deliveries({ listId, id }, actor));

    const { type = '', data = Buffer.alloc(0) } = await archive.attachment({ listId, id, attachmentId }, actor);
    const { byteLength = 0 } = data;

    return new Response(data, { headers: {
        'Content-Type': type, 'Content-Length': String(byteLength),
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'
    } });
};

export const portableMailingHandler = ({ database = {}, config = {}, accounts = {}, service = {}, enqueueMailing = false } = {}) => {
    const { origin: appOrigin = '', previewBranchOrigin = '' } = config;

    return async (request, { origin: urlOrigin = '', searchParams = new URLSearchParams() }, route) => {
        try {
            const { method = '' } = request;
            const { action = '', listId = '', id = '' } = route;

            if (action === 'not-found') throw requestError(404, 'This action was not found.');

            const publisher = publisherActor(request, config);

            if (method === 'GET' && (action === 'v1-mailing-send' || readActions.has(action))) {
                const actor = publisher || await requireActor(accounts, request);
                const { archive = {} } = service;

                return await readArchive(archive, route, searchParams, actor);
            }

            if (method !== 'POST' || readActions.has(action)) throw requestError(405, 'This method is not supported.');

            if (publisher && action !== 'v1-mailing-send') throw requestError(403, 'The event publisher cannot use this action.');

            const origins = { appOrigin, urlOrigin, previewBranchOrigin };

            if (action === 'resume') {
                validateOrigin(request, origins);
                const actor = await requireActor(accounts, request);

                return await queueResponse({ service, enqueueMailing, id, listId, actor });
            }

            const upload = publisher ? validatePostType(request, action) : validatePost(request, { ...origins, action });
            const actor = publisher || await requireActor(accounts, request);

            if (action === 'prepare-image') {
                await accessibleList(database, listId, actor, config, true);

                return await prepareImage(config, upload, upload ? await mailingInput(request) : {});
            }

            const message = await portableInput(request, upload);
            const input = { ...message, list_id: listId };

            if (action === 'v1-mailing-preview') return await preview(service, input, actor);

            const { id: savedId = '' } = await service.createPortableMailing(input, actor);

            return await queueResponse({ service, enqueueMailing, id: savedId, listId, actor, create: true });
        } catch (error) {
            const { message = '', status = 500, code = '', name = 'Error', field = '' } = error;

            if (isRequestError(error)) {
                return json({ error: message, code: code || errorCodes.get(status) || 'invalid_request', ...(field ? { field } : {}) }, status);
            }

            process.stderr.write(`Seshet's Lists request failed ${code || name}\n`);

            return json({ error: "Seshet's Lists could not complete the request. Check the database configuration and try again.", code: 'server_error' }, 500);
        }
    };
};
