import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createClient } from '@libsql/client';
import { exportBackup, purgeDatabase, restoreBackup } from '../lib/backup.js';
import { databaseQueries } from '../lib/db.js';
import { createHandler } from '../lib/handler.js';
import { deliverQueuedBatch, localMailingQueue, mailingDelayNotice, mailingRetryDelay, mailingTopic, nextBatchDelay, runMailingAttempt } from '../lib/mailing-queue.js';
import { adminSessionToken, readConfig } from '../lib/security.js';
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
  const queue = localMailingQueue(service.sendBatch, service.noteQueueFailure);
  t.after(() => {
    queue.close();
    client.close();
  });
  const handler = createHandler({ database, config, transportFactory, service, enqueueMailing: enqueueMailing ?? queue.enqueue });
  let token;
  async function post(action, data, signal, bearer = token) {
    const headers = { Origin: config.origin, 'Content-Type': 'application/json' };
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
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
  return { config, database, post, service, message: { id: randomUUID(), list_id: list, subject: 'Update', body: 'Hello.' } };
}

async function elapseRetry(database, id) {
  await database.query('UPDATE mailing_job_initiators SET retry_at = unixepoch() - 1 WHERE mailing_id = ?1', [id]);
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
  assert.equal(nextBatchDelay(first), mailingRetryDelay);
  assert.equal(first.notice, mailingDelayNotice + ' The mailbox has reached its sending limit.');
  await database.query('UPDATE senders SET paused_until = NULL WHERE email = ?1', [sender]);
  assert.ok(nextBatchDelay(await service.sendBatch(job)) >= mailingRetryDelay - 1);
  await elapseRetry(database, message.id);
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

test('SMTP connection setup failures defer, but unknown outcomes pause the rest of the mailing', async t => {
  const jobs = [];
  let attempts = 0;
  const { post, message, database, service } = await fixture(t, 3, {
    enqueueMailing: job => jobs.push(job),
    deliver(mail) {
      attempts++;
      if (attempts === 1) throw Object.assign(new Error('Connection timed out'), { code: 'ETIMEDOUT', timeoutType: 'CONNECT_TIMEOUT' });
      if (attempts === 2) throw Object.assign(new Error('Connection ended'), { code: 'ETIMEDOUT', timeoutType: 'SOCKET_TIMEOUT', command: 'CONN' });
      return { accepted: mail.envelope.to };
    }
  });
  assert.equal((await post('create-mailing', message)).status, 202);
  const first = await service.sendBatch(jobs[0]);
  assert.equal(first.remaining, 3);
  assert.equal(nextBatchDelay(first), mailingRetryDelay);
  await elapseRetry(database, message.id);
  const uncertain = await service.sendBatch(jobs[0]);
  assert.equal(uncertain.remaining, 2);
  assert.equal(nextBatchDelay(uncertain), undefined);
  assert.equal(nextBatchDelay(await service.sendBatch(jobs[0])), undefined);
  assert.equal(attempts, 2);
  assert.equal((await post('resume-mailing', { id: message.id })).status, 202);
  await service.sendBatch(jobs[1]);
  const { rows } = await database.query('SELECT status FROM deliveries WHERE mailing_id = ?1 ORDER BY status', [message.id]);
  assert.deepEqual(rows.map(row => row.status), ['accepted', 'accepted', 'unknown']);
});

test('An abandoned in-flight delivery pauses the remaining deliveries', async t => {
  let job;
  const { post, message, database, service } = await fixture(t, 2, {
    enqueueMailing: value => { job = value; },
    deliver: () => assert.fail('An uncertain mailing must pause')
  });
  assert.equal((await post('create-mailing', message)).status, 202);
  await database.query("UPDATE deliveries SET status = 'sending' WHERE id = (SELECT min(id) FROM deliveries WHERE mailing_id = ?1)", [message.id]);
  const result = await service.sendBatch(job);
  assert.match(result.notice, /delivery outcome is unknown/);
  assert.equal(result.remaining, 1);
  assert.equal(nextBatchDelay(result), undefined);
});

test('Revoking the initiating co-admin stops later recipients and a current manager can resume', async t => {
  const jobs = [];
  const received = [];
  const { config, post, message, database, service } = await fixture(t, 2, {
    enqueueMailing: job => jobs.push(job),
    async deliver(mail) {
      received.push(mail.envelope.to[0]);
      if (received.length === 1) assert.equal((await post('save-list-team', { id: message.list_id, coadmins: [] })).status, 200);
      return { accepted: mail.envelope.to };
    }
  });
  const account = { id: randomUUID(), session_version: randomUUID() };
  await database.query(`INSERT INTO admin_accounts (id, email, name, password_hash, session_version)
    VALUES (?1, 'coadmin@example.test', 'Co-admin', 'test', ?2)`, [account.id, account.session_version]);
  assert.equal((await post('save-list-team', { id: message.list_id, coadmins: [account.id] })).status, 200);
  assert.equal((await post('create-mailing', message, undefined, adminSessionToken(config, account))).status, 202);
  const stopped = await service.sendBatch(jobs[0]);
  assert.match(stopped.notice, /no longer manages/);
  assert.equal(stopped.remaining, 1);
  assert.equal(nextBatchDelay(stopped), undefined);
  assert.equal(received.length, 1);
  assert.equal((await post('resume-mailing', { id: message.id })).status, 202);
  await service.sendBatch(jobs[1]);
  assert.equal(new Set(received).size, 2);
});

test('A deferred batch publishes a new message with its own retention window', async () => {
  const job = { id: randomUUID(), jobId: randomUUID() };
  const publications = [];
  const publish = async (topic, payload, options) => publications.push({ topic, payload, options });
  const waitForQuota = async () => ({ retryAfterSeconds: mailingRetryDelay });
  await deliverQueuedBatch(job, 'first', waitForQuota, publish);
  await deliverQueuedBatch(job, 'first', waitForQuota, publish);
  await deliverQueuedBatch(job, 'second', waitForQuota, publish);
  assert.deepEqual(publications[0], publications[1]);
  assert.notEqual(publications[0].options.idempotencyKey, publications[2].options.idempotencyKey);
  assert.ok(publications.every(({ topic, options, payload }) =>
    topic === mailingTopic && options.delaySeconds === mailingRetryDelay && payload.jobId === job.jobId));
});

test('An SMTP deferral gets one automatic attempt after 60 minutes', async t => {
  let job;
  let attempts = 0;
  const { post, message, database, service } = await fixture(t, 2, {
    enqueueMailing: value => { job = value; },
    deliver() {
      attempts++;
      throw Object.assign(new Error('Temporarily deferred'), { responseCode: 451, command: 'RCPT TO' });
    }
  });
  assert.equal((await post('create-mailing', message)).status, 202);
  assert.equal(nextBatchDelay(await service.sendBatch(job)), 60 * 60);
  assert.ok(nextBatchDelay(await service.sendBatch(job)) >= 60 * 60 - 1);
  assert.equal(attempts, 1);
  await elapseRetry(database, message.id);
  const paused = await service.sendBatch(job);
  assert.match(paused.notice, /Automatic retry stopped/);
  assert.equal(nextBatchDelay(paused), undefined);
  assert.equal(paused.remaining, 2);
  assert.equal(nextBatchDelay(await service.sendBatch(job)), undefined);
  assert.equal(attempts, 2);
});

test('A recipient rejection removes only that delivery while a policy refusal pauses the mailing', async t => {
  let job;
  const attempted = [];
  const { post, message, database, service } = await fixture(t, 3, {
    enqueueMailing: value => { job = value; },
    deliver(mail) {
      attempted.push(mail.envelope.to[0]);
      const response = attempted.length === 1 ? '550 5.1.1 No such user' : '550 5.7.1 Delivery not authorized';
      throw Object.assign(new Error(response), { response, responseCode: 550, command: 'RCPT TO' });
    }
  });
  assert.equal((await post('create-mailing', message)).status, 202);
  const paused = await service.sendBatch(job);
  assert.match(paused.notice, /security or delivery policy/);
  assert.equal(nextBatchDelay(paused), undefined);
  assert.equal(nextBatchDelay(await service.sendBatch(job)), undefined);
  assert.deepEqual(attempted, ['member0@example.test', 'member1@example.test']);
  const { rows } = await database.query('SELECT status FROM deliveries WHERE mailing_id = ?1 ORDER BY id', [message.id]);
  assert.deepEqual(rows.map(row => row.status), ['failed', 'pending', 'pending']);
});

test('Activity reports a queue delay and shows when the automatic queue retry has stopped', async t => {
  let job;
  const { post, message, database, service } = await fixture(t, 1, { enqueueMailing: value => { job = value; } });
  assert.equal((await post('create-mailing', message)).status, 202);
  await service.noteQueueFailure(job, true);
  const { rows: [delayed] } = await database.query('SELECT notice FROM mailings WHERE id = ?1', [message.id]);
  assert.equal(delayed.notice, mailingDelayNotice);
  await database.query("UPDATE mailings SET lease_id = 'other-worker', lease_until = unixepoch() + 120 WHERE id = ?1", [message.id]);
  assert.equal(await service.noteQueueFailure(job, false), 'busy');
  const { rows: [active] } = await database.query('SELECT lease_id, notice FROM mailings WHERE id = ?1', [message.id]);
  assert.equal(active.lease_id, 'other-worker');
  assert.equal(active.notice, mailingDelayNotice);
  await database.query('UPDATE mailings SET lease_until = unixepoch() - 1 WHERE id = ?1', [message.id]);
  await service.noteQueueFailure(job, false);
  const { rows: [paused] } = await database.query('SELECT notice FROM mailings WHERE id = ?1', [message.id]);
  assert.match(paused.notice, /Background sending paused/);
});

test('A different manager starts a fresh retry window while the same manager keeps the existing cooldown', async t => {
  const jobs = [];
  let attempts = 0;
  const { config, post, message, database, service } = await fixture(t, 1, {
    enqueueMailing: job => jobs.push(job),
    deliver() {
      attempts++;
      throw Object.assign(new Error('Temporarily deferred'), { responseCode: 451, command: 'RCPT TO' });
    }
  });
  const account = { id: randomUUID(), session_version: randomUUID() };
  await database.query(`INSERT INTO admin_accounts (id, email, name, password_hash, session_version)
    VALUES (?1, 'new-manager@example.test', 'New manager', 'test', ?2)`, [account.id, account.session_version]);
  assert.equal((await post('save-list-team', { id: message.list_id, coadmins: [account.id] })).status, 200);
  assert.equal((await post('create-mailing', message)).status, 202);
  assert.equal(nextBatchDelay(await service.sendBatch(jobs[0])), mailingRetryDelay);
  const retryState = async () => (await database.query(
    'SELECT retry_at, retried FROM mailing_job_initiators WHERE mailing_id = ?1', [message.id])).rows[0];
  const previous = await retryState();
  assert.equal((await post('resume-mailing', { id: message.id })).status, 202);
  assert.deepEqual(jobs[1], jobs[0]);
  assert.deepEqual(await retryState(), previous);
  assert.ok(nextBatchDelay(await service.sendBatch(jobs[1])) > 0);
  assert.equal(attempts, 1);

  assert.equal((await post('resume-mailing', { id: message.id }, undefined, adminSessionToken(config, account))).status, 202);
  assert.notEqual(jobs[2].jobId, jobs[0].jobId);
  assert.deepEqual({ ...await retryState() }, { retry_at: null, retried: 0 });
  assert.equal(nextBatchDelay(await service.sendBatch(jobs[0])), undefined);
  assert.equal(nextBatchDelay(await service.sendBatch(jobs[2])), mailingRetryDelay);
  assert.equal(attempts, 2);
});

test('A finalization rollback releases its lease and the queue waits for a persisted pause before stopping', async t => {
  let job;
  const received = [];
  const { post, message, database, service } = await fixture(t, 32, {
    enqueueMailing: value => { job = value; },
    deliver(mail) {
      received.push(mail.envelope.to[0]);
      return { accepted: mail.envelope.to };
    }
  });
  assert.equal((await post('create-mailing', message)).status, 202);
  await database.query(`CREATE TRIGGER fail_finalization BEFORE UPDATE OF notice ON mailings
    WHEN NEW.lease_id IS NULL AND NEW.notice IS NULL
    BEGIN SELECT RAISE(ABORT, 'finalization failed'); END`);
  const run = count => runMailingAttempt(job, count, () => service.sendBatch(job), service.noteQueueFailure);
  await assert.rejects(run(1), /finalization failed/);
  const { rows: [delayed] } = await database.query('SELECT notice, lease_id FROM mailings WHERE id = ?1', [message.id]);
  assert.equal(delayed.lease_id, null);
  assert.equal(delayed.notice, mailingDelayNotice);
  assert.equal(received.length, 15);

  await database.query(`CREATE TRIGGER fail_pause BEFORE UPDATE OF notice ON mailings
    WHEN NEW.notice LIKE 'Background sending paused.%'
    BEGIN SELECT RAISE(ABORT, 'pause write failed'); END`);
  await assert.rejects(run(2), /pause write failed/);
  await assert.rejects(run(3), /pause write failed/);
  assert.equal(received.length, 30);
  assert.equal(new Set(received).size, 30);
  await database.query('DROP TRIGGER fail_pause');
  assert.equal(await run(4), undefined);
  assert.equal(received.length, 30);
  const { rows: [paused] } = await database.query('SELECT notice, lease_id FROM mailings WHERE id = ?1', [message.id]);
  assert.equal(paused.lease_id, null);
  assert.match(paused.notice, /Background sending paused/);
  assert.equal((await database.query('SELECT id FROM mailing_jobs WHERE mailing_id = ?1', [message.id])).rows.length, 0);
  const { rows: [waiting] } = await database.query("SELECT count(*) AS total FROM deliveries WHERE mailing_id = ?1 AND status = 'pending'", [message.id]);
  assert.equal(waiting.total, 2);
});

test('A finalization rollback with all deliveries accepted clears the job without a retry notice', async t => {
  let job;
  const { post, message, database, service } = await fixture(t, 1, { enqueueMailing: value => { job = value; } });
  assert.equal((await post('create-mailing', message)).status, 202);
  await database.query(`CREATE TRIGGER fail_finalization BEFORE UPDATE OF notice ON mailings
    WHEN NEW.lease_id IS NULL AND NEW.notice IS NULL AND OLD.notice IS NULL
    BEGIN SELECT RAISE(ABORT, 'finalization failed'); END`);
  assert.equal(await runMailingAttempt(job, 1, () => service.sendBatch(job), service.noteQueueFailure), undefined);
  const { rows: [mailing] } = await database.query('SELECT notice, lease_id FROM mailings WHERE id = ?1', [message.id]);
  assert.equal(mailing.lease_id, null);
  assert.equal(mailing.notice, null);
  assert.equal((await database.query('SELECT id FROM mailing_jobs WHERE mailing_id = ?1', [message.id])).rows.length, 0);
  const { rows: [delivery] } = await database.query('SELECT status FROM deliveries WHERE mailing_id = ?1', [message.id]);
  assert.equal(delivery.status, 'accepted');
});
