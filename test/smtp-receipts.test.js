import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { createClient } from '@libsql/client';

import { databaseQueries } from '../lib/db.js';
import { createHandler } from '../lib/handler.js';
import { adminSessionToken, readConfig, sessionToken } from '../lib/security.js';
import { createService } from '../lib/service.js';

const schema = await readFile(new URL('../lib/schema.sql', import.meta.url), 'utf8');
const sender = 'sender@example.test';
const reply = 'reply@example.test';
const reader = 'reader@example.test';
const owner = { role: 'owner', primary: true };
const endpoint = '/api/v1/smtp-receipts';
const search = (id, offset = 0) => `${endpoint}?${new URLSearchParams({ message_id: id, offset })}`;
const rewrite = id => `/api/mail?${new URLSearchParams({ v1_list_path: 'smtp-receipts', message_id: id })}`;
const assertStatus = ({ status = 0 } = {}, expected) => assert.equal(status, expected);

const bouncePath = '/api/v1/bounces';
const bounceMailbox = () => {
    let messages = [];
    let reads = 0;
    const add = ({ messageId = '', text = '', envelope: { to: [email = ''] = [] } = {} }, delayed = false) => {
        const uid = messages.length + 1;
        const receivedAt = Math.floor(Date.now() / 1000);
        const source = Buffer.from([
            'Return-Path: <>', 'From: Mail Delivery System <mailer-daemon@relay.example.test>',
            `To: ${sender}`, `Message-ID: <notice-${uid}@relay.example.test>`, 'MIME-Version: 1.0',
            'Content-Type: multipart/report; report-type=delivery-status; boundary="notice"', '',
            '--notice', 'Content-Type: text/plain', '', 'Delivery report PRIVATE',
            '--notice', 'Content-Type: message/delivery-status', '',
            'Reporting-MTA: dns; relay.example.test', '', `Final-Recipient: rfc822; ${email}`,
            delayed ? 'Action: delayed' : 'Action: failed', delayed ? 'Status: 4.2.2' : 'Status: 5.1.1',
            'Diagnostic-Code: smtp; PRIVATE <secret@example.test>',
            '--notice', 'Content-Type: message/rfc822', '',
            `Message-ID: ${messageId}`, `To: ${sender}`, '', text, '--notice--', ''
        ].join('\r\n'));
        messages = [...messages, { uid, receivedAt, source }];

        return { received_at: receivedAt, action: delayed ? 'delayed' : 'failed', status_code: delayed ? '4.2.2' : '5.1.1',
            diagnostic: delayed ? 'Mailbox full' : 'Mailbox unavailable' };
    };
    const readMailbox = ({ sender: from = '', lastUid = 0 }) => {
        reads += 1;
        assert.equal(from, sender);

        return { uidValidity: '42', lastUid: messages.length, more: false, messages: messages.filter(({ uid = 0 }) => uid > lastUid) };
    };

    return { add, readMailbox, count: () => reads };
};

const fixture = async (t, { deferFirst = false, readMailbox = () => assert.fail('Unexpected mailbox read') } = {}) => {
    const config = readConfig({
        APP_ORIGIN: 'http://localhost:3000', ADMIN_PASSWORD: 'test-owner-password',
        APP_SECRET: 'local-test-only-smtp-receipt-secret', MAIL_TRANSPORT: 'smtp',
        MAIL_SENDERS: JSON.stringify({ [sender]: 'test' }), MAIL_REPLY_FORWARDERS: JSON.stringify([reply])
    });
    const client = createClient({ url: 'file::memory:', concurrency: 1 });
    t.after(() => client.close());
    await client.execute('PRAGMA foreign_keys = ON');
    await client.executeMultiple(schema);
    const database = databaseQueries(client, { local: true });
    let messages = [];
    let latestJob;
    let jobs = 0;
    const enqueueMailing = (job) => {
        latestJob = job;
        jobs += 1;
    };
    const transportFactory = () => ({
        sendMail(message) {
            const { envelope: { to = [] } = {}, messageId = '' } = message;
            messages = [...messages, message];

            // A rejected submission has no Nodemailer result to supply a Message-ID.
            if (deferFirst && messages.length === 1) throw { responseCode: 451, response: '451 4.7.1 Try later PRIVATE' };

            return { accepted: to, response: '250 2.0.0 OK queued as RELAY-123 PRIVATE', messageId };
        },
        close() {}
    });
    const service = createService(database, config, transportFactory, { enqueueMailing, readMailbox });
    const handler = createHandler({ database, config, service, enqueueMailing });
    const { origin = '' } = config;
    const token = sessionToken(config);
    const request = (path, { method = 'GET', input, bearer = token } = {}) => handler(new Request(new URL(path, origin), {
        method, ...(input ? { body: JSON.stringify(input) } : {}),
        headers: { Origin: origin, 'x-seshets-lists-client-ip': '127.0.0.1', ...(input ? { 'Content-Type': 'application/json' } : {}),
            ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) }
    }));
    const post = (path, input, bearer = token) => request(path, { method: 'POST', input, bearer });
    const createList = name => service.saveList({ name, description: 'Test list', sender_email: sender, reply_to: reply, public_signup: true }, owner);
    const { id: listId = '' } = await createList('News');
    const managerId = randomUUID();
    const version = randomUUID();
    await database.query(`INSERT INTO admin_accounts (id, email, name, session_version, password_hash)
        VALUES (?, 'manager@example.test', 'List Manager', ?, 'active')`, [managerId, version]);
    await service.saveListTeam({ id: listId, admin_id: managerId }, owner);
    const manager = adminSessionToken(config, { id: managerId, session_version: version });
    const run = () => service.sendBatch(latestJob);
    const sent = () => messages;
    const find = async (id, bearer = token) => {
        const response = await request(search(id), { bearer });
        assertStatus(response, 200);
        const { headers = new Headers() } = response;
        assert.match(headers.get('cache-control'), /no-store/);
        const { events = [], offset = -1, more = true } = await response.json();
        assert.deepEqual([events.length, offset, more], [1, 0, false]);
        const [event = {}] = events;
        const { message_id: reference = '', sender_email: from = '', attempted_at: attempted = 0, retry, resend } = event;
        assert.equal(reference, id);
        assert.equal(from, sender);
        assert.ok(attempted > 0);
        assert.equal(typeof retry, 'boolean');
        assert.equal(typeof resend, 'boolean');
        assert.doesNotMatch(JSON.stringify(event), /PRIVATE|token=|\/confirm\/|password_hash/);

        return event;
    };

    const retrySignupAndInviteElsewhere = async () => {
        assertStatus(await post('/api/v1/subscribe', { list_id: listId, email: reader }, ''), 200);
        assert.deepEqual(await run(), { retryAfterSeconds: 3600 });
        await database.query('UPDATE registration_jobs SET retry_at = unixepoch() - 1');
        await run();
        const { id: other = '' } = await createList('Events');
        assertStatus(await post(`/api/v1/lists/${other}/memberships`, { email: reader }), 201);
        await run();

        return other;
    };

    return { database, service, request, post, listId, manager, managerId, run, sent, find, retrySignupAndInviteElsewhere, queued: () => jobs };
};

test('owners can paste a raw Message-ID or header, while list managers and anonymous callers cannot search', async (t) => {
    const { request, post, listId = '', manager = '', managerId = '', run, sent, find } = await fixture(t);
    assertStatus(await post(`/api/v1/lists/${listId}/memberships`, { email: reader }), 201);
    await run();
    const [{ messageId = '' } = {}] = sent();
    assert.match(messageId, /^<[^<>\s]+@[^<>\s]+>$/);
    const raw = messageId.slice(1, -1);
    assertStatus(await request(search(raw), { bearer: '' }), 401);
    assertStatus(await request(search(raw), { bearer: manager }), 403);
    assertStatus(await request(rewrite(messageId), { bearer: manager }), 403);
    assertStatus(await request(endpoint), 400);
    assertStatus(await request(search('  ')), 400);
    assertStatus(await request(search('not a message id')), 400);
    assertStatus(await request(search(messageId, -1)), 400);
    const event = await find(messageId);
    const expected = { events: [event], offset: 0, more: false };
    assert.deepEqual(await (await request(search(`  ${raw}  `))).json(), expected);
    assert.deepEqual(await (await request(rewrite(`Message-ID: ${messageId}`))).json(), expected);
    assert.deepEqual(await (await request(search(`x${raw}`))).json(), { events: [], offset: 0, more: false });
    assert.deepEqual(await (await request(search(raw, 1))).json(), { events: [], offset: 1, more: false });
    assertStatus(await request('/api/v1/admins/co-owner', { method: 'PUT', input: { admin_id: managerId } }), 200);
    assert.deepEqual(await find(messageId, manager), event);
});

test('registration retries get distinct IDs and stay tied to their original membership after the same address joins another list', async (t) => {
    const { service = {}, listId = '', sent, find, retrySignupAndInviteElsewhere } = await fixture(t, { deferFirst: true });
    const other = await retrySignupAndInviteElsewhere();
    const ids = sent().map(({ messageId = '' }) => messageId);
    const { size = 0 } = new Set(ids);
    assert.equal(size, 3);
    const events = await Promise.all(ids.map(id => find(id)));
    assert.deepEqual(events.map(({ kind = '', source = '', list_id: target = '', list_name: list = '', email = '', status = '', retry = false,
        smtp_response: receipt = '' }) => [kind, source, target, list, email, status, retry, receipt]), [
        ['registration', 'signup', listId, 'News', reader, 'deferred', false, '451 4.7.1'],
        ['registration', 'signup', listId, 'News', reader, 'accepted', true, '250 2.0.0 queued as RELAY-123'],
        ['registration', 'invitation', other, 'Events', reader, 'accepted', false, '250 2.0.0 queued as RELAY-123']
    ]);
    const { recipients: [{ id = '' } = {}] = [] } = await service.memberships(listId, owner);
    await service.removeRecipient({ list_id: listId, id }, owner);
    const [first = '', retry = '', separate = ''] = ids;
    const { email: removed = '' } = await find(first);
    const { email: removedRetry = '' } = await find(retry);
    const { email: retained = '' } = await find(separate);
    assert.equal(removed, null);
    assert.equal(removedRetry, null);
    assert.equal(retained, reader);
});

test('only owners can check for bounces and the notice follows the registration attempt across lists and reports', async (t) => {
    const { add, readMailbox, count } = bounceMailbox();
    const { service = {}, post, request, listId = '', manager = '', sent, find, queued, retrySignupAndInviteElsewhere } = await fixture(t, { readMailbox, deferFirst: true });
    const check = `${bouncePath}/check`;
    const rewritten = '/api/mail?v1_list_path=bounces';
    assertStatus(await request(bouncePath, { bearer: '' }), 401);
    assertStatus(await post(check, {}, ''), 401);
    assertStatus(await request(rewritten, { bearer: manager }), 403);
    assertStatus(await post(check, {}, manager), 403);
    assert.equal(count(), 0);

    await retrySignupAndInviteElsewhere();
    const [{ messageId: first = '' } = {}, accepted = {}, { messageId: separate = '' } = {}] = sent();
    const { messageId = '', text = '' } = accepted;
    assert.match(text, /\/confirm\//);
    const notice = add(accepted);
    add({ ...accepted, messageId: '<unrelated@other.example.test>' });
    const before = await service.memberships(listId, owner);
    const publications = queued();
    const response = await post(check, {});
    assertStatus(response, 200);
    const report = await response.json();
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE|secret@example|token=|\/confirm\//);
    const { checked = 0, added = 0, events = [] } = report;
    assert.deepEqual([count(), checked, added, events.length], [1, 1, 2, 2]);
    const { kind = '', list_id: matchedList = '', email = '', retry = false, message_id: reference = '' } = events.find(({ matched = false }) => matched) ?? {};
    assert.deepEqual([kind, matchedList, email, retry, reference], ['registration', listId, reader, true, messageId]);
    const { email: undisclosed = '', list_id: unassigned = '' } = events.find(({ matched = true }) => !matched) ?? {};
    assert.equal(undisclosed, null);
    assert.equal(unassigned, null);
    const history = await request(bouncePath);
    assertStatus(history, 200);
    const { events: saved = [] } = await history.json();
    assert.deepEqual(saved, events);
    assert.deepEqual((await (await request(rewritten)).json()).events, saved);
    assert.equal(count(), 1);

    const { events: log = [] } = await (await request('/api/v1/registration-mail')).json();
    const affected = log.filter(({ bounce = false }) => bounce);
    assert.equal(affected.length, 1);
    const [{ message_id: bounced = '', status = '', bounce = {} } = {}] = affected;
    assert.deepEqual([bounced, status, bounce], [messageId, 'accepted', notice]);
    assert.deepEqual((await find(messageId)).bounce, notice);
    assert.equal(Object.hasOwn(await find(first), 'bounce'), false);
    assert.equal(Object.hasOwn(await find(separate), 'bounce'), false);
    assert.deepEqual(await service.memberships(listId, owner), before);
    assert.deepEqual([sent().length, queued()], [3, publications]);
});

const checkRevocation = async (t, removeAccount) => {
    const { add, readMailbox, count } = bounceMailbox();
    const { promise: reading = false, resolve: started = false } = Promise.withResolvers();
    const { promise: hold = false, resolve: resume = false } = Promise.withResolvers();
    const delayedRead = async (options) => {
        started();
        await hold;

        return readMailbox(options);
    };
    const { request, post, listId = '', manager = '', managerId = '', sent, run } = await fixture(t, { readMailbox: delayedRead });
    const coowner = '/api/v1/admins/co-owner';
    assertStatus(await request(coowner, { method: 'PUT', input: { admin_id: managerId } }), 200);
    assertStatus(await post(`/api/v1/lists/${listId}/memberships`, { email: reader }), 201);
    await run();
    const [invitation = {}] = sent();
    add(invitation);

    const pending = post(`${bouncePath}/check`, {}, manager);
    await reading;
    const change = removeAccount ? await request(`/api/v1/admins/${managerId}`, { method: 'DELETE' })
        : await request(coowner, { method: 'PUT', input: { admin_id: '' } });
    resume();
    assertStatus(change, 200);
    const response = await pending;
    assertStatus(response, removeAccount ? 401 : 403);
    assert.doesNotMatch(await response.text(), /mailboxes|events|reader@example|message_id/);
    assert.equal(count(), 1);

    const { events: [{ email = '', matched = false } = {}] = [] } = await (await request(bouncePath)).json();
    assert.deepEqual([email, matched], [reader, true]);
};

test('a co-owner demoted during a mailbox check cannot read the resulting report', t => checkRevocation(t, false));
test('a co-owner removed during a mailbox check cannot read the resulting report', t => checkRevocation(t, true));

test('announcement delivery history shows only owners the notice on the matching retry and distinguishes an untouched recipient', async (t) => {
    const { add, readMailbox } = bounceMailbox();
    const { database = {}, service = {}, listId = '', manager = '', post, request, run, sent, find, queued } = await fixture(t, { deferFirst: true, readMailbox });
    await service.importRecipients({ list_id: listId, emails: `${reader}, other@example.test` }, owner);
    const { recipients = [] } = await service.memberships(listId, owner);
    await Promise.all(recipients.map(({ id = '' }) => service.approveMembership({ list_id: listId, id }, owner)));
    const id = randomUUID();
    const subject = 'Studio news';
    const path = `/api/v1/lists/${listId}/mailings`;
    const content = { format: 'portable-text', schema_version: 1, blocks: [{ _type: 'block', children: [{ _type: 'span', text: 'Open Saturday' }] }] };
    assertStatus(await post(path, { id, subject, content, audience: { mode: 'active_confirmed' } }), 202);
    const { retryAfterSeconds: delay = 0 } = await run();
    assert.equal(delay, 3600);
    await database.query('UPDATE mailing_job_initiators SET retry_at = unixepoch() - 1 WHERE mailing_id = ?', [id]);
    await run();
    const [{ messageId: first = '', envelope: { to: [address = ''] = [] } = {} } = {}, { messageId: second = '' } = {},
        { messageId: third = '' } = {}] = sent();
    const { size = 0 } = new Set([first, second, third]);
    assert.equal(size, 3);
    const publications = queued();
    const notice = add(sent().at(1), true);
    const checked = await post('/api/mail?v1_list_path=bounces%2Fcheck', {});
    assertStatus(checked, 200);
    const { events: [{ kind = '', matched = false, mailing_id: target = '', retry = false, message_id: reference = '' } = {}] = [] } = await checked.json();
    assert.deepEqual([kind, matched, target, retry, reference], ['announcement', true, id, true, second]);
    assert.deepEqual([sent().length, queued()], [3, publications]);
    const { recipients: after = [] } = await service.memberships(listId, owner);
    assert.deepEqual(after.map(({ status = '', active = false }) => [status, active]), [['confirmed', true], ['confirmed', true]]);
    const deliveryPath = `${path}/${id}/deliveries`;
    const { deliveries = [] } = await (await request(deliveryPath)).json();
    const { attempts = [] } = deliveries.find(({ email = '' }) => email === address) ?? {};
    const history = attempts.map(({ message_id: reference = '', status = '', smtp_response: response = '', retry = false }) => [reference, status, response, retry]);
    assert.deepEqual(history, [[second, 'accepted', '250 2.0.0 queued as RELAY-123', true], [first, 'deferred', '451 4.7.1', false]]);
    assert.deepEqual(attempts.map(({ bounce = false }) => bounce), [notice, false]);
    const managed = await request(deliveryPath, { bearer: manager });
    assertStatus(managed, 200);
    assert.doesNotMatch(await managed.text(), /attempts|message_id|smtp_response|RELAY-123|bounce|Mailbox full|4\.2\.2/);
    const events = await Promise.all([first, second, third].map(key => find(key)));
    assert.deepEqual(events.map(({ bounce = false }) => bounce), [false, notice, false]);
    const overview = events.map(({ kind = '', list_id: list = '', mailing_id: mailing = '', subject: title = '', retry = false }) => [kind, list, mailing, title, retry]);
    assert.deepEqual(overview, [false, true, false].map(retry => ['announcement', listId, id, subject, retry]));
    const { id: removed = '' } = recipients.find(({ email = '' }) => email === address) ?? {};
    await service.removeRecipient({ list_id: listId, id: removed }, owner);
    const { email: hidden = '' } = await find(second);
    assert.equal(hidden, null);
    const { events: [{ email: anonymous = '' } = {}] = [] } = await (await request(bouncePath)).json();
    assert.equal(anonymous, null);
});

test('a password reset retry preserves both SMTP receipts after the worker job is replaced', async (t) => {
    const { database = {}, post, run, sent, find } = await fixture(t, { deferFirst: true });
    const reset = () => post('/api/v1/admin-account/password-reset', { email: 'manager@example.test' }, '');
    assertStatus(await reset(), 200);
    assert.deepEqual(await run(), { retryAfterSeconds: 3600 });
    await database.query('UPDATE account_mail_jobs SET retry_at = unixepoch() - 1, requested_at = unixepoch() - 301');
    await run();
    const [{ messageId: first = '' } = {}, { messageId: retry = '' } = {}] = sent();
    assert.notEqual(first, retry);
    assertStatus(await reset(), 200);
    const events = await Promise.all([find(first), find(retry)]);
    assert.deepEqual(events.map(({ kind = '', retry: repeated = false, status = '', smtp_response: response = '' }) => [kind, repeated, status, response]), [
        ['password_reset', false, 'deferred', '451 4.7.1'],
        ['password_reset', true, 'accepted', '250 2.0.0 queued as RELAY-123']
    ]);
});

test('invitation and password reset receipts survive activation and password changes without exposing the one-time links', async (t) => {
    const { post, run, sent, find } = await fixture(t);
    const email = 'new-admin@example.test';
    const account = '/api/v1/admin-account';
    const consume = async (password) => {
        await run();
        const { text = '', messageId = '' } = sent().at(-1);
        const address = text.split('\n').find(line => line.includes('/?action=admin-account&'));
        const { searchParams = new URLSearchParams() } = new URL(address);
        const token = searchParams.get('token');
        assertStatus(await post(account, { token, password }, ''), 200);

        return { token, messageId };
    };
    assertStatus(await post('/api/v1/admins', { name: 'New Admin', email }), 200);
    const invitation = await consume('test-account-first-password');
    assertStatus(await post(`${account}/password-reset`, { email }, ''), 200);
    const reset = await consume('test-account-second-password');
    const events = await Promise.all([invitation, reset].map(async ({ token = '', messageId = '' }) => {
        const event = await find(messageId);
        assert.equal(JSON.stringify(event).includes(token), false);

        return event;
    }));
    assert.deepEqual(events.map(({ kind = '', email: target = '', status = '', smtp_response: replyCode = '' }) => [kind, target, status, replyCode]), [
        ['admin_invitation', email, 'accepted', '250 2.0.0 queued as RELAY-123'],
        ['password_reset', email, 'accepted', '250 2.0.0 queued as RELAY-123']
    ]);
});
