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
import { publicLocation } from '../public/subscriber-views.js';

const schema = await readFile(new URL('../lib/schema.sql', import.meta.url), 'utf8');
const sender = 'sender@example.test';
const replyTo = 'reply@example.test';

const assertStatus = ({ status = 0 } = {}, expected) => assert.equal(status, expected);

const fixture = async (t) => {
    const config = readConfig({
        APP_ORIGIN: 'http://localhost:3000',
        ADMIN_PASSWORD: 'test-owner-password',
        APP_SECRET: 'local-test-only-membership-approval-secret',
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

            return { accepted: to };
        },
        close() {}
    });
    const service = createService(database, config, transportFactory);
    const handler = createHandler({ database, config, transportFactory, service });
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

    return { config, database, mailCount: () => emails.length, latestMail: () => emails.at(-1) ?? {}, get, invitationLinks, invite, listId, post, request };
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
