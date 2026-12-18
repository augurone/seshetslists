import { send } from '@vercel/queue';

import { createApp } from './app.js';
import { isHostedVercel, loadEnvironment } from './environment.js';
import { mailingTopic } from './mailing-queue.js';

let app = false;

const publishMailing = (job, idempotencyKey) => send(mailingTopic, job, { idempotencyKey });

const initialize = async () => {
    const { env = {} } = process;

    // Cache the in-flight initialization before handling any synchronous configuration failure.
    await Promise.resolve();

    try {
        const settings = loadEnvironment(null, env);

        if (isHostedVercel(env)) return await createApp(settings, env, { enqueueMailing: publishMailing });

        return await createApp(settings, env);
    } catch (error) {
        app = false;
        throw error;
    }
};

export const vercelApp = () => {
    app ||= initialize();

    return app;
};
