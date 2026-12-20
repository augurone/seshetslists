import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { createClient } from '@libsql/client';

import { createAccounts } from '../lib/accounts.js';
import { databaseQueries } from '../lib/db.js';
import { createHandler } from '../lib/handler.js';
import { readConfig, uuidPattern } from '../lib/security.js';
import { createService } from '../lib/service.js';

const schema = await readFile(new URL('../lib/schema.sql', import.meta.url), 'utf8');
const sender = 'sender@example.test';
const reply = 'reply@example.test';
const owner = { role: 'owner', primary: true };
const email = 'admin@example.test';
const name = 'Invited admin';
const deferred = { responseCode: 451, response: '451 4.7.1 Try later' };
const wait = { retryAfterSeconds: 3600 };

const fixture = async (t, { failures = [], preview = false, beforeResult } = {}) => {
    const config = readConfig({
        APP_ORIGIN: 'http://localhost:3000', ADMIN_PASSWORD: 'test-owner-password',
        APP_SECRET: 'local-account-email-queue-test-secret',
        MAIL_TRANSPORT: preview ? 'preview' : 'smtp',
        MAIL_SENDERS: JSON.stringify({ [sender]: 'test' }), MAIL_REPLY_FORWARDERS: JSON.stringify([reply])
    });
    const client = createClient({ url: 'file::memory:', concurrency: 1 });
    t.after(() => client.close());
    await client.execute('PRAGMA foreign_keys = ON');
    await client.executeMultiple(schema);
    const database = databaseQueries(client, { local: true });
    let jobs = [];
    let messages = [];
    const enqueueMailing = (job) => { jobs = [...jobs, job]; };
    const transportFactory = () => ({
        async sendMail(message) {
            const { envelope: { to = [] } = {} } = message;
            const { [messages.length]: failure = false } = failures;

            messages = [...messages, message];

            if (typeof beforeResult === 'function') await beforeResult(messages.length);

            if (failure) throw failure;

            return { accepted: to, response: '250 2.0.0 OK queued as A123', messageId: '<admin@example.test>' };
        },
        close() {}
    });
    const service = createService(database, config, transportFactory, { enqueueMailing });
    const accounts = createAccounts(database, config, enqueueMailing);
    const current = () => {
        const job = jobs.at(-1);
        const { id = '', jobId = '' } = job;

        assert.match(id, uuidPattern);
        assert.match(jobId, uuidPattern);
        assert.deepEqual(job, { kind: 'account', id, jobId });

        return job;
    };
    const invite = async () => {
        const { id = '', delivery = '' } = await accounts.invite({ name, email }, owner);
        assert.equal(delivery, 'queued');
        const job = current();
        const { id: target = '' } = job;
        assert.equal(id, target);

        return job;
    };
    const addAdmin = async (address = email) => {
        const id = randomUUID();
        await database.query(`INSERT INTO admin_accounts (id, email, name, session_version, password_hash)
            VALUES (?, ?, ?, ?, 'active')`, [id, address, name, randomUUID()]);

        return id;
    };
    const reset = async () => {
        assert.deepEqual(await accounts.requestReset(email), { reason: 'email_queued' });

        return current();
    };
    const link = () => {
        const { text = '' } = messages.at(-1);
        const url = text.split('\n').find(line => line.includes('/?action=admin-account&'));
        const { searchParams = new URLSearchParams() } = new URL(url);

        return searchParams.get('token');
    };
    const account = async () => {
        const { rows: [row = {}] = [] } = await database.query(
            'SELECT link_hash, link_expires - unixepoch() AS lifetime FROM admin_accounts WHERE email = ?', [email]);

        return row;
    };
    const count = () => messages.length;
    const elapse = () => database.query('UPDATE account_mail_jobs SET retry_at = unixepoch() - 1 WHERE retry_at IS NOT NULL');

    return { config, accounts, service, database, current, invite, addAdmin, reset, link, account, count, elapse };
};

test('an admin invitation starts its two-day lifetime in the worker and generates one usable link', async (t) => {
    const { accounts = {}, service = {}, database = {}, invite, link, account, count } = await fixture(t);
    const job = await invite();
    assert.equal(count(), 0);
    const { link_hash: before = '' } = await account();
    assert.equal(before, null);
    await Promise.all([service.sendBatch(job), service.sendBatch(job)]);
    assert.equal(count(), 1);
    const { lifetime = 0 } = await account();
    assert.ok(lifetime > 172790 && lifetime <= 172800);
    const token = link();
    assert.deepEqual(await accounts.page(token), { email, name, reset: false });
    const { rows: jobs = [] } = await database.query('SELECT * FROM account_mail_jobs');
    assert.equal(JSON.stringify(jobs).includes(token), false);
    await accounts.setPassword({ token, password: 'first-test-password' });
    await assert.rejects(accounts.page(token), { status: 400 });
    await service.sendBatch(job);
    assert.equal(count(), 1);
});

test('a deferred reset has one fresh one-hour retry and the cooldown starts when requested', async (t) => {
    const { accounts = {}, service = {}, database = {}, addAdmin, reset, current, link, account, count, elapse } = await fixture(t, { failures: [deferred] });
    await addAdmin();
    const job = await reset();
    assert.deepEqual(await accounts.requestReset(email), { reason: 'reset_recently_requested' });
    assert.deepEqual(current(), job);
    assert.equal(count(), 0);
    assert.deepEqual(await service.sendBatch(job), wait);
    const first = link();
    await assert.rejects(accounts.page(first), { status: 400 });
    await elapse();
    assert.deepEqual(await service.sendBatch(job), {});
    const retry = link();
    assert.notEqual(retry, first);
    const { lifetime = 0 } = await account();
    assert.ok(lifetime > 3590 && lifetime <= 3600);
    assert.deepEqual(await accounts.page(retry), { email, name, reset: true });
    await accounts.setPassword({ token: retry, password: 'updated-test-password' });
    await service.sendBatch(job);
    assert.equal(count(), 2);
    const { rows = [] } = await database.query('SELECT reason, link_generated FROM password_recovery_log ORDER BY id');
    assert.deepEqual(rows, [{ reason: 'email_deferred', link_generated: 1 }, { reason: 'email_accepted', link_generated: 1 }]);
});

test('a newer reset invalidates earlier links and supersedes a waiting retry', async (t) => {
    const { accounts = {}, service = {}, database = {}, addAdmin, reset, link, count, elapse } = await fixture(t, { failures: [false, deferred] });
    await addAdmin();
    const allowReset = () => database.query('UPDATE account_mail_jobs SET requested_at = unixepoch() - 301');
    await service.sendBatch(await reset());
    const original = link();
    await allowReset();
    const delayed = await reset();
    await assert.rejects(accounts.page(original), { status: 400 });
    assert.deepEqual(await service.sendBatch(delayed), wait);
    await allowReset();
    const replacement = await reset();
    await elapse();
    await service.sendBatch(delayed);
    assert.equal(count(), 2);
    await service.sendBatch(replacement);
    assert.equal(count(), 3);
    assert.deepEqual(await accounts.page(link()), { email, name, reset: true });
});

test('reinviting, removing and restoring an admin cannot revive old invitation callbacks', async (t) => {
    const { accounts = {}, service = {}, invite, link, count, elapse } = await fixture(t, { failures: [deferred] });
    const older = await invite();
    const current = await invite();
    await service.sendBatch(older);
    assert.equal(count(), 0);
    assert.deepEqual(await service.sendBatch(current), wait);
    const { id = '' } = current;
    await accounts.remove({ id }, owner);
    const restored = await invite();
    await elapse();
    await service.sendBatch(current);
    assert.equal(count(), 1);
    await service.sendBatch(restored);
    assert.equal(count(), 2);
    assert.deepEqual(await accounts.page(link()), { email, name, reset: false });
});

test('a quota-blocked reset has no usable link until a worker can submit it', async (t) => {
    const { service = {}, database = {}, addAdmin, reset, account, count, elapse } = await fixture(t);
    await addAdmin();
    const job = await reset();
    await database.query('UPDATE senders SET paused_until = unixepoch() + 3600');
    assert.deepEqual(await service.sendBatch(job), wait);
    assert.equal(count(), 0);
    const { link_hash: hash = '' } = await account();
    assert.equal(hash, null);
    const { rows: [entry = {}] = [] } = await database.query('SELECT link_generated FROM password_recovery_log');
    assert.deepEqual(entry, { link_generated: 0 });
    await database.query('UPDATE senders SET paused_until = unixepoch() - 1');
    await elapse();
    await service.sendBatch(job);
    assert.equal(count(), 1);
});

test('a quota wait preserves the first SMTP retry and only the successful reset link works', async (t) => {
    const { accounts = {}, service = {}, database = {}, addAdmin, reset, link, count, elapse } = await fixture(t, { failures: [deferred] });
    await addAdmin();
    const job = await reset();
    await database.query('UPDATE senders SET paused_until = unixepoch() + 3600');
    assert.deepEqual(await service.sendBatch(job), wait);
    await database.query('UPDATE senders SET paused_until = NULL');
    await elapse();
    assert.deepEqual(await service.sendBatch(job), wait);
    const refused = link();
    await assert.rejects(accounts.page(refused), { status: 400 });
    await elapse();
    assert.deepEqual(await service.sendBatch(job), {});
    assert.equal(count(), 2);
    assert.deepEqual(await accounts.page(link()), { email, name, reset: true });
    const { rows = [] } = await database.query('SELECT retry, status FROM smtp_receipts ORDER BY id');
    assert.deepEqual(rows, [{ retry: 0, status: 'deferred' }, { retry: 1, status: 'accepted' }]);
});

test('a sender pause during a password reset retry preserves the deferred receipt and the retry', async (t) => {
    const { service = {}, database = {}, addAdmin, reset, count, elapse } = await fixture(t, { failures: [deferred] });
    await addAdmin();
    const job = await reset();
    assert.deepEqual(await service.sendBatch(job), wait);
    const { rows: [{ message_id: first = '' } = {}] = [] } = await database.query('SELECT message_id FROM smtp_receipts');
    await elapse();
    await database.query('UPDATE senders SET paused_until = unixepoch() + 900');
    const { retryAfterSeconds: delay = 0 } = await service.sendBatch(job);
    assert.ok(delay > 0);
    await database.query('UPDATE senders SET paused_until = NULL');
    await service.sendBatch(job);
    assert.equal(count(), 1);
    await elapse();
    await Promise.all([service.sendBatch(job), service.sendBatch(job)]);
    assert.equal(count(), 2);
    const { rows = [] } = await database.query('SELECT status, retry, message_id, smtp_response FROM smtp_receipts ORDER BY id');
    assert.ok(first && first !== '<admin@example.test>');
    assert.deepEqual(rows, [
        { status: 'deferred', retry: 0, message_id: first, smtp_response: '451 4.7.1' },
        { status: 'accepted', retry: 1, message_id: '<admin@example.test>', smtp_response: '250 2.0.0 queued as A123' }
    ]);
});

test('an uncertain reset submission is never replayed and the possibly delivered link remains valid', async (t) => {
    const { accounts = {}, service = {}, addAdmin, reset, link, count } = await fixture(t, { failures: [{ code: 'ETIMEDOUT', timeoutType: 'SOCKET_TIMEOUT' }] });
    await addAdmin();
    const job = await reset();
    assert.deepEqual(await service.sendBatch(job), {});
    assert.deepEqual(await service.sendBatch(job), {});
    assert.equal(count(), 1);
    assert.deepEqual(await accounts.page(link()), { email, name, reset: true });
});

test('a promotion retry rechecks the authority of the inviting list manager', async (t) => {
    const { accounts = {}, service = {}, addAdmin, current, count, elapse } = await fixture(t, { failures: [deferred] });
    const admin = await addAdmin('manager@example.test');
    const { id = '' } = await service.saveList({ name: 'News', description: 'Updates', sender_email: sender, reply_to: reply }, owner);
    await service.saveListTeam({ id, admin_id: admin }, owner);
    await service.importRecipients({ list_id: id, emails: email }, owner);
    const { recipients: [{ id: member = '' } = {}] = [] } = await service.memberships(id, owner);
    await accounts.promoteMember({ list_id: id, recipient_id: member, name }, { id: admin, role: 'admin' });
    const job = current();
    assert.deepEqual(await service.sendBatch(job), wait);
    await service.saveListTeam({ id, admin_id: '' }, owner);
    await elapse();
    assert.deepEqual(await service.sendBatch(job), {});
    assert.equal(count(), 1);
});

test('an expired public signup cannot start, resend or retry a list administrator invitation', async (t) => {
    const { accounts = {}, service = {}, database = {}, addAdmin, current, count, elapse, account } = await fixture(t, { failures: [deferred] });
    const admin = await addAdmin('manager@example.test');
    const actor = { id: admin, role: 'admin' };
    const { id = '' } = await service.saveList({ name: 'News', description: 'Updates', sender_email: sender, reply_to: reply, public_signup: true }, owner);
    await service.saveListTeam({ id, admin_id: admin }, owner);
    await service.subscribe({ list_id: id, email });
    await service.subscribe({ list_id: id, email: 'other@example.test' });
    const { recipients: [{ id: first = '' } = {}, { id: second = '' } = {}] = [] } = await service.memberships(id, actor);
    const target = { list_id: id, recipient_id: first, name };
    await accounts.promoteMember(target, actor);
    const job = current();
    assert.deepEqual(await service.sendBatch(job), wait);

    await database.query('UPDATE recipients SET invited_at = unixepoch() - 604801 WHERE list_id = ?', [id]);
    const { recipients = [] } = await service.memberships(id, actor);
    assert.deepEqual(recipients, []);
    await assert.rejects(accounts.promoteMember({ ...target, recipient_id: second }, actor), { status: 404 });
    await assert.rejects(accounts.resendPromotion(target, actor), { status: 409 });
    await elapse();
    assert.deepEqual(await service.sendBatch(job), {});
    assert.equal(count(), 1);
    const { link_hash: hash = '' } = await account();
    assert.equal(hash, null);
});

test('reset previews have no SMTP receipt and a permanent rejection never leaves a usable link', async (t) => {
    const { service: previewService = {}, database: previewDb = {}, addAdmin: addPreview, reset: previewReset } = await fixture(t, { preview: true });
    await addPreview();
    await previewService.sendBatch(await previewReset());
    const { rows: [{ status = '', smtp_response: receipt = '', message_id: reference = '' } = {}] = [] }
        = await previewDb.query('SELECT status, smtp_response, message_id FROM account_mail_jobs');
    assert.equal(status, 'preview');
    assert.equal(receipt, null);
    assert.equal(reference, null);
    const { rows: log = [] } = await previewDb.query('SELECT reason FROM password_recovery_log');
    assert.deepEqual(log, [{ reason: 'preview_logged' }]);

    const { service = {}, accounts = {}, database = {}, addAdmin, reset, count, link } = await fixture(t, {
        failures: [{ command: 'RCPT TO', responseCode: 550, response: '550 5.1.1 Recipient rejected' }]
    });
    await addAdmin();
    const job = await reset();
    assert.deepEqual(await service.sendBatch(job), {});
    assert.deepEqual(await service.sendBatch(job), {});
    assert.equal(count(), 1);
    await assert.rejects(accounts.page(link()), { status: 400 });
    const { rows: failures = [] } = await database.query('SELECT reason, link_generated FROM password_recovery_log');
    assert.deepEqual(failures, [{ reason: 'email_failed', link_generated: 1 }]);
});

test('an invitation from a former co-owner is cancelled before the worker generates a link', async (t) => {
    const { service = {}, accounts = {}, addAdmin, current, count, account } = await fixture(t);
    const id = await addAdmin('former-owner@example.test');
    await accounts.setCoowner({ admin_id: id }, owner);
    await accounts.invite({ email, name }, { id, role: 'owner' });
    await accounts.setCoowner({ admin_id: '' }, owner);
    assert.deepEqual(await service.sendBatch(current()), {});
    const { link_hash: hash = '' } = await account();
    assert.equal(hash, null);
    assert.equal(count(), 0);
});

test('password reset queue failure logs the request once and preserves the generic public response', async (t) => {
    const { config = {}, database = {}, service = {}, addAdmin, count } = await fixture(t);
    await addAdmin();
    const enqueueMailing = () => { throw new Error('Queue unavailable'); };
    const handler = createHandler({ database, config, service, enqueueMailing });
    const { origin = '' } = config;
    const response = await handler(new Request(`${origin}/api/v1/admin-account/password-reset`, {
        method: 'POST', body: JSON.stringify({ email }),
        headers: { Origin: origin, 'Content-Type': 'application/json', 'x-seshets-lists-client-ip': '127.0.0.1' }
    }));
    assert.deepEqual(await response.json(), { submitted: true, preview_mail: false });
    const { rows = [] } = await database.query('SELECT reason, link_generated FROM password_recovery_log');
    assert.deepEqual(rows, [{ reason: 'queue_unavailable', link_generated: 0 }]);
    assert.equal(count(), 0);
});

test('queued account mail expires before a stale local restart can issue a new link', async (t) => {
    const { service = {}, database = {}, invite, account, count } = await fixture(t);
    const invitation = await invite();
    await database.query('UPDATE account_mail_jobs SET requested_at = unixepoch() - 172800');
    assert.deepEqual(await service.sendBatch(invitation), {});
    assert.equal(count(), 0);
    const { link_hash: invitationHash = '' } = await account();
    assert.equal(invitationHash, null);

    const { service: worker = {}, database: db = {}, addAdmin, reset, count: attempts } = await fixture(t);
    await addAdmin();
    const job = await reset();
    await db.query('UPDATE account_mail_jobs SET requested_at = unixepoch() - 3600');
    assert.deepEqual(await worker.sendBatch(job), {});
    assert.equal(attempts(), 0);
    const { rows = [] } = await db.query('SELECT reason, link_generated FROM password_recovery_log');
    assert.deepEqual(rows, [{ reason: 'email_cancelled', link_generated: 0 }]);
});

test('a delayed reset expires an hour after the retry was due and preserves the original SMTP deferral', async (t) => {
    const { service = {}, database = {}, addAdmin, reset, count } = await fixture(t, { failures: [deferred] });
    await addAdmin();
    const job = await reset();
    assert.deepEqual(await service.sendBatch(job), wait);
    await database.query(`UPDATE account_mail_jobs SET requested_at = unixepoch() - 7202,
        attempted_at = unixepoch() - 7201, retry_at = unixepoch() - 3601`);
    assert.deepEqual(await service.sendBatch(job), {});
    assert.equal(count(), 1);
    const { rows = [] } = await database.query('SELECT state, smtp_response FROM account_mail_jobs');
    assert.deepEqual(rows, [{ state: 'cancelled', smtp_response: '451 4.7.1' }]);
});

test('a failed worker before SMTP is recorded even though no link was generated', async (t) => {
    const { service = {}, database = {}, addAdmin, reset, count } = await fixture(t);
    await addAdmin();
    const job = await reset();
    assert.equal(await service.noteQueueFailure(job, true), 'delayed');
    assert.equal(await service.noteQueueFailure(job, false), 'stopped');
    await service.sendBatch(job);
    assert.equal(count(), 0);
    const { rows = [] } = await database.query('SELECT reason, link_generated FROM password_recovery_log');
    assert.deepEqual(rows, [{ reason: 'email_failed', link_generated: 0 }]);
});

test('concurrent reset requests reserve one job and only the latest link survives a late SMTP failure', async (t) => {
    const { promise: started = false, resolve: signal = false } = Promise.withResolvers();
    const { promise: waiting = false, resolve: release = false } = Promise.withResolvers();
    const { service = {}, accounts = {}, database = {}, addAdmin, reset, current, link, count } = await fixture(t, {
        failures: [deferred],
        async beforeResult(position) {
            if (position !== 1) return;

            signal();
            await waiting;
        }
    });
    await addAdmin();
    const results = await Promise.all([accounts.requestReset(email), accounts.requestReset(email)]);
    assert.deepEqual(results.map(({ reason = '' }) => reason).toSorted(), ['email_queued', 'reset_recently_requested']);
    const job = current();
    const delivery = service.sendBatch(job);
    await started;
    const original = link();
    await database.query('UPDATE account_mail_jobs SET requested_at = unixepoch() - 301');
    const replacement = await reset();
    await assert.rejects(accounts.page(original), { status: 400 });
    await service.sendBatch(replacement);
    const valid = link();
    release();
    assert.deepEqual(await delivery, {});
    await service.sendBatch(job);
    assert.equal(count(), 2);
    assert.deepEqual(await accounts.page(valid), { email, name, reset: true });
    const { rows: receipts = [] } = await database.query('SELECT status, smtp_response FROM smtp_receipts ORDER BY id');
    assert.deepEqual(receipts, [
        { status: 'failed', smtp_response: '451 4.7.1' },
        { status: 'accepted', smtp_response: '250 2.0.0 queued as A123' }
    ]);
    const { rows: outcomes = [] } = await database.query('SELECT reason, link_generated FROM password_recovery_log ORDER BY id');
    assert.deepEqual(outcomes, [{ reason: 'email_accepted', link_generated: 1 }, { reason: 'email_failed', link_generated: 1 }]);
});

test('a second submission with an uncertain outcome does not inherit the first SMTP reply', async (t) => {
    const { service = {}, database = {}, addAdmin, reset, count, elapse } = await fixture(t, {
        failures: [deferred, { code: 'ETIMEDOUT', timeoutType: 'SOCKET_TIMEOUT' }]
    });
    await addAdmin();
    const job = await reset();
    assert.deepEqual(await service.sendBatch(job), wait);
    await elapse();
    assert.deepEqual(await service.sendBatch(job), {});
    assert.equal(count(), 2);
    const { rows: [{ status = '', smtp_response: replyCode = '' } = {}] = [] } = await database.query('SELECT status, smtp_response FROM account_mail_jobs');
    assert.equal(status, 'unknown');
    assert.equal(replyCode, null);
});
