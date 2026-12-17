import { send } from '@vercel/queue';
import { createApp } from './app.js';
import { isHostedVercel, loadEnvironment } from './environment.js';
import { mailingTopic } from './mailing-queue.js';

let app;

export function vercelApp() {
  app ??= Promise.resolve().then(() => {
    const enqueue = isHostedVercel(process.env)
      ? (job, idempotencyKey) => send(mailingTopic, job, { idempotencyKey })
      : undefined;
    return createApp(loadEnvironment(), process.env, enqueue);
  })
    .catch(error => {
      app = undefined;
      throw error;
    });
  return app;
}
