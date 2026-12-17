import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const projectRoot = new URL('../', import.meta.url);

export function isHostedVercel(runtime) {
  return runtime.VERCEL_ENV === 'preview' || runtime.VERCEL_ENV === 'production' ||
    Boolean(runtime.VERCEL && runtime.VERCEL_ENV !== 'development');
}

export function environmentProfile(runtime) {
  if (runtime.VERCEL_ENV === 'development') return 'local';
  return isHostedVercel(runtime) || runtime.NODE_ENV === 'production' ? 'production' : 'local';
}

export function loadEnvironment(profile, runtime = process.env) {
  const env = { ...runtime };
  for (const file of ['.env', `.env.${profile ?? environmentProfile(runtime)}`]) {
    try {
      Object.assign(env, parseEnv(readFileSync(new URL(file, projectRoot), 'utf8')));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return env;
}
