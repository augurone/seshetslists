import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { createClient } from '@libsql/client';

import { databaseQueries } from '../lib/db.js';
import { createHandler } from '../lib/handler.js';
import { adminSessionToken, readConfig } from '../lib/security.js';
import { createService } from '../lib/service.js';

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
    const list = await post('save-list', { name: 'Updates', description: 'Test list', sender_email: sender, reply_to: replyTo });
    assertStatus(list, 200);
    const { id: listId = '' } = await list.json();
    const invite = async (email) => {
        const response = await post('invite', { list_id: listId, email });
        assertStatus(response, 200);

        const { id = '' } = await response.json();
        const { text = '' } = emails.at(-1) ?? {};
        const links = text.split('\n').filter(line => line.startsWith(origin)).map(line => new URL(line));
        const { pathname = '' } = links.find(({ pathname = '' } = {}) => pathname.startsWith('/confirm/')) ?? {};
        const { searchParams = new URLSearchParams() } = links.find(({ pathname = '' } = {}) => pathname === '/unsubscribe') ?? {};

        return { id, token: pathname.split('/').at(-1), unsubscribe: searchParams.get('token') };
    };

    return { config, database, mailCount: () => emails.length, get, invite, listId, post };
};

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
