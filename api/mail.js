import { createApp } from '../lib/app.js';
import { loadEnvironment } from '../lib/environment.js';

let app;

export default {
  async fetch(request) {
    let handler;
    try {
      app ??= Promise.resolve().then(() => createApp(loadEnvironment()));
      ({ handler } = await app);
    } catch {
      app = undefined;
      return Response.json({ error: "Check the server configuration for Seshet's Lists." },
        { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }
    return handler(request);
  }
};
