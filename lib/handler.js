import { randomUUID } from 'node:crypto';

import QRCode from 'qrcode';

import { maxImageRequestBytes, maxMessageImages } from '../public/message-limits.js';
import { createAccounts } from './accounts.js';
import { backupBatchBytes, backupUpload } from './backup-upload.js';
import { exportBackup, purgeDatabase, restoreBackup } from './backup.js';
import { requireOwner } from './list-access.js';
import { previewAnnouncementHtml } from './mail.js';
import { formatMessage } from './message-content.js';
import { optimizeImages } from './message-images.js';
import { exportPasswordRecoveryLog, recordPasswordRecovery } from './recovery-log.js';
import { clientIp, isRequestError, normalizeEmail, passwordMatches, requestError, reviewedImageProof, textField, throttleKey, uuidPattern } from './security.js';

const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', ...headers } });

const parseJson = (raw = '') => {
    try {
        return JSON.parse(raw);
    } catch {
        throw requestError(400, 'Invalid request.');
    }
};

const jsonInput = (raw = '', limit = 160_000) => {
    if (Buffer.byteLength(raw) > limit) throw requestError(413, 'The request is too large.');

    const input = parseJson(raw);

    if (!input || typeof input !== 'object' || Array.isArray(input)) throw requestError(400, 'Invalid request.');

    return input;
};

const readBoundedBody = async (request, { limit = 0, tooLarge = '', missing = '' } = {}) => {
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

const mailingInput = async (request) => {
    const { buffer = Buffer.alloc(0) } = await readBoundedBody(request, {
        limit: maxImageRequestBytes + 100_000,
        tooLarge: 'This request is too large to process.',
        missing: 'Invalid message upload.'
    });
    const form = await readMailingForm(buffer, request);
    const payload = form.get('message');

    if (typeof payload !== 'string') throw requestError(400, 'Invalid message upload.');

    return { ...jsonInput(payload, 300_000), files: form.getAll('images') };
};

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

const backupActions = new Set(['start-backup-restore', 'stage-backup-rows', 'finish-backup-restore', 'cancel-backup-restore']);

const backupRequest = async (request) => {
    const { buffer = Buffer.alloc(0), length = 0 } = await readBoundedBody(request, {
        limit: backupBatchBytes,
        tooLarge: 'The backup batch is too large.',
        missing: 'The backup request is empty.'
    });

    return { input: jsonInput(buffer.toString('utf8'), backupBatchBytes), length };
};

const recordAttempt = async (database, key = '', maxAttempts = 0, { onLimit } = {}) => {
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

const requestAction = ({ pathname = '', searchParams = new URLSearchParams() } = {}) => {
    if (['/api/unsubscribe', '/api/subscribe'].includes(pathname)) return pathname.slice(5);

    return searchParams.get('action') ?? '';
};

const missingAction = () => requestError(404, 'This action was not found.');
const noCache = 'private, no-store';
const fileResponse = (data, { type = '', name = '' } = {}) => new Response(data, { headers: {
    'Content-Type': type,
    'Cache-Control': noCache,
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `attachment; filename="${name}"`
} });

const prepareImage = async (config, upload, { id = '', files = [], format = '' } = {}) => {
    if (!upload || typeof id !== 'string' || !uuidPattern.test(id) || files.length !== 1 ||
        !['jpg', 'png'].includes(format)) throw requestError(400, 'Choose one image and a preferred format.');

    const [image = {}] = await optimizeImages(files, 0, [format]);
    const { data = Buffer.alloc(0), type = '', name = '' } = image;

    return new Response(data, { headers: {
        'Content-Type': type,
        'Cache-Control': noCache,
        'X-Content-Type-Options': 'nosniff',
        'X-Image-Name': encodeURIComponent(name),
        'X-Image-Proof': reviewedImageProof(config, id, image)
    } });
};

const getHandler = ({ database = {}, config = {}, accounts = {}, service = {} } = {}) => {
    const { previewMail = false, smtp: { host = '', port = 0, security = '' } = {} } = config;

    return async (action = '', request, params = new URLSearchParams()) => {
        const token = params.get('token') ?? '';
        const listId = params.get('list') ?? '';

        if (action === 'confirm') return json(await service.confirmationPage(token));

        if (action === 'unsubscribe') return json(await service.unsubscribePage(token));

        if (action === 'subscribe') return json(await service.signupPage(listId));

        if (action === 'admin-account') return json(await accounts.page(token));

        const actor = await accounts.actor(request);
        const { role = '' } = actor;

        if (action === 'session') return json(role ? { signed_in: true, user: actor } : { signed_in: false });

        if (!role) throw requestError(401, 'Sign in again to continue.');

        const id = params.get('id') ?? '';

        if (action === 'signup-qr') {
            const link = await service.signupQrUrl(id, actor);
            const png = await QRCode.toBuffer(link, { width: 768, margin: 4, errorCorrectionLevel: 'M' });

            return new Response(png, { headers: { 'Content-Type': 'image/png', 'Cache-Control': noCache } });
        }

        if (action === 'overview') {
            const lists = await service.overview(actor);
            const ownerSettings = role === 'owner' ? { smtp: { host, port, security } } : {};

            return json({ ...lists, user: actor, preview_mail: previewMail === true, ...ownerSettings });
        }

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

        if (action === 'admin-users') {
            requireOwner(actor);

            return json(await accounts.list());
        }

        if (action === 'export-recovery-log') {
            requireOwner(actor);

            return fileResponse(await exportPasswordRecoveryLog(database), { type: 'application/json', name: 'password-recovery-log.json' });
        }

        if (action === 'export-backup') {
            requireOwner(actor);

            return fileResponse(exportBackup(database), { type: 'application/json', name: 'seshets-lists-backup.json' });
        }

        throw missingAction();
    };
};

const publicRequests = new Set(['confirm', 'unsubscribe', 'subscribe', 'login', 'admin-account', 'reset-admin-password']);

const validatePost = ({ headers = new Headers() } = {}, { appOrigin = '', urlOrigin = '', previewBranchOrigin = '', action = '' } = {}) => {
    const contentType = headers.get('content-type') ?? '';
    const [mediaType = ''] = contentType.split(';');
    const type = mediaType.trim();
    const upload = ['create-mailing', 'prepare-image'].includes(action) && type === 'multipart/form-data';
    const origin = headers.get('origin') ?? '';
    const allowed = origin === appOrigin || (origin === urlOrigin && origin === previewBranchOrigin);

    if (!origin || !allowed || (type !== 'application/json' && !upload)) {
        throw requestError(403, "Open Seshet's Lists at its configured address and try again.");
    }

    return upload;
};

const resetAdminPassword = async ({ database = {}, config = {}, accounts = {}, request = {}, email: address = '' } = {}) => {
    const email = normalizeEmail(address);
    const key = throttleKey(config, request, 'reset-admin-password');
    const onLimit = () => recordPasswordRecovery(database, email, { reason: 'request_rate_limited' });

    await recordAttempt(database, key, 8, { onLimit });

    const outcome = await accounts.requestReset(email);

    await recordPasswordRecovery(database, email, outcome);

    const { previewMail = false } = config;

    return json({ submitted: true, preview_mail: previewMail === true });
};

const publishMailing = async ({ service = {}, enqueueMailing, input = {}, actor = {}, create = false } = {}) => {
    const { id = '' } = create ? await service.createMailing(input, actor) : input;
    const job = await service.queueMailing(id, actor);
    const { jobId = '' } = job;

    try {
        if (typeof enqueueMailing !== 'function') throw new Error('The queue publisher is unavailable.');

        await enqueueMailing(job, create ? jobId : randomUUID());
    } catch (error) {
        const { code = '', name = 'Error' } = error;

        process.stderr.write(`Could not queue mailing ${code || name}\n`);
        throw requestError(503, 'The mailing is saved. The background queue is unavailable. Try again or resume from Activity.');
    }

    return json({ id }, 202);
};

const requirePostActor = async ({ accounts = {}, request = {}, action = '' } = {}) => {
    if (publicRequests.has(action)) return {};

    const actor = await accounts.actor(request);
    const { role = '' } = actor;

    if (!role) throw requestError(401, 'Sign in again to continue.');

    return actor;
};

const purgeRequest = async ({ database = {}, config = {}, password = '', actor: { primary = false } = {} } = {}) => {
    if (!primary) throw requestError(403, 'Only the app owner can purge the database.');

    if (!passwordMatches(config, password)) throw requestError(403, 'Enter the current app owner password.');

    return json(await purgeDatabase(database));
};

const unavailableQueue = () => { throw new Error('The queue publisher is unavailable.'); };

const postHandler = ({ database = {}, config = {}, accounts = {}, service = {}, enqueueMailing = unavailableQueue } = {}) => {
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
        const actor = await requirePostActor({ accounts, request, action });

        if (backupActions.has(action)) {
            requireOwner(actor);
            const { input = {}, length = 0 } = await backupRequest(request);

            return json(await backupUpload(database, action, input, actor, length));
        }

        if (action === 'review-mailing') {
            const limit = 300_000;
            const { buffer = Buffer.alloc(0) } = await readBoundedBody(request, {
                limit, tooLarge: 'This request is too large to process.', missing: 'Invalid message preview.'
            });

            return reviewMailing(service, actor, jsonInput(buffer.toString('utf8'), limit));
        }

        const restoring = action === 'restore-backup';

        if (restoring) requireOwner(actor);

        const input = upload ? await mailingInput(request) : jsonInput(await request.text(), restoring ? 4_300_000 : 160_000);
        const { email = '', password = '', scope = 'list', token = '' } = input;

        if (action === 'prepare-image') return prepareImage(config, upload, input);

        if (action === 'confirm') return json(await service.confirm(token, clientIp(config, request)));

        if (action === 'unsubscribe') return json(await service.unsubscribe(token, scope));

        if (action === 'subscribe') {
            await recordAttempt(database, throttleKey(config, request, 'subscribe'), 20);

            return json(await service.subscribe(input));
        }

        if (action === 'login') {
            const key = throttleKey(config, request, 'login');

            await recordAttempt(database, key, 10);
            const session = await accounts.login(input);

            await database.query('DELETE FROM request_attempts WHERE client = ?1', [key]);

            return json(session);
        }

        if (action === 'reset-admin-password') return resetAdminPassword({ database, config, accounts, request, email });

        if (action === 'admin-account') {
            await recordAttempt(database, throttleKey(config, request, 'admin-account'), 12);

            return json(await accounts.setPassword(input));
        }

        if (action === 'invite-admin') {
            requireOwner(actor);

            return json(await accounts.invite(input, actor));
        }

        if (action === 'remove-admin') {
            requireOwner(actor);

            return json(await accounts.remove(input, actor));
        }

        if (action === 'set-coowner') {
            requireOwner(actor);

            return json(await accounts.setCoowner(input, actor));
        }

        if (action === 'promote-member') return json(await accounts.promoteMember(input, actor));

        if (action === 'resend-promotion') return json(await accounts.resendPromotion(input, actor));

        if (action === 'purge-database') return purgeRequest({ database, config, password, actor });

        if (restoring) return json(await restoreBackup(database, input));

        if (action === 'logout') return json({ signed_in: false });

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
    const get = getHandler({ database, config, service, accounts });
    const post = postHandler({ database, config, service, accounts, enqueueMailing });

    return async (request) => {
        const { url = '', method = '' } = request;

        try {
            const parsed = new URL(url);
            const { origin = '', searchParams = new URLSearchParams() } = parsed;
            const action = requestAction(parsed);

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
