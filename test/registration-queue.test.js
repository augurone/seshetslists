import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { createClient } from '@libsql/client';

import { databaseQueries } from '../lib/db.js';
import { deliverQueuedBatch, mailingTopic, runMailingAttempt } from '../lib/mailing-queue.js';
import { restoreLocalEmails } from '../lib/queued-email.js';
import { readConfig, uuidPattern } from '../lib/security.js';
import { createService } from '../lib/service.js';

const schema = await readFile(new URL('../lib/schema.sql', import.meta.url), 'utf8');
const sender = 'sender@example.test';
const replyTo = 'reply@example.test';
const owner = { role: 'owner', primary: true };
const email = 'reader@example.test';
const temporary = { responseCode: 451, response: '451 4.7.1 Try again later' };
const wait = { retryAfterSeconds: 3600 };

const fixture = async (t, failures = [], { unavailable = false } = {}) => {
    const config = readConfig({
        APP_ORIGIN: 'http://localhost:3000',
        ADMIN_PASSWORD: 'test-owner-password',
        APP_SECRET: 'local-test-only-registration-queue-secret',
        MAIL_TRANSPORT: 'smtp',
        MAIL_SENDERS: JSON.stringify({ [sender]: 'test' }),
        MAIL_REPLY_FORWARDERS: JSON.stringify([replyTo])
    });
    const client = createClient({ url: 'file::memory:', concurrency: 1 });
    t.after(() => client.close());
    await client.execute('PRAGMA foreign_keys = ON');
    await client.executeMultiple(schema);
    const database = databaseQueries(client, { local: true });
    let messages = [];
    let jobs = [];
    const enqueueMailing = async (job) => {
        jobs = [...jobs, job];

        if (unavailable) throw new Error('Unavailable');
    };
    const transportFactory = () => ({
        sendMail(message) {
            const { envelope: { to = [] } = {} } = message;
            const { [messages.length]: failure = false } = failures;

            messages = [...messages, message];

            if (failure) throw failure;

            return { accepted: to, response: '250 2.0.0 OK queued as ABC123', messageId: '<test@example.test>' };
        },
        close() {}
    });
    const service = createService(database, config, transportFactory, { enqueueMailing });
    const createList = name => service.saveList({ name, description: 'Test list', sender_email: sender, reply_to: replyTo, public_signup: true }, owner);
    const { id: listId = '' } = await createList('News');
    const latest = () => jobs.at(-1);
    const invite = async (list = listId) => {
        const { id = '', delivery = '' } = await service.invite({ list_id: list, email }, owner);
        assert.equal(delivery, 'queued');
        const job = latest();
        const { jobId = '' } = job;
        assert.match(jobId, uuidPattern);
        assert.deepEqual(job, { kind: 'registration', id, jobId });

        return job;
    };
    const report = async () => {
        const { events = [] } = await service.registrationMail(owner);

        return events;
    };
    const statuses = async () => (await report()).map(({ status = '' }) => status);
    const elapse = ({ jobId = '' }) => database.query('UPDATE registration_jobs SET retry_at = unixepoch() - 1 WHERE id = ? AND retry_at IS NOT NULL', [jobId]);
    const allowResend = ({ id = '' }) => database.query('UPDATE recipients SET invited_at = unixepoch() - 301 WHERE id = ?', [id]);
    const count = () => messages.length;
    const lastMessage = () => messages.at(-1);

    return { service, database, createList, listId, latest, invite, report, statuses, elapse, allowResend, count, lastMessage };
};

test('a signup queues only identifiers, then a temporary SMTP failure schedules one delayed delivery with its own receipt', async (t) => {
    const { service = {}, database = {}, listId = '', latest, report, statuses, elapse, count } = await fixture(t, [temporary]);
    assert.deepEqual(await service.subscribe({ list_id: listId, email }), { submitted: true });
    const job = latest();
    const { id = '', jobId = '' } = job;
    assert.match(id, uuidPattern);
    assert.match(jobId, uuidPattern);
    assert.deepEqual(job, { kind: 'registration', id, jobId });
    assert.equal(count(), 0);
    assert.deepEqual(await statuses(), ['queued']);

    let published = [];
    const { sendBatch } = service;
    await deliverQueuedBatch(job, 'first', sendBatch, (...args) => { published = [...published, args]; });
    assert.deepEqual(published, [[mailingTopic, job, { delaySeconds: 3600, idempotencyKey: `${jobId}:first` }]]);
    const [{ status = '', retry_at: retryAt = 0, smtp_response: reply = '', source = '' } = {}] = await report();
    assert.deepEqual([status, source, reply], ['retry_scheduled', 'signup', '451 4.7.1']);
    const { rows: [{ due = 0, now = 0 } = {}] = [] } = await database.query(
        'SELECT retry_at AS due, unixepoch() AS now FROM registration_jobs WHERE id = ?', [jobId]);
    assert.equal(retryAt, due);
    assert.ok(due > now && due <= now + 3600);
    await service.sendBatch(job);
    assert.equal(count(), 1);
    await elapse(job);
    await Promise.all([service.sendBatch(job), service.sendBatch(job)]);
    assert.deepEqual(await service.sendBatch(job), {});
    assert.equal(count(), 2);
    assert.deepEqual(await statuses(), ['accepted', 'deferred']);
    const [{ retry = false, message_id: reference = '', smtp_response: receipt = '' } = {}, { retry: initial = true } = {}] = await report();
    assert.deepEqual([retry, initial, reference, receipt], [true, false, '<test@example.test>', '250 2.0.0 queued as ABC123']);
    const { rows: [{ total = 0 } = {}] = [] } = await database.query('SELECT count(*) AS total FROM smtp_attempts');
    assert.equal(total, 2);
});

test('registration mail follows attempt time when two invitations run in reverse queue order', async (t) => {
    const { service = {}, database = {}, invite, createList, report } = await fixture(t);
    const first = await invite();
    const { id: other = '' } = await createList('Events');
    const second = await invite(other);
    await service.sendBatch(second);
    await database.query('UPDATE registration_mail_log SET attempted_at = unixepoch() - 60 WHERE list_id = ?', [other]);
    await service.sendBatch(first);
    assert.deepEqual((await report()).map(({ list_name: list = '', status = '' }) => [list, status]), [['News', 'accepted'], ['Events', 'accepted']]);
});

test('a second temporary failure exhausts the retry even if the worker runs again', async (t) => {
    const { service = {}, invite, elapse, count, statuses } = await fixture(t, [temporary, temporary]);
    const job = await invite();
    assert.deepEqual(await service.sendBatch(job), wait);
    await elapse(job);
    assert.deepEqual(await service.sendBatch(job), {});
    assert.deepEqual(await service.sendBatch(job), {});
    assert.deepEqual(await statuses(), ['failed', 'deferred']);
    assert.equal(count(), 2);
});

test('a rejected address does not delay the next invitation from the same sender', async (t) => {
    const rejected = { command: 'DATA', responseCode: 550, response: '550 5.1.1 No such user' };
    const { service = {}, listId = '', invite, latest, count, statuses, lastMessage } = await fixture(t, [rejected]);
    const first = await invite();
    const other = 'other@example.test';
    await service.invite({ list_id: listId, email: other }, owner);
    assert.deepEqual(await service.sendBatch(first), {});
    assert.deepEqual(await service.sendBatch(latest()), {});
    assert.equal(count(), 2);
    assert.deepEqual(lastMessage().envelope.to, [other]);
    assert.deepEqual(await statuses(), ['accepted', 'failed']);
});

test('a recipient quota after DATA defers only that invitation and keeps both receipts', async (t) => {
    const full = { command: 'DATA', responseCode: 452, response: '452 4.2.2 Recipient quota exceeded' };
    const { service = {}, database = {}, listId = '', invite, latest, elapse, count, lastMessage, report } = await fixture(t, [full]);
    const first = await invite();
    const other = 'other@example.test';
    await service.invite({ list_id: listId, email: other }, owner);
    assert.deepEqual(await service.sendBatch(first), wait);
    assert.deepEqual(await service.sendBatch(latest()), {});
    assert.deepEqual(lastMessage().envelope.to, [other]);
    const { rows = [] } = await database.query('SELECT email FROM senders WHERE paused_until IS NOT NULL');
    assert.deepEqual(rows, []);
    await elapse(first);
    assert.deepEqual(await service.sendBatch(first), {});
    assert.equal(count(), 3);
    const history = (await report()).filter(({ email: address = '' }) => address === email);
    assert.deepEqual(history.map(({ status = '', retry = false, smtp_response: reply = '' }) => [status, retry, reply]),
        [['accepted', true, '250 2.0.0 queued as ABC123'], ['deferred', false, '452 4.2.2']]);
});

test('an authenticated sender quota prevents another submission from the same mailbox', async (t) => {
    const quota = { command: 'DATA', responseCode: 452, response: '452 Authenticated user quota exceeded' };
    const { service = {}, listId = '', invite, latest, count } = await fixture(t, [quota]);
    assert.deepEqual(await service.sendBatch(await invite()), wait);
    await service.invite({ list_id: listId, email: 'other@example.test' }, owner);
    assert.deepEqual(await service.sendBatch(latest()), wait);
    assert.equal(count(), 1);
});

test('a permanent sender quota refusal holds subsequent mail without retrying the refused invitation', async (t) => {
    const quota = { command: 'RCPT TO', responseCode: 552, response: '552 5.2.2 Sender mailbox quota exceeded' };
    const { service = {}, database = {}, listId = '', invite, latest, elapse, count, statuses, lastMessage } = await fixture(t, [quota]);
    const first = await invite();
    assert.deepEqual(await service.sendBatch(first), {});
    assert.deepEqual(await statuses(), ['failed']);
    const other = 'other@example.test';
    await service.invite({ list_id: listId, email: other }, owner);
    const next = latest();
    assert.deepEqual(await service.sendBatch(next), wait);
    assert.equal(count(), 1);
    await database.query('UPDATE senders SET paused_until = unixepoch() - 1');
    await elapse(next);
    assert.deepEqual(await service.sendBatch(first), {});
    assert.deepEqual(await service.sendBatch(next), {});
    assert.equal(count(), 2);
    assert.deepEqual(lastMessage().envelope.to, [other]);
});

test('a provider quota pauses the sender and the invitation retries after the pause expires', async (t) => {
    const { service = {}, database = {}, invite, elapse, count, statuses } = await fixture(t, [{ responseCode: 452, response: '452 4.2.2 Quota exceeded' }]);
    const job = await invite();
    assert.deepEqual(await service.sendBatch(job), wait);
    const { rows: [{ paused = 0 } = {}] = [] } = await database.query('SELECT paused_until > unixepoch() AS paused FROM senders WHERE email = ?', [sender]);
    assert.equal(paused, 1);
    await database.query('UPDATE senders SET paused_until = unixepoch() - 1');
    await elapse(job);
    assert.deepEqual(await service.sendBatch(job), {});
    assert.deepEqual(await statuses(), ['accepted', 'deferred']);
    assert.equal(count(), 2);
});

test('local restart recovers queued and delayed jobs without replaying completed messages or switching preview to live mail', async (t) => {
    const { service = {}, database = {}, invite, createList, count, statuses } = await fixture(t, [temporary]);
    const delayed = await invite();
    await service.sendBatch(delayed);
    const { id: done = '' } = await createList('Done');
    await service.sendBatch(await invite(done));
    const { id: preview = '' } = await createList('Preview');
    const pending = await invite(preview);
    await database.query("UPDATE registration_jobs SET preview = 1 WHERE state = 'queued'");
    let recovered = [];
    await restoreLocalEmails(database, { enqueue(job) { recovered = [...recovered, job]; } });
    assert.deepEqual(new Set(recovered), new Set([delayed, pending]));
    const { sendBatch = false } = service;
    await Promise.all(recovered.map(sendBatch));
    assert.equal(count(), 2);
    assert.deepEqual(await statuses(), ['cancelled', 'accepted', 'retry_scheduled']);
});

test('a quota wait is not an SMTP attempt and the first registration deferral still gets one retry', async (t) => {
    const { service = {}, database = {}, invite, elapse, count, report } = await fixture(t, [temporary, temporary]);
    const job = await invite();
    await database.query('UPDATE senders SET paused_until = unixepoch() + 3600');
    assert.deepEqual(await service.sendBatch(job), wait);
    assert.equal(count(), 0);
    await database.query('UPDATE senders SET paused_until = NULL');
    await elapse(job);
    assert.deepEqual(await service.sendBatch(job), wait);
    assert.equal(count(), 1);
    await elapse(job);
    assert.deepEqual(await service.sendBatch(job), {});
    assert.deepEqual(await service.sendBatch(job), {});
    assert.equal(count(), 2);
    const events = await report();
    assert.deepEqual(events.map(({ status = '', retry = false, message_id: id = '' }) => [status, retry, Boolean(id)]),
        [['failed', true, true], ['deferred', false, true], ['deferred', false, false]]);
});

test('a sender pause during an invitation retry preserves the deferred receipt and the retry', async (t) => {
    const { service = {}, database = {}, invite, elapse, count, report } = await fixture(t, [temporary]);
    const job = await invite();
    assert.deepEqual(await service.sendBatch(job), wait);
    const [{ message_id: first = '' } = {}] = await report();
    await elapse(job);
    await database.query('UPDATE senders SET paused_until = unixepoch() + 900');
    const { retryAfterSeconds: delay = 0 } = await service.sendBatch(job);
    assert.ok(delay > 0);
    await database.query('UPDATE senders SET paused_until = NULL');
    await service.sendBatch(job);
    assert.equal(count(), 1);
    await elapse(job);
    await Promise.all([service.sendBatch(job), service.sendBatch(job)]);
    assert.equal(count(), 2);
    const attempts = (await report()).filter(({ message_id: id = '' }) => id);
    assert.ok(first && first !== '<test@example.test>');
    assert.deepEqual(attempts.map(({ status = '', retry = false, message_id: id = '', smtp_response: reply = '' }) => [status, retry, id, reply]),
        [['accepted', true, '<test@example.test>', '250 2.0.0 queued as ABC123'], ['deferred', false, first, '451 4.7.1']]);
});

test('a second quota block stops an invitation without an SMTP submission', async (t) => {
    const { service = {}, database = {}, invite, elapse, count, statuses } = await fixture(t);
    const job = await invite();
    await database.query('UPDATE senders SET paused_until = unixepoch() + 3600');
    assert.deepEqual(await service.sendBatch(job), wait);
    await elapse(job);
    assert.deepEqual(await service.sendBatch(job), {});
    assert.deepEqual(await statuses(), ['failed', 'deferred']);
    assert.equal(count(), 0);
});

test('a full rolling mailbox budget defers an invitation before SMTP and reserves only the actual send', async (t) => {
    const { service = {}, database = {}, invite, elapse, count, statuses } = await fixture(t);
    await database.query(`WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM seq WHERE n < 93)
        INSERT INTO smtp_attempts (sender_email) SELECT ? FROM seq`, [sender]);
    const job = await invite();
    assert.deepEqual(await service.sendBatch(job), wait);
    assert.equal(count(), 0);
    assert.deepEqual(await statuses(), ['retry_scheduled']);
    await database.query('UPDATE smtp_attempts SET attempted_at = unixepoch() - 3601');
    await elapse(job);
    assert.deepEqual(await service.sendBatch(job), {});
    assert.equal(count(), 1);
    assert.deepEqual(await statuses(), ['accepted', 'deferred']);
    const { rows: [{ total = 0 } = {}] = [] } = await database.query('SELECT count(*) AS total FROM smtp_attempts');
    assert.equal(total, 94);
});

[
    ['recipient rejection', { responseCode: 550, response: '550 5.1.1 Address rejected', command: 'RCPT TO' }, 'failed'],
    ['permanent mailbox rejection', { responseCode: 552, response: '552 5.2.2 Quota exceeded', command: 'RCPT TO' }, 'failed'],
    ['permanent policy refusal', { responseCode: 550, response: '550 5.7.1 Policy refusal' }, 'failed'],
    ['mailbox login failure', { code: 'EAUTH' }, 'failed'],
    ['uncertain SMTP result', { code: 'ETIMEDOUT', timeoutType: 'SOCKET_TIMEOUT' }, 'unknown']
].forEach(([label = '', failure = {}, result = '']) => {
    test(`registration is never retried after ${label}`, async (t) => {
        const { service = {}, invite, count, statuses } = await fixture(t, [failure]);
        const job = await invite();
        assert.deepEqual(await service.sendBatch(job), {});
        assert.deepEqual(await service.sendBatch(job), {});
        assert.deepEqual(await statuses(), [result]);
        assert.equal(count(), 1);
    });
});

test('approval cancels a queued invitation without cancelling a second list for the same address', async (t) => {
    const { service = {}, createList, listId = '', invite, count, statuses, lastMessage } = await fixture(t);
    const first = await invite();
    const { id = '' } = first;
    const { id: secondList = '' } = await createList('Events');
    const second = await invite(secondList);
    await service.approveMembership({ list_id: listId, id }, owner);
    assert.deepEqual(await service.sendBatch(first), {});
    assert.deepEqual(await service.sendBatch(second), {});
    assert.equal(count(), 1);
    const { subject = '', envelope: { to = [] } = {} } = lastMessage();
    assert.match(subject, /Events/);
    assert.deepEqual(to, [email]);
    assert.deepEqual(await statuses(), ['accepted', 'cancelled']);
});

test('removing a membership cancels its scheduled retry and anonymizes the report', async (t) => {
    const { service = {}, listId = '', invite, elapse, count, report } = await fixture(t, [temporary]);
    const job = await invite();
    const { id = '' } = job;
    assert.deepEqual(await service.sendBatch(job), wait);
    await service.removeRecipient({ list_id: listId, id }, owner);
    await elapse(job);
    assert.deepEqual(await service.sendBatch(job), {});
    const [{ status = '', email: removed = '' } = {}] = await report();
    assert.equal(removed, null);
    assert.deepEqual([status, count()], ['cancelled', 1]);
});

['confirm', 'unsubscribe'].forEach((action) => {
    test(`using an earlier ${action} link cancels the pending resend retry`, async (t) => {
        const { service = {}, invite, allowResend, lastMessage, elapse, count, statuses } = await fixture(t, [false, temporary]);
        const initial = await invite();
        await service.sendBatch(initial);
        const { text = '' } = lastMessage();
        const links = text.split('\n').filter(line => line.startsWith('http://')).map(line => new URL(line));
        const { pathname = '', searchParams = new URLSearchParams() } = links.find(({ pathname: path = '' }) => path.startsWith(`/${action}`)) ?? {};
        await allowResend(initial);
        const resend = await invite();
        assert.deepEqual(await service.sendBatch(resend), wait);

        if (action === 'confirm') await service.confirm(pathname.split('/').at(-1), '127.0.0.1');

        if (action === 'unsubscribe') await service.unsubscribe(searchParams.get('token'));

        await elapse(resend);
        assert.deepEqual(await service.sendBatch(resend), {});
        assert.deepEqual(await statuses(), ['cancelled', 'accepted']);
        assert.equal(count(), 2);
    });
});

test('a new invitation supersedes a delayed retry for the same membership', async (t) => {
    const { service = {}, invite, allowResend, count, elapse, statuses } = await fixture(t, [temporary]);
    const stale = await invite();
    assert.deepEqual(await service.sendBatch(stale), wait);
    await allowResend(stale);
    const replacement = await invite();
    await elapse(stale);
    assert.deepEqual(await service.sendBatch(stale), {});
    assert.equal(count(), 1);
    assert.deepEqual(await service.sendBatch(replacement), {});
    assert.deepEqual(await statuses(), ['accepted', 'cancelled']);
    assert.equal(count(), 2);
});

test('an initial queue publication failure is reported and a late callback cannot send the failed job', async (t) => {
    const { service = {}, invite, latest, statuses, count } = await fixture(t, [], { unavailable: true });
    await assert.rejects(invite(), { status: 503 });
    assert.deepEqual(await statuses(), ['failed']);
    assert.deepEqual(await service.sendBatch(latest()), {});
    assert.equal(count(), 0);
});

test('redelivery recovers a failed delayed publication without repeating the first SMTP attempt', async (t) => {
    const { service: { sendBatch = false, noteQueueFailure = false } = {}, invite, count, statuses, elapse } = await fixture(t, [temporary]);
    const job = await invite();
    let publications = 0;
    const publish = (topic, payload, { delaySeconds = 0, idempotencyKey = '' } = {}) => {
        assert.match(idempotencyKey, /:original$/);
        assert.equal(topic, mailingTopic);
        assert.deepEqual(payload, job);
        assert.equal(delaySeconds, 3600);
        publications += 1;
        throw new Error('Delayed publication failed');
    };
    const run = delivery => runMailingAttempt(job, delivery, () => deliverQueuedBatch(job, 'original', sendBatch, publish), noteQueueFailure);
    await assert.rejects(run(1), /Delayed publication failed/);
    assert.deepEqual(await statuses(), ['retry_scheduled']);
    assert.equal(count(), 1);
    await elapse(job);
    await run(2);
    // Even a delayed message that actually made it through must now be harmless.
    await run(1);
    assert.equal(publications, 1);
    assert.equal(count(), 2);
    assert.deepEqual(await statuses(), ['accepted', 'deferred']);
});

test('a worker losing its result after SMTP cannot replay a stale sending claim', async (t) => {
    const { service: { sendBatch = false, noteQueueFailure = false } = {}, database = {}, invite, count, statuses } = await fixture(t);
    const job = await invite();
    const run = delivery => runMailingAttempt(job, delivery, () => sendBatch(job), noteQueueFailure);
    await database.query(`CREATE TRIGGER lose_receipt BEFORE UPDATE OF status ON registration_mail_log
        WHEN NEW.status = 'accepted' BEGIN SELECT RAISE(ABORT, 'Receipt write failed'); END`);
    await assert.rejects(run(1), /Receipt write failed/);
    await database.query('DROP TRIGGER lose_receipt');
    assert.deepEqual(await statuses(), ['sending']);
    await database.query('UPDATE registration_mail_log SET attempted_at = unixepoch() - 121');
    await run(2);
    await run(1);
    assert.deepEqual(await statuses(), ['unknown']);
    assert.equal(count(), 1);
});

test('revoking the inviting manager before a delayed retry cancels the invitation', async (t) => {
    const { service = {}, listId = '', database = {}, latest, elapse, count, statuses } = await fixture(t, [temporary]);
    const id = randomUUID();
    await database.query(`INSERT INTO admin_accounts (id, email, name, password_hash, session_version)
        VALUES (?, 'manager@example.test', 'Manager', 'test', ?)`, [id, randomUUID()]);
    await service.saveListTeam({ id: listId, admin_id: id }, owner);
    await service.invite({ list_id: listId, email }, { role: 'admin', id });
    const job = latest();
    assert.deepEqual(await service.sendBatch(job), wait);
    await service.saveListTeam({ id: listId, admin_id: '' }, owner);
    await elapse(job);
    assert.deepEqual(await service.sendBatch(job), {});
    assert.deepEqual(await statuses(), ['cancelled']);
    assert.equal(count(), 1);
});

test('closing public signup before a delayed retry cancels that signup email', async (t) => {
    const { service = {}, listId = '', latest, elapse, count, statuses } = await fixture(t, [temporary]);
    await service.subscribe({ list_id: listId, email });
    const job = latest();
    assert.deepEqual(await service.sendBatch(job), wait);
    await service.saveList({ id: listId, name: 'News', description: 'Test list', sender_email: sender, reply_to: replyTo, public_signup: false }, owner);
    await elapse(job);
    assert.deepEqual(await service.sendBatch(job), {});
    assert.deepEqual(await statuses(), ['cancelled']);
    assert.equal(count(), 1);
});

test('an exhausted queue error retains the original deferral receipt for the owner', async (t) => {
    const { service: { sendBatch = false, noteQueueFailure = false } = {}, invite, report, count } = await fixture(t, [temporary]);
    const job = await invite();
    const publish = (topic, payload, { delaySeconds = 0, idempotencyKey = '' } = {}) => {
        assert.match(idempotencyKey, /:original$/);
        assert.equal(topic, mailingTopic);
        assert.deepEqual(payload, job);
        assert.ok(delaySeconds > 0);
        throw new Error('Publisher unavailable');
    };
    const run = delivery => runMailingAttempt(job, delivery, () => deliverQueuedBatch(job, 'original', sendBatch, publish), noteQueueFailure);

    await assert.rejects(run(1), /Publisher unavailable/);
    await run(2);
    await run(3);
    const [{ status = '', detail = '', smtp_response: response = '' } = {}] = await report();
    assert.equal(status, 'failed');
    assert.match(detail, /queue/i);
    assert.equal(response, '451 4.7.1');
    assert.equal(count(), 1);
});
