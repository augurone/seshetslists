import { validBounceSchedule } from '../lib/bounce-settings.js';
import { json } from '../lib/http-request.js';
import { vercelApp } from '../lib/vercel-app.js';

// Vercel Cron uses GET. The scheduler receives aggregate counts only.
export const runBounceCron = async (request, env, getApp = vercelApp) => {
    const { method = '' } = request;

    if (method !== 'GET') return json({ error: 'Method not allowed.' }, 405);

    if (!validBounceSchedule(request, env)) return json({ error: 'Unauthorized.' }, 401);

    try {
        const { checkBounces = false } = await getApp();

        if (typeof checkBounces !== 'function') return json({ error: 'Bounce check unavailable.' }, 503);

        const result = await checkBounces();
        const { failed = 0 } = result;

        return json(result, failed ? 502 : 200);
    } catch {
        return json({ error: 'Bounce check unavailable.' }, 503);
    }
};

export default { fetch: request => runBounceCron(request, process.env) };
