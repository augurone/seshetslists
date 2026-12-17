import { handleCallback, send } from '@vercel/queue';
import { deliverQueuedBatch, runMailingAttempt } from '../lib/mailing-queue.js';
import { uuidPattern } from '../lib/security.js';
import { vercelApp } from '../lib/vercel-app.js';

export default {
  fetch: handleCallback(async (message, { messageId, deliveryCount }) => {
    if (typeof message?.id !== 'string' || !uuidPattern.test(message.id) ||
        typeof message.jobId !== 'string' || !uuidPattern.test(message.jobId)) return;
    const app = await vercelApp();
    await runMailingAttempt(message, deliveryCount,
      () => deliverQueuedBatch(message, messageId, app.sendBatch, send), app.noteQueueFailure);
  }, {
    // Vercel lease extensions cap at one hour. SMTP retries use a newly delayed message.
    retry: () => ({ afterSeconds: 3600 })
  })
};
