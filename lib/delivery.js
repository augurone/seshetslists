import { randomUUID } from 'node:crypto';

import { canManageQueuedList, requireId } from './list-access.js';
import { announcement, mailingContent, openMailbox, requireConfiguredAddresses, reserveSmtpAttempt, respectProviderQuota, sendMessage } from './mail.js';
import { mailingDelayNotice, mailingRetryDelay, mailingState, noBatchDelay, smtpRetryDelay } from './mailing-queue.js';
import { mailingListId, savedAttachments } from './mailings.js';
import { plainMessageHtml } from './message-content.js';
import { mailingAccess, publisherAuthorized } from './publisher-access.js';
import { recipientIsActive } from './recipient-limits.js';
import { isRequestError, requestError } from './security.js';
import { beginSmtpAttempt, finishSmtpAttempt } from './smtp-receipts.js';

const quotaNotice = 'The mailbox has reached its sending limit.';
const retryStopped = notice => `${notice} Automatic retry stopped. Review Activity before resuming.`;
const uncertainNotice = 'A delivery outcome is unknown. Review Activity and the sending mailbox before resuming.';
const revokedNotice = 'Sending paused because the administrator who queued it no longer manages this list. A current list manager can resume.';
const publisherRevokedNotice = 'Sending paused because the event publisher can no longer send to this list. A current list manager can resume.';
const pausedNotice = 'Background sending paused. Resume from Activity to try again.';

const removeJob = async (client, { id = '', jobId = '' } = {}) => {
    await client.batch([
        { sql: `DELETE FROM mailing_job_initiators WHERE mailing_id = ?1
            AND EXISTS (SELECT 1 FROM mailing_jobs WHERE mailing_id = ?1 AND id = ?2)`, args: [id, jobId] },
        { sql: 'DELETE FROM mailing_jobs WHERE mailing_id = ?1 AND id = ?2', args: [id, jobId] }
    ]);
};

const requireMailingAccess = async (client, config, { id = '', list_id: listId = '' } = {}, jobId = '') => {
    const { rows: [{ active_admin: active = '', admin_id: adminId = '', coowner = false, grant_digest: publisher = '' } = {}] = [] } = await client.query(`
        SELECT i.admin_id, a.id AS active_admin, p.grant_digest,
        EXISTS (SELECT 1 FROM app_coowner WHERE admin_id = a.id) AS coowner
        FROM mailing_jobs j JOIN mailing_job_initiators i ON i.mailing_id = j.mailing_id
        LEFT JOIN mailing_job_publishers p ON p.mailing_id = i.mailing_id
        LEFT JOIN admin_accounts a ON a.id = i.admin_id AND a.removed_at IS NULL AND a.password_hash IS NOT NULL
        WHERE j.mailing_id = ?1 AND j.id = ?2`, [id, jobId]);

    if (publisher && !publisherAuthorized(listId, publisher, config)) throw requestError(403, publisherRevokedNotice);

    const initiator = { list_id: listId, admin_id: adminId, active_admin: active, coowner };

    if (!await canManageQueuedList(client, config, initiator)) throw requestError(403, revokedNotice);
};

const resolveUnknown = async (client, id) => {
    const { rowCount = 0 } = await client.query("UPDATE deliveries SET status = 'unknown' WHERE mailing_id = ?1 AND status = 'sending'", [id]);

    if (!rowCount) return false;

    await client.query(`UPDATE smtp_receipts SET status = 'unknown' WHERE status = 'sending'
        AND delivery_id IN (SELECT id FROM deliveries WHERE mailing_id = ? AND status = 'unknown')`, [id]);

    return true;
};

const remainingDeliveries = async (client, id) => {
    // A positive wait means every pending delivery is waiting for its own retry.
    const { rows: [pending = {}] = [] } = await client.query(`SELECT count(*) AS remaining,
        min(coalesce(r.retry_at, 0)) - unixepoch() AS wait FROM deliveries d
        LEFT JOIN delivery_retries r ON r.delivery_id = d.id
        WHERE d.mailing_id = ?1 AND d.status = 'pending'`, [id]);

    return pending;
};

export const queueMailing = (database, config, { id = '', actor = {}, listId: expectedList = '', create = false } = {}) => database.transaction(async (client) => {
    const listId = await mailingListId(client, id);

    if (expectedList && requireId(expectedList) !== listId) throw requestError(404, 'Mailing not found.');

    await mailingAccess(client, listId, actor, config);

    const { rows: [{ state = '', job_id: existingJob = '' } = {}] = [] } = create
        ? await client.query(`SELECT ${mailingState} AS state, j.id AS job_id
            FROM mailings m LEFT JOIN mailing_jobs j ON j.mailing_id = m.id WHERE m.id = ?`, [id]) : {};

    if (create && state !== 'awaiting_queue') return { id, state };

    if (existingJob) return { id, jobId: existingJob };

    const { id: actorId = '', primary = false, publisher = '' } = actor;
    const adminId = primary || publisher ? '' : requireId(actorId);
    const proposedJob = randomUUID();
    const { rows: [{ id: jobId = '' } = {}] = [] } = await client.query(`INSERT INTO mailing_jobs (mailing_id, id) VALUES (?1, ?2)
        ON CONFLICT (mailing_id) DO UPDATE SET id = CASE WHEN EXISTS (
            SELECT 1 FROM mailing_job_initiators i LEFT JOIN mailing_job_publishers p ON p.mailing_id = i.mailing_id
            WHERE i.mailing_id = ?1 AND i.admin_id IS NULLIF(?3, '') AND p.grant_digest IS NULLIF(?4, '')
        ) THEN mailing_jobs.id ELSE excluded.id END RETURNING id`, [id, proposedJob, adminId, publisher]);

    // A new manual job resets the mailing-wide wait. Replaying the existing
    // job or resuming before a recipient's own deadline must not bypass it.
    if (!create && jobId === proposedJob) {
        await client.query(`DELETE FROM delivery_retries WHERE retry_at = 0 AND delivery_id IN
            (SELECT id FROM deliveries WHERE mailing_id = ?)`, [id]);
    }

    await client.query(`INSERT INTO mailing_job_initiators (mailing_id, admin_id) VALUES (?1, NULLIF(?2, ''))
        ON CONFLICT (mailing_id) DO UPDATE SET admin_id = excluded.admin_id, retry_at = NULL, retried = 0
        WHERE mailing_job_initiators.admin_id IS NOT excluded.admin_id
            OR coalesce((SELECT grant_digest FROM mailing_job_publishers WHERE mailing_id = ?1), '') <> ?3`, [id, adminId, publisher]);

    if (publisher) {
        await client.query(`INSERT INTO mailing_job_publishers (mailing_id, grant_digest) VALUES (?1, ?2)
            ON CONFLICT (mailing_id) DO UPDATE SET grant_digest = excluded.grant_digest`, [id, publisher]);

        return { id, jobId };
    }

    await client.query('DELETE FROM mailing_job_publishers WHERE mailing_id = ?1', [id]);

    return { id, jobId };
});

export const acknowledgeMailing = (database, { id = '', jobId = '' } = {}) => database.query(
    `INSERT INTO mailing_queue_acknowledgements (mailing_id, job_id)
    SELECT mailing_id, id FROM mailing_jobs WHERE mailing_id = ?1 AND id = ?2
    ON CONFLICT (mailing_id) DO UPDATE SET job_id = excluded.job_id`, [id, jobId]
);

export const noteQueueFailure = (database, { job = {}, retryScheduled = false } = {}) => database.transaction(async (client) => {
    const { id = '', jobId = '' } = job;
    const notice = retryScheduled ? mailingDelayNotice : pausedNotice;
    const { rows: [current = false] = [] } = await client.query('SELECT id FROM mailing_jobs WHERE mailing_id = ?1 AND id = ?2', [id, jobId]);

    if (!current) return 'stopped';

    const { rowCount = 0 } = await client.query(`UPDATE mailings SET lease_id = NULL, lease_until = NULL,
        notice = CASE WHEN ?3 THEN coalesce(notice, ?2) ELSE ?2 END
        WHERE id = ?1 AND (lease_until IS NULL OR lease_until < unixepoch())`, [id, notice, Number(retryScheduled)]);

    if (!rowCount) return 'busy';

    const unknown = await resolveUnknown(client, id);
    const { remaining = 0 } = await remainingDeliveries(client, id);

    if (!unknown && remaining && retryScheduled) return 'delayed';

    if (unknown || !remaining) {
        await client.query("UPDATE mailings SET notice = NULLIF(?2, '') WHERE id = ?1", [id, unknown ? uncertainNotice : '']);
    }

    await removeJob(client, job);

    return 'stopped';
});

const claimBatch = (database, job, lease) => database.transaction(async (client) => {
    const { id = '', jobId = '' } = job;
    const { rows: [mailing = false] = [] } = await client.query(`UPDATE mailings SET lease_id = ?2, lease_until = unixepoch() + 120, notice = NULL
        WHERE id = ?1 AND (lease_until IS NULL OR lease_until < unixepoch())
        AND EXISTS (SELECT 1 FROM mailing_jobs WHERE mailing_id = ?1 AND id = ?3)
        AND NOT EXISTS (SELECT 1 FROM mailing_job_initiators WHERE mailing_id = ?1 AND retry_at > unixepoch())
        AND EXISTS (SELECT 1 FROM deliveries WHERE mailing_id = ?1 AND status IN ('pending', 'sending'))
        RETURNING *`, [id, lease, jobId]);

    if (mailing) return { mailing, interrupted: await resolveUnknown(client, id) };

    const { rows: [{ retry_after: retryAfterSeconds = noBatchDelay } = {}] = [] } = await client.query(`SELECT max(coalesce(m.lease_until + 1, 0),
        coalesce(i.retry_at, 0)) - unixepoch() AS retry_after FROM mailings m JOIN mailing_jobs j ON j.mailing_id = m.id
        LEFT JOIN mailing_job_initiators i ON i.mailing_id = m.id WHERE m.id = ?1 AND j.id = ?2`, [id, jobId]);

    if (retryAfterSeconds > 0) return { retryAfterSeconds };

    await removeJob(client, job);

    return {};
});

const claimDelivery = (database, config, mailing, { sender = '', jobId = '', deliveryId = '' } = {}) => database.transaction(async (client) => {
    await requireMailingAccess(client, config, mailing, jobId);

    const { rows: [recipient = false] = [] } = await client.query(`SELECT r.id, r.email_id, e.address AS email,
        (r.status = 'confirmed' AND (${recipientIsActive})) AS eligible FROM deliveries d
        JOIN recipients r ON r.id = d.recipient_id JOIN emails e ON e.id = r.email_id
        WHERE d.id = ?1 AND d.status = 'pending'`, [deliveryId]);

    if (!recipient) {
        // An earlier worker may have left a deferred delivery without a membership.
        await client.query("UPDATE deliveries SET status = 'skipped' WHERE id = ? AND status = 'pending' AND recipient_id IS NULL", [deliveryId]);

        return {};
    }

    const { eligible = false } = recipient;

    if (eligible && !await reserveSmtpAttempt(client, sender)) return { quota: true };

    await client.query('UPDATE deliveries SET status = ?2 WHERE id = ?1', [deliveryId, eligible ? 'sending' : 'skipped']);

    if (!eligible) return {};

    const message = announcement(config, mailing, recipient);
    const { previewMail: preview = false } = config;
    const attempt = await beginSmtpAttempt(client, { deliveryId, sender, preview });
    const { messageId = '' } = attempt;

    return { message: messageId ? { ...message, messageId } : message, attempt };
});

const finishDelivery = (database, {
    id = '', deliveryId = '', jobId = '', sender = '', attempt = {}, result = {}, automaticRetry = false, pause = ''
} = {}) => database.transaction(async (client) => {
    const { status = '', recipientDeferred = false } = result;

    // A recipient can unsubscribe or be paused while SMTP is in flight.
    // Keep the SMTP result even if that delivery is no longer eligible to retry.
    const { rows: [{ status: stored = '' } = {}] = [] } = await client.query(`UPDATE deliveries SET status = CASE
        WHEN ?2 = 'pending' AND (recipient_id IS NULL OR EXISTS (
            SELECT 1 FROM inactive_recipients i WHERE i.recipient_id = deliveries.recipient_id
        )) THEN 'skipped' ELSE ?2 END WHERE id = ?1 RETURNING status`, [deliveryId, status]);

    // The receipt's retry flag spans manual resumes. This marker counts only
    // automatic retries, including those timed by the whole mailing's clock.
    if (automaticRetry) await client.query('DELETE FROM delivery_retries WHERE delivery_id = ?', [deliveryId]);

    if (!automaticRetry && stored === 'pending' && smtpRetryDelay(result) >= 0) {
        await client.query(`INSERT INTO delivery_retries (delivery_id, retry_at)
            SELECT ?1, CASE WHEN ?2 THEN unixepoch() + ?3 ELSE 0 END
            WHERE ?2 OR EXISTS (SELECT 1 FROM mailing_jobs j JOIN deliveries d ON d.mailing_id = j.mailing_id
                WHERE d.id = ?1 AND j.id = ?4)`, [deliveryId, Number(recipientDeferred), mailingRetryDelay, jobId]);
    }

    // A stopped delivery can still be resumed by a manager, but its last
    // SMTP attempt has failed and has no automatic retry scheduled.
    const receipt = pause && status === 'pending' ? { ...result, status: 'failed', notice: pause } : result;
    await finishSmtpAttempt(client, attempt, receipt);
    await respectProviderQuota(client, sender, result);

    // A manual-only delivery stays pending. Retire its job with the receipt:
    // if batch finalization rolls back, a replay must not submit it again.
    if (pause && stored === 'pending') {
        await client.query(`UPDATE mailings SET notice = ?3 WHERE id = ?1
            AND EXISTS (SELECT 1 FROM mailing_jobs WHERE mailing_id = ?1 AND id = ?2)`, [id, jobId, pause]);
        await removeJob(client, { id, jobId });
    }

    return stored;
});

const batchFailure = (error) => {
    const { message = '', name = 'Error', code = name } = error;

    if (isRequestError(error)) return { notice: message };

    process.stderr.write(`Mailing batch stopped ${code}\n`);

    return { notice: 'A sending error occurred.', retryAfterSeconds: mailingRetryDelay };
};

const deliveryResult = (result, automaticRetry) => {
    const { recipientDeferred = false } = result;

    if (!recipientDeferred || !automaticRetry) return result;

    return { ...result, status: 'failed', retryable: false, recipientDeferred: false, recipientRejected: true,
        notice: 'The SMTP server deferred this recipient again after the automatic retry.' };
};

const sendPending = async (database, config, mailing, transport, { jobId = '', deliveries = [] } = {}) => {
    const { id = '', sender_email: sender = '' } = mailing;
    const started = Date.now();
    let madeProgress = false;

    try {
        // eslint-disable-next-line resilient/prefer-prototype-methods -- SMTP must stop at the first pause or expired time budget, with attempts made sequentially.
        for (const { id: deliveryId = '', automatic_retry: automaticRetry = false } of deliveries) {
            if (Date.now() - started > 25000) break;

            const { quota = false, message = false, attempt = {} } = await claimDelivery(database, config, mailing, { sender, jobId, deliveryId });

            if (quota) return { madeProgress, waitingForSlot: true, notice: quotaNotice, retryAfterSeconds: mailingRetryDelay };

            if (!message) continue;

            const result = deliveryResult(await sendMessage(transport, message), automaticRetry);
            const { status = '', quota: providerQuota = false, notice = '', recipientRejected = false, recipientDeferred = false } = result;
            const retryAfterSeconds = smtpRetryDelay(result);
            const reason = providerQuota ? quotaNotice : notice;
            const exhausted = automaticRetry && retryAfterSeconds >= 0;
            const pause = exhausted ? retryStopped(reason) : retryAfterSeconds < 0 && reason;
            const stored = await finishDelivery(database, { id, deliveryId, jobId, sender, attempt, result, automaticRetry, pause });

            madeProgress = madeProgress || status === 'accepted' || recipientRejected || recipientDeferred;

            if (recipientDeferred || recipientRejected) continue;

            if (stored === 'skipped' && !providerQuota && retryAfterSeconds >= 0) continue;

            if (pause) return { notice: pause };

            if (notice) return { madeProgress: true, notice: reason, retryAfterSeconds };
        }

        return { madeProgress };
    } catch (error) {
        return { ...batchFailure(error), madeProgress };
    }
};

const runBatch = async (database, config, transportFactory, job, mailing) => {
    const { id = '', jobId = '' } = job;
    const { body = '', sender_email: sender = '' } = mailing;

    try {
        await requireMailingAccess(database, config, mailing, jobId);
        requireConfiguredAddresses(config, mailing);

        const { rows: deliveries = [] } = await database.query(`SELECT d.id, r.delivery_id IS NOT NULL AS automatic_retry FROM deliveries d
            LEFT JOIN delivery_retries r ON r.delivery_id = d.id
            WHERE d.mailing_id = ?1 AND d.status = 'pending' AND coalesce(r.retry_at, 0) <= unixepoch()
            ORDER BY d.id LIMIT 15`, [id]);

        if (!deliveries.length) return {};

        const { rows: [{ html = plainMessageHtml(body) } = {}] = [] }
            = await database.query('SELECT html FROM mailing_html WHERE mailing_id = ?1', [id]);
        const attachments = await savedAttachments(database, id);
        const copy = await mailingContent(html, attachments, sender);
        const transport = openMailbox(config, transportFactory, mailing);

        try {
            return await sendPending(database, config, { ...mailing, ...copy }, transport, { jobId, deliveries });
        } finally {
            transport.close();
        }
    } catch (error) {
        return batchFailure(error);
    }
};

const retryPlan = async (client, { id = '', jobId = '' } = {}, {
    notice = '', retryAfterSeconds = noBatchDelay, madeProgress = false, waitingForSlot = false
} = {}) => {
    if (retryAfterSeconds >= 0) {
        // Without progress a deferred submission (1) may still have to wait
        // for a sender slot (2). Neither wait can repeat or add an SMTP attempt.
        const stage = waitingForSlot ? 2 : 1;
        const { rowCount = 0 } = await client.query(`UPDATE mailing_job_initiators SET retry_at = unixepoch() + ?3, retried = ?5
            WHERE mailing_id = ?1 AND (retried < ?5 OR ?4)
            AND EXISTS (SELECT 1 FROM mailing_jobs WHERE mailing_id = ?1 AND id = ?2)`, [id, jobId, retryAfterSeconds, Number(madeProgress), stage]);

        return rowCount
            ? { notice: `${mailingDelayNotice} ${notice}`, retryAfterSeconds }
            : { notice: retryStopped(notice) };
    }

    if (madeProgress && !notice) await client.query(`UPDATE mailing_job_initiators SET retry_at = NULL, retried = 0 WHERE mailing_id = ?1
        AND EXISTS (SELECT 1 FROM mailing_jobs WHERE mailing_id = ?1 AND id = ?2)`, [id, jobId]);

    return { notice };
};

const releaseLease = (client, id, lease) => client.query('UPDATE mailings SET lease_id = NULL, lease_until = NULL WHERE id = ?1 AND lease_id = ?2', [id, lease]);

const finishBatch = async (database, job, lease, outcome) => {
    const { id = '' } = job;

    try {
        return await database.transaction(async (client) => {
            const { rowCount = 0 } = await releaseLease(client, id, lease);

            if (!rowCount) return { remaining: 0 };

            const unknown = await resolveUnknown(client, id);
            const { remaining = 0, wait = 0 } = await remainingDeliveries(client, id);
            const result = unknown ? { notice: uncertainNotice } : outcome;
            const plan = remaining ? await retryPlan(client, job, result) : result;
            const { notice: batchNotice = '', retryAfterSeconds: delay = noBatchDelay } = plan;
            const waiting = !batchNotice && wait > 0;
            const notice = waiting ? 'Waiting to retry temporarily deferred recipients.' : batchNotice;
            const retryAfterSeconds = waiting ? wait : delay;

            if (!remaining || (notice && retryAfterSeconds < 0)) await removeJob(client, job);

            await client.query("UPDATE mailings SET notice = NULLIF(?2, '') WHERE id = ?1", [id, notice]);

            return { remaining, notice, retryAfterSeconds: remaining ? retryAfterSeconds : noBatchDelay };
        });
    } catch (error) {
        // A rollback restores the lease. Release only the lease taken by this invocation.
        try {
            await releaseLease(database, id, lease);
        } catch ({ code = '', name = 'Error' }) {
            process.stderr.write(`Could not release mailing lease ${code || name}\n`);
        }

        throw error;
    }
};

export const sendBatch = async (database, config, transportFactory, { job = {} } = {}) => {
    const lease = randomUUID();
    const { mailing = false, interrupted = false, retryAfterSeconds = noBatchDelay } = await claimBatch(database, job, lease);

    if (!mailing) return { remaining: 0, retryAfterSeconds };

    const outcome = interrupted ? { notice: uncertainNotice } : await runBatch(database, config, transportFactory, job, mailing);

    return finishBatch(database, job, lease, outcome);
};
