import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createClient } from '@libsql/client';
import { exportBackup, purgeDatabase, restoreBackup } from '../lib/backup.js';
import { databaseQueries } from '../lib/db.js';
import { createHandler } from '../lib/handler.js';
import { localMailingQueue, nextBatchDelay } from '../lib/mailing-queue.js';
import { readConfig } from '../lib/security.js';
import { createService } from '../lib/service.js';

const sender = 'sender@example.test';
const replyTo = 'reply@example.test';
const schema = await readFile(new URL('../lib/schema.sql', import.meta.url), 'utf8');

async function fixture(t, count, { enqueueMailing, deliver = message => ({ accepted: message.envelope.to }) } = {}) {
  const config = readConfig({
    APP_ORIGIN: 'http://localhost:3000',
    ADMIN_PASSWORD: 'test-owner-password',
    APP_SECRET: 'local-test-only-background-mailing-secret',
    MAIL_SENDERS: JSON.stringify({ [sender]: 'test' }),
    MAIL_REPLY_FORWARDERS: JSON.stringify([replyTo])
  });
  const client = createClient({ url: 'file::memory:', concurrency: 1 });
  await client.execute('PRAGMA foreign_keys = ON');
  await client.executeMultiple(schema);
  const database = databaseQueries(client, { local: true });
  const transportFactory = () => ({ sendMail: deliver, close() {} });
  const service = createService(database, config, transportFactory);
  const queue = localMailingQueue(service.sendBatch);
  t.after(() => {
    queue.close();
    client.close();
  });
  const handler = createHandler({ database, config, transportFactory, service, enqueueMailing: enqueueMailing ?? queue.enqueue });
  let token;
  async function post(action, data, signal) {
    const headers = { Origin: config.origin, 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    return handler(new Request(`${config.origin}/api/mail?action=${action}`, {
      method: 'POST', headers, signal, body: JSON.stringify(data)
    }));
  }
  const login = await post('login', { password: config.password });
  assert.equal(login.status, 200);
  token = (await login.json()).token;
  const created = await post('save-list', {
    name: 'Updates', description: 'Test list', sender_email: sender, reply_to: replyTo
  });
  assert.equal(created.status, 200);
  const { id: list } = await created.json();
  await database.transaction(async db => {
    for (let index = 0; index < count; index++) {
      const email = randomUUID();
      await db.query('INSERT INTO emails (id, address) VALUES (?1, ?2)', [email, `member${index}@example.test`]);
      await db.query("INSERT INTO recipients (id, list_id, email_id, nonce, status) VALUES (?1, ?2, ?3, ?4, 'confirmed')",
        [randomUUID(), list, email, randomUUID()]);
    }
  });
  return { database, post, service, message: { id: randomUUID(), list_id: list, subject: 'Update', body: 'Hello.' } };
}

test('Send completes multiple batches after the initiating client disconnects', { timeout: 6000 }, async t => {
  const received = [];
  const { post, message, database } = await fixture(t, 31, {
    deliver(mail) {
      received.push(mail.envelope.to[0]);
      return { accepted: mail.envelope.to };
    }
  });
  const controller = new AbortController();
  const response = await post('create-mailing', message, controller.signal);
  assert.equal(response.status, 202);
  assert.equal(received.length, 0);
  controller.abort();

  for (;;) {
    const { rows: [job] } = await database.query('SELECT id FROM mailing_jobs WHERE mailing_id = ?1', [message.id]);
    if (!job) break;
    await delay(10, undefined, { signal: t.signal });
  }
  assert.equal(received.length, 31);
  assert.equal(new Set(received).size, 31);
  const { rows } = await database.query('SELECT status FROM deliveries WHERE mailing_id = ?1', [message.id]);
  assert.equal(rows.length, 31);
  assert.ok(rows.every(row => row.status === 'accepted'));
});

test('Retrying publication and redelivering a queue job do not duplicate messages', async t => {
  const jobs = [];
  const received = [];
  const { post, message, service } = await fixture(t, 16, {
    enqueueMailing(job) {
      jobs.push(job);
      if (jobs.length === 1) throw new Error('Queue unavailable');
    },
    deliver(mail) {
      received.push(mail.envelope.to[0]);
      return { accepted: mail.envelope.to };
    }
  });
  assert.equal((await post('create-mailing', message)).status, 503);
  assert.equal((await post('create-mailing', message)).status, 202);
  assert.deepEqual(jobs[0], jobs[1]);
  assert.equal(nextBatchDelay(await service.sendBatch(jobs[0])), 1);
  assert.equal(received.length, 15);
  assert.equal(nextBatchDelay(await service.sendBatch(jobs[1])), undefined);
  assert.equal(nextBatchDelay(await service.sendBatch(jobs[1])), undefined);
  assert.equal(received.length, 16);
  assert.equal(new Set(received).size, 16);
});

test('A quota pause retains waiting deliveries for the background worker', async t => {
  let job;
  const { post, message, database, service } = await fixture(t, 1, { enqueueMailing: queued => { job = queued; } });
  await database.query('UPDATE senders SET paused_until = unixepoch() + 3600 WHERE email = ?1', [sender]);
  assert.equal((await post('create-mailing', message)).status, 202);
  const first = await service.sendBatch(job);
  assert.equal(first.remaining, 1);
  assert.equal(nextBatchDelay(first), 3600);
  await database.query('UPDATE senders SET paused_until = NULL WHERE email = ?1', [sender]);
  assert.equal(nextBatchDelay(await service.sendBatch(job)), undefined);
  const { rows: [delivery] } = await database.query('SELECT status FROM deliveries WHERE mailing_id = ?1', [message.id]);
  assert.equal(delivery.status, 'accepted');
});

test('An old job cannot send deliveries from a restored backup', async t => {
  const jobs = [];
  const { post, message, database, service } = await fixture(t, 1, { enqueueMailing: job => jobs.push(job) });
  assert.equal((await post('create-mailing', message)).status, 202);
  const backup = await new Response(exportBackup(database)).json();
  await purgeDatabase(database);
  await restoreBackup(database, backup);

  assert.equal(nextBatchDelay(await service.sendBatch(jobs[0])), undefined);
  const { rows: [waiting] } = await database.query('SELECT status FROM deliveries WHERE mailing_id = ?1', [message.id]);
  assert.equal(waiting.status, 'pending');
  assert.equal((await post('resume-mailing', { id: message.id })).status, 202);
  assert.notEqual(jobs[1].jobId, jobs[0].jobId);
  await service.sendBatch(jobs[1]);
  const { rows: [sent] } = await database.query('SELECT status FROM deliveries WHERE mailing_id = ?1', [message.id]);
  assert.equal(sent.status, 'accepted');
});
