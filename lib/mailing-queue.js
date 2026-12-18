export const mailingTopic = 'seshets-list-mailings';
export const mailingRetryDelay = 60 * 60;
export const mailingDelayNotice = 'Queue delayed by the system. Check back in 1 hour.';

// Earlier builds cannot establish who authorized these jobs.
export const pauseUnattributedMailings = [
    `UPDATE mailings SET notice = 'Sending paused after an update. A list manager can resume the waiting deliveries.'
        WHERE id IN (SELECT mailing_id FROM mailing_jobs)
        AND EXISTS (SELECT 1 FROM deliveries WHERE mailing_id = mailings.id AND status IN ('pending', 'sending'))`,
    'DELETE FROM mailing_jobs'
];

export const noBatchDelay = -1;

export const nextBatchDelay = ({ remaining = 0, notice = '', retryAfterSeconds = noBatchDelay } = {}) => {
    if (typeof retryAfterSeconds === 'number' && retryAfterSeconds >= 0) return retryAfterSeconds;

    return remaining && !notice ? 1 : noBatchDelay;
};

export const deliverQueuedBatch = async (job, messageId = '', sendBatch, publish) => {
    if (typeof sendBatch !== 'function' || typeof publish !== 'function') throw new TypeError('Queue delivery requires a batch sender and a publisher.');

    const delaySeconds = nextBatchDelay(await sendBatch(job));

    if (delaySeconds < 0) return;

    // Give the next delivery attempt its own retention window.
    const { jobId = '' } = job;

    await publish(mailingTopic, job, { delaySeconds, idempotencyKey: `${jobId}:${messageId}` });
};

const waitForPause = async (job, noteQueueFailure) => {
    if (typeof noteQueueFailure !== 'function') throw new TypeError('Queue delivery requires a failure handler.');

    if (await noteQueueFailure(job, false) !== 'stopped') throw new Error('Waiting for the mailing lease to expire.');
};

export const runMailingAttempt = async (job, deliveryCount = 1, runBatch, noteQueueFailure) => {
    // A retry of the status write must leave the waiting deliveries alone.
    if (deliveryCount > 2) {
        await waitForPause(job, noteQueueFailure);

        return {};
    }

    if (typeof runBatch !== 'function' || typeof noteQueueFailure !== 'function') throw new TypeError('Queue delivery requires a batch and a failure handler.');

    try {
        return { result: await runBatch() };
    } catch (error) {
        if (await noteQueueFailure(job, deliveryCount <= 1) !== 'stopped') throw error;

        return {};
    }
};

export const localMailingQueue = (sendBatch, noteQueueFailure) => {
    const jobs = new Map();
    let closed = false;

    const enqueue = (job, afterSeconds = 0, deliveryCount = 1) => {
        const { jobId = '' } = job;

        if (closed || jobs.has(jobId)) return;

        const runBatch = async () => {
            if (typeof sendBatch !== 'function') throw new TypeError('Queue delivery requires a batch sender.');

            return nextBatchDelay(await sendBatch(job));
        };

        const timer = setTimeout(async () => {
            const outcome = async () => {
                try {
                    const { result: delay = noBatchDelay } = await runMailingAttempt(job, deliveryCount, runBatch, noteQueueFailure);

                    return { delay, nextDeliveryCount: 1 };
                } catch (error) {
                    const { code = '', name = 'Error' } = error;

                    process.stderr.write(`Background mailing failed ${code || name}\n`);

                    return { delay: mailingRetryDelay, nextDeliveryCount: deliveryCount + 1 };
                } finally {
                    // eslint-disable-next-line resilient/prefer-safe-transformations -- This private registry owns the current timer for each job.
                    jobs.delete(jobId);
                }
            };
            const { delay = noBatchDelay, nextDeliveryCount = 1 } = await outcome();

            if (delay >= 0) enqueue(job, delay, nextDeliveryCount);
        }, afterSeconds * 1000);

        // eslint-disable-next-line resilient/prefer-safe-transformations -- This private registry deduplicates timers by job identity.
        jobs.set(jobId, timer);
        timer.unref();
    };

    return {
        enqueue: job => enqueue(job),
        close() {
            closed = true;
            const timers = Array.from(jobs.values());

            timers.forEach(timer => clearTimeout(timer));
        }
    };
};
