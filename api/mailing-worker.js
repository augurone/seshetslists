import { handleCallback, send } from '@vercel/queue';

import { deliverQueuedBatch, runMailingAttempt } from '../lib/mailing-queue.js';
import { uuidPattern } from '../lib/security.js';
import { vercelApp } from '../lib/vercel-app.js';

const deliver = async (message, { messageId = '', deliveryCount = 1 } = {}) => {
    if (!message) return;

    const { id = '', jobId = '' } = message;

    if (typeof id !== 'string' || !uuidPattern.test(id) || typeof jobId !== 'string' || !uuidPattern.test(jobId)) return;

    const app = await vercelApp();
    const sendBatch = job => app.sendBatch(job);
    const noteFailure = (job, retry) => app.noteQueueFailure(job, retry);

    await runMailingAttempt(message, deliveryCount, () => deliverQueuedBatch(message, messageId, sendBatch, send), noteFailure);
};

export default {
    fetch: handleCallback(deliver, {
        // Vercel lease extensions cap at one hour. SMTP retries use a newly delayed message.
        retry: () => ({ afterSeconds: 3600 })
    })
};
