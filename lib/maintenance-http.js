import { backupBatchBytes, backupUpload } from './backup-upload.js';
import { exportBackup, purgeDatabase, restoreBackup } from './backup.js';
import { json, jsonInput, readBoundedBody, requireActor, validateOrigin, validatePost } from './http-request.js';
import { requireOwner } from './list-access.js';
import { exportPasswordRecoveryLog } from './recovery-log.js';
import { isRequestError, passwordMatches, requestError } from './security.js';

const routes = [
    [/^backups\/export$/, { GET: 'export-backup' }],
    [/^backups\/restore$/, { POST: 'restore-backup' }],
    [/^backup-restores$/, { POST: 'start-backup-restore' }],
    [/^backup-restores\/([^/]+)\/batches$/, { POST: 'stage-backup-rows' }],
    [/^backup-restores\/([^/]+)\/finish$/, { POST: 'finish-backup-restore' }],
    [/^backup-restores\/([^/]+)$/, { DELETE: 'cancel-backup-restore' }],
    [/^database\/purge$/, { POST: 'purge-database' }],
    [/^recovery-log\/export$/, { GET: 'export-recovery-log' }]
];

const downloads = new Set(['export-backup', 'export-recovery-log']);
const stagedActions = new Set(['start-backup-restore', 'stage-backup-rows', 'finish-backup-restore', 'cancel-backup-restore']);

export const legacyMaintenanceAction = (action, method) => method === 'GET' ? downloads.has(action)
    : method === 'POST' && (stagedActions.has(action) || ['restore-backup', 'purge-database'].includes(action));

export const maintenanceRoute = ({ pathname = '', searchParams = new URLSearchParams() } = {}, method = '') => {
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

const download = async (database, action) => {
    const backup = action === 'export-backup';
    const data = backup ? exportBackup(database) : await exportPasswordRecoveryLog(database);
    const name = backup ? 'seshets-lists-backup.json' : 'password-recovery-log.json';

    return new Response(data, { headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': `attachment; filename="${name}"`
    } });
};

const maintenanceInput = async (request, action) => {
    const staged = stagedActions.has(action);
    const singleRequestLimit = action === 'restore-backup' ? 4_300_000 : 160_000;
    const limit = staged ? backupBatchBytes : singleRequestLimit;
    const { buffer = Buffer.alloc(0), length = 0 } = await readBoundedBody(request, {
        limit, tooLarge: staged ? 'The backup batch is too large.' : 'The request is too large.',
        missing: staged ? 'The backup request is empty.' : 'Invalid request.'
    });

    return { input: jsonInput(buffer.toString('utf8'), limit), length };
};

const purge = async (database, config, request, { primary = false } = {}) => {
    if (!primary) throw requestError(403, 'Only the app owner can purge the database.');

    const { input: { password = '' } = {} } = await maintenanceInput(request, 'purge-database');

    if (!passwordMatches(config, password)) throw requestError(403, 'Enter the current app owner password.');

    return json(await purgeDatabase(database));
};

const errorCodes = new Map([[401, 'unauthenticated'], [403, 'forbidden'], [405, 'method_not_allowed'],
    [409, 'conflict'], [413, 'request_too_large']]);

export const maintenanceHandler = ({ database = {}, config = {}, accounts = {} } = {}) => {
    const { origin: appOrigin = '', previewBranchOrigin = '' } = config;

    return async (request, { origin: urlOrigin = '' }, { action = '', id = '', versioned = false }) => {
        try {
            if (action === 'method-not-allowed') throw requestError(405, 'This method is not supported.');

            const { method = '' } = request;
            const bodyless = versioned && ['finish-backup-restore', 'cancel-backup-restore'].includes(action);

            if (method !== 'GET') {
                const validate = bodyless ? validateOrigin : validatePost;

                validate(request, { appOrigin, urlOrigin, previewBranchOrigin });
            }

            const actor = await requireActor(accounts, request);

            if (action === 'purge-database') return await purge(database, config, request, actor);

            requireOwner(actor);

            if (method === 'GET') return await download(database, action);

            const { input = {}, length = 0 } = bodyless ? { input: { id } } : await maintenanceInput(request, action);

            if (action === 'restore-backup') return json(await restoreBackup(database, input));

            return json(await backupUpload(database, action, id ? { ...input, id } : input, actor, length));
        } catch (error) {
            if (!versioned || !isRequestError(error)) throw error;

            const { message = '', status = 500 } = error;

            return json({ error: message, code: errorCodes.get(status) || 'invalid_request' }, status);
        }
    };
};
