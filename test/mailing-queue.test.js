import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createClient } from '@libsql/client';
import sharp from 'sharp';

import { exportBackup, purgeDatabase, restoreBackup } from '../lib/backup.js';
import { databaseQueries } from '../lib/db.js';
import { createHandler } from '../lib/handler.js';
import { deliverQueuedBatch, localMailingQueue, mailingDelayNotice, mailingRetryDelay, mailingTopic, nextBatchDelay, noBatchDelay, runMailingAttempt } from '../lib/mailing-queue.js';
import { adminSessionToken, readConfig } from '../lib/security.js';
import { createService } from '../lib/service.js';

const sender = 'sender@example.test';
const replyTo = 'reply@example.test';
const schema = await readFile(new URL('../lib/schema.sql', import.meta.url), 'utf8');

const assertStatus = ({ status = 0 } = {}, expected) => assert.equal(status, expected);
const distinctCount = (values) => {
    const { size = 0 } = new Set(values);

    return size;
};

const smtpError = (message, details) => {
    // eslint-disable-next-line resilient/prefer-safe-transformations -- Match Nodemailer's Error instance and SMTP fields.
    return Object.assign(new Error(message), details);
};

const deliveryStatus = ({ status = '' } = {}) => status;

const localQueuePublisher = () => {};
const smtpRecipients = ({ envelope: { to = [] } = {} } = {}) => to;
const acceptMail = message => ({ accepted: smtpRecipients(message) });
const firstRecipient = (message) => {
    const [address = ''] = smtpRecipients(message);

    return address;
};

const fixture = async (t, count = 0, { enqueueMailing = localQueuePublisher, deliver = acceptMail } = {}) => {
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
    const { sendBatch, noteQueueFailure } = service;
    const queue = localMailingQueue(sendBatch, noteQueueFailure);
    t.after(() => {
        queue.close();
        client.close();
    });
    const { enqueue: publish } = queue;
    const enqueue = enqueueMailing === localQueuePublisher ? publish : enqueueMailing;
    const handler = createHandler({ database, config, transportFactory, service, enqueueMailing: enqueue });
    const { origin = '', password = '' } = config;
    let token = '';
    const post = (action = '', data = {}, { signal = false, bearer = token } = {}) => {
        const multipart = data instanceof FormData;
        const headers = { Origin: origin, ...(multipart ? {} : { 'Content-Type': 'application/json' }),
            ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) };
        const init = { method: 'POST', headers, ...(signal ? { signal } : {}), body: multipart ? data : JSON.stringify(data) };

        return handler(new Request(`${origin}/api/mail?action=${action}`, init));
    };
    const login = await post('login', { password });
    const { status: signedIn = 0 } = login;

    assert.equal(signedIn, 200);

    const { token: session = '' } = await login.json();

    token = session;
    const created = await post('save-list', {
        name: 'Updates', description: 'Test list', sender_email: sender, reply_to: replyTo
    });
    assertStatus(created, 200);
    const { id: list = '' } = await created.json();
    await database.transaction(async (db) => {
        const addresses = Array.from({ length: count }, (_, index) => `member${index}@example.test`);

        await addresses.reduce(async (previous, address) => {
            await previous;
            const email = randomUUID();

            await db.query('INSERT INTO emails (id, address) VALUES (?1, ?2)', [email, address]);
            await db.query("INSERT INTO recipients (id, list_id, email_id, nonce, status) VALUES (?1, ?2, ?3, ?4, 'confirmed')",
                [randomUUID(), list, email, randomUUID()]);
        }, Promise.resolve());
    });

    const get = (action, params = {}, bearer = token) => {
        const query = new URLSearchParams({ action, ...params });
        const { origin = '' } = config;

        return handler(new Request(`${origin}/api/mail?${query}`, { headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} }));
    };

    return { config, database, get, post, service, message: { id: randomUUID(), list_id: list, subject: 'Update', body: 'Hello.' } };
};

const elapseRetry = async (database, id) => {
    await database.query('UPDATE mailing_job_initiators SET retry_at = unixepoch() - 1 WHERE mailing_id = ?1', [id]);
};

test('Send completes multiple batches after the initiating client disconnects', { timeout: 6000 }, async (t) => {
    let received = [];
    const { post = false, message = {}, database = {} } = await fixture(t, 31, {
        deliver(mail) {
            received = [...received, firstRecipient(mail)];

            return acceptMail(mail);
        }
    });
    const { id: mailingId = '' } = message;
    const controller = new AbortController();
    const { signal = false } = controller;
    const response = await post('create-mailing', message, { signal });
    assertStatus(response, 202);
    assert.equal(received.length, 0);
    controller.abort();

    const { signal: testSignal = false } = t;
    const waitForMailing = async () => {
        const { rows = [] } = await database.query('SELECT id FROM mailing_jobs WHERE mailing_id = ?1', [mailingId]);

        if (!rows.length) return;

        await delay(10, false, { signal: testSignal });
        await waitForMailing();
    };

    await waitForMailing();
    assert.equal(received.length, 31);
    assert.equal(distinctCount(received), 31);
    const { rows = [] } = await database.query('SELECT status FROM deliveries WHERE mailing_id = ?1', [mailingId]);
    assert.equal(rows.length, 31);
    assert.ok(rows.every(row => deliveryStatus(row) === 'accepted'));
});

test('Retrying publication and redelivering a queue job do not duplicate messages', async (t) => {
    let jobs = [];
    let received = [];
    const { post = false, message = {}, service: { sendBatch = false } = {} } = await fixture(t, 16, {
        enqueueMailing(job) {
            jobs = [...jobs, job];

            if (jobs.length === 1) throw new Error('Queue unavailable');
        },
        deliver(mail) {
            received = [...received, firstRecipient(mail)];

            return acceptMail(mail);
        }
    });
    assertStatus(await post('create-mailing', message), 503);
    assertStatus(await post('create-mailing', message), 202);
    const [original = {}, replay = {}] = jobs;
    assert.deepEqual(original, replay);
    assert.equal(nextBatchDelay(await sendBatch(original)), 1);
    assert.equal(received.length, 15);
    assert.equal(nextBatchDelay(await sendBatch(replay)), noBatchDelay);
    assert.equal(nextBatchDelay(await sendBatch(replay)), noBatchDelay);
    assert.equal(received.length, 16);
    assert.equal(distinctCount(received), 16);
});

test('A quota pause retains waiting deliveries for the background worker', async (t) => {
    let job;
    const { post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 1, { enqueueMailing: (queued) => { job = queued; } });
    const { id: mailingId = '' } = message;
    await database.query('UPDATE senders SET paused_until = unixepoch() + 3600 WHERE email = ?1', [sender]);
    assertStatus(await post('create-mailing', message), 202);
    const first = await sendBatch(job);
    const { remaining: firstRemaining = 0, notice: firstNotice = '' } = first ?? {};
    assert.equal(firstRemaining, 1);
    assert.equal(nextBatchDelay(first), mailingRetryDelay);
    assert.equal(firstNotice, mailingDelayNotice + ' The mailbox has reached its sending limit.');
    await database.query('UPDATE senders SET paused_until = NULL WHERE email = ?1', [sender]);
    assert.ok(nextBatchDelay(await sendBatch(job)) >= mailingRetryDelay - 1);
    await elapseRetry(database, mailingId);
    assert.equal(nextBatchDelay(await sendBatch(job)), noBatchDelay);
    const { rows: [delivery = {}] = [] } = await database.query('SELECT status FROM deliveries WHERE mailing_id = ?1', [mailingId]);
    const { status: deliveryStatus = '' } = delivery ?? {};
    assert.equal(deliveryStatus, 'accepted');
});

test('An old job cannot send deliveries from a restored backup', async (t) => {
    let jobs = [];
    const { post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 1, { enqueueMailing: (job) => { jobs = [...jobs, job]; } });
    const { id: mailingId = '' } = message;
    assertStatus(await post('create-mailing', message), 202);
    const [original = {}] = jobs;
    const backup = await new Response(exportBackup(database)).json();
    await purgeDatabase(database);
    await restoreBackup(database, backup);

    assert.equal(nextBatchDelay(await sendBatch(original)), noBatchDelay);
    const { rows: [waiting = {}] = [] } = await database.query('SELECT status FROM deliveries WHERE mailing_id = ?1', [mailingId]);
    const { status: waitingStatus = '' } = waiting ?? {};
    assert.equal(waitingStatus, 'pending');
    assertStatus(await post('resume-mailing', { id: mailingId }), 202);
    const [, restored = {}] = jobs;
    const { jobId: restoredId = '' } = restored;
    const { jobId: originalId = '' } = original;

    assert.notEqual(restoredId, originalId);
    await sendBatch(restored);
    const { rows: [sent = {}] = [] } = await database.query('SELECT status FROM deliveries WHERE mailing_id = ?1', [mailingId]);
    const { status: sentStatus = '' } = sent ?? {};
    assert.equal(sentStatus, 'accepted');
});

test('SMTP connection setup failures defer, but unknown outcomes pause the rest of the mailing', async (t) => {
    let jobs = [];
    let attempts = 0;
    const { post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 3, {
        enqueueMailing: (job) => { jobs = [...jobs, job]; },
        deliver(mail) {
            attempts += 1;

            if (attempts === 1) throw smtpError('Connection timed out', { code: 'ETIMEDOUT', timeoutType: 'CONNECT_TIMEOUT' });

            if (attempts === 2) throw smtpError('Connection ended', { code: 'ETIMEDOUT', timeoutType: 'SOCKET_TIMEOUT', command: 'CONN' });

            return acceptMail(mail);
        }
    });
    const { id: mailingId = '' } = message;
    assertStatus(await post('create-mailing', message), 202);
    const [original = {}] = jobs;
    const first = await sendBatch(original);
    const { remaining: firstRemaining = 0 } = first ?? {};
    assert.equal(firstRemaining, 3);
    assert.equal(nextBatchDelay(first), mailingRetryDelay);
    await elapseRetry(database, mailingId);
    const uncertain = await sendBatch(original);
    const { remaining: uncertainRemaining = 0 } = uncertain ?? {};
    assert.equal(uncertainRemaining, 2);
    assert.equal(nextBatchDelay(uncertain), noBatchDelay);
    assert.equal(nextBatchDelay(await sendBatch(original)), noBatchDelay);
    assert.equal(attempts, 2);
    assertStatus(await post('resume-mailing', { id: mailingId }), 202);
    const [, resumed = {}] = jobs;
    await sendBatch(resumed);
    const { rows = [] } = await database.query('SELECT status FROM deliveries WHERE mailing_id = ?1 ORDER BY status', [mailingId]);
    assert.deepEqual(rows.map(deliveryStatus), ['accepted', 'accepted', 'unknown']);
});

test('An abandoned in-flight delivery pauses the remaining deliveries', async (t) => {
    let job;
    const { post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 2, {
        enqueueMailing: (value) => { job = value; },
        deliver: () => assert.fail('An uncertain mailing must pause')
    });
    const { id: mailingId = '' } = message;
    assertStatus(await post('create-mailing', message), 202);
    await database.query("UPDATE deliveries SET status = 'sending' WHERE id = (SELECT min(id) FROM deliveries WHERE mailing_id = ?1)", [mailingId]);
    const result = await sendBatch(job);
    const { notice: resultNotice = '', remaining: resultRemaining = 0 } = result ?? {};
    assert.match(resultNotice, /delivery outcome is unknown/);
    assert.equal(resultRemaining, 1);
    assert.equal(nextBatchDelay(result), noBatchDelay);
});

test('Revoking the initiating co-admin stops later recipients and a current manager can resume', async (t) => {
    let jobs = [];
    let received = [];
    let revoke = () => {};
    const { config = {}, post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 2, {
        enqueueMailing: (job) => { jobs = [...jobs, job]; },
        async deliver(mail) {
            received = [...received, firstRecipient(mail)];

            if (received.length === 1) await revoke();

            return acceptMail(mail);
        }
    });
    const { id: mailingId = '', list_id: listId = '' } = message;

    revoke = async () => assertStatus(await post('save-list-team', { id: listId, coadmins: [] }), 200);

    const adminId = randomUUID();
    const version = randomUUID();
    const account = { id: adminId, session_version: version };
    await database.query(`INSERT INTO admin_accounts (id, email, name, password_hash, session_version)
    VALUES (?1, 'coadmin@example.test', 'Co-admin', 'test', ?2)`, [adminId, version]);
    assertStatus(await post('save-list-team', { id: listId, coadmins: [adminId] }), 200);
    assertStatus(await post('create-mailing', message, { bearer: adminSessionToken(config, account) }), 202);
    const [original = {}] = jobs;
    const stopped = await sendBatch(original);
    const { notice: stoppedNotice = '', remaining: stoppedRemaining = 0 } = stopped ?? {};
    assert.match(stoppedNotice, /no longer manages/);
    assert.equal(stoppedRemaining, 1);
    assert.equal(nextBatchDelay(stopped), noBatchDelay);
    assert.equal(received.length, 1);
    assertStatus(await post('resume-mailing', { id: mailingId }), 202);
    const [, resumed = {}] = jobs;
    await sendBatch(resumed);
    assert.equal(distinctCount(received), 2);
});

test('A deferred batch publishes a new message with its own retention window', async () => {
    const job = { id: randomUUID(), jobId: randomUUID() };
    let publications = [];
    const publish = async (topic, payload, options) => {
        publications = [...publications, { topic, payload, options }];
    };
    const waitForQuota = async (payload) => {
        assert.deepEqual(payload, job);

        return { retryAfterSeconds: mailingRetryDelay };
    };
    await deliverQueuedBatch(job, 'first', waitForQuota, publish);
    await deliverQueuedBatch(job, 'first', waitForQuota, publish);
    await deliverQueuedBatch(job, 'second', waitForQuota, publish);
    const [first = {}, replay = {}, second = {}] = publications;
    const { options: { idempotencyKey: firstKey = '' } = {} } = first;
    const { options: { idempotencyKey: secondKey = '' } = {} } = second;
    const { jobId = '' } = job;

    assert.deepEqual(first, replay);
    assert.notEqual(firstKey, secondKey);
    assert.ok(publications.every(({
        topic = '', options: { delaySeconds = 0 } = {}, payload: { jobId: publishedJobId = '' } = {}
    } = {}) => topic === mailingTopic && delaySeconds === mailingRetryDelay && publishedJobId === jobId));
});

test('An SMTP deferral gets one automatic attempt after 60 minutes', async (t) => {
    let job;
    let attempts = 0;
    const { post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 2, {
        enqueueMailing: (value) => { job = value; },
        deliver() {
            attempts += 1;
            throw smtpError('Temporarily deferred', { responseCode: 451, command: 'RCPT TO' });
        }
    });
    const { id: mailingId = '' } = message;
    assertStatus(await post('create-mailing', message), 202);
    assert.equal(nextBatchDelay(await sendBatch(job)), 60 * 60);
    assert.ok(nextBatchDelay(await sendBatch(job)) >= 60 * 60 - 1);
    assert.equal(attempts, 1);
    await elapseRetry(database, mailingId);
    const paused = await sendBatch(job);
    const { notice: pausedNotice = '', remaining: pausedRemaining = 0 } = paused ?? {};
    assert.match(pausedNotice, /Automatic retry stopped/);
    assert.equal(nextBatchDelay(paused), noBatchDelay);
    assert.equal(pausedRemaining, 2);
    assert.equal(nextBatchDelay(await sendBatch(job)), noBatchDelay);
    assert.equal(attempts, 2);
});

test('A recipient rejection removes only that delivery while a policy refusal pauses the mailing', async (t) => {
    let job;
    let attempted = [];
    const { post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 3, {
        enqueueMailing: (value) => { job = value; },
        deliver(mail) {
            attempted = [...attempted, firstRecipient(mail)];
            const response = attempted.length === 1 ? '550 5.1.1 No such user' : '550 5.7.1 Delivery not authorized';
            throw smtpError(response, { response, responseCode: 550, command: 'RCPT TO' });
        }
    });
    const { id: mailingId = '' } = message;
    assertStatus(await post('create-mailing', message), 202);
    const paused = await sendBatch(job);
    const { notice: pausedNotice = '' } = paused ?? {};
    assert.match(pausedNotice, /security or delivery policy/);
    assert.equal(nextBatchDelay(paused), noBatchDelay);
    assert.equal(nextBatchDelay(await sendBatch(job)), noBatchDelay);
    assert.deepEqual(attempted, ['member0@example.test', 'member1@example.test']);
    const { rows = [] } = await database.query('SELECT status FROM deliveries WHERE mailing_id = ?1 ORDER BY id', [mailingId]);
    assert.deepEqual(rows.map(deliveryStatus), ['failed', 'pending', 'pending']);
});

test('Activity reports a queue delay and shows when the automatic queue retry has stopped', async (t) => {
    let job;
    const { post = false, message = {}, database = {}, service: { noteQueueFailure = false } = {} } = await fixture(t, 1, { enqueueMailing: (value) => { job = value; } });
    const { id: mailingId = '' } = message;
    assertStatus(await post('create-mailing', message), 202);
    await noteQueueFailure(job, true);
    const { rows: [delayed = {}] = [] } = await database.query('SELECT notice FROM mailings WHERE id = ?1', [mailingId]);
    const { notice: delayedNotice = '' } = delayed ?? {};
    assert.equal(delayedNotice, mailingDelayNotice);
    await database.query("UPDATE mailings SET lease_id = 'other-worker', lease_until = unixepoch() + 120 WHERE id = ?1", [mailingId]);
    assert.equal(await noteQueueFailure(job, false), 'busy');
    const { rows: [active = {}] = [] } = await database.query('SELECT lease_id, notice FROM mailings WHERE id = ?1', [mailingId]);
    const { notice: activeNotice = '', lease_id: activeLeaseId = '' } = active ?? {};
    assert.equal(activeLeaseId, 'other-worker');
    assert.equal(activeNotice, mailingDelayNotice);
    await database.query('UPDATE mailings SET lease_until = unixepoch() - 1 WHERE id = ?1', [mailingId]);
    await noteQueueFailure(job, false);
    const { rows: [paused = {}] = [] } = await database.query('SELECT notice FROM mailings WHERE id = ?1', [mailingId]);
    const { notice: pausedNotice = '' } = paused ?? {};
    assert.match(pausedNotice, /Background sending paused/);
});

test('A different manager starts a fresh retry window while the same manager keeps the existing cooldown', async (t) => {
    let jobs = [];
    let attempts = 0;
    const { config = {}, post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 1, {
        enqueueMailing: (job) => { jobs = [...jobs, job]; },
        deliver() {
            attempts += 1;
            throw smtpError('Temporarily deferred', { responseCode: 451, command: 'RCPT TO' });
        }
    });
    const { id: mailingId = '', list_id: listId = '' } = message;
    const adminId = randomUUID();
    const version = randomUUID();
    const account = { id: adminId, session_version: version };
    await database.query(`INSERT INTO admin_accounts (id, email, name, password_hash, session_version)
    VALUES (?1, 'new-manager@example.test', 'New manager', 'test', ?2)`, [adminId, version]);
    assertStatus(await post('save-list-team', { id: listId, coadmins: [adminId] }), 200);
    assertStatus(await post('create-mailing', message), 202);
    const [original = {}] = jobs;
    assert.equal(nextBatchDelay(await sendBatch(original)), mailingRetryDelay);
    const retryState = async () => {
        const { rows: [result = {}] = [] } = await database.query(
            'SELECT retry_at, retried FROM mailing_job_initiators WHERE mailing_id = ?1', [mailingId]);

        return result;
    };
    const previous = await retryState();
    assertStatus(await post('resume-mailing', { id: mailingId }), 202);
    const [, repeated = {}] = jobs;
    assert.deepEqual(repeated, original);
    assert.deepEqual(await retryState(), previous);
    assert.ok(nextBatchDelay(await sendBatch(repeated)) > 0);
    assert.equal(attempts, 1);

    assertStatus(await post('resume-mailing', { id: mailingId }, { bearer: adminSessionToken(config, account) }), 202);
    const [, , resumed = {}] = jobs;
    const { jobId: resumedId = '' } = resumed;
    const { jobId: originalId = '' } = original;
    const { retry_at: retryAt = false, retried = -1 } = await retryState();

    assert.notEqual(resumedId, originalId);
    assert.equal(retryAt, null);
    assert.equal(retried, 0);
    assert.equal(nextBatchDelay(await sendBatch(original)), noBatchDelay);
    assert.equal(nextBatchDelay(await sendBatch(resumed)), mailingRetryDelay);
    assert.equal(attempts, 2);
});

test('A finalization rollback releases its lease and the queue waits for a persisted pause before stopping', async (t) => {
    let job;
    let received = [];
    const { post = false, message = {}, database = {}, service: { sendBatch = false, noteQueueFailure = false } = {} } = await fixture(t, 32, {
        enqueueMailing: (value) => { job = value; },
        deliver(mail) {
            received = [...received, firstRecipient(mail)];

            return acceptMail(mail);
        }
    });
    const { id: mailingId = '' } = message;
    assertStatus(await post('create-mailing', message), 202);
    await database.query(`CREATE TRIGGER fail_finalization BEFORE UPDATE OF notice ON mailings
    WHEN NEW.lease_id IS NULL AND NEW.notice IS NULL
    BEGIN SELECT RAISE(ABORT, 'finalization failed'); END`);
    const run = count => runMailingAttempt(job, count, () => sendBatch(job), noteQueueFailure);
    await assert.rejects(run(1), /finalization failed/);
    const { rows: [delayed = {}] = [] } = await database.query('SELECT notice, lease_id FROM mailings WHERE id = ?1', [mailingId]);
    const { notice: delayedNotice = '', lease_id: delayedLeaseId = '' } = delayed ?? {};
    assert.equal(delayedLeaseId, null);
    assert.equal(delayedNotice, mailingDelayNotice);
    assert.equal(received.length, 15);

    await database.query(`CREATE TRIGGER fail_pause BEFORE UPDATE OF notice ON mailings
    WHEN NEW.notice LIKE 'Background sending paused.%'
    BEGIN SELECT RAISE(ABORT, 'pause write failed'); END`);
    await assert.rejects(run(2), /pause write failed/);
    await assert.rejects(run(3), /pause write failed/);
    assert.equal(received.length, 30);
    assert.equal(distinctCount(received), 30);
    await database.query('DROP TRIGGER fail_pause');
    assert.deepEqual(await run(4), {});
    assert.equal(received.length, 30);
    const { rows: [paused = {}] = [] } = await database.query('SELECT notice, lease_id FROM mailings WHERE id = ?1', [mailingId]);
    const { notice: pausedNotice = '', lease_id: pausedLeaseId = '' } = paused ?? {};
    assert.equal(pausedLeaseId, null);
    assert.match(pausedNotice, /Background sending paused/);
    assert.equal((await database.query('SELECT id FROM mailing_jobs WHERE mailing_id = ?1', [mailingId])).rows.length, 0);
    const { rows: [waiting = {}] = [] } = await database.query("SELECT count(*) AS total FROM deliveries WHERE mailing_id = ?1 AND status = 'pending'", [mailingId]);
    const { total: waitingTotal = 0 } = waiting ?? {};
    assert.equal(waitingTotal, 2);
});

test('A finalization rollback with all deliveries accepted clears the job without a retry notice', async (t) => {
    let job;
    const { post = false, message = {}, database = {}, service: { sendBatch = false, noteQueueFailure = false } = {} } = await fixture(t, 1, { enqueueMailing: (value) => { job = value; } });
    const { id: mailingId = '' } = message;
    assertStatus(await post('create-mailing', message), 202);
    await database.query(`CREATE TRIGGER fail_finalization BEFORE UPDATE OF notice ON mailings
    WHEN NEW.lease_id IS NULL AND NEW.notice IS NULL AND OLD.notice IS NULL
    BEGIN SELECT RAISE(ABORT, 'finalization failed'); END`);
    assert.deepEqual(await runMailingAttempt(job, 1, () => sendBatch(job), noteQueueFailure), {});
    const { rows: [mailing = {}] = [] } = await database.query('SELECT notice, lease_id FROM mailings WHERE id = ?1', [mailingId]);
    const { notice: mailingNotice = '', lease_id: mailingLeaseId = '' } = mailing ?? {};
    assert.equal(mailingLeaseId, null);
    assert.equal(mailingNotice, null);
    assert.equal((await database.query('SELECT id FROM mailing_jobs WHERE mailing_id = ?1', [mailingId])).rows.length, 0);
    const { rows: [delivery = {}] = [] } = await database.query('SELECT status FROM deliveries WHERE mailing_id = ?1', [mailingId]);
    const { status: deliveryStatus = '' } = delivery ?? {};
    assert.equal(deliveryStatus, 'accepted');
});

test('Plain-text mailings render escaped HTML when the worker sends and resumes them', async (t) => {
    let jobs = [];
    let deliveries = [];
    const { post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 1, {
        enqueueMailing(job) {
            jobs = [...jobs, job];
        },
        deliver(mail) {
            deliveries = [...deliveries, mail];

            if (deliveries.length === 1) throw smtpError('Try later', { responseCode: 451 });

            return acceptMail(mail);
        }
    });
    const { id = '' } = message;
    const body = 'Hello <reader> & friends.\nSecond line.';

    assertStatus(await post('create-mailing', { ...message, body }), 202);
    assert.equal((await database.query('SELECT html FROM mailing_html WHERE mailing_id = ?1', [id])).rows.length, 0);
    const [initial = {}] = jobs;

    await sendBatch(initial);
    await elapseRetry(database, id);
    assertStatus(await post('resume-mailing', { id }), 202);
    const [, resumed = {}] = jobs;

    await sendBatch(resumed);

    assert.equal(deliveries.length, 2);
    deliveries.forEach(({ text = '', html = '' } = {}) => {
        assert.ok(text.startsWith(body));
        assert.ok(html.startsWith('<p>Hello &lt;reader&gt; &amp; friends.<br>Second line.</p>'));
        assert.match(html, /Check confirmation email to unsubscribe/);
    });
});

test('Review renders the same formatted message as send and does not queue delivery', async (t) => {
    let published = false;
    const { post = false, message = {}, database = {} } = await fixture(t, 1, {
        enqueueMailing() { published = true; }
    });
    const { id = '' } = message;
    const input = { ...message, subject: '  Studio hours  ',
        html: '<h2>Saturday</h2><p>Read <a href="https://example.test/hours">the schedule</a>.</p><p><img data-image="0" alt="Studio"></p>' };
    const reviewInput = { ...input, image_count: 1 };

    assertStatus(await post('review-mailing', reviewInput, { bearer: '' }), 401);

    const review = await post('review-mailing', reviewInput);
    assertStatus(review, 200);
    const { subject = '', html = '' } = await review.json();

    assert.equal(subject, 'Studio hours');
    assert.match(html, /<h2>Saturday<\/h2>/);
    assert.match(html, /<img data-image="0"[^>]+alt="Studio"/);
    assert.match(html, /unsubscribe from Updates, or <u>click here<\/u>/);
    assert.equal(published, false);
    assert.equal((await database.query('SELECT id FROM mailings WHERE id = ?1', [id])).rows.length, 0);

    const image = sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } });
    const png = image.png();
    const bytes = await png.toBuffer();
    const data = new FormData();

    data.append('message', JSON.stringify(input));
    data.append('images', new File([bytes], 'studio.png', { type: 'image/png' }));

    assertStatus(await post('create-mailing', data), 202);
    const { rows: [{ html: saved = '' } = {}] = [] } = await database.query('SELECT html FROM mailing_html WHERE mailing_id = ?1', [id]);

    assert.ok(saved);
    assert.ok(html.startsWith(saved));
    assert.equal(published, true);
});

test('A multipart upload can omit image formats but an explicit empty selection is rejected', async (t) => {
    const { post = false, message = {}, database = {} } = await fixture(t, 1, { enqueueMailing() {} });
    const { id = '' } = message;
    const image = sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } });
    const png = image.png();
    const bytes = await png.toBuffer();
    const form = (input) => {
        const data = new FormData();

        data.append('message', JSON.stringify(input));
        data.append('images', new File([bytes], 'sample.png', { type: 'image/png' }));

        return data;
    };

    assertStatus(await post('create-mailing', form(message)), 202);
    const { rows: [{ name = '', type = '' } = {}] = [] } = await database.query(
        'SELECT name, type FROM mailing_attachments WHERE mailing_id = ?1', [id]
    );

    assert.deepEqual([name, type], ['sample.png', 'image/png']);
    assertStatus(await post('create-mailing', form({ ...message, id: randomUUID(), image_formats: [] })), 400);
    assertStatus(await post('create-mailing', form({ ...message, id: randomUUID(), image_proofs: [] })), 400);
});

test('A backup with an unknown table in place of a required table is rejected', async (t) => {
    const { post = false, get = false, database = {} } = await fixture(t);
    const response = await get('export-backup');
    const { tables: { lists = [], ...tables } = {}, ...archive } = await response.json();
    const malformed = { ...tables, unknown_table: lists };
    await purgeDatabase(database);

    const restore = await post('restore-backup', { ...archive, tables: malformed });
    const manifest = Object.fromEntries(Object.entries(malformed).map(([table = '', records = []] = []) => [table, records.length]));
    const staged = await post('start-backup-restore', { ...archive, id: randomUUID(), tables: manifest });

    assertStatus(restore, 400);
    assertStatus(staged, 400);
    assert.deepEqual(await restore.json(), { error: 'Choose a supported Seshet’s Lists JSON backup.' });
    assert.deepEqual(await staged.json(), { error: 'Choose a supported Seshet’s Lists JSON backup.' });
});

test('A mailing attachment is readable by a list manager', async (t) => {
    const { config = {}, post = false, get = false, database = {}, message = {} } = await fixture(t, 1, { enqueueMailing() {} });
    const { id: mailingId = '' } = message;
    const { status: queued = 0 } = await post('create-mailing', message);

    assert.equal(queued, 202);

    const id = randomUUID();
    const bytes = Buffer.from('attachment fixture');

    await database.query(`INSERT INTO mailing_attachments (id, mailing_id, position, name, type, data) VALUES (?, ?, 0, 'image.png', 'image/png', ?)`,
        [id, mailingId, bytes]);

    const attachment = await get('mailing-attachment', { id });
    const { status = 0, headers = new Headers() } = attachment;
    const body = await attachment.arrayBuffer();

    assert.equal(status, 200);
    assert.equal(headers.get('Content-Type'), 'image/png');
    assert.deepEqual(Buffer.from(body), bytes);

    const admin = { id: randomUUID(), session_version: randomUUID() };
    const { id: adminId = '', session_version: version = '' } = admin;

    await database.query(`INSERT INTO admin_accounts (id, email, name, session_version, password_hash)
        VALUES (?, 'other-admin@example.test', 'Other administrator', ?, 'fixture-hash')`, [adminId, version]);

    const token = adminSessionToken(config, admin);
    const { status: forbidden = 0 } = await get('mailing-attachment', { id }, token);

    assert.equal(forbidden, 403);
});
