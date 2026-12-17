import { handleCallback } from '@vercel/queue';
import { nextBatchDelay } from '../lib/mailing-queue.js';
import { uuidPattern } from '../lib/security.js';
import { vercelApp } from '../lib/vercel-app.js';

export default {
  fetch: handleCallback(async message => {
    if (typeof message?.id !== 'string' || !uuidPattern.test(message.id) ||
        typeof message.jobId !== 'string' || !uuidPattern.test(message.jobId)) return;
    const app = await vercelApp();
    const afterSeconds = nextBatchDelay(await app.sendBatch(message));
    if (afterSeconds !== undefined) throw Object.assign(new Error('Mailing has waiting deliveries.'), { afterSeconds });
  }, {
    retry: error => ({ afterSeconds: error?.afterSeconds ?? 60 })
  })
};
