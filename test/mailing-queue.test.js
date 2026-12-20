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
import { restoreLocalEmails } from '../lib/queued-email.js';
import { adminSessionToken, readConfig, unsubscribeToken } from '../lib/security.js';
import { createService } from '../lib/service.js';
import { restoreBackupFile } from '../public/backup-restore.js';
import { backupExportPath, backupRestorePath, backupRestoresPath, databasePurgePath, recoveryLogExportPath } from '../public/requests.js';
import { applyMissingSchema } from '../scripts/setup-db.mjs';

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

const fixture = async (t, count = 0, { enqueueMailing = localQueuePublisher, deliver = acceptMail, preview = false } = {}) => {
    const config = readConfig({
        APP_ORIGIN: 'http://localhost:3000',
        ADMIN_PASSWORD: 'test-owner-password',
        APP_SECRET: 'local-test-only-background-mailing-secret',
        MAIL_TRANSPORT: preview ? 'preview' : 'smtp',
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
    const handler = createHandler({ database, config, service, enqueueMailing: enqueue });
    const { origin = '', password = '' } = config;
    let token = '';
    const post = (action = '', data = {}, { signal = false, bearer = token, requestOrigin = origin, method = 'POST', bodyless = false } = {}) => {
        const multipart = data instanceof FormData;
        const headers = { Origin: requestOrigin, ...(multipart || bodyless ? {} : { 'Content-Type': 'application/json' }),
            ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) };
        const init = { method, headers, ...(signal ? { signal } : {}), ...(bodyless ? {} : { body: multipart ? data : JSON.stringify(data) }) };

        const path = action.startsWith('/') ? action : `/api/mail?action=${action}`;

        return handler(new Request(new URL(path, origin), init));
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
        const path = action.startsWith('/') ? action : '/api/mail';
        const query = new URLSearchParams(path === action ? params : { action, ...params });
        const { origin = '' } = config;
        const url = new URL(path, origin);

        // eslint-disable-next-line resilient/prefer-safe-transformations -- Add query parameters to this test request's URL.
        query.forEach((value, name) => url.searchParams.set(name, value));

        return handler(new Request(url, { headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} }));
    };

    return { client, config, database, get, post, service, message: { id: randomUUID(), list_id: list, subject: 'Update', body: 'Hello.' } };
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
    const { rows: beforeSmtp = [] } = await database.query('SELECT delivery_id FROM smtp_receipts');
    assert.deepEqual(beforeSmtp, []);
    await database.query('UPDATE senders SET paused_until = NULL WHERE email = ?1', [sender]);
    assert.ok(nextBatchDelay(await sendBatch(job)) >= mailingRetryDelay - 1);
    await elapseRetry(database, mailingId);
    assert.equal(nextBatchDelay(await sendBatch(job)), noBatchDelay);
    const { rows: [delivery = {}] = [] } = await database.query('SELECT status FROM deliveries WHERE mailing_id = ?1', [mailingId]);
    const { status: deliveryStatus = '' } = delivery ?? {};
    assert.equal(deliveryStatus, 'accepted');
});

test('announcement receipts follow actual SMTP attempts across a retry and skip an ineligible address', async (t) => {
    let job;
    let references = [];
    const { post = false, get = false, message = {}, config = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 2, {
        enqueueMailing: (value) => { job = value; },
        deliver(mail) {
            const { messageId = '' } = mail;
            references = [...references, messageId];

            if (references.length === 1) throw smtpError('Deferred', { responseCode: 451, response: '451 4.7.1 Try later', command: 'RCPT TO' });

            return { ...acceptMail(mail), response: '250 2.0.0 OK queued as ABC123', messageId };
        }
    });
    const { id = '', list_id: listId = '' } = message;
    const report = `/api/v1/lists/${listId}/mailings/${id}/deliveries`;
    assertStatus(await post('create-mailing', message), 202);
    await database.query("UPDATE recipients SET status = 'pending' WHERE id = (SELECT recipient_id FROM deliveries ORDER BY id DESC LIMIT 1)");
    assert.equal(nextBatchDelay(await sendBatch(job)), mailingRetryDelay);
    await sendBatch(job);
    assert.equal(references.length, 1);
    await elapseRetry(database, id);
    await sendBatch(job);
    await sendBatch(job);
    assert.equal(references.length, 2);
    assert.equal(distinctCount(references), 2);
    references.forEach(reference => assert.match(reference, /^<[^<>]+@example\.test>$/));

    const { deliveries: [first = {}, skipped = {}] = [] } = await (await get(report)).json();
    const { status = '', attempts = [] } = first;
    assert.equal(status, 'accepted');
    assert.deepEqual(skipped, { email: 'member1@example.test', status: 'skipped' });
    assert.deepEqual(attempts.map(({ message_id: reference = '' }) => reference).toSorted(), references.toSorted());
    assert.deepEqual(attempts.map(deliveryStatus).toSorted(), ['accepted', 'deferred']);
    assert.deepEqual(attempts.map(({ smtp_response: reply = '' }) => reply).toSorted(), ['250 2.0.0 queued as ABC123', '451 4.7.1']);

    const account = { id: randomUUID(), session_version: randomUUID() };
    const { id: adminId = '', session_version: version = '' } = account;
    await database.query(`INSERT INTO admin_accounts (id, email, name, password_hash, session_version)
        VALUES (?, 'manager@example.test', 'Manager', 'test', ?)`, [adminId, version]);
    assertStatus(await post('save-list-team', { id: listId, coadmins: [adminId] }), 200);
    const managerReport = await get(report, {}, adminSessionToken(config, account));
    assertStatus(managerReport, 200);
    assert.deepEqual(await managerReport.json(), { deliveries: [{ email: 'member0@example.test', status: 'accepted' }, skipped] });
});

test('an interrupted SMTP receipt write leaves the announcement outcome unknown without resubmitting', async (t) => {
    let job;
    let submissions = 0;
    const { post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 1, {
        enqueueMailing: (value) => { job = value; },
        deliver(mail) {
            submissions += 1;

            return acceptMail(mail);
        }
    });
    assertStatus(await post('create-mailing', message), 202);
    await database.query(`CREATE TRIGGER lose_receipt BEFORE UPDATE OF status ON smtp_receipts
        WHEN NEW.status = 'accepted' BEGIN SELECT RAISE(ABORT, 'Receipt write failed'); END`);
    const result = await sendBatch(job);
    assert.equal(nextBatchDelay(result), noBatchDelay);
    await sendBatch(job);
    assert.equal(submissions, 1);
    const { rows = [] } = await database.query(`SELECT d.status AS delivery, s.status AS receipt, s.message_id IS NOT NULL AS identified
        FROM deliveries d JOIN smtp_receipts s ON s.delivery_id = d.id`);
    assert.deepEqual(rows, [{ delivery: 'unknown', receipt: 'unknown', identified: 1 }]);
});

test('an announcement preview has no SMTP confirmation or outgoing Message-ID', async (t) => {
    let job;
    let sent = {};
    const { post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 1, {
        preview: true, enqueueMailing: (value) => { job = value; },
        deliver(mail) {
            sent = mail;

            return { ...acceptMail(mail), response: '250 2.0.0 simulated', messageId: '<preview@example.test>' };
        }
    });
    assertStatus(await post('create-mailing', message), 202);
    await sendBatch(job);
    assert.equal(Object.hasOwn(sent, 'messageId'), false);
    const { rows = [] } = await database.query('SELECT status, smtp_response IS NULL AND message_id IS NULL AS preview_only FROM smtp_receipts');
    assert.deepEqual(rows, [{ status: 'preview', preview_only: 1 }]);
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

test('removing a recipient preserves the current SMTP claim even when the batch lease expires first', async (t) => {
    let job;
    const owner = { role: 'owner', primary: true };
    const { post = false, message = {}, database = {}, service = {} } = await fixture(t, 2, {
        enqueueMailing: (value) => { job = value; }
    });
    const { list_id: list = '' } = message;
    assertStatus(await post('create-mailing', message), 202);
    const { rows: [{ id = 0, recipient_id: member = '' } = {}] = [] } = await database.query('SELECT id, recipient_id FROM deliveries ORDER BY id LIMIT 1');
    await database.query("UPDATE mailings SET lease_id = 'previous', lease_until = unixepoch() - 1");
    await database.query("UPDATE deliveries SET status = 'sending' WHERE id = ?", [id]);
    await database.query(`INSERT INTO smtp_receipts (kind, delivery_id, sender_email, retry, message_id, attempted_at)
        VALUES ('announcement', ?, ?, 0, '<pending@example.test>', unixepoch() - 101)`, [id, sender]);
    await service.removeRecipient({ list_id: list, id: member }, owner);
    await assert.rejects(service.deleteList({ id: list }, owner), { status: 409 });
    await assert.rejects(purgeDatabase(database), { status: 409 });

    await database.query('UPDATE smtp_receipts SET attempted_at = unixepoch() - 121');
    const { remaining = 0, notice = '' } = await service.sendBatch(job);
    assert.equal(remaining, 1);
    assert.match(notice, /delivery outcome is unknown/);
    const { rows = [] } = await database.query('SELECT status, message_id FROM smtp_receipts');
    assert.deepEqual(rows, [{ status: 'unknown', message_id: '<pending@example.test>' }]);
    assert.deepEqual(await service.deleteList({ id: list }, owner), { removed: 1 });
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

test('recipient quota after DATA leaves later batches moving and retries only the affected addresses once', async (t) => {
    let job;
    let attempted = [];
    const first = 'member0@example.test';
    const second = 'member1@example.test';
    const { post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 17, {
        enqueueMailing: (value) => { job = value; },
        deliver(mail) {
            const address = firstRecipient(mail);
            attempted = [...attempted, address];

            if (address === first || (address === second && attempted.length === 2)) {
                throw smtpError('Recipient over quota', { command: 'DATA', responseCode: 452, response: '452 4.2.2 Recipient quota exceeded' });
            }

            return acceptMail(mail);
        }
    });
    assertStatus(await post('create-mailing', message), 202);
    assert.equal(nextBatchDelay(await sendBatch(job)), 1);
    assert.equal(attempted.length, 15);
    const delayed = await sendBatch(job);
    assert.equal(distinctCount(attempted), 17);
    assert.ok(nextBatchDelay(delayed) >= mailingRetryDelay - 2);
    assert.ok(nextBatchDelay(await sendBatch(job)) > 0);
    assert.equal(attempted.length, 17);
    const { rows: paused = [] } = await database.query('SELECT email FROM senders WHERE paused_until IS NOT NULL');
    assert.deepEqual(paused, []);

    await database.query('UPDATE delivery_retries SET retry_at = unixepoch() - 1');
    assert.equal(nextBatchDelay(await sendBatch(job)), noBatchDelay);
    await sendBatch(job);
    assert.deepEqual(attempted.slice(17), [first, second]);
    const { rows = [] } = await database.query(`SELECT s.status, s.retry, s.message_id FROM smtp_receipts s
        JOIN deliveries d ON d.id = s.delivery_id WHERE d.id IN (SELECT id FROM deliveries ORDER BY id LIMIT 2) ORDER BY s.id`);
    assert.deepEqual(rows.map(deliveryStatus), ['deferred', 'deferred', 'failed', 'accepted']);
    assert.deepEqual(rows.map(({ retry = 0 }) => retry), [0, 0, 1, 1]);
    assert.equal(distinctCount(rows.map(({ message_id: id = '' }) => id)), 4);
    const { rows: totals = [] } = await database.query('SELECT status, count(*) AS total FROM deliveries GROUP BY status ORDER BY status');
    assert.deepEqual(totals, [{ status: 'accepted', total: 16 }, { status: 'failed', total: 1 }]);
});

test('recipient-specific refusals leave the rest of the list moving regardless of reply wording', async (t) => {
    let job;
    let attempted = [];
    const refusals = new Map([
        ['member0@example.test', ['RCPT TO', '452 4.2.2 Mailbox full']],
        ['member1@example.test', ['DATA', '452 4.2.2 User over quota']],
        ['member2@example.test', ['RCPT TO', '450 4.1.1 Recipient address rejected: try again later']],
        ['member3@example.test', ['DATA', '552 5.2.2 Mailbox full']],
        ['member4@example.test', ['RCPT TO', '452 Mailbox full']],
        ['member5@example.test', ['DATA', '452 Recipient is over quota']],
        ['member6@example.test', ['DATA', '550 No such user here']]
    ]);
    const { post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 8, {
        enqueueMailing: (value) => { job = value; },
        deliver(mail) {
            const address = firstRecipient(mail);
            attempted = [...attempted, address];
            const [command = '', response = ''] = refusals.get(address) ?? [];

            if (response) throw smtpError('Refused', { command, response, responseCode: Number(response.slice(0, 3)) });

            return acceptMail(mail);
        }
    });
    assertStatus(await post('create-mailing', message), 202);
    const initial = await sendBatch(job);
    assert.equal(distinctCount(attempted), 8);
    assert.ok(nextBatchDelay(initial) >= mailingRetryDelay - 2);
    await database.query('UPDATE delivery_retries SET retry_at = unixepoch() - 1');
    await Promise.all([sendBatch(job), sendBatch(job)]);
    await sendBatch(job);
    assert.deepEqual(attempted.slice(8), ['member0@example.test', 'member1@example.test', 'member2@example.test', 'member4@example.test', 'member5@example.test']);
    const { rows = [] } = await database.query('SELECT status FROM deliveries ORDER BY id');
    assert.deepEqual(rows.map(deliveryStatus), [...Array.from(refusals, () => 'failed'), 'accepted']);
});

test('a local restart exposes Resume for a deferred announcement without resetting its retry budget', async (t) => {
    let job;
    let attempts = 0;
    const { post = false, get = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 1, {
        enqueueMailing: (value) => { job = value; },
        deliver() {
            attempts += 1;
            throw smtpError('Deferred', { command: 'RCPT TO', responseCode: 450, response: '450 4.1.1 Mailbox unavailable' });
        }
    });
    const { id = '', list_id: listId = '' } = message;
    assertStatus(await post('create-mailing', message), 202);
    assert.ok(nextBatchDelay(await sendBatch(job)) > 0);
    await restoreLocalEmails(database, { enqueue: () => assert.fail('Announcements require manual resume after a local restart.') });
    const detail = await get(`/api/v1/lists/${listId}/mailings/${id}`, { summary: '1' });
    const { state = '', remaining = 0 } = await detail.json();
    assert.deepEqual([state, remaining], ['paused', 1]);
    assertStatus(await post('resume-mailing', { id }), 202);
    assert.ok(nextBatchDelay(await sendBatch(job)) > 0);
    assert.equal(attempts, 1);
    await database.query('UPDATE delivery_retries SET retry_at = unixepoch() - 1');
    assert.equal(nextBatchDelay(await sendBatch(job)), noBatchDelay);
    await sendBatch(job);
    assert.equal(attempts, 2);
});

test('Activity clears the wait only when the last deferred recipient is skipped', async (t) => {
    let job;
    let attempts = 0;
    const { post = false, get = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 2, {
        enqueueMailing: (value) => { job = value; },
        deliver() {
            attempts += 1;
            throw smtpError('Deferred', { command: 'DATA', responseCode: 452, response: '452 4.2.2 Recipient quota exceeded' });
        }
    });
    const { id = '', list_id = '' } = message;
    const summary = async () => (await get(`/api/v1/lists/${list_id}/mailings/${id}`, { summary: '1' })).json();
    assertStatus(await post('create-mailing', message), 202);
    await sendBatch(job);
    const { rows: [{ recipient_id: first = '' } = {}, { recipient_id: last = '' } = {}] = [] }
        = await database.query('SELECT recipient_id FROM deliveries ORDER BY id');
    assertStatus(await post('set-recipient-active', { list_id, id: first, active: false }), 200);
    const { remaining = 0, notice = '' } = await summary();
    assert.equal(remaining, 1);
    assert.match(notice, /Waiting to retry/);
    assertStatus(await post('remove-recipient', { list_id, id: last }), 200);
    const { state = '', notice: finalNotice = '', skipped = 0 } = await summary();
    assert.deepEqual([state, finalNotice, skipped], ['completed', '', 2]);
    assert.equal(nextBatchDelay(await sendBatch(job)), noBatchDelay);
    assert.equal(attempts, 2);
    const { rows = [] } = await database.query('SELECT delivery_id FROM delivery_retries');
    assert.deepEqual(rows, []);
    const { rows: receipts = [] } = await database.query('SELECT status FROM smtp_receipts');
    assert.deepEqual(receipts.map(deliveryStatus), ['deferred', 'deferred']);
});

test('progress on a recipient retry cannot grant a second retry to a different delivery', async (t) => {
    let job;
    let attempted = [];
    const first = 'member0@example.test';
    const second = 'member1@example.test';
    const { post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 3, {
        enqueueMailing: (value) => { job = value; },
        deliver(mail) {
            const address = firstRecipient(mail);
            attempted = [...attempted, address];

            if (attempted.length === 1) throw smtpError('Full', { command: 'DATA', responseCode: 452, response: '452 4.2.2 Recipient quota exceeded' });

            if (address === second) throw smtpError('Relay unavailable', { command: 'DATA', responseCode: 451, response: '451 4.3.0 Try later' });

            return acceptMail(mail);
        }
    });
    const { id = '' } = message;
    assertStatus(await post('create-mailing', message), 202);
    assert.equal(nextBatchDelay(await sendBatch(job)), mailingRetryDelay);
    assert.deepEqual(attempted, [first, second]);
    await database.query('UPDATE delivery_retries SET retry_at = unixepoch() - 1 WHERE retry_at > 0');
    await elapseRetry(database, id);
    const stopped = await sendBatch(job);
    assert.equal(nextBatchDelay(stopped), noBatchDelay);
    const { notice = '' } = stopped;
    assert.match(notice, /Automatic retry stopped/);
    await elapseRetry(database, id);
    await sendBatch(job);
    assert.deepEqual(attempted, [first, second, first, second]);
    const { rows = [] } = await database.query('SELECT retry FROM smtp_receipts ORDER BY id');
    assert.deepEqual(rows, [{ retry: 0 }, { retry: 0 }, { retry: 1 }, { retry: 1 }]);
});

test('a sender quota on a recipient retry pauses the sender without granting a third attempt', async (t) => {
    let job;
    let attempts = 0;
    const { post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 2, {
        enqueueMailing: (value) => { job = value; },
        deliver(mail) {
            attempts += 1;

            if (attempts === 4) throw smtpError('Sender limit', { command: 'DATA', responseCode: 452, response: '452 4.5.3 Sender quota exceeded' });

            if (attempts > 2) return acceptMail(mail);

            throw smtpError('Recipient limit', { command: 'RCPT TO', responseCode: 452, response: '452 4.2.2 Quota exceeded' });
        }
    });
    const { id = '' } = message;
    assertStatus(await post('create-mailing', message), 202);
    await sendBatch(job);
    assert.equal(attempts, 2);
    await database.query('UPDATE delivery_retries SET retry_at = unixepoch() - 1');
    const stopped = await sendBatch(job);
    assert.equal(nextBatchDelay(stopped), noBatchDelay);
    const { rows = [] } = await database.query('SELECT email FROM senders WHERE paused_until > unixepoch()');
    assert.deepEqual(rows, [{ email: sender }]);
    await database.query('UPDATE senders SET paused_until = NULL');
    await elapseRetry(database, id);
    await sendBatch(job);
    assert.equal(attempts, 4);
    assertStatus(await post('resume-mailing', { id }), 202);
    await sendBatch(job);
    assert.equal(attempts, 5);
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

[['a rolling quota wait', true], ['pausing the previously deferred recipient', false]].forEach(([scenario = '', quota = false]) => {
    test(`the next recipient gets one SMTP retry after ${scenario}`, async (t) => {
        const first = 'member0@example.test';
        const second = 'member1@example.test';
        let job;
        let attempted = [];
        const { post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 3, {
            enqueueMailing: (value) => { job = value; },
            deliver(mail) {
                const address = firstRecipient(mail);
                attempted = [...attempted, address];

                if (quota && address === first) return acceptMail(mail);

                throw smtpError('Try later', { responseCode: 451, command: 'DATA', response: '451 4.3.0 Try again later' });
            }
        });
        const { id = '', list_id = '' } = message;

        if (quota) await database.query(`WITH RECURSIVE slots(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM slots WHERE n < 92)
            INSERT INTO smtp_attempts (sender_email) SELECT ? FROM slots`, [sender]);

        assertStatus(await post('create-mailing', message), 202);
        assert.equal(nextBatchDelay(await sendBatch(job)), mailingRetryDelay);
        assert.deepEqual(attempted, [first]);

        if (!quota) {
            const { rows: [{ recipient_id: member = '' } = {}] = [] } = await database.query('SELECT recipient_id FROM deliveries ORDER BY id LIMIT 1');
            assertStatus(await post('set-recipient-active', { list_id, id: member, active: false }), 200);
        }

        await database.query('UPDATE smtp_attempts SET attempted_at = unixepoch() - 3601');
        await elapseRetry(database, id);
        assert.equal(nextBatchDelay(await sendBatch(job)), mailingRetryDelay);
        assert.ok(nextBatchDelay(await sendBatch(job)) >= mailingRetryDelay - 1);
        assert.deepEqual(attempted, [first, second]);
        await elapseRetry(database, id);
        const stopped = await sendBatch(job);
        const { notice = '', remaining = 0 } = stopped;
        assert.match(notice, /Automatic retry stopped/);
        assert.equal(remaining, 2);
        assert.equal(nextBatchDelay(stopped), noBatchDelay);
        assert.equal(nextBatchDelay(await sendBatch(job)), noBatchDelay);
        assert.deepEqual(attempted, [first, second, second]);
        const { rows = [] } = await database.query('SELECT retry FROM smtp_receipts ORDER BY id');
        assert.deepEqual(rows, [{ retry: 0 }, { retry: 0 }, { retry: 1 }]);
    });
});

['available', 'blocked', 'deferred again'].forEach((outcome) => {
    test(`a sender pause before an SMTP retry has a bounded wait when the sender is ${outcome}`, async (t) => {
        let job;
        let attempted = [];
        const { post = false, database = {}, message = {}, service: { sendBatch = false } = {} } = await fixture(t, 2, {
            enqueueMailing: (value) => { job = value; },
            deliver(mail) {
                attempted = [...attempted, firstRecipient(mail)];

                if (attempted.length === 1 || outcome === 'deferred again') throw smtpError('Try later', { responseCode: 451, command: 'DATA' });

                return acceptMail(mail);
            }
        });
        const { id = '' } = message;
        assertStatus(await post('create-mailing', message), 202);
        assert.equal(nextBatchDelay(await sendBatch(job)), mailingRetryDelay);
        await database.query('UPDATE senders SET paused_until = unixepoch() + 900');
        await elapseRetry(database, id);
        assert.equal(nextBatchDelay(await sendBatch(job)), mailingRetryDelay);

        if (outcome !== 'blocked') await database.query('UPDATE senders SET paused_until = NULL');

        await sendBatch(job);
        const first = 'member0@example.test';
        assert.deepEqual(attempted, [first]);
        await elapseRetry(database, id);
        const result = await sendBatch(job);
        assert.equal(nextBatchDelay(result), noBatchDelay);
        await sendBatch(job);
        const retried = outcome === 'blocked' ? [first] : [first, first];
        assert.deepEqual(attempted, outcome === 'available' ? [...retried, 'member1@example.test'] : retried);
        const { remaining = 0 } = result;
        assert.equal(remaining, outcome === 'available' ? 0 : 2);
    });
});

test('a permanent address refusal at DATA or RCPT does not stop later deliveries', async (t) => {
    let job;
    let attempted = [];
    const { post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 4, {
        enqueueMailing: (value) => { job = value; },
        deliver(mail) {
            attempted = [...attempted, firstRecipient(mail)];
            const command = attempted.length === 1 ? 'DATA' : 'RCPT TO';

            if (attempted.length % 2) throw smtpError('No such user', { command, responseCode: 550, response: '550 5.1.1 No such user' });

            return acceptMail(mail);
        }
    });
    assertStatus(await post('create-mailing', message), 202);
    assert.equal(nextBatchDelay(await sendBatch(job)), noBatchDelay);
    await sendBatch(job);
    assert.equal(attempted.length, 4);
    assert.equal(distinctCount(attempted), 4);
    const { rows = [] } = await database.query('SELECT status FROM deliveries ORDER BY id');
    assert.deepEqual(rows.map(deliveryStatus), ['failed', 'accepted', 'failed', 'accepted']);
    const { rows: receipts = [] } = await database.query('SELECT status, smtp_response, message_id FROM smtp_receipts ORDER BY id');
    assert.deepEqual(receipts.map(deliveryStatus), rows.map(deliveryStatus));
    assert.equal(distinctCount(receipts.map(({ message_id: id = '' }) => id)), 4);
    assert.deepEqual(receipts.map(({ smtp_response: response = '' }) => response ?? ''), ['550 5.1.1', '', '550 5.1.1', '']);
});

test('a sender refusal leaves every unsent address available for manual resume', async (t) => {
    let job;
    let attempts = 0;
    let delivered = [];
    const { post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 3, {
        enqueueMailing: (value) => { job = value; },
        deliver(mail) {
            attempts += 1;

            if (attempts === 1) throw smtpError('Sender refused', { command: 'MAIL FROM', responseCode: 550, response: '550 5.1.8 Bad sender system address' });

            delivered = [...delivered, firstRecipient(mail)];

            return acceptMail(mail);
        }
    });
    const { id = '' } = message;
    assertStatus(await post('create-mailing', message), 202);
    const paused = await sendBatch(job);
    const { remaining = 0, notice = '' } = paused;
    assert.equal(remaining, 3);
    assert.match(notice, /sending address/);
    assert.equal(nextBatchDelay(paused), noBatchDelay);
    await sendBatch(job);
    assert.equal(attempts, 1);
    assertStatus(await post('resume-mailing', { id }), 202);
    await sendBatch(job);
    await sendBatch(job);
    assert.deepEqual(delivered, ['member0@example.test', 'member1@example.test', 'member2@example.test']);
    const { rows = [] } = await database.query('SELECT status, retry FROM smtp_receipts ORDER BY id');
    assert.deepEqual(rows.map(({ status = '', retry = 0 }) => [status, retry]), [['failed', 0], ['accepted', 1], ['accepted', 0], ['accepted', 0]]);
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

test('v1 Resume enforces list permissions and keeps the existing retry behavior for each manager', async (t) => {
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
    const bearer = adminSessionToken(config, account);
    const statusUrl = `/api/v1/lists/${listId}/mailings/${mailingId}`;
    const resumePath = `${statusUrl}/resume`;
    await database.query(`INSERT INTO admin_accounts (id, email, name, password_hash, session_version)
    VALUES (?1, 'new-manager@example.test', 'New manager', 'test', ?2)`, [adminId, version]);
    assertStatus(await post('create-mailing', message), 202);
    const [original = {}] = jobs;
    assert.equal(nextBatchDelay(await sendBatch(original)), mailingRetryDelay);
    const otherList = await post('save-list', { name: 'Another list', description: 'Resume scope', sender_email: sender, reply_to: replyTo });
    const { id: otherListId = '' } = await otherList.json();
    assertStatus(otherList, 200);
    assertStatus(await post(`/api/v1/lists/${otherListId}/mailings/${mailingId}/resume`), 404);
    assertStatus(await post(resumePath, {}, { bearer: '' }), 401);
    assertStatus(await post(resumePath, {}, { requestOrigin: 'https://another.example.test' }), 403);
    assertStatus(await post(resumePath, {}, { bearer }), 403);
    assert.equal(jobs.length, 1);

    const retryState = async () => {
        const { rows: [result = {}] = [] } = await database.query(
            'SELECT retry_at, retried FROM mailing_job_initiators WHERE mailing_id = ?1', [mailingId]);

        return result;
    };
    const previous = await retryState();
    const retry = await post(resumePath);
    assertStatus(retry, 202);
    assert.deepEqual(await retry.json(), { id: mailingId, state: 'queued', status_url: statusUrl });
    const [, repeated = {}] = jobs;
    assert.deepEqual(repeated, original);
    assert.deepEqual(await retryState(), previous);
    assert.ok(nextBatchDelay(await sendBatch(repeated)) > 0);
    assert.equal(attempts, 1);

    assertStatus(await post('save-list-team', { id: listId, coadmins: [adminId] }), 200);
    const rewrite = `/api/mail?v1_mailing=resume&v1_mailing_list=${listId}&v1_mailing_id=${mailingId}`;
    assertStatus(await post(rewrite, {}, { bearer }), 202);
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

test('upgrading without SMTP receipts pauses legacy waits and leaves untouched mailings queued', async (t) => {
    let jobs = [];
    let attempts = 0;
    const { client = {}, database = {}, get = false, post = false, message = {}, service: { sendBatch = false } = {} } = await fixture(t, 2, {
        enqueueMailing: (job) => { jobs = [...jobs, job]; },
        deliver(mail) {
            attempts += 1;

            return acceptMail(mail);
        }
    });
    const { id = '', list_id: listId = '' } = message;
    assertStatus(await post('create-mailing', message), 202);
    assertStatus(await post('create-mailing', { ...message, id: randomUUID() }), 202);
    const [waiting = {}, fresh = {}] = jobs;
    // The base release recorded a sender slot and a mailing-wide retry flag,
    // but no receipt identifying the recipient of the previous submission.
    await client.executeMultiple('DROP TRIGGER skip_delivery_retry; DROP TABLE delivery_retries; DROP TABLE smtp_receipts;');
    await database.query('INSERT INTO smtp_attempts (sender_email) VALUES (?)', [sender]);
    await database.query('UPDATE mailing_job_initiators SET retried = 1, retry_at = unixepoch() - 1 WHERE mailing_id = ?', [id]);
    await applyMissingSchema(client, schema);
    assert.deepEqual(await applyMissingSchema(client, schema), []);
    assert.equal(nextBatchDelay(await sendBatch(waiting)), noBatchDelay);
    assert.equal(attempts, 0);
    const detail = await get(`/api/v1/lists/${listId}/mailings/${id}`, { summary: '1' });
    const { state = '', notice = '', remaining = 0 } = await detail.json();
    assert.deepEqual([state, remaining], ['paused', 2]);
    assert.match(notice, /review/i);
    await sendBatch(fresh);
    assert.equal(attempts, 2);
    assertStatus(await post('resume-mailing', { id }), 202);
    await sendBatch(waiting);
    assert.equal(attempts, 2);
    await sendBatch(jobs.at(-1));
    assert.equal(attempts, 4);
});

test('an upgrade with SMTP receipts preserves the first attempt of an already deferred mailing', async (t) => {
    let job;
    let attempts = 0;
    const { client = {}, database = {}, post = false, message = {}, service: { sendBatch = false } = {} } = await fixture(t, 2, {
        enqueueMailing: (value) => { job = value; },
        deliver() {
            attempts += 1;
            throw smtpError('Deferred', { responseCode: 451, command: 'DATA' });
        }
    });
    const { id = '' } = message;
    assertStatus(await post('create-mailing', message), 202);
    assert.equal(nextBatchDelay(await sendBatch(job)), mailingRetryDelay);
    // The old schema only recorded the mailing-wide wait and SMTP receipt.
    await database.query('DROP TRIGGER skip_delivery_retry');
    await database.query('DROP TABLE delivery_retries');
    assert.deepEqual(await applyMissingSchema(client, schema), ['delivery_retries', 'skip_delivery_retry']);
    assert.deepEqual(await applyMissingSchema(client, schema), []);
    await elapseRetry(database, id);
    assert.equal(nextBatchDelay(await sendBatch(job)), noBatchDelay);
    await elapseRetry(database, id);
    await sendBatch(job);
    assert.equal(attempts, 2);
});

test('a batch rollback after the second SMTP receipt cannot reopen automatic retries', async (t) => {
    let job;
    let attempted = [];
    const { post = false, get = false, message = {}, database = {}, service: { sendBatch = false, noteQueueFailure = false } = {} } = await fixture(t, 2, {
        enqueueMailing: (value) => { job = value; },
        deliver(mail) {
            attempted = [...attempted, firstRecipient(mail)];

            if (attempted.length <= 2) throw smtpError('Deferred', { responseCode: 451, command: 'DATA', response: '451 4.3.0 Try later' });

            return acceptMail(mail);
        }
    });
    const { id = '' } = message;
    assertStatus(await post('create-mailing', message), 202);
    assert.equal(nextBatchDelay(await sendBatch(job)), mailingRetryDelay);
    await elapseRetry(database, id);
    await database.query(`CREATE TRIGGER fail_finalization BEFORE UPDATE OF notice ON mailings
    WHEN NEW.lease_id IS NULL AND NEW.notice LIKE '%Automatic retry stopped%'
    BEGIN SELECT RAISE(ABORT, 'finalization failed'); END`);
    await runMailingAttempt(job, 1, () => sendBatch(job), noteQueueFailure);
    await database.query('DROP TRIGGER fail_finalization');
    await sendBatch(job);
    const first = 'member0@example.test';
    assert.deepEqual(attempted, [first, first]);
    const { rows: [{ notice = '' } = {}] = [] } = await database.query('SELECT notice FROM mailings WHERE id = ?', [id]);
    assert.match(notice, /Automatic retry stopped/);
    const { rows = [] } = await database.query('SELECT message_id, retry FROM smtp_receipts ORDER BY id');
    assert.deepEqual(rows.map(({ retry = 0 }) => retry), [0, 1]);
    const [{ message_id: initial = '' } = {}, { message_id: reference = '' } = {}] = rows;
    assert.notEqual(initial, reference);
    const { events = [] } = await (await get('/api/v1/smtp-receipts', { message_id: reference })).json();
    const [{ status = '', detail = '', retry: repeated = false, smtp_response: reply = '' } = {}] = events;
    assert.deepEqual([status, repeated, reply], ['failed', true, '451 4.3.0']);
    assert.match(detail, /Automatic retry stopped/);
    assertStatus(await post('resume-mailing', { id }), 202);
    await sendBatch(job);
    assert.deepEqual(attempted, [first, first, first, 'member1@example.test']);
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

    const restore = await post('/api/v1/backups/restore', { ...archive, tables: malformed });
    const manifest = Object.fromEntries(Object.entries(malformed).map(([table = '', records = []] = []) => [table, records.length]));
    const staged = await post(backupRestoresPath, { ...archive, id: randomUUID(), tables: manifest });

    assertStatus(restore, 400);
    assertStatus(staged, 400);
    const error = { error: 'Choose a supported Seshet’s Lists JSON backup.', code: 'invalid_request' };
    assert.deepEqual(await restore.json(), error);
    assert.deepEqual(await staged.json(), error);
});

test('v1 maintenance preserves owner access and protects a populated database and an active mailing', async (t) => {
    const { config = {}, post = false, get = false, database = {}, message = {} } = await fixture(t, 1, { enqueueMailing() {} });
    const { password = '' } = config;
    const { id: mailingId = '' } = message;
    const admin = { id: randomUUID(), session_version: randomUUID() };
    const { id: adminId = '', session_version: version = '' } = admin;
    const bearer = adminSessionToken(config, admin);
    await database.query(`INSERT INTO admin_accounts (id, email, name, session_version, password_hash)
        VALUES (?, 'maintenance@example.test', 'Maintenance admin', ?, 'fixture-hash')`, [adminId, version]);
    assertStatus(await post('create-mailing', message), 202);
    await database.query("INSERT INTO password_recovery_log (reason, link_generated) VALUES ('fixture', 0)");

    assertStatus(await get(backupExportPath, {}, ''), 401);
    assertStatus(await get(backupExportPath, {}, bearer), 403);
    assertStatus(await get(recoveryLogExportPath, {}, bearer), 403);
    assertStatus(await post(backupRestoresPath, { id: randomUUID() }, { bearer }), 403);
    assertStatus(await post(databasePurgePath, { password }, { requestOrigin: 'https://another.example.test' }), 403);
    assertStatus(await post(databasePurgePath, { password: 'wrong-owner-password' }), 403);
    await database.query('INSERT INTO app_coowner (slot, admin_id) VALUES (1, ?)', [adminId]);
    assertStatus(await post(databasePurgePath, { password }, { bearer }), 403);

    const log = await get('/api/mail', { v1_list_path: 'recovery-log/export' }, bearer);
    assertStatus(log, 200);
    const { headers = new Headers() } = log;
    assert.equal(headers.get('content-disposition'), 'attachment; filename="password-recovery-log.json"');
    assert.equal(headers.get('cache-control'), 'private, no-store');
    const { events: [{ reason = '' } = {}] = [] } = await log.json();
    assert.equal(reason, 'fixture');

    const backup = await get(backupExportPath, {}, bearer);
    assertStatus(backup, 200);
    const { tables = {}, ...header } = await backup.json();
    assertStatus(await post('/api/v1/backups/restore', { ...header, tables }), 409);
    const manifest = Object.fromEntries(Object.entries(tables).map(([table = '', rows = []]) => [table, rows.length]));
    const id = randomUUID();
    const start = { ...header, tables: manifest, id };
    assertStatus(await post(backupRestoresPath, start), 409);
    await database.query('UPDATE mailings SET lease_until = unixepoch() + 120 WHERE id = ?', [mailingId]);
    assertStatus(await post(databasePurgePath, { password }), 409);
    const { rows: [saved = {}] = [] } = await database.query('SELECT id FROM mailings WHERE id = ?', [mailingId]);
    assert.deepEqual(saved, { id: mailingId });

    await database.query('UPDATE mailings SET lease_until = NULL WHERE id = ?', [mailingId]);
    const purged = await post(databasePurgePath, { password });
    assertStatus(purged, 200);
    assert.deepEqual(await purged.json(), { purged: true });
    assertStatus(await post(backupRestoresPath, start), 200);
    const path = backupRestorePath(id);
    assertStatus(await post(`${path}/finish`, {}, { bodyless: true }), 409);
    const cancel = await post(path, {}, { method: 'DELETE', bodyless: true });
    assertStatus(cancel, 200);
    assert.deepEqual(await cancel.json(), { cancelled: true });
    assertStatus(await post(`${path}/finish`, {}, { bodyless: true }), 409);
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

const portableBody = (...blocks) => ({ format: 'portable-text', schema_version: 1, blocks });
const bodyBlock = (...children) => ({ _type: 'block', children });
const bodySpan = text => ({ _type: 'span', text });
const bodyImage = (key, fields = {}) => ({ _type: 'image', asset: { _type: 'reference', _ref: key }, ...fields });
const v1Mailings = listId => `/api/v1/lists/${listId}/mailings`;
const selected = (...ids) => ({ mode: 'selected', recipient_ids: ids });
const eventSource = {
    system: 'events', resource_type: 'event', resource_id: 'december-meeting', publication_id: 'publish-42',
    url: 'https://events.example.test/events/december-meeting'
};
const portableRequest = ({ list_id: listId = '', ...fields }, content, assets = []) => ({
    endpoint: v1Mailings(listId), input: { ...fields, content, assets }
});

const losslessUpload = async (post, id, path = 'prepare-image') => {
    const pixels = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } }).png().toBuffer();
    const prepare = new FormData();

    prepare.append('message', JSON.stringify({ id, format: 'png' }));
    prepare.append('images', new File([pixels], 'studio.png', { type: 'image/png' }));

    const response = await post(path, prepare);
    const { headers = new Headers() } = response;

    assertStatus(response, 200);

    return {
        file: new File([await response.blob()], decodeURIComponent(headers.get('X-Image-Name')), { type: 'image/png' }),
        proof: headers.get('X-Image-Proof')
    };
};

const multipartMessage = (input, files) => {
    const data = new FormData();

    data.append('message', JSON.stringify(input));
    files.forEach(file => data.append('images', file));

    return data;
};

test('v1 Preview and Send use the same Portable Text and preserve image slots and recipient selection', async (t) => {
    let jobs = [];
    let delivered = '';
    const { config = {}, post = false, get = false, database = {}, message = {}, service: { sendBatch = false } = {} } = await fixture(t, 2, {
        enqueueMailing(job) { jobs = [...jobs, job]; },
        deliver(mail) {
            const { html = '' } = mail;

            delivered = html;

            return acceptMail(mail);
        }
    });
    const { id = '', list_id: listId = '' } = message;
    const { rows: [{ id: recipientId = '' } = {}] = [] } = await database.query('SELECT id FROM recipients ORDER BY rowid');
    const imagePath = `/api/v1/lists/${listId}/images/prepare`;
    const { file = false, proof = '' } = await losslessUpload(post, id, imagePath);
    const savedId = randomUUID();
    const attachmentId = randomUUID();

    assertStatus(await post('create-mailing', { ...message, id: savedId }), 202);
    await database.query("INSERT INTO mailing_attachments (id, mailing_id, position, name, type, data) VALUES (?, ?, 0, 'saved.png', 'image/png', ?)",
        [attachmentId, savedId, Buffer.from(await file.arrayBuffer())]);
    jobs = [];

    const content = portableBody(
        { ...bodyBlock(bodySpan('Meet the hosts')), listItem: 'number', listStart: { number: 0 } },
        bodyBlock(bodySpan('Doors open at seven.\n'), bodyImage('saved', { alt: 'Saved poster' }),
            bodyImage('upload', { alt: 'Studio', alignment: 'right', wrap: true, dimension: 'width', size: 224 }))
    );
    const assets = [{ key: 'upload', upload_index: 0, proof }, { key: 'saved', attachment_id: attachmentId }];
    const { endpoint = '', input = {} } = portableRequest(message, content, assets);
    const previewPath = `${endpoint}/preview`;
    const reviewInput = { ...input, subject: '  Studio hours  ' };
    const adminId = randomUUID();
    const version = randomUUID();
    const bearer = adminSessionToken(config, { id: adminId, session_version: version });

    await database.query(`INSERT INTO admin_accounts (id, email, name, password_hash, session_version)
        VALUES (?, 'reviewer@example.test', 'Reviewer', 'test', ?)`, [adminId, version]);

    const imageInput = multipartMessage({ id, format: 'png' }, [file]);
    assertStatus(await get(imagePath), 405);
    assertStatus(await post(imagePath, imageInput, { bearer: '' }), 401);
    assertStatus(await post(imagePath, imageInput, { requestOrigin: 'https://not-the-dashboard.example.test' }), 403);
    assertStatus(await post(imagePath, imageInput, { bearer }), 403);
    assertStatus(await post(previewPath, reviewInput, { bearer: '' }), 401);
    assertStatus(await post(previewPath, reviewInput, { requestOrigin: 'https://not-the-dashboard.example.test' }), 403);
    assertStatus(await post(previewPath, reviewInput, { bearer }), 403);
    assertStatus(await post(endpoint, multipartMessage({ ...reviewInput, audience: selected(recipientId) }, [file]), { bearer }), 403);
    assertStatus(await post('save-list-team', { id: listId, coadmins: [adminId] }), 200);
    assertStatus(await post(imagePath, { id, format: 'png' }, { bearer }), 400);
    const prepared = await post(`/api/mail?v1_mailing=prepare-image&v1_mailing_list=${listId}`, imageInput, { bearer });
    assertStatus(prepared, 200);
    const { headers = new Headers() } = prepared;
    assert.equal(headers.get('content-type'), 'image/png');
    assert.equal(headers.get('x-image-name'), 'studio.png');
    assert.match(headers.get('x-image-proof'), /^[\w-]{43}$/);
    assertStatus(await post(previewPath, { ...reviewInput, assets: assets.slice(0, 1) }), 400);
    assertStatus(await post(`/api/mail?v1_mailing=preview&v1_mailing_list=${listId}`, reviewInput), 200);

    const review = await post(previewPath, reviewInput, { bearer });
    assertStatus(review, 200);
    const { subject = '', html = '', list: { recipients = [] } = {} } = await review.json();

    assert.equal(subject, 'Studio hours');
    assert.equal(recipients.length, 2);
    assert.match(html, /<ol start="0">/);
    assert.match(html, /Doors open at seven\.<br \/><img data-image="1"/);
    assert.match(html, /data-image="0" data-align="right" data-wrap="true" data-dimension="width" data-size="224"/);
    assert.equal(jobs.length, 0);
    const { rows: prior = [] } = await database.query('SELECT id FROM mailings WHERE id = ?', [id]);
    assert.equal(prior.length, 0);

    const sendInput = { ...reviewInput, audience: selected(recipientId) };
    const altered = new File(['unexpected bytes'], 'studio.png', { type: 'image/png' });

    assertStatus(await post(endpoint, { ...reviewInput, audience: selected() }), 400);
    assertStatus(await post(endpoint, multipartMessage(sendInput, [altered])), 409);

    const send = await post(endpoint, multipartMessage(sendInput, [file]), { bearer });
    assertStatus(send, 202);
    const { id: sentId = '', state = '', status_url: statusUrl = '' } = await send.json();
    assert.deepEqual([sentId, state], [id, 'queued']);
    assert.equal(statusUrl, `${endpoint}/${id}`);

    const detail = await get('mailing-detail', { id, list: listId });
    assertStatus(detail, 200);
    const { html: saved = '', body = '', attachments = [] } = await detail.json();
    assert.ok(html.startsWith(saved));
    assert.match(body, /^0\. Meet the hosts/);
    assert.deepEqual(attachments.map(({ name = '' }) => name), ['studio.png', 'saved.png']);
    const { rows: delivery = [] } = await database.query('SELECT recipient_id FROM deliveries WHERE mailing_id = ?', [id]);
    assert.deepEqual(delivery, [{ recipient_id: recipientId }]);
    assert.equal(jobs.length, 1);

    const { rows: [{ content: archive = '', asset_keys: keys = '' } = {}] = [] } = await database.query(
        'SELECT content, asset_keys FROM mailing_portable_text WHERE mailing_id = ?', [id]);
    assert.deepEqual(JSON.parse(archive), content);
    assert.deepEqual(JSON.parse(keys), ['upload', 'saved']);

    const archiveDetail = await get(statusUrl, { rendered: '1' }, bearer);
    assertStatus(archiveDetail, 200);
    const { state: queued = '', content: savedContent = {}, rendered = {}, assets: manifest = [], ...report } = await archiveDetail.json();
    assert.equal(queued, 'queued');
    assert.deepEqual(savedContent, content);
    assert.deepEqual(rendered, { html: saved, text: body });
    assert.equal(Object.hasOwn(report, 'deliveries'), false);
    assert.deepEqual(manifest.map(({ key = '' }) => key), ['upload', 'saved']);
    const [{ url = '' } = {}] = manifest;
    const imageResponse = await get(url, {}, bearer);
    assertStatus(imageResponse, 200);
    assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), Buffer.from(await file.arrayBuffer()));

    const [job = {}] = jobs;

    await sendBatch(job);

    assert.match(delivered, /<ol start="0">/);
    assert.match(delivered, /float:right[^>]+><img src="cid:[^"]+" alt="Studio"/);
    const status = await get(statusUrl, { summary: '1' }, bearer);
    const { state: complete = '', accepted = 0 } = await status.json();

    assert.deepEqual([complete, accepted], ['completed', 1]);
});

test('v1 Preview and Send reject oversized rendered content before saving or queueing a mailing', async (t) => {
    const { post = false, database = {}, message = {} } = await fixture(t, 1, {
        enqueueMailing() { assert.fail('Over-budget content must not be queued'); }
    });
    const content = portableBody(bodyBlock(bodySpan('&'.repeat(19200))));
    const { endpoint = '', input = {} } = portableRequest(message, content);

    const preview = await post(`${endpoint}/preview`, input);
    const send = await post(endpoint, { ...input, audience: { mode: 'active_confirmed' } });

    await Promise.all([preview, send].map(async (response) => {
        assertStatus(response, 400);
        const { error = '', code = '', field = '' } = await response.json();

        assert.match(error, /formatted message is too large/);
        assert.deepEqual([code, field], ['invalid_content', 'content.blocks']);
    }));

    const { rows = [] } = await database.query('SELECT id FROM mailings');
    assert.deepEqual(rows, []);
});

test('v1 rejects edits to a saved send intent and retries queue failure with the same mailing', async (t) => {
    let attempts = 0;
    const { post = false, get = false, database = {}, message = {} } = await fixture(t, 1, {
        enqueueMailing() {
            attempts += 1;

            if (attempts === 1) throw new Error('Queue unavailable');
        }
    });
    const { id = '', list_id: listId = '' } = message;
    const { rows: [{ id: recipientId = '' } = {}] = [] } = await database.query('SELECT id FROM recipients');
    const { endpoint = '', input = {} } = portableRequest(message, portableBody(bodyBlock(bodySpan('Doors open at seven.'))));
    const audience = selected(recipientId);
    const request = { ...input, audience };
    const response = await post(endpoint, request);

    assertStatus(response, 503);
    const { code = '', id: savedId = '', status_url: url = '' } = await response.json();
    assert.deepEqual([code, savedId], ['queue_unavailable', id]);

    const pending = await get(url);
    const { state = '' } = await pending.json();
    assert.equal(state, 'awaiting_queue');

    const attention = async () => {
        const { lists: [{ attention_mailing_id: mailingId = '' } = {}] = [] } = await (await get('/api/v1/lists')).json();

        return mailingId;
    };
    assert.equal(await attention(), '');
    await database.query('UPDATE mailings SET created_at = unixepoch() - 301 WHERE id = ?', [id]);
    assert.equal(await attention(), id);

    await database.query("UPDATE recipients SET status = 'pending' WHERE id = ?", [recipientId]);
    assertStatus(await post(endpoint, { ...request, id: randomUUID() }), 409);
    assertStatus(await post(endpoint, { ...request, audience: { mode: 'active_confirmed' } }), 409);
    assertStatus(await post(endpoint, { ...request, content: portableBody(bodyBlock(bodySpan('Edited.'))) }), 409);
    assertStatus(await post(endpoint, { audience, ...input, list_id: randomUUID() }), 202);
    assert.equal(attempts, 2);
    assert.equal(await attention(), '');

    const { rows = [] } = await database.query('SELECT mailing_id, recipient_id FROM deliveries WHERE mailing_id = ?', [id]);
    assert.deepEqual(rows, [{ mailing_id: id, recipient_id: recipientId }]);
    const { rows: archived = [] } = await database.query('SELECT list_id FROM mailings WHERE id = ?', [id]);
    assert.deepEqual(archived, [{ list_id: listId }]);
});

test('v1 reports an uncertain final SMTP outcome as paused in Send and Activity', async (t) => {
    let job = {};
    let publications = 0;
    const { post = false, get = false, message = {}, service: { sendBatch = false } = {} } = await fixture(t, 1, {
        enqueueMailing(value) {
            job = value;
            publications += 1;
        },
        deliver() { throw smtpError('Connection ended', { code: 'ETIMEDOUT', timeoutType: 'SOCKET_TIMEOUT', command: 'DATA' }); }
    });
    const { id = '' } = message;
    const { endpoint = '', input = {} } = portableRequest(message, portableBody(bodyBlock(bodySpan('An announcement'))));
    const request = { ...input, audience: { mode: 'active_confirmed' } };
    const url = `${endpoint}/${id}`;
    assertStatus(await post(endpoint, request), 202);
    const { notice = '' } = await sendBatch(job);
    assert.match(notice, /without a delivery result/);

    const detail = await get(url, { summary: '1' });
    const { state = '', unknown = 0, remaining = 0 } = await detail.json();
    assert.deepEqual([state, unknown, remaining], ['paused', 1, 0]);
    const { lists: [{ attention_mailing_id: attentionId = '' } = {}] = [] } = await (await get('/api/v1/lists')).json();
    assert.equal(attentionId, id);
    const page = await get(endpoint);
    const { mailings: [{ state: archived = '' } = {}] = [] } = await page.json();
    assert.equal(archived, 'paused');
    const replay = await post(endpoint, request);
    assertStatus(replay, 200);
    assert.deepEqual(await replay.json(), { id, state: 'paused', status_url: url });
    assert.equal(publications, 1);
});

test('v1 reports a restored final in-flight delivery as paused without a saved notice', async (t) => {
    let publications = 0;
    const { post = false, get = false, database = {}, message = {} } = await fixture(t, 1, {
        enqueueMailing() { publications += 1; }
    });
    const { id = '' } = message;
    const { endpoint = '', input = {} } = portableRequest(message, portableBody(bodyBlock(bodySpan('An announcement'))));
    const request = { ...input, audience: { mode: 'active_confirmed' } };
    const url = `${endpoint}/${id}`;
    assertStatus(await post(endpoint, request), 202);
    await database.query("UPDATE deliveries SET status = 'sending' WHERE mailing_id = ?", [id]);

    const backup = await new Response(exportBackup(database)).json();
    await purgeDatabase(database);
    await restoreBackup(database, backup);

    const detail = await get(url, { summary: '1' });
    const { state = '', notice = 'missing', unknown = 0, remaining = 0 } = await detail.json();
    assert.deepEqual([state, notice, unknown, remaining], ['paused', '', 1, 0]);
    const page = await get(endpoint);
    const { mailings: [{ state: archived = '', notice: archivedNotice = 'missing' } = {}] = [] } = await page.json();
    assert.deepEqual([archived, archivedNotice], ['paused', '']);
    const replay = await post(endpoint, request);
    assertStatus(replay, 200);
    assert.deepEqual(await replay.json(), { id, state: 'paused', status_url: url });
    assert.equal(publications, 1);
});

test('The event publisher retries the configured audience and finds the archived publication', async (t) => {
    const { config = {}, database = {}, message = {}, post = false, get = false } = await fixture(t, 4, { enqueueMailing() {} });
    const { id = '', list_id: listId = '' } = message;
    const { origin = '' } = config;
    const token = 'test-only-event-publisher-secret';
    const publisherConfig = readConfig({
        APP_ORIGIN: origin, ADMIN_PASSWORD: 'test-owner-password', APP_SECRET: 'local-test-only-background-mailing-secret',
        MAIL_SENDERS: JSON.stringify({ [sender]: 'test' }), MAIL_REPLY_FORWARDERS: JSON.stringify([replyTo]),
        EVENT_PUBLISHER_LIST_ID: listId, EVENT_PUBLISHER_TOKEN: token
    });
    let jobs = [];
    let received = [];
    const transportFactory = () => ({
        sendMail(mail) {
            received = [...received, firstRecipient(mail)];

            return acceptMail(mail);
        },
        close() {}
    });
    const service = createService(database, publisherConfig, transportFactory);
    const handler = createHandler({
        database, config: publisherConfig, service,
        enqueueMailing(job) {
            jobs = [...jobs, job];

            if (jobs.length === 1) throw new Error('Queue unavailable');
        }
    });
    const call = (path, payload = {}, bearer = token) => handler(new Request(new URL(path, origin), {
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
        ...(Object.keys(payload).length ? { method: 'POST', body: JSON.stringify(payload) } : {})
    }));
    const recipientId = async (email) => {
        const { rows: [{ id: recipient = '' } = {}] = [] } = await database.query(
            'SELECT r.id FROM recipients r JOIN emails e ON e.id = r.email_id WHERE e.address = ?', [email]);

        return recipient;
    };
    const pending = await recipientId('member1@example.test');
    const inactive = await recipientId('member2@example.test');
    const leaves = await recipientId('member3@example.test');

    await database.query("UPDATE recipients SET status = 'pending' WHERE id = ?", [pending]);
    await database.query('INSERT INTO inactive_recipients (recipient_id) VALUES (?)', [inactive]);
    const managerMailing = randomUUID();
    const { file = false } = await losslessUpload(post, managerMailing);
    assertStatus(await post('create-mailing', multipartMessage({ ...message, id: managerMailing, html: '<p><img data-image="0"></p>' }, [file])), 202);
    const { rows: [{ id: managerImage = '' } = {}] = [] } = await database.query('SELECT id FROM mailing_attachments WHERE mailing_id = ?', [managerMailing]);

    const content = portableBody(bodyBlock(bodySpan('Doors open at seven.')));
    const { endpoint = '', input = {} } = portableRequest(message, content);
    const request = { ...input, audience: { mode: 'active_confirmed' }, source: eventSource };
    const lookup = `${endpoint}?source_system=events&publication_id=publish-42`;

    const savedImage = `${endpoint}/${managerMailing}/attachments/${managerImage}`;
    assertStatus(await get(savedImage), 200);
    assertStatus(await call(savedImage), 404);
    const imageRequest = { ...request, content: portableBody(bodyBlock(bodyImage('poster'))), assets: [{ key: 'poster', attachment_id: managerImage }] };
    assertStatus(await call(endpoint, imageRequest), 404);
    assert.equal(jobs.length, 0);
    assertStatus(await call(lookup, {}, 'wrong-key'), 401);
    assertStatus(await call(v1Mailings(randomUUID()), request), 403);
    assertStatus(await call(`${endpoint}/preview`, request), 403);
    assertStatus(await call(`/api/v1/lists/${listId}/images/prepare`, request), 403);
    assertStatus(await call(`${endpoint}/${id}/resume`, request), 403);
    assertStatus(await call(endpoint, { ...request, audience: selected(leaves) }), 403);
    assertStatus(await call(endpoint, { ...request, source: { ...eventSource, url: 'javascript:alert(1)' } }), 400);
    assertStatus(await call(endpoint, { ...request, source: { ...eventSource, publication_id: '' } }), 400);

    const first = await call(endpoint, request);
    assertStatus(first, 503);
    const { id: saved = '', status_url: statusUrl = '' } = await first.json();
    assert.equal(saved, id);
    const found = await call(lookup);
    assertStatus(found, 200);
    const { mailings = [] } = await found.json();

    assert.equal(mailings.length, 1);
    const [{ id: foundId = '', total = 0, source = {}, state = '' } = {}] = mailings;
    assert.deepEqual({ id: foundId, total, source, state }, { id, total: 2, source: eventSource, state: 'awaiting_queue' });
    const detail = await call(statusUrl);
    assertStatus(detail, 200);
    const { content: archivedContent = false } = await detail.json();
    assert.deepEqual(archivedContent, content);
    assertStatus(await call(`${statusUrl}/deliveries`), 403);
    assertStatus(await call('/api/v1/lists'), 401);

    await database.query("UPDATE recipients SET status = 'confirmed' WHERE id = ?", [pending]);
    const { rows: [membership = {}] = [] } = await database.query('SELECT id, email_id, list_id FROM recipients WHERE id = ?', [leaves]);
    assertStatus(await post('unsubscribe', { token: unsubscribeToken(config, membership), scope: 'list' }), 200);
    assertStatus(await call(endpoint, { ...request, source: { ...eventSource, publication_id: 'publish-43' } }), 409);
    const retry = await call(endpoint, request);
    assertStatus(retry, 202);
    const { id: retried = '' } = await retry.json();
    assert.equal(retried, id);
    assert.equal(jobs.length, 2);
    const [firstJob = {}, retriedJob = {}] = jobs;
    assert.deepEqual(retriedJob, firstJob);
    await service.sendBatch(retriedJob);
    assert.deepEqual(received, ['member0@example.test']);
    const { accepted = 0, skipped = 0 } = await (await call(statusUrl)).json();
    assert.deepEqual([accepted, skipped], [1, 1]);
    const completed = await call(endpoint, request);
    assertStatus(completed, 200);
    assert.deepEqual(await completed.json(), { id, state: 'completed', status_url: statusUrl });
    assert.equal(jobs.length, 2);

    const pausedId = randomUUID();
    const pausedInput = { ...request, id: pausedId, source: { ...eventSource, publication_id: 'publish-43' } };
    const another = await call(endpoint, pausedInput);
    assertStatus(another, 202);
    const revoked = createService(database, { ...publisherConfig, publisherToken: '' }, transportFactory);
    const { notice = '' } = await revoked.sendBatch(jobs.at(-1));
    assert.match(notice, /event publisher can no longer send/);
    assert.deepEqual(received, ['member0@example.test']);
    const pausedUrl = `${endpoint}/${pausedId}`;
    const pausedReplay = await call(endpoint, pausedInput);
    assertStatus(pausedReplay, 200);
    assert.deepEqual(await pausedReplay.json(), { id: pausedId, state: 'paused', status_url: pausedUrl });
    assertStatus(await call(`${pausedUrl}/resume`, pausedInput), 403);
    assert.equal(jobs.length, 3);
    assertStatus(await post(`${pausedUrl}/resume`, {}, { bodyless: true }), 202);
});

test('v1 restores older and current backup files through the dashboard flow on scratch SQLite', async (t) => {
    const { database = {}, post = false, get = false, message = {} } = await fixture(t, 1, { enqueueMailing() {} });
    const { id = '', list_id: listId = '' } = message;
    await database.query('INSERT INTO private_list_rosters (list_id) VALUES (?)', [listId]);
    const { file = false, proof = '' } = await losslessUpload(post, id);
    const body = portableBody({ ...bodyBlock(bodySpan('Arrive early'), bodyImage('poster')), listItem: 'number', listStart: { number: -2 } });
    const { endpoint = '', input = {} } = portableRequest(message, body, [{ key: 'poster', upload_index: 0, proof }]);

    assertStatus(await post(endpoint, multipartMessage({ ...input, audience: { mode: 'active_confirmed' }, source: eventSource }, [file])), 202);

    const downloaded = await get(backupExportPath);
    assertStatus(downloaded, 200);
    const { headers = new Headers() } = downloaded;
    assert.equal(headers.get('content-disposition'), 'attachment; filename="seshets-lists-backup.json"');
    const archive = await downloaded.json();

    await purgeDatabase(database);
    assertStatus(await post('/api/v1/backups/restore', archive), 200);

    const { rows: [{ content = '', asset_keys: keys = '', html = '' } = {}] = [] } = await database.query(`SELECT p.content, p.asset_keys, h.html FROM mailing_portable_text p
        JOIN mailing_html h ON h.mailing_id = p.mailing_id WHERE p.mailing_id = ?`, [id]);

    assert.deepEqual(JSON.parse(content), body);
    assert.deepEqual(JSON.parse(keys), ['poster']);
    assert.match(html, /<ol start="-2">/);

    const { tables: { mailing_portable_text: portable = [], mailing_sources: sources = [], private_list_rosters: privateRosters = [], ...legacyTables } = {}, ...header } = archive;
    assert.equal(portable.length, 1);
    assert.equal(sources.length, 1);
    assert.deepEqual(privateRosters, [{ list_id: listId }]);
    const write = async (method, path, payload = {}) => {
        const response = await post(path, payload, { method, bodyless: !Object.keys(payload).length });

        assertStatus(response, 200);

        return response.json();
    };
    let progress = '';
    const notify = (message = '') => { progress = message; };
    const restoreFile = backup => restoreBackupFile(new File([JSON.stringify(backup)], 'backup.json'), write, notify);

    await purgeDatabase(database);
    const { restored: { lists = 0, recipients = 0, mailings = 0 } = {} } = await restoreFile({ ...header, tables: legacyTables });
    assert.deepEqual([lists, recipients, mailings], [1, 1, 1]);
    assert.equal(progress, 'Applying the backup…');
    const archived = await get(`${endpoint}/${id}`, { rendered: '1' });
    assertStatus(archived, 200);
    const { rendered: { html: oldHtml = '' } = {}, assets: [{ url = '' } = {}] = [] } = await archived.json();
    assert.match(oldHtml, /data-image="0"/);
    const restoredImage = await get(url);
    assertStatus(restoredImage, 200);
    assert.deepEqual(await restoredImage.arrayBuffer(), await file.arrayBuffer());

    await purgeDatabase(database);
    await restoreFile(archive);
    const { rows: [{ content: staged = '', asset_keys: stagedKeys = '' } = {}] = [] }
        = await database.query('SELECT content, asset_keys FROM mailing_portable_text WHERE mailing_id = ?', [id]);

    assert.deepEqual(JSON.parse(staged), body);
    assert.deepEqual(JSON.parse(stagedKeys), ['poster']);
    const { rows: restoredSources = [] } = await database.query('SELECT * FROM mailing_sources');
    assert.deepEqual(restoredSources, [{ mailing_id: id, ...eventSource }]);
    const { rows: restoredPrivacy = [] } = await database.query('SELECT * FROM private_list_rosters');
    assert.deepEqual(restoredPrivacy, privateRosters);
});

test('v1 archive pages through legacy mailings and keeps attachment and delivery access scoped to the mailing', async (t) => {
    const { config = {}, post = false, get = false, database = {}, message = {} } = await fixture(t, 1, { enqueueMailing() {} });
    const { id = '', list_id: listId = '', body = '' } = message;
    const otherMailing = randomUUID();
    const attachmentId = randomUUID();
    const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } }).png().toBuffer();
    const markup = '<p>Before <img data-image="0" data-href="https://example.test/poster" alt="Poster"> after.</p>';

    assertStatus(await post('create-mailing', message), 202);
    assertStatus(await post('create-mailing', multipartMessage({ ...message, id: otherMailing, html: markup },
        [new File([image], 'poster.png', { type: 'image/png' })])), 202);
    const { rows: [{ id: savedImage = '' } = {}] = [] } = await database.query(
        'SELECT id FROM mailing_attachments WHERE mailing_id = ?', [otherMailing]);
    await database.query('UPDATE mailing_attachments SET id = ? WHERE id = ?', [attachmentId, savedImage]);
    await database.query('UPDATE mailings SET created_at = 1700000000');

    const collection = v1Mailings(listId);
    const firstPage = await get(collection, { limit: '1' });
    assertStatus(firstPage, 200);
    const { mailings: [{ id: firstId = '', total = 0 } = {}] = [], next_cursor: cursor = '' } = await firstPage.json();
    assert.equal(total, 1);
    assert.ok(cursor);
    const anotherPage = await get(collection, { limit: '1', cursor });
    const { mailings: [{ id: secondId = '' } = {}] = [], next_cursor: last = '' } = await anotherPage.json();
    assert.deepEqual(new Set([firstId, secondId]), new Set([id, otherMailing]));
    assert.equal(last, '');
    assertStatus(await get(collection, { cursor: 'bad cursor' }), 400);

    const plain = await get(`${collection}/${id}`, { rendered: '1' });
    assertStatus(plain, 200);
    const { rendered = {}, ...plainDetail } = await plain.json();
    const { html: legacyHtml = '', text = '' } = rendered;
    assert.equal(legacyHtml, null);
    assert.equal(text, body);
    assert.equal(Object.hasOwn(plainDetail, 'content'), false);

    const legacy = await get('/api/mail', {
        v1_mailing: 'detail', v1_mailing_list: listId, v1_mailing_id: otherMailing, rendered: '1'
    });
    assertStatus(legacy, 200);
    const { rendered: { html = '' } = {}, assets: [asset = {}] = [] } = await legacy.json();
    const { id: assetId = '', key = '', url = '' } = asset;
    assert.match(html, /data-href="https:\/\/example\.test\/poster"/);
    assert.deepEqual([assetId, key], [attachmentId, attachmentId]);

    const downloads = await get(url);
    assertStatus(downloads, 200);
    assert.equal(downloads.headers.get('Content-Type'), 'image/png');
    assertStatus(await get(`${collection}/${id}/attachments/${attachmentId}`), 404);
    const report = await get(`${collection}/${id}/deliveries`);
    assertStatus(report, 200);
    assert.deepEqual(await report.json(), { deliveries: [{ email: 'member0@example.test', status: 'pending' }] });

    const otherList = await post('save-list', {
        name: 'Another list', description: 'Cross-list check', sender_email: sender, reply_to: replyTo
    });
    const { id: otherListId = '' } = await otherList.json();
    const wrongCollection = v1Mailings(otherListId);
    assertStatus(await get(`${wrongCollection}/${id}/deliveries`), 404);
    assertStatus(await get(`${wrongCollection}/${otherMailing}`), 404);
    assertStatus(await get(`${wrongCollection}/${otherMailing}/attachments/${attachmentId}`), 404);
    assertStatus(await get(collection, {}, ''), 401);

    const admin = { id: randomUUID(), session_version: randomUUID() };
    const { id: adminId = '', session_version: version = '' } = admin;
    await database.query(`INSERT INTO admin_accounts (id, email, name, session_version, password_hash)
        VALUES (?, 'archive-reader@example.test', 'Archive reviewer', ?, 'fixture-hash')`, [adminId, version]);

    const bearer = adminSessionToken(config, admin);
    assertStatus(await get(collection, {}, bearer), 403);
    assertStatus(await get(`${collection}/${id}/deliveries`, {}, bearer), 403);
    assertStatus(await get(url, {}, bearer), 403);
    assertStatus(await post('save-list-team', { id: listId, coadmins: [adminId] }), 200);
    assertStatus(await get(collection, {}, bearer), 200);
});

test('an unsubscribe during SMTP cannot leave a detached delivery pending after a temporary refusal', async (t) => {
    let job;
    let calls = 0;
    const { promise: started = false, resolve: signal = false } = Promise.withResolvers();
    const { promise: waiting = false, resolve: release = false } = Promise.withResolvers();
    const { post = false, message = {}, database = {}, service: { sendBatch = false } = {} } = await fixture(t, 2, {
        enqueueMailing: (value) => { job = value; },
        async deliver(mail) {
            calls += 1;

            if (calls > 1) return acceptMail(mail);

            const { headers: { 'List-Unsubscribe': link = '' } = {} } = mail;
            const { searchParams = new URLSearchParams() } = new URL(link.slice(1, -1));
            signal(searchParams.get('token'));
            await waiting;
            throw smtpError('Try later', { responseCode: 451, command: 'RCPT TO' });
        }
    });
    assertStatus(await post('create-mailing', message), 202);
    const sent = sendBatch(job);
    const token = await started;
    assertStatus(await post('unsubscribe', { token, scope: 'list' }), 200);
    release();
    const outcome = await sent;
    const { rows = [] } = await database.query('SELECT status FROM deliveries ORDER BY id');
    assert.deepEqual(rows.map(deliveryStatus), ['skipped', 'accepted']);
    assert.equal(nextBatchDelay(outcome), noBatchDelay);
    await sendBatch(job);
    assert.equal(calls, 2);
});
