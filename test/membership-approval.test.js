import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { createClient } from '@libsql/client';

import { databaseQueries } from '../lib/db.js';
import { createHandler } from '../lib/handler.js';
import { adminSessionToken, readConfig } from '../lib/security.js';
import { createService } from '../lib/service.js';
import { createAccessActions } from '../public/access-actions.js';
import { directoryInvitations, sendInvitations } from '../public/bulk-invitations.js';
import { ownerView } from '../public/owner-views.js';
import { registrationMailPath } from '../public/requests.js';
import { publicLocation } from '../public/subscriber-views.js';

const schema = await readFile(new URL('../lib/schema.sql', import.meta.url), 'utf8');
const sender = 'sender@example.test';
const replyTo = 'reply@example.test';

const assertStatus = ({ status = 0 } = {}, expected) => assert.equal(status, expected);

const fixture = async (t, { deliver, preview = false, publish } = {}) => {
    const config = readConfig({
        APP_ORIGIN: 'http://localhost:3000',
        ADMIN_PASSWORD: 'test-owner-password',
        APP_SECRET: 'local-test-only-membership-approval-secret',
        MAIL_TRANSPORT: preview ? 'preview' : 'smtp',
        MAIL_SENDERS: JSON.stringify({ [sender]: 'test' }),
        MAIL_REPLY_FORWARDERS: JSON.stringify([replyTo])
    });
    const { origin = '', password = '' } = config;
    const client = createClient({ url: 'file::memory:', concurrency: 1 });
    t.after(() => client.close());
    await client.execute('PRAGMA foreign_keys = ON');
    await client.executeMultiple(schema);
    const database = databaseQueries(client, { local: true });
    let emails = [];
    const transportFactory = () => ({
        sendMail(message) {
            const { envelope: { to = [] } = {} } = message;

            emails = [...emails, message];

            if (typeof deliver === 'function') return deliver(message);

            return { accepted: to };
        },
        close() {}
    });
    // Drain the test queue after each request so HTTP flows can follow the emailed link.
    let pending = [];
    const enqueueMailing = typeof publish === 'function' ? publish : (job) => { pending = [...pending, job]; };
    const service = createService(database, config, transportFactory, { enqueueMailing });
    const handle = createHandler({ database, config, enqueueMailing, service });
    const handler = async (request) => {
        const response = await handle(request);
        const jobs = pending;
        pending = [];
        const { sendBatch = false } = service;
        await Promise.all(jobs.map(sendBatch));

        return response;
    };
    const postRequest = (action, data, bearer = '') => handler(new Request(`${origin}/api/mail?action=${action}`, {
        method: 'POST', body: JSON.stringify(data), headers: {
            Origin: origin, 'Content-Type': 'application/json', 'x-seshets-lists-client-ip': '127.0.0.1',
            ...(bearer ? { Authorization: `Bearer ${bearer}` } : {})
        }
    }));
    const get = (action, token) => handler(new Request(`${origin}/api/mail?${new URLSearchParams({ action, token })}`));
    const login = await postRequest('login', { password });

    assertStatus(login, 200);

    const { token: ownerToken = '' } = await login.json();
    const post = (action, data, bearer = ownerToken) => postRequest(action, data, bearer);
    const request = (method, path, data = {}, { bearer = ownerToken, requestOrigin = origin } = {}) => {
        const message = Object.keys(data).length ? { body: JSON.stringify(data) } : {};

        return handler(new Request(new URL(path, origin), {
            method, ...message, headers: {
                Origin: requestOrigin, 'x-seshets-lists-client-ip': '127.0.0.1',
                ...(Object.hasOwn(message, 'body') ? { 'Content-Type': 'application/json' } : {}),
                ...(bearer ? { Authorization: `Bearer ${bearer}` } : {})
            }
        }));
    };
    const list = await post('save-list', { name: 'Updates', description: 'Test list', sender_email: sender, reply_to: replyTo });
    assertStatus(list, 200);
    const { id: listId = '' } = await list.json();
    const invitationLinks = () => {
        const { text = '' } = emails.at(-1) ?? {};
        const links = text.split('\n').filter(line => line.startsWith(origin)).map(line => new URL(line));
        const { pathname = '' } = links.find(({ pathname = '' } = {}) => pathname.startsWith('/confirm/')) ?? {};
        const { searchParams = new URLSearchParams() } = links.find(({ pathname = '' } = {}) => pathname === '/unsubscribe') ?? {};

        return { token: pathname.split('/').at(-1), unsubscribe: searchParams.get('token') };
    };

    const invite = async (email) => {
        const response = await post('invite', { list_id: listId, email });
        assertStatus(response, 200);

        const { id = '' } = await response.json();

        return { id, ...invitationLinks() };
    };

    const { sendBatch = false } = service;

    return { config, database, mailCount: () => emails.length, latestMail: () => emails.at(-1) ?? {}, get, invitationLinks, invite, listId, post, request, sendBatch };
};

const accountToken = ({ text = '' } = {}, origin) => {
    const link = text.split('\n').find(line => line.startsWith(`${origin}/?action=admin-account&`)) ?? '';
    const { action = '', token = '' } = publicLocation(new URL(link));

    assert.equal(action, 'admin-account');
    assert.match(token, /^[\w-]{43}$/);

    return token;
};

test('v1 accepts existing invitations and reset links with the same sessions and one-time tokens', async (t) => {
    const { config: { origin = '', password: ownerPassword = '' } = {}, post, request, latestMail } = await fixture(t);
    const email = 'invited-admin@example.test';
    const account = '/api/v1/admin-account';
    const session = '/api/v1/session';
    const anonymous = { bearer: '' };

    const owner = await request('GET', session);
    assertStatus(owner, 200);
    const { signed_in: signedIn = false, user: { primary = false } = {} } = await owner.json();
    assert.deepEqual([signedIn, primary], [true, true]);
    const signedOut = await request('GET', session, {}, anonymous);
    assert.deepEqual(await signedOut.json(), { signed_in: false });
    assertStatus(await request('POST', session, { password: ownerPassword }, { requestOrigin: 'https://another.example.test' }), 403);
    assertStatus(await request('POST', session, { password: ownerPassword }, anonymous), 200);

    assertStatus(await post('invite-admin', { name: 'Invited Admin', email }), 200);
    const invitation = accountToken(latestMail(), origin);
    const invitePage = await request('GET', `${account}?token=${invitation}`, {}, anonymous);
    assertStatus(invitePage, 200);
    assert.deepEqual(await invitePage.json(), { name: 'Invited Admin', email, reset: false });

    const password = 'invited-admin-first-password';
    const activated = await request('POST', account, { token: invitation, password }, anonymous);
    assertStatus(activated, 200);
    const { token: originalSession = '' } = await activated.json();
    assert.ok(originalSession);
    assertStatus(await request('POST', account, { token: invitation, password }, anonymous), 400);
    assertStatus(await request('POST', session, { email, password }, anonymous), 200);

    const reset = await request('POST', `${account}/password-reset`, { email }, anonymous);
    assertStatus(reset, 200);
    assert.deepEqual(await reset.json(), { submitted: true, preview_mail: false });
    const { subject = '', ...resetMail } = latestMail();
    assert.match(subject, /^Reset/);
    const { admins: [active = {}] = [] } = await (await request('GET', '/api/v1/admins')).json();
    assert.equal(Object.hasOwn(active, 'invitation'), false);
    const resetToken = accountToken(resetMail, origin);
    const rewrite = `/api/mail?v1_list_path=admin-account&token=${resetToken}`;
    const resetPage = await request('GET', rewrite, {}, anonymous);
    assertStatus(resetPage, 200);
    assert.deepEqual(await resetPage.json(), { name: 'Invited Admin', email, reset: true });

    const newPassword = 'invited-admin-new-password';
    const changed = await request('POST', account, { token: resetToken, password: newPassword }, anonymous);
    assertStatus(changed, 200);
    const { token: newSession = '' } = await changed.json();
    assert.ok(newSession);
    assert.notEqual(newSession, originalSession);
    assertStatus(await request('POST', account, { token: resetToken, password: newPassword }, anonymous), 400);
    assertStatus(await request('POST', session, { email, password }, anonymous), 401);
    assertStatus(await request('POST', session, { email, password: newPassword }, anonymous), 200);
    const prior = await request('GET', session, {}, { bearer: originalSession });
    assert.deepEqual(await prior.json(), { signed_in: false });
    assertStatus(await request('DELETE', session, {}, { bearer: originalSession }), 401);
    const logout = await request('DELETE', session, {}, { bearer: newSession });
    assertStatus(logout, 200);
    assert.deepEqual(await logout.json(), { signed_in: false });
});

test('owners see the current admin invitation result through a retry and replacement', async (t) => {
    let job = {};
    let attempts = 0;
    const { promise: started = false, resolve: begin = false } = Promise.withResolvers();
    const { promise: sending = false, reject: refuse = false } = Promise.withResolvers();
    const { database = {}, request, latestMail, sendBatch = false } = await fixture(t, {
        publish(queued) { job = queued; },
        deliver() {
            attempts += 1;

            if (attempts === 1) throw { command: 'RCPT TO', responseCode: 451, response: '451 4.7.1 Try later' };

            begin();

            return sending;
        }
    });
    const path = '/api/v1/admins';
    const invite = () => request('POST', path, { name: 'New Admin', email: 'admin@example.test' });
    const report = async () => (await request('GET', path)).json();
    assertStatus(await invite(), 200);
    await sendBatch(job);
    const { messageId: first = '' } = latestMail();
    const deferred = ownerView({ page: 'admins', data: await report() });
    assert.match(deferred, /Retry scheduled/);
    assert.match(deferred, /Next attempt/);
    assert.match(deferred, /451 4\.7\.1/);

    await database.query('UPDATE account_mail_jobs SET retry_at = unixepoch() - 1');
    const retry = sendBatch(job);
    await started;
    const { admins: [{ invitation = {} } = {}] = [] } = await report();
    refuse({ command: 'RCPT TO', responseCode: 550, response: '550 5.1.1 PRIVATE' });
    await retry;
    assert.deepEqual(invitation, { status: 'sending' });
    const { messageId: second = '' } = latestMail();
    const data = await report();
    const { admins: [{ invitation: { status = '', message_id: recorded = '' } = {} } = {}] = [] } = data;
    assert.notEqual(first, second);
    assert.deepEqual([status, recorded], ['failed', second]);
    const html = ownerView({ page: 'admins', data });
    assert.match(html, /Failed/);
    assert.match(html, /550 5\.1\.1/);
    assert.match(html, /Message-ID/);
    assert.doesNotMatch(JSON.stringify(data), /PRIVATE|link_hash|token/);

    assertStatus(await invite(), 200);
    const replacement = ownerView({ page: 'admins', data: await report() });
    assert.match(replacement, /Queued/);
    assert.doesNotMatch(replacement, /550 5\.1\.1|Message-ID <code>/);
});

test('v1 app-wide admin tools preserve owner and co-owner restrictions', async (t) => {
    const { config = {}, database = {}, request, mailCount } = await fixture(t);
    const adminId = randomUUID();
    const version = randomUUID();
    const token = adminSessionToken(config, { id: adminId, session_version: version });
    const admin = { bearer: token };
    const admins = '/api/v1/admins';
    const coowner = `${admins}/co-owner`;
    const invite = { name: 'New Admin', email: 'extra-admin@example.test' };
    await database.query(`INSERT INTO admin_accounts (id, email, name, session_version, password_hash)
        VALUES (?, 'list-admin@example.test', 'List Admin', ?, 'fixture-hash')`, [adminId, version]);

    assertStatus(await request('GET', admins, {}, { bearer: '' }), 401);
    assertStatus(await request('GET', admins, {}, admin), 403);
    assertStatus(await request('POST', admins, invite, admin), 403);
    assertStatus(await request('POST', admins, invite, { requestOrigin: 'https://another.example.test' }), 403);
    assertStatus(await request('PUT', coowner, { admin_id: adminId }, admin), 403);
    assertStatus(await request('DELETE', `${admins}/${adminId}`, {}, admin), 403);
    assert.equal(mailCount(), 0);

    assertStatus(await request('PUT', coowner, { admin_id: adminId }), 200);
    assertStatus(await request('GET', '/api/mail?v1_list_path=admins', {}, admin), 200);
    assertStatus(await request('PUT', coowner, { admin_id: '' }, admin), 403);
    assertStatus(await request('DELETE', `${admins}/${adminId}`, {}, admin), 403);

    const invited = await request('POST', admins, invite, admin);
    assertStatus(invited, 200);
    assert.equal(mailCount(), 1);
    const { id: invitedId = '' } = await invited.json();
    assertStatus(await request('DELETE', `${admins}/${invitedId}`, {}, admin), 200);
    assertStatus(await request('PUT', coowner, { admin_id: '' }), 200);
    assertStatus(await request('GET', admins, {}, admin), 403);
    assertStatus(await request('DELETE', `${admins}/${adminId}`), 200);
    assertStatus(await request('DELETE', admins), 405);
});

test('Only owners can approve a pending membership and retire its confirmation link', async (t) => {
    const { config = {}, database = {}, mailCount, get, invite, listId = '', post } = await fixture(t);
    const { id = '', token = '', unsubscribe = '' } = await invite('invited@example.test');
    const adminId = randomUUID();
    const sessionVersion = randomUUID();
    const admin = { id: adminId, session_version: sessionVersion };
    await database.query(`INSERT INTO admin_accounts (id, email, name, session_version, password_hash)
    VALUES (?, 'admin@example.test', 'Admin', ?, 'test-hash')`, [adminId, sessionVersion]);
    await database.query('INSERT INTO list_coadmins (list_id, admin_id) VALUES (?, ?)', [listId, adminId]);
    const approval = { list_id: listId, id };
    const adminToken = adminSessionToken(config, admin);
    assertStatus(await post('approve-membership', approval, ''), 401);
    assertStatus(await post('approve-membership', approval, adminToken), 403);
    assertStatus(await post('set-coowner', { admin_id: adminId }), 200);
    assertStatus(await post('set-recipient-active', { ...approval, active: false }), 200);
    assertStatus(await post('approve-membership', approval, adminToken), 200);
    const { rows: [{ status = '', paused = 0, nonce = '' } = {}] = [] } = await database.query(`SELECT status, nonce, EXISTS (
    SELECT 1 FROM inactive_recipients WHERE recipient_id = r.id
  ) AS paused FROM recipients r WHERE id = ?`, [id]);
    assert.equal(status, 'confirmed');
    assert.equal(paused, 1);
    const [, originalNonce = ''] = token.split('.');

    assert.notEqual(nonce, originalNonce);
    assert.equal(mailCount(), 1);
    assert.deepEqual(await (await get('confirm', token)).json(), { status: 'approved' });
    assertStatus(await post('confirm', { token }, ''), 409);
    assertStatus(await post('unsubscribe', { token: unsubscribe }, ''), 200);
    assertStatus(await get('confirm', token), 404);
});

test('An older owner-approved membership stays read-only with its original nonce', async (t) => {
    const { database = {}, get, invite, post } = await fixture(t);
    const { id = '', token = '' } = await invite('previously-approved@example.test');
    await database.query("UPDATE recipients SET status = 'confirmed', confirmed_at = unixepoch() WHERE id = ?", [id]);
    assert.deepEqual(await (await get('confirm', token)).json(), { status: 'approved' });
    const response = await post('confirm', { token }, '');
    assertStatus(response, 409);
    assert.deepEqual(await response.json(), { error: 'Subscription approved by admin.' });

    const { token: recipientToken = '' } = await invite('recipient-confirmed@example.test');
    assertStatus(await post('confirm', { token: recipientToken }, ''), 200);
    assertStatus(await post('confirm', { token: recipientToken }, ''), 200);
    const { status = '' } = await (await get('confirm', recipientToken)).json();

    assert.equal(status, 'confirmed');
});

test('An unauthenticated request sees a signed-out session and cannot read lists', async (t) => {
    const { get } = await fixture(t);
    const session = await get('session', '');
    assertStatus(session, 200);
    assert.deepEqual(await session.json(), { signed_in: false });
    assertStatus(await get('overview', ''), 401);
    assertStatus(await get('all-recipients', ''), 401);
});

test('An empty administrator ID clears assignments while omission preserves them', async (t) => {
    const { database = {}, listId = '', post } = await fixture(t);
    const adminId = randomUUID();

    await database.query(`INSERT INTO admin_accounts (id, email, name, session_version, password_hash)
        VALUES (?, 'manager@example.test', 'Manager', ?, 'test-hash')`, [adminId, randomUUID()]);

    assertStatus(await post('save-list-team', { id: listId, admin_id: adminId }), 200);
    assertStatus(await post('save-list-team', { id: listId, coadmins: [] }), 200);
    assertStatus(await post('set-coowner', { admin_id: adminId }), 200);
    assertStatus(await post('set-coowner', {}), 400);

    const assignment = async () => {
        const { rows: [current = {}] = [] } = await database.query(`SELECT admin_id,
            (SELECT admin_id FROM app_coowner WHERE slot = 1) AS coowner FROM list_administration WHERE list_id = ?`, [listId]);

        return { ...current };
    };

    assert.deepEqual(await assignment(), { admin_id: adminId, coowner: adminId });

    assertStatus(await post('save-list-team', { id: listId, admin_id: '' }), 200);
    assertStatus(await post('set-coowner', { admin_id: '' }), 200);

    const { admin_id: primary = false, coowner = false } = await assignment();

    assert.equal(primary, null);
    assert.equal(coowner, null);

    const bulk = { ids: [listId], operation: 'update' };

    assertStatus(await post('bulk-lists', { ...bulk, admin_id: adminId }), 200);
    assertStatus(await post('bulk-lists', { ...bulk, admin_id: '' }), 200);

    const { admin_id: bulkPrimary = false } = await assignment();

    assert.equal(bulkPrimary, null);
});

const listSettings = { name: 'V1 updates', description: 'Test list', sender_email: sender, reply_to: replyTo };
const lists = '/api/v1/lists';
const subscriptions = '/api/v1/me/subscriptions';

const addAdmin = async (database, config, email) => {
    const id = randomUUID();
    const sessionVersion = randomUUID();

    await database.query(`INSERT INTO admin_accounts (id, email, name, session_version, password_hash)
        VALUES (?, ?, 'List administrator', ?, 'test-hash')`, [id, email, sessionVersion]);

    return { id, bearer: adminSessionToken(config, { id, session_version: sessionVersion }) };
};

test('Owner Add to a list sends a new link by directory ID and keeps one address with two independent memberships', async (t) => {
    const { config = {}, database = {}, request, invite, listId = '', invitationLinks, mailCount, latestMail } = await fixture(t);
    const email = 'reader@example.test';
    const { token: original = '', id: first = '' } = await invite(email);
    const confirm = token => request('POST', '/api/v1/confirm', { token }, { bearer: '' });
    assertStatus(await confirm(original), 200);
    const { id: second = '' } = await (await request('POST', lists, listSettings)).json();
    const directory = async () => {
        const { recipients = [] } = await (await request('GET', '/api/v1/recipients')).json();

        assert.equal(recipients.length, 1);

        return recipients;
    };
    const before = await directory();
    const [{ id: addressId = '' } = {}] = before;
    const selected = new Set([addressId]);
    assert.notEqual(addressId, first);
    assert.deepEqual(directoryInvitations(before, selected, listId), []);
    const targets = directoryInvitations(before, selected, second);
    assert.deepEqual(targets, [{ email_id: addressId }]);
    const path = `${lists}/${second}/memberships`;
    const { id: manager = '', bearer = '' } = await addAdmin(database, config, 'manager@example.test');
    assertStatus(await request('PUT', `${lists}/${second}/admins`, { admin_id: manager }), 200);
    assertStatus(await request('POST', path, { email_id: addressId }, { bearer }), 403);
    assertStatus(await request('POST', path, { email_id: randomUUID() }), 404);
    assertStatus(await request('POST', path, { email_id: addressId, email }), 400);
    assertStatus(await request('POST', '/api/v1/subscribe', { list_id: second, email_id: addressId }, { bearer: '' }), 400);
    assert.equal(mailCount(), 1);
    await sendInvitations(targets, 'test transport', async (target) => {
        assertStatus(await request('POST', path, target), 201);
    });
    const { token: link = '' } = invitationLinks();
    const { envelope: { to = [] } = {}, subject = '' } = latestMail();
    assert.deepEqual(to, [email]);
    assert.match(subject, /V1 updates/);
    assert.notEqual(link, original);
    assert.equal(mailCount(), 2);
    assertStatus(await confirm(original), 200);
    const [{ id: shared = '', confirmed_lists: joined = [], pending_lists: pending = [] } = {}] = await directory();
    assert.equal(shared, addressId);
    assert.deepEqual(joined, [{ id: listId, name: 'Updates' }]);
    assert.deepEqual(pending, [{ id: second, name: 'V1 updates' }]);
    assertStatus(await confirm(link), 200);
    const after = await directory();
    const [{ id: sameAddress = '', confirmed_lists: both = [], pending_lists: waiting = [] } = {}] = after;
    assert.equal(sameAddress, addressId);
    assert.deepEqual(both, [...joined, ...pending]);
    assert.deepEqual(waiting, []);
    assert.deepEqual(directoryInvitations(after, selected, second), []);
    assertStatus(await request('POST', path, { email_id: addressId }), 409);
    assert.equal(mailCount(), 2);
});

test('an existing address gets an independent signup link and confirmation for each list', async (t) => {
    const { database = {}, request, invite, listId = '', invitationLinks, mailCount } = await fixture(t);
    const email = 'reader@mac.com';
    const anonymous = { bearer: '' };
    const { id: first = '', token: firstToken = '' } = await invite(email);
    const confirm = token => request('POST', '/api/v1/confirm', { token }, anonymous);
    assertStatus(await confirm(firstToken), 200);

    const second = await request('POST', lists, { ...listSettings, public_signup: true });
    const { id: otherList = '' } = await second.json();
    const signup = () => request('POST', '/api/v1/subscribe', { list_id: otherList, email: email.toUpperCase() }, anonymous);
    assertStatus(await signup(), 200);
    const { token: secondToken = '', unsubscribe = '' } = invitationLinks();

    assert.notEqual(firstToken, secondToken);
    assert.equal(mailCount(), 2);
    const memberships = async () => {
        const { rows = [] } = await database.query(`SELECT r.id, r.list_id, r.email_id, r.status FROM recipients r
            JOIN emails e ON r.email_id = e.id WHERE e.address = ? ORDER BY r.rowid`, [email]);

        return rows;
    };
    assertStatus(await confirm(firstToken), 200);
    const [{ id = '', list_id: originalList = '', email_id: original = '', status = '' } = {},
        { id: other = '', list_id: target = '', email_id: shared = '', status: pending = '' } = {}] = await memberships();
    assert.deepEqual([id, originalList, status], [first, listId, 'confirmed']);
    assert.deepEqual([target, shared, pending], [otherList, original, 'pending']);
    assert.notEqual(id, other);
    assertStatus(await confirm(secondToken), 200);
    assert.deepEqual((await memberships()).map(({ status: state = '' }) => state), ['confirmed', 'confirmed']);
    assert.deepEqual(await (await signup()).json(), { submitted: true });
    assert.equal(mailCount(), 2);

    const { events = [] } = await (await request('GET', registrationMailPath)).json();
    assert.deepEqual(events.map(({ list_name: name = '', status: result = '', source = '', resend = false }) => [name, source, result, resend]), [
        ['V1 updates', 'signup', 'skipped', true], ['V1 updates', 'signup', 'accepted', false], ['Updates', 'invitation', 'accepted', false]
    ]);
    assertStatus(await request('POST', '/api/v1/unsubscribe', { token: unsubscribe, scope: 'list' }, anonymous), 200);
    assert.deepEqual((await memberships()).map(({ id: member = '' }) => member), [first]);
    const { events: history = [] } = await (await request('GET', registrationMailPath)).json();
    assert.deepEqual(history.map(({ email: address = '' }) => address ?? 'removed'), ['removed', 'removed', email]);
});

test('a queue outage keeps public signup responses private and reports manual invitation failures', async (t) => {
    const { listId = '', request, mailCount } = await fixture(t, { publish() { throw new Error('Queue unavailable'); } });
    const list = `${lists}/${listId}`;
    const members = `${list}/memberships`;
    const confirmed = 'confirmed@example.test';
    const recent = 'recent@example.test';

    assertStatus(await request('PUT', list, { ...listSettings, public_signup: true }), 200);
    assertStatus(await request('POST', `${members}/import`, { emails: confirmed }), 200);
    const { recipients: [{ id = '' } = {}] = [] } = await (await request('GET', members)).json();
    assertStatus(await request('POST', `${members}/${id}/approve`), 200);
    const signup = async (email) => {
        const response = await request('POST', '/api/v1/subscribe', { list_id: listId, email }, { bearer: '' });

        assertStatus(response, 200);
        assert.deepEqual(await response.json(), { submitted: true });
    };

    await signup(confirmed);
    await signup(recent);
    await signup(recent);
    const invitation = await request('POST', members, { email: 'manual@example.test' });
    assertStatus(invitation, 503);
    const { code = '' } = await invitation.json();
    assert.equal(code, 'queue_unavailable');
    assert.equal(mailCount(), 0);
    const { events = [] } = await (await request('GET', registrationMailPath)).json();
    assert.deepEqual(events.map(({ source = '', status = '' }) => [source, status]), [
        ['invitation', 'failed'], ['signup', 'skipped'], ['signup', 'failed'], ['signup', 'skipped']
    ]);
});

test('approval while SMTP is in progress does not hide the actual result or allow a duplicate send', async (t) => {
    const { promise: started = false, resolve: signalStart = false } = Promise.withResolvers();
    const { promise: sending = false, resolve: finish = false } = Promise.withResolvers();
    let job = {};
    const { request, listId = '', sendBatch = false, mailCount } = await fixture(t, {
        publish(queued) { job = queued; },
        deliver() {
            signalStart();

            return sending;
        }
    });
    const members = `${lists}/${listId}/memberships`;
    const email = 'in-flight@example.test';
    const { id = '' } = await (await request('POST', members, { email })).json();
    const report = async () => (await request('GET', registrationMailPath)).json();
    const pending = sendBatch(job);
    await started;
    assertStatus(await request('POST', `${members}/${id}/approve`), 200);
    const { events: [during = {}] = [] } = await report();
    finish({ accepted: [email], response: '250 2.0.0 OK queued as Q123' });
    await pending;
    await sendBatch(job);
    const { status = '', detail = '' } = during;
    assert.equal(status, 'sending');
    assert.equal(detail, null);
    const { events: [{ status: result = '', smtp_response: receipt = '' } = {}] = [] } = await report();
    assert.deepEqual([result, receipt, mailCount()], ['accepted', '250 2.0.0 queued as Q123', 1]);
    const { recipients: [{ status: confirmed = '', invite_sent_at: sent = 0 } = {}] = [] } = await (await request('GET', members)).json();
    assert.equal(confirmed, 'confirmed');
    assert.equal(sent, null);
});

test('a deferred signup, suppressed retries and a successful resend leave distinct owner-only SMTP records', async (t) => {
    let attempts = 0;
    const { database = {}, config = {}, request, listId = '', invitationLinks } = await fixture(t, {
        deliver({ envelope: { to = [] } = {} } = {}) {
            attempts += 1;

            if (attempts === 1) throw { responseCode: 451, response: '451 4.7.1 Try again later SECRET', command: 'RCPT TO' };

            return { accepted: to, response: '250 2.0.0 Ok: queued as XYZ-123 SECRET', messageId: '<local-abc@example.test>' };
        }
    });
    const { id: adminId = '', bearer = '' } = await addAdmin(database, config, 'manager@example.test');
    const list = `${lists}/${listId}`;
    const anonymous = { bearer: '' };
    assertStatus(await request('PUT', list, { ...listSettings, public_signup: true }), 200);
    assertStatus(await request('PUT', `${list}/admins`, { admin_id: adminId }), 200);
    const email = 'signup@example.test';
    const signup = () => request('POST', '/api/v1/subscribe', { list_id: listId, email }, anonymous);
    const deferral = await signup();
    assertStatus(deferral, 200);
    assert.deepEqual(await deferral.json(), { submitted: true });
    assert.deepEqual(await (await signup()).json(), { submitted: true });
    const cooldown = await request('POST', `${list}/memberships`, { email }, { bearer });
    assertStatus(cooldown, 429);
    const { code = '' } = await cooldown.json();
    assert.equal(code, 'invitation_cooldown');
    assert.equal(attempts, 1);
    const { rows: [{ id = '', invite_sent_at: last = 0 } = {}] = [] } = await database.query('SELECT id, invite_sent_at FROM recipients');
    assert.equal(last, null);
    await database.query('UPDATE recipients SET invited_at = unixepoch() - 301');
    assert.deepEqual(await (await signup()).json(), { submitted: true });
    const { token = '' } = invitationLinks();
    await database.query('UPDATE recipients SET invited_at = unixepoch() - 301');
    assert.deepEqual(await (await signup()).json(), { submitted: true });
    assertStatus(await request('POST', `${list}/memberships/${id}/approve`), 200);
    assert.equal(attempts, 2);
    const { rows: [quota = {}] = [] } = await database.query('SELECT COUNT(*) AS total FROM smtp_attempts');
    assert.deepEqual(quota, { total: 2 });

    assertStatus(await request('GET', registrationMailPath, {}, anonymous), 401);
    assertStatus(await request('GET', registrationMailPath, {}, { bearer }), 403);
    assertStatus(await request('GET', `${registrationMailPath}?offset=-1`), 400);
    assertStatus(await request('POST', registrationMailPath), 405);
    assertStatus(await request('PUT', '/api/v1/admins/co-owner', { admin_id: adminId }), 200);
    const report = await request('GET', '/api/mail?v1_list_path=registration-mail', {}, { bearer });
    assertStatus(report, 200);
    const { headers = new Headers() } = report;
    assert.match(headers.get('cache-control'), /no-store/);
    const data = await report.json();
    const { events = [] } = data;
    const [{ detail: recent = '' } = {}, accepted = {}, , { detail: skipped = '' } = {}, deferred = {}] = events;
    assert.deepEqual(events.map(({ status = '' }) => status), ['skipped', 'accepted', 'skipped', 'skipped', 'cancelled']);
    assert.match(recent, /hour/);
    assert.match(skipped, /five minutes/);
    const { smtp_response: reply = '', message_id: messageId = '', resend = false, email: address = '', sender_email: from = '' } = accepted;
    assert.deepEqual([reply, messageId, resend, address, from], ['250 2.0.0 queued as XYZ-123', '<local-abc@example.test>', true, email, sender]);
    const { smtp_response: reason = '', resend: first = true } = deferred;
    assert.deepEqual([reason, first], ['451 4.7.1', false]);
    assert.equal(JSON.stringify(events).includes(token), false);
    assert.doesNotMatch(JSON.stringify(events), /SECRET|nonce|unsubscribe|password/);
    const html = ownerView({ page: 'registration-mail', data });
    assert.match(html, /Accepted by SMTP/);
    assert.match(html, /&lt;local-abc@example.test&gt;/);
    assert.match(html, /Cancelled/);
    assertStatus(await request('PUT', '/api/v1/admins/co-owner', { admin_id: '' }), 200);
    assertStatus(await request('GET', '/api/mail?v1_list_path=registration-mail', {}, { bearer }), 403);
    const { recipients: [member = {}] = [] } = await (await request('GET', `${list}/memberships`, {}, { bearer })).json();
    const { invite_delivery: delivery = '' } = member;
    assert.equal(delivery, 'accepted');
    assert.doesNotMatch(JSON.stringify(member), /smtp_response|message_id|XYZ-123/);
});

test('registration mail distinguishes a rejection, an unknown outcome, a provider deferral and a blocked send', async (t) => {
    const { request, listId = '', mailCount } = await fixture(t, {
        deliver({ envelope: { to: [address = ''] = [] } = {} } = {}) {
            if (address === 'rejected@example.test') throw { command: 'RCPT TO', responseCode: 550, response: '550 5.1.1 Address rejected' };

            if (address === 'timeout@example.test') throw { code: 'ETIMEDOUT', timeoutType: 'SOCKET_TIMEOUT' };

            throw { responseCode: 452, response: '452 4.2.2 Quota exceeded' };
        }
    });
    const attempt = email => request('POST', `${lists}/${listId}/memberships`, { email });
    assertStatus(await attempt('rejected@example.test'), 201);
    assertStatus(await attempt('timeout@example.test'), 201);
    assertStatus(await attempt('quota@example.test'), 201);
    const blocked = await attempt('blocked@example.test');
    assertStatus(blocked, 201);
    const { delivery = '' } = await blocked.json();
    assert.equal(delivery, 'queued');
    assert.equal(mailCount(), 3);
    const { events = [] } = await (await request('GET', registrationMailPath)).json();
    assert.deepEqual(events.map(({ status = '', smtp_response: response = '' }) => [status, response ?? '']),
        [['retry_scheduled', ''], ['retry_scheduled', '452 4.2.2'], ['unknown', ''], ['failed', '550 5.1.1']]);
});

test('registration mail labels previews, pages newest first and retires interrupted sends as unknown', async (t) => {
    const { database = {}, invite, request, listId = '' } = await fixture(t, { preview: true });
    const { id = '' } = await invite('preview@example.test');
    await database.query(`WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM seq WHERE n < 100)
        INSERT INTO registration_mail_log (list_id, recipient_id, sender_email, source, resend, status, attempted_at)
        SELECT ?, ?, ?, 'invitation', 1, 'sending', unixepoch() - 121 FROM seq`, [listId, id, sender]);
    const first = await (await request('GET', registrationMailPath)).json();
    const { events = [], more = false } = first;
    assert.equal(events.length, 100);
    assert.equal(more, true);
    const [{ status = '', message_id: reference = '', smtp_response: reply = '' } = {}, ...older] = events;
    assert.equal(status, 'preview');
    assert.equal(reference, null);
    assert.equal(reply, null);
    const html = ownerView({ page: 'registration-mail', data: first });
    assert.match(html, /Preview only/);
    assert.doesNotMatch(html, /Accepted by SMTP/);
    const page = await (await request('GET', `${registrationMailPath}?offset=100`)).json();
    const { events: remaining = [], more: next = true } = page;
    assert.deepEqual([remaining.length, next], [1, false]);
    const [{ id: oldest = 0, status: last = '' } = {}] = remaining;
    assert.equal(last, 'unknown');
    assert.ok(older.every(({ id: logId = 0, status: result = '' }) => result === 'unknown' && logId > oldest));
    assert.match(ownerView({ page: 'registration-mail', data: page }), /Previous page/);
    assertStatus(await request('DELETE', `${lists}/${listId}`), 200);
    const { rows = [] } = await database.query('SELECT id FROM registration_mail_log');
    assert.deepEqual(rows, []);
});

test('v1 list management keeps the existing dashboard session and list permissions', async (t) => {
    const { config = {}, database = {}, listId = '', request } = await fixture(t);
    const { id: adminId = '', bearer = '' } = await addAdmin(database, config, 'manager@example.test');
    const admin = { bearer };
    const list = `${lists}/${listId}`;

    assertStatus(await request('GET', lists, {}, { bearer: '' }), 401);
    const overview = await request('GET', lists);
    assertStatus(overview, 200);
    const { user: { role = '' } = {}, lists: [{ id: visible = '' } = {}] = [], active_recipient_limit: limit = 0 } = await overview.json();
    assert.deepEqual([role, visible, limit], ['owner', listId, 93]);

    const proxy = await request('GET', `/api/mail?v1_list_path=lists/${listId}`);
    assertStatus(proxy, 200);
    const { id: routed = '' } = await proxy.json();
    assert.equal(routed, listId);

    assertStatus(await request('GET', `${list}/admins`, {}, admin), 403);
    assertStatus(await request('PUT', list, listSettings, admin), 403);
    assertStatus(await request('PUT', `${list}/admins`, { admin_id: adminId }), 200);
    assertStatus(await request('PUT', `${list}/admins`, { admin_id: '' }, admin), 403);
    assertStatus(await request('PUT', list, { ...listSettings, id: randomUUID(), public_signup: true }, admin), 200);
    assertStatus(await request('GET', `${list}/signup-qr`, {}, admin), 200);
    assertStatus(await request('DELETE', list, {}, { ...admin, requestOrigin: 'https://foreign.example.test' }), 403);

    const duplicated = await request('POST', `${list}/duplicate`, {}, admin);
    assertStatus(duplicated, 201);
    const { id: copy = '' } = await duplicated.json();
    const duplicate = await request('GET', `${lists}/${copy}`, {}, admin);
    const { name = '', public_signup: signup = true } = await duplicate.json();
    assert.match(name, /V1 updates/);
    assert.equal(signup, false);

    const created = await request('POST', lists, listSettings);
    assertStatus(created, 201);
    const { id: additional = '' } = await created.json();

    assertStatus(await request('POST', `${lists}/bulk`, { ids: [additional], operation: 'delete' }, admin), 403);
    assertStatus(await request('POST', `${lists}/bulk`, { ids: [additional], operation: 'delete' }), 200);
    assertStatus(await request('DELETE', `${lists}/${copy}`, {}, admin), 200);
    assertStatus(await request('GET', `${lists}/${copy}`), 404);
});

test('v1 membership actions preserve read-only access, list scope, and owner-only approval', async (t) => {
    const { config = {}, database = {}, listId = '', request, mailCount } = await fixture(t);
    const { id: adminId = '', bearer = '' } = await addAdmin(database, config, 'manager@example.test');
    const admin = { bearer };
    const collection = `${lists}/${listId}/memberships`;
    const email = 'invitee@example.test';

    assertStatus(await request('POST', collection, { email }, admin), 403);
    assertStatus(await request('PUT', `${lists}/${listId}/admins`, { coadmins: [adminId] }), 200);
    const invite = await request('POST', collection, { email, list_id: randomUUID() }, admin);
    assertStatus(invite, 201);
    const { id = '', status = '' } = await invite.json();
    assert.equal(status, 'pending');
    assert.equal(mailCount(), 1);

    const member = `${collection}/${id}`;
    assertStatus(await request('POST', `${member}/approve`, {}, admin), 403);
    assertStatus(await request('PATCH', member, { active: false }, admin), 200);
    assertStatus(await request('POST', `${member}/approve`), 200);

    const { bearer: outsider = '' } = await addAdmin(database, config, 'outside@example.test');
    const roster = await request('GET', collection, {}, { bearer: outsider });
    assertStatus(roster, 200);
    const { recipients: [row = {}] = [] } = await roster.json();
    const { id: visibleId = '', status: confirmed = '', active = true } = row;
    assert.deepEqual([visibleId, confirmed, active], [id, 'confirmed', false]);
    assert.equal(Object.hasOwn(row, 'confirmed_ip'), false);
    assertStatus(await request('DELETE', member, {}, { bearer: outsider }), 403);
    assertStatus(await request('POST', `${member}/admin-invitation`, { name: 'Invitee' }, admin), 200);
    assertStatus(await request('POST', `${member}/admin-invitation/resend`, {}, { bearer: outsider }), 403);
    assertStatus(await request('POST', `${member}/admin-invitation/resend`, {}, admin), 200);
    assert.equal(mailCount(), 3);

    const second = await request('POST', lists, listSettings);
    const { id: secondId = '' } = await second.json();
    assertStatus(await request('DELETE', `${lists}/${secondId}/memberships/${id}`), 404);

    const imported = await request('POST', `${collection}/import`, { emails: 'one@example.test, two@example.test' }, admin);
    assert.deepEqual(await imported.json(), { added: 2, existing: 0 });
    const { rows = [] } = await database.query('SELECT id FROM recipients WHERE list_id = ? AND id != ?', [listId, id]);
    assertStatus(await request('POST', `${collection}/bulk-remove`, { ids: rows.map(({ id: memberId = '' }) => memberId) }, admin), 200);
    assertStatus(await request('DELETE', member, {}, admin), 200);
    assert.deepEqual(await (await request('GET', collection, {}, admin)).json(), { recipients: [] });
    assertStatus(await request('GET', '/api/v1/recipients', {}, admin), 403);
    assertStatus(await request('GET', '/api/v1/recipients'), 200);
});

test('A private roster is visible to its managers and owners through the list and memberships APIs', async (t) => {
    const { config = {}, database = {}, listId = '', invite, request } = await fixture(t);
    const { id: managerId = '', bearer: manager = '' } = await addAdmin(database, config, 'manager@example.test');
    const { id: coadminId = '', bearer: coadmin = '' } = await addAdmin(database, config, 'coadmin@example.test');
    const { bearer: outsider = '' } = await addAdmin(database, config, 'outside@example.test');
    const list = `${lists}/${listId}`;
    const members = `${list}/memberships`;
    const email = 'private@example.test';

    await invite(email);
    assertStatus(await request('PUT', `${list}/admins`, { admin_id: managerId, coadmins: [coadminId] }), 200);
    assertStatus(await request('PUT', list, { ...listSettings, roster_private: true }, { bearer: manager }), 200);
    assertStatus(await request('PUT', list, listSettings, { bearer: coadmin }), 200);

    const details = await request('GET', list, {}, { bearer: outsider });
    assertStatus(details, 200);
    const { roster_private: hidden = false, recipients = [] } = await details.json();
    assert.equal(hidden, true);
    assert.deepEqual(recipients, []);

    const legacy = await request('GET', `/api/mail?action=list&id=${listId}`, {}, { bearer: outsider });
    assertStatus(legacy, 200);
    const { recipients: legacyRecipients = [] } = await legacy.json();
    assert.deepEqual(legacyRecipients, []);
    assertStatus(await request('GET', members, {}, { bearer: outsider }), 403);
    assertStatus(await request('PUT', list, { ...listSettings, roster_private: false }, { bearer: outsider }), 403);

    const visibleEmails = async (options = {}) => {
        const response = await request('GET', members, {}, options);
        assertStatus(response, 200);
        const { recipients: rows = [] } = await response.json();

        return rows.map(({ email: address = '' } = {}) => address);
    };

    assert.deepEqual(await visibleEmails(), [email]);
    assert.deepEqual(await visibleEmails({ bearer: manager }), [email]);
    assert.deepEqual(await visibleEmails({ bearer: coadmin }), [email]);

    const { id: copy = '' } = await (await request('POST', `${list}/duplicate`, {}, { bearer: outsider })).json();
    const { roster_private: copyHidden = false, recipients: copied = [] } = await (await request('GET', `${lists}/${copy}`)).json();
    assert.equal(copyHidden, true);
    assert.deepEqual(copied, []);

    assertStatus(await request('PUT', list, { ...listSettings, roster_private: false }), 200);
    assert.deepEqual(await visibleEmails({ bearer: outsider }), [email]);
});

test('v1 self-service uses the session email and preserves public signup, confirmation and unsubscribe links', async (t) => {
    const { config = {}, database = {}, listId = '', request, invite, get, invitationLinks, post } = await fixture(t);
    const email = 'reader@example.test';
    const { bearer = '' } = await addAdmin(database, config, email);
    const member = { bearer };
    const { id: privateMembership = '' } = await invite(email);
    const { id: otherMembership = '' } = await invite('another@example.test');
    const publicList = await request('POST', lists, { ...listSettings, public_signup: true });
    const { id: publicListId = '' } = await publicList.json();

    assertStatus(await request('GET', subscriptions, {}, { bearer: '' }), 401);
    assertStatus(await request('GET', subscriptions), 403);
    const own = await request('GET', subscriptions, {}, member);
    const { subscriptions: rows = [] } = await own.json();
    assert.deepEqual(rows.map(({ id = '' }) => id), [privateMembership]);
    assertStatus(await request('POST', `${subscriptions}/${listId}`, {}, member), 404);
    assertStatus(await request('POST', `${subscriptions}/${publicListId}`, { email: 'another@example.test' }, member), 200);

    const { token = '', unsubscribe = '' } = invitationLinks();
    assertStatus(await get('confirm', token), 200);
    assertStatus(await post('confirm', { token }, ''), 200);
    const { subscriptions: afterConfirm = [] } = await (await request('GET', subscriptions, {}, member)).json();
    const { status = '' } = afterConfirm.find(({ list_id: id = '' }) => id === publicListId) ?? {};
    assert.equal(status, 'confirmed');
    assertStatus(await post('unsubscribe', { token: unsubscribe }, ''), 200);

    assertStatus(await request('GET', `/api/subscribe?list=${publicListId}`, {}, { bearer: '' }), 200);
    assertStatus(await request('POST', '/api/subscribe', { list_id: publicListId, email: 'public-reader@example.test' }, { bearer: '' }), 200);
    const { token: publicToken = '', unsubscribe: publicUnsubscribe = '' } = invitationLinks();
    assertStatus(await post('confirm', { token: publicToken }, ''), 200);
    assertStatus(await request('GET', `/api/unsubscribe?${new URLSearchParams({ token: publicUnsubscribe })}`, {}, { bearer: '' }), 200);
    assertStatus(await request('POST', '/api/unsubscribe', { token: publicUnsubscribe, scope: 'list' }, { bearer: '' }), 200);

    assertStatus(await request('DELETE', `${subscriptions}/${listId}`, { email: 'another@example.test' }, member), 200);
    assert.deepEqual(await (await request('GET', subscriptions, {}, member)).json(), { subscriptions: [] });
    const { rows: retained = [] } = await database.query('SELECT id FROM recipients WHERE id = ?', [otherMembership]);
    assert.deepEqual(retained, [{ id: otherMembership }]);
});

test('The public forms use v1 when opening existing signup and emailed links', async (t) => {
    const { config: { origin = '' } = {}, database = {}, request, invite, latestMail } = await fixture(t);
    const email = 'public-links@example.test';
    const { id: invited = '' } = await invite(email);
    const { text = '' } = latestMail();
    const emailedLinks = text.split('\n').filter(line => line.startsWith(origin)).map(href => new URL(href));
    const confirmation = emailedLinks.find(({ pathname = '' }) => pathname.startsWith('/confirm/'));
    const unsubscribe = emailedLinks.find(({ pathname = '' }) => pathname === '/unsubscribe');
    assert.ok(confirmation && unsubscribe);

    const anonymous = { bearer: '' };
    const created = await request('POST', lists, { ...listSettings, public_signup: true });
    assertStatus(created, 201);
    const { id: publicListId = '' } = await created.json();
    const signup = new URL(`/subscribe?list=${publicListId}`, origin);
    const read = async (method, path, data = {}) => {
        assert.match(path, /^\/api\/v1\/(subscribe|confirm|unsubscribe)(?:\?|$)/);
        const response = await request(method, path, data, anonymous);

        assertStatus(response, 200);

        return response.json();
    };
    let heading = '';
    const unexpected = (...args) => assert.fail(`Unexpected administrator action with ${args.length} arguments.`);
    const open = url => createAccessActions({
        ...publicLocation(url),
        apiGet: (path, params = {}) => read('GET', `${path}?${new URLSearchParams(params)}`),
        apiPost: (path, data = {}) => read('POST', path, data),
        publicCard(title = '', content = '', focus = false) {
            assert.equal(typeof content, 'string');
            assert.equal(typeof focus, 'boolean');
            heading = title;
        },
        showLogin: unexpected, showAdminAccount: unexpected, showPasswordReset: unexpected, ownerPasswordHelp: unexpected,
        refreshDashboard: unexpected, focusHeading: unexpected, setSession: unexpected
    });
    const { boot: loadSignup, forms: { subscribe } = {} } = open(signup);
    await loadSignup();
    const { name = '' } = listSettings;
    assert.equal(heading, name);
    assertStatus(await request('POST', '/api/v1/subscribe', { list_id: publicListId, email }, {
        ...anonymous, requestOrigin: 'https://another.example.test'
    }), 403);
    await subscribe({ data: { email } });
    assert.equal(heading, 'Check your inbox');
    const { rows: [{ status = '' } = {}] = [] } = await database.query('SELECT status FROM recipients WHERE list_id = ?', [publicListId]);
    assert.equal(status, 'pending');

    const { boot: loadConfirmation, forms: { confirm } = {} } = open(confirmation);
    await loadConfirmation();
    assert.equal(heading, 'Confirm subscription');
    await confirm();
    assert.equal(heading, 'Subscription confirmed');

    const { boot: loadUnsubscribe, forms: { unsubscribe: remove } = {} } = open(unsubscribe);
    await loadUnsubscribe();
    assert.equal(heading, 'Privacy and unsubscribe');
    const { token = '' } = publicLocation(unsubscribe);
    const rewrite = `/api/mail?${new URLSearchParams({ v1_list_path: 'unsubscribe', token })}`;
    assertStatus(await request('GET', rewrite, {}, anonymous), 200);
    await remove({ event: { submitter: { value: 'list' } } });
    assert.equal(heading, 'Unsubscribed');
    const { rows: removed = [] } = await database.query('SELECT id FROM recipients WHERE id = ?', [invited]);
    assert.deepEqual(removed, []);
    await remove({ event: { submitter: { value: 'all' } } });
    assert.equal(heading, 'Unsubscribed from all lists');
    const { rows: remaining = [] } = await database.query('SELECT id FROM emails WHERE address = ?', [email]);
    assert.deepEqual(remaining, []);
});
