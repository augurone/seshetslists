import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { maxImageRequestBytes } from '../public/message-limits.js';
import { createAccounts } from './accounts.js';
import { exportBackup, purgeDatabase, restoreBackup } from './backup.js';
import { backupBatchBytes, backupUpload } from './backup-upload.js';
import { requireOwner } from './list-access.js';
import { optimizeImages } from './message-images.js';
import { exportPasswordRecoveryLog, recordPasswordRecovery } from './recovery-log.js';
import { clientIp, normalizeEmail, passwordMatches, RequestError, reviewedImageProof, throttleKey, uuidPattern } from './security.js';

function json(data, status = 200, headers = {}) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', ...headers } });
}

function jsonInput(raw, limit = 160_000) {
  if (Buffer.byteLength(raw) > limit) throw new RequestError(413, 'The request is too large.');
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new RequestError(400, 'Invalid request.');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RequestError(400, 'Invalid request.');
  return input;
}

async function mailingInput(request) {
  const limit = maxImageRequestBytes + 100_000;
  if (Number(request.headers.get('content-length')) > limit) {
    throw new RequestError(413, 'This request is too large to process.');
  }
  if (!request.body) throw new RequestError(400, 'Invalid message upload.');
  const chunks = [];
  let length = 0;
  for await (const chunk of request.body) {
    length += chunk.byteLength;
    if (length > limit) throw new RequestError(413, 'This request is too large to process.');
    chunks.push(chunk);
  }
  let form;
  try {
    form = await new Response(Buffer.concat(chunks, length), { headers: request.headers }).formData();
  } catch {
    throw new RequestError(400, 'Invalid message upload.');
  }
  const payload = form.get('message');
  if (typeof payload !== 'string') throw new RequestError(400, 'Invalid message upload.');
  return { ...jsonInput(payload, 300_000), files: form.getAll('images') };
}

const backupActions = new Set(['start-backup-restore', 'stage-backup-rows', 'finish-backup-restore', 'cancel-backup-restore']);

async function backupRequest(request) {
  if (Number(request.headers.get('content-length')) > backupBatchBytes) throw new RequestError(413, 'The backup batch is too large.');
  if (!request.body) throw new RequestError(400, 'The backup request is empty.');
  const chunks = [];
  let length = 0;
  for await (const chunk of request.body) {
    length += chunk.byteLength;
    if (length > backupBatchBytes) throw new RequestError(413, 'The backup batch is too large.');
    chunks.push(chunk);
  }
  return { input: jsonInput(Buffer.concat(chunks, length).toString('utf8'), backupBatchBytes), length };
}

async function recordAttempt(database, key, maxAttempts, onLimit) {
  const { rows: [attempt] } = await database.query(`INSERT INTO request_attempts (client) VALUES (?1)
    ON CONFLICT (client) DO UPDATE SET
      attempts = CASE WHEN request_attempts.window_started <= (unixepoch() - 900) THEN 1
        ELSE request_attempts.attempts + 1 END,
      window_started = CASE WHEN request_attempts.window_started <= (unixepoch() - 900) THEN unixepoch()
        ELSE request_attempts.window_started END RETURNING attempts`, [key]);
  if (attempt.attempts === maxAttempts + 1) await onLimit?.();
  if (attempt.attempts > maxAttempts) throw new RequestError(429, 'Too many attempts. Try again in 15 minutes.');
}

async function attemptLogin(database, config, accounts, request, input) {
  const key = throttleKey(config, request, 'login');
  await recordAttempt(database, key, 10);
  const session = await accounts.login(input);
  await database.query('DELETE FROM request_attempts WHERE client = ?1', [key]);
  return json(session);
}

export function createHandler({ database, config, transportFactory, service, enqueueMailing }) {
  const accounts = createAccounts(database, config, transportFactory);
  const mutations = new Map([
    ['save-list', service.saveList], ['invite', service.invite],
    ['approve-membership', service.approveMembership], ['remove-recipient', service.removeRecipient],
    ['duplicate-list', service.duplicateList], ['delete-list', service.deleteList], ['save-list-team', service.saveListTeam],
    ['bulk-lists', service.bulkLists], ['import-recipients', service.importRecipients],
    ['set-recipient-active', service.setRecipientActive],
    ['bulk-remove-recipients', service.bulkRemoveRecipients], ['purge-recipients', service.purgeRecipients]
  ]);

  return async function handle(request) {
    const url = new URL(request.url);
    const action = ['/api/unsubscribe', '/api/subscribe'].includes(url.pathname) ? url.pathname.slice(5) : url.searchParams.get('action');
    const recipientAction = action === 'confirm' || action === 'unsubscribe';
    try {
      if (request.method === 'GET') {
        if (action === 'confirm') return json(await service.confirmationPage(url.searchParams.get('token')));
        if (action === 'unsubscribe') return json(await service.unsubscribePage(url.searchParams.get('token')));
        if (action === 'subscribe') return json(await service.signupPage(url.searchParams.get('list')));
        if (action === 'admin-account') return json(await accounts.page(url.searchParams.get('token')));
        const actor = await accounts.actor(request);
        if (action === 'session') return json(actor ? { signed_in: true, user: actor } : { signed_in: false });
        if (!actor) throw new RequestError(401, 'Sign in again to continue.');
        if (action === 'signup-qr') {
          const link = await service.signupQrUrl(url.searchParams.get('id'), actor);
          const png = await QRCode.toBuffer(link, { width: 768, margin: 4, errorCorrectionLevel: 'M' });
          return new Response(png, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' } });
        }
        if (action === 'overview') {
          const overview = { ...await service.overview(actor), user: actor, preview_mail: config.previewMail === true };
          if (actor.role === 'owner') {
            const { host, port, security } = config.smtp;
            overview.smtp = { host, port, security };
          }
          return json(overview);
        }
        if (action === 'list') return json(await service.listDetail({ list_id: url.searchParams.get('id') }, actor));
        if (action === 'list-team') return json(await service.listTeam(url.searchParams.get('id'), actor));
        if (action === 'admin-users') {
          requireOwner(actor);
          return json(await accounts.list());
        }
        if (action === 'export-recovery-log') {
          requireOwner(actor);
          return new Response(await exportPasswordRecoveryLog(database), { headers: {
            'Content-Type': 'application/json', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
            'Content-Disposition': 'attachment; filename="seshets-lists-recovery-log.json"'
          } });
        }
        if (action === 'all-recipients') return json(await service.allRecipients(actor, Number(url.searchParams.get('offset') ?? 0)));
        if (action === 'export-backup') {
          requireOwner(actor);
          return new Response(exportBackup(database), { headers: {
            'Content-Type': 'application/json', 'Cache-Control': 'private, no-store',
            'Content-Disposition': 'attachment; filename="seshets-lists-backup.json"'
          } });
        }
        if (action === 'deliveries') return json(await service.deliveryDetails(url.searchParams.get('id'), actor));
        if (action === 'mailing-detail') return json(await service.mailingDetail(url.searchParams.get('id'), url.searchParams.get('list'), actor));
        if (action === 'mailing-attachment') {
          const file = await service.mailingAttachment(url.searchParams.get('id'), actor);
          return new Response(file.data, { headers: {
            'Content-Type': file.type, 'Content-Length': String(file.data.byteLength),
            'Content-Disposition': 'attachment', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'
          } });
        }
        throw new RequestError(404, 'This action was not found.');
      }
      if (request.method !== 'POST') throw new RequestError(405, 'This method is not supported.');
      const type = request.headers.get('content-type')?.split(';')[0].trim();
      const upload = ['create-mailing', 'prepare-image'].includes(action) && type === 'multipart/form-data';
      const formOrigin = request.headers.get('origin');
      const allowedOrigin = formOrigin === config.origin ||
        (formOrigin === url.origin && formOrigin === config.previewBranchOrigin);
      if (!allowedOrigin || (type !== 'application/json' && !upload)) {
        throw new RequestError(403, "Open Seshet's Lists at its configured address and try again.");
      }
      const publicRequest = recipientAction || ['subscribe', 'login', 'admin-account', 'reset-admin-password'].includes(action);
      const actor = publicRequest ? null : await accounts.actor(request);
      if (!publicRequest && !actor) throw new RequestError(401, 'Sign in again to continue.');
      if (backupActions.has(action)) {
        requireOwner(actor);
        const { input, length } = await backupRequest(request);
        return json(await backupUpload(database, action, input, actor, length));
      }
      if (action === 'restore-backup') requireOwner(actor);
      const input = upload ? await mailingInput(request) : jsonInput(await request.text(), action === 'restore-backup' ? 4_300_000 : undefined);
      if (action === 'prepare-image') {
        if (!upload || typeof input.id !== 'string' || !uuidPattern.test(input.id) || input.files.length !== 1 ||
            !['jpg', 'png'].includes(input.format)) throw new RequestError(400, 'Choose one image and a preferred format.');
        const [image] = await optimizeImages(input.files, 0, [input.format]);
        return new Response(image.data, { headers: {
          'Content-Type': image.type, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
          'X-Image-Name': encodeURIComponent(image.name), 'X-Image-Proof': reviewedImageProof(config, input.id, image)
        } });
      }
      if (action === 'confirm') return json(await service.confirm(input.token, clientIp(config, request)));
      if (action === 'unsubscribe') return json(await service.unsubscribe(input.token, input.scope));
      if (action === 'subscribe') {
        await recordAttempt(database, throttleKey(config, request, 'subscribe'), 20);
        return json(await service.subscribe(input));
      }
      if (action === 'login') return await attemptLogin(database, config, accounts, request, input);
      if (action === 'reset-admin-password') {
        const email = normalizeEmail(input.email);
        await recordAttempt(database, throttleKey(config, request, 'reset-admin-password'), 8,
          () => recordPasswordRecovery(database, email, { reason: 'request_rate_limited' }));
        const outcome = await accounts.requestReset(email);
        await recordPasswordRecovery(database, email, outcome);
        return json({ submitted: true, preview_mail: config.previewMail === true });
      }
      if (action === 'admin-account') {
        await recordAttempt(database, throttleKey(config, request, 'admin-account'), 12);
        return json(await accounts.setPassword(input));
      }
      if (action === 'invite-admin' || action === 'remove-admin' || action === 'set-coowner') {
        requireOwner(actor);
        const change = { 'invite-admin': accounts.invite, 'remove-admin': accounts.remove, 'set-coowner': accounts.setCoowner }[action];
        return json(await change(input, actor));
      }
      if (action === 'promote-member') return json(await accounts.promoteMember(input, actor));
      if (action === 'resend-promotion') return json(await accounts.resendPromotion(input, actor));
      if (action === 'purge-database') {
        if (!actor.primary) throw new RequestError(403, 'Only the app owner can purge the database.');
        if (!passwordMatches(config, input.password)) throw new RequestError(403, 'Enter the current app owner password.');
        return json(await purgeDatabase(database));
      }
      if (action === 'restore-backup') return json(await restoreBackup(database, input));
      if (action === 'logout') return json({ signed_in: false });
      if (action === 'create-mailing' || action === 'resume-mailing') {
        const { id } = action === 'create-mailing' ? await service.createMailing(input, actor) : input;
        const job = await service.queueMailing(id, actor);
        try {
          await enqueueMailing(job, action === 'resume-mailing' ? randomUUID() : job.jobId);
        } catch (error) {
          console.error('Could not queue mailing', error.code ?? error.name);
          throw new RequestError(503, 'The mailing is saved. The background queue is unavailable. Try again or resume from Activity.');
        }
        return json({ id }, 202);
      }
      const mutation = mutations.get(action);
      if (mutation) return json(await mutation(input, actor));
      throw new RequestError(404, 'This action was not found.');
    } catch (error) {
      if (error instanceof RequestError) return json({ error: error.message }, error.status);
      console.error("Seshet's Lists request failed", error.code ?? error.name);
      return json({ error: "Seshet's Lists could not complete the request. Check the database configuration and try again." }, 500);
    }
  };
}
