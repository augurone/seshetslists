import { vercelApp } from '../lib/vercel-app.js';

export default {
    async fetch(request) {
        let handler;
        try {
            ({ handler } = await vercelApp());
        } catch {
            return Response.json({ error: "Check the server configuration for Seshet's Lists." },
                { status: 503, headers: { 'Cache-Control': 'no-store' } });
        }

        return handler(request);
    }
};
