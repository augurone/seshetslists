import { accountMail } from './account-mail.js';
import { addressesConfigured, openMailbox, reserveSmtpAttempt, respectProviderQuota, sendMessage } from './mail.js';
import { mailingRetryDelay, smtpRetryDelay } from './mailing-queue.js';
import { registrationMailJob } from './registration-queue.js';
import { requestError } from './security.js';
import { beginSmtpAttempt, finishSmtpAttempt, reportStatus } from './smtp-receipts.js';

// Workflows own eligibility, message composition and reporting. Only the IDs
// travel through the queue. Table names always come from this fixed registry.
const workflows = new Map([
    ['registration', { ...registrationMailJob, table: 'registration_jobs' }],
    ['account', { ...accountMail, table: 'account_mail_jobs' }]
]);
export const isQueuedEmail = ({ kind = '' } = {}) => workflows.has(kind);
const interrupted = 'The worker stopped without an SMTP result. Check the sending mailbox before resending.';

const stop = async (client, workflow, row, status, notice, { publicationFailed = false } = {}) => {
    const { id = '', retried = false, state = '' } = row;
    const { table = '' } = workflow;
    const cancelled = status === 'cancelled';

    await client.query(`UPDATE ${table} SET state = ?, retry_at = NULL, cancel_reason = NULLIF(?, '') WHERE id = ?`,
        [cancelled ? 'cancelled' : 'finished', cancelled ? notice : '', id]);
    await workflow.record(client, row, { status, notice, retry: Boolean(retried), submitted: state === 'sending', current: true, publicationFailed });

    return 'stopped';
};

export const publishEmail = async (database, enqueue, job) => {
    const { kind = '', jobId = '' } = job;

    try {
        if (typeof enqueue !== 'function') throw new Error('Queue unavailable.');

        await enqueue(job, jobId);
    } catch {
        // A publisher timeout may race a worker that already claimed the job.
        const workflow = workflows.get(kind);
        const failed = await database.transaction(async (client) => {
            const row = await workflow.load(client, job);
            const { state = '' } = row;

            if (state !== 'queued') return false;

            await stop(client, workflow, row, 'failed', 'The email could not be queued.', { publicationFailed: true });

            return true;
        });

        if (failed) throw requestError(503, 'The email could not be queued. Try again in five minutes.', 'queue_unavailable');
    }
};

export const noteEmailFailure = (database, job, retryScheduled = false) => database.transaction(async (client) => {
    const { kind = '' } = job;
    const workflow = workflows.get(kind);
    const row = await workflow.load(client, job);
    const { state = '', stale = false } = row;

    if (state === 'sending') return stale ? stop(client, workflow, row, 'unknown', interrupted) : 'busy';

    if (state !== 'queued' && state !== 'retry_scheduled') return 'stopped';

    // Redelivery can recover a failed delayed publication. The database still
    // controls the earliest time of the next SMTP attempt.
    if (retryScheduled) return 'delayed';

    return stop(client, workflow, row, 'failed', 'The queue could not complete this delivery. Submit a new request to try again.');
});

const finish = async (client, workflow, row, result, submitted = true) => {
    const { table = '' } = workflow;
    const { id = '', preview = false, retried = false, state = '' } = row;
    const { status = '', notice = '', smtpResponse = '', messageId = '' } = result;
    const delay = smtpRetryDelay(result);
    // A pre-submission quota wait gets one wakeup. It cannot consume the
    // first real submission's SMTP retry or keep waking up indefinitely.
    const exhausted = submitted ? Boolean(retried) : state === 'retry_scheduled';
    const canRetry = delay >= 0 && !exhausted;
    const { rowCount = 0 } = await client.query(`UPDATE ${table} SET state = ?, retry_at = CASE WHEN ? THEN unixepoch() + ? END
        WHERE id = ? AND state = 'sending'`, [canRetry ? 'retry_scheduled' : 'finished', Number(canRetry), delay, id]);
    const scheduled = Boolean(rowCount && canRetry);

    // Cancellation during SMTP must prevent further sends. Retain an actual
    // receipt, without changing the membership or a replacement job.
    if (!rowCount && !canRetry) {
        await client.query(`UPDATE ${table} SET state = 'finished' WHERE id = ? AND state = 'cancelled'`, [id]);
    }

    const outcome = {
        status: reportStatus(status, scheduled, preview), notice: delay >= 0 && exhausted ? `${notice} The automatic retry was exhausted.` : notice,
        retry: Boolean(retried), scheduled, submitted, current: Boolean(rowCount),
        smtpResponse: preview ? '' : smtpResponse, messageId: preview ? '' : messageId
    };
    const { receipt = {} } = row;
    await finishSmtpAttempt(client, receipt, outcome);
    await workflow.record(client, row, outcome);

    return scheduled ? { retryAfterSeconds: delay } : {};
};

const claim = (database, config, job, workflow) => database.transaction(async (client) => {
    const row = await workflow.load(client, job);
    const { state = '', id = '', stale = false, wait = 0, preview = false } = row;

    if (state === 'sending' && stale) await stop(client, workflow, row, 'unknown', interrupted);

    if (state !== 'queued' && state !== 'retry_scheduled') return {};

    if (wait > 0) return { result: { retryAfterSeconds: wait } };

    const { previewMail = false } = config;
    const { mailbox = {}, compose, cancel = '' } = await workflow.prepare(client, config, row);

    if (cancel || Boolean(preview) !== previewMail) {
        await stop(client, workflow, row, 'cancelled', cancel || 'The mail transport changed between preview and SMTP.');

        return {};
    }

    const { table = '', begin } = workflow;
    const { sender_email: sender = '' } = mailbox;
    // A Message-ID is allocated only after a mailbox slot is reserved.
    const { message_id: previous = '', retried = false } = row;
    const retry = state === 'retry_scheduled' && Boolean(previous);
    const configured = addressesConfigured(config, mailbox);
    const reserved = configured && await reserveSmtpAttempt(client, sender);

    // Another job can pause this sender while a deferred message is waiting.
    // Keep its original receipt and allow one quota wait before the real retry.
    if (configured && !reserved && retry && !retried) {
        await client.query(`UPDATE ${table} SET retry_at = unixepoch() + ?, retried = 1 WHERE id = ?`, [mailingRetryDelay, id]);

        return { result: { retryAfterSeconds: mailingRetryDelay } };
    }

    const attempt = typeof begin === 'function' ? await begin(client, row, retry) : row;

    // The write transaction serializes duplicate callbacks and charges the
    // same mailbox budget as announcements only when ready to submit.
    const { rows: [claimTime = {}] = [] } = await client.query(`UPDATE ${table} SET state = 'sending',
        retry_at = NULL, attempted_at = unixepoch(), retried = ? WHERE id = ? RETURNING attempted_at, retried`, [Number(retry), id]);
    const claimed = { ...attempt, ...claimTime };

    if (!configured) {
        await stop(client, workflow, claimed, 'failed', 'The From or Reply-to address is no longer configured.');

        return {};
    }

    if (!reserved) {
        const blocked = { status: 'pending', retryable: true, notice: 'The sending mailbox reached its limit before SMTP submission.' };

        return { result: await finish(client, workflow, claimed, blocked, false) };
    }

    if (typeof compose !== 'function') throw new TypeError('This email has no message builder.');

    const { log_id: initial = 0, retry_log_id: second = 0, admin_id: adminId = '', list_id: listId = '', reset = false } = claimed;
    const receipt = await beginSmtpAttempt(client, { registrationLogId: second || initial, adminId, listId, reset, sender, preview, retry });
    const { messageId = '' } = receipt;
    const message = await compose();

    return { claimed: { ...claimed, receipt }, mailbox, message: messageId ? { ...message, messageId } : message };
});

const submit = async (config, transportFactory, mailbox, message) => {
    const transport = openMailbox(config, transportFactory, mailbox);

    try {
        return await sendMessage(transport, message);
    } finally {
        transport.close();
    }
};

export const sendQueuedEmail = async (database, config, transportFactory, job) => {
    const { kind = '' } = job;
    const workflow = workflows.get(kind);
    const { claimed = false, mailbox = {}, message = {}, result = {} } = await claim(database, config, job, workflow);

    if (!claimed) return result;

    const { sender_email: sender = '' } = mailbox;
    const delivery = await submit(config, transportFactory, mailbox, message).catch(() => ({ status: 'unknown', notice: interrupted }));

    return database.transaction(async (client) => {
        await respectProviderQuota(client, sender, delivery);

        return finish(client, workflow, claimed, delivery);
    });
};

export const restoreLocalEmails = async (database, queue) => {
    // Local timers died with the previous process. Announcements have no
    // saved preview flag, so expose Resume and keep their retry deadlines.
    await database.query('DELETE FROM mailing_queue_acknowledgements');
    const { rows = [] } = await database.query(`SELECT 'registration' AS kind, j.id AS jobId, m.recipient_id AS id
        FROM registration_jobs j JOIN registration_mail_log m ON m.id = j.log_id
        WHERE j.state IN ('queued', 'retry_scheduled') AND m.recipient_id IS NOT NULL
        UNION ALL SELECT 'account', id, admin_id FROM account_mail_jobs WHERE state IN ('queued', 'retry_scheduled')`);

    rows.forEach(job => queue.enqueue(job));
};
