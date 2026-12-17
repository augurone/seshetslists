import { handleCallback, send } from '@vercel/queue';
import { deliverQueuedBatch } from '../lib/mailing-queue.js';
import { uuidPattern } from '../lib/security.js';
import { vercelApp } from '../lib/vercel-app.js';

export default {
  fetch: handleCallback(async (message, { messageId, deliveryCount }) => {
    if (typeof message?.id !== 'string' || !uuidPattern.test(message.id) ||
        typeof message.jobId !== 'string' || !uuidPattern.test(message.jobId)) return;
    const app = await vercelApp();
    try {
      await deliverQueuedBatch(message, messageId, app.sendBatch, send);
    } catch (error) {
      await app.noteQueueFailure(message, deliveryCount <= 1);
      throw error;
    }
  }, {
    // Vercel lease extensions cap at one hour. SMTP retries use a newly delayed message.
    retry: (_error, { deliveryCount }) => deliveryCount > 1
      ? { acknowledge: true }
      : { afterSeconds: 3600 }
  })
};
