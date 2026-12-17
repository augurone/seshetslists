import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const projectRoot = new URL('../', import.meta.url);

export const isHostedVercel = ({ VERCEL_ENV: target = '', VERCEL: hosted = '' } = {}) => target === 'preview' || target === 'production' || Boolean(hosted && target !== 'development');

export const environmentProfile = (runtime = {}) => {
    const { VERCEL_ENV: target = '', NODE_ENV: mode = '' } = runtime;

    if (target === 'development') return 'local';

    return isHostedVercel(runtime) || mode === 'production' ? 'production' : 'local';
};

export const loadEnvironment = (profile, { ...runtime } = process.env) => {
    if (isHostedVercel(runtime)) return runtime;

    const file = `.env.${profile ?? environmentProfile(runtime)}`;

    try {
        return { ...runtime, ...parseEnv(readFileSync(new URL(file, projectRoot), 'utf8')) };
    } catch (error) {
        const { code = '' } = error;

        if (code !== 'ENOENT') throw error;

        return runtime;
    }
};
