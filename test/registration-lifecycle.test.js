import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { createClient } from '@libsql/client';

import { exportBackup, purgeDatabase, restoreBackup } from '../lib/backup.js';
import { databaseQueries } from '../lib/db.js';
import { createHandler } from '../lib/handler.js';
import { storedRecipientLimit } from '../lib/recipient-limits.js';
import { readConfig, sessionToken } from '../lib/security.js';
import { createService } from '../lib/service.js';

const schema = await readFile(new URL('../lib/schema.sql', import.meta.url), 'utf8');
const sender = 'sender@example.test';
const reply = 'reply@example.test';
const owner = { role: 'owner', primary: true };
const email = 'reader@example.test';

const fixture = async (t) => {
    const client = createClient({ url: 'file::memory:', concurrency: 1 });
    t.after(() => client.close());
    await client.execute('PRAGMA foreign_keys = ON');
    await client.executeMultiple(schema);
    const database = databaseQueries(client, { local: true });
    const config = readConfig({
        APP_ORIGIN: 'http://localhost:3000',
        ADMIN_PASSWORD: 'test-owner-password',
        APP_SECRET: 'test-only-local-registration-lifecycle-secret',
        MAIL_SENDERS: JSON.stringify({ [sender]: 'test' }),
        MAIL_REPLY_FORWARDERS: JSON.stringify([reply])
    });
    let jobs = [];
    let sent = [];
    let duringSend;
    const onSend = (callback) => { duringSend = callback; };
    const enqueueMailing = (job) => { jobs = [...jobs, job]; };
    const transport = () => ({
        async sendMail(message) {
            const { envelope: { to = [] } = {} } = message;
            sent = [...sent, message];

            if (typeof duringSend === 'function') await duringSend(sent.length);

            return { accepted: to, response: '250 2.0.0 OK' };
        },
        close() {}
    });
    const service = createService(database, config, transport, { enqueueMailing });
    const whileSending = async (job, check) => {
        const { promise: started = false, resolve: signal = false } = Promise.withResolvers();
        const { promise: paused = false, resolve: resume = false } = Promise.withResolvers();
        onSend(() => {
            signal();

            return paused;
        });
        const delivery = service.sendBatch(job);
        await started;
        try {
            await check();
        } finally {
            resume();
            await delivery;
        }
    };
    const handler = createHandler({ database, config, service, enqueueMailing });
    const { origin = '' } = config;
    const request = (path, data = {}, authenticated = false) => handler(new Request(new URL(path, origin), {
        method: 'POST', body: JSON.stringify(data), headers: {
            Origin: origin, 'Content-Type': 'application/json', 'x-seshets-lists-client-ip': '127.0.0.1',
            ...(authenticated ? { Authorization: `Bearer ${sessionToken(config)}` } : {})
        }
    }));
    const createList = name => service.saveList({ name, description: 'Test', sender_email: sender, reply_to: reply, public_signup: true }, owner);
    const { id = '' } = await createList('News');

    return { database, service, createList, id, request, onSend, whileSending, jobs: () => jobs, sent: () => sent };
};

const invitationLinks = ({ text = '' } = {}) => {
    const links = text.split('\n').filter(line => line.startsWith('http://')).map(line => new URL(line));
    const { pathname = '' } = links.find(({ pathname: path = '' }) => path.startsWith('/confirm/')) ?? {};
    const { searchParams = new URLSearchParams() } = links.find(({ pathname: path = '' }) => path === '/unsubscribe') ?? {};

    return { token: pathname.split('/').at(-1), unsubscribe: searchParams.get('token') };
};

test('public and manager requests cannot duplicate an in-flight SMTP retry after the request cooldown', async (t) => {
    const { id = '', database = {}, service = {}, request, jobs, sent, onSend, createList } = await fixture(t);
    const { id: other = '' } = await createList('Events');
    let concurrent = [];
    onSend(async (attempt) => {
        if (attempt === 1) throw { responseCode: 451, response: '451 4.7.1 Try later' };

        const replies = await Promise.all([
            request('/api/v1/subscribe', { list_id: id, email }),
            request(`/api/v1/lists/${id}/memberships`, { email }, true),
            request(`/api/v1/lists/${other}/memberships`, { email }, true)
        ]);
        concurrent = replies.map(({ status = 0 }) => status);
    });
    await service.subscribe({ list_id: id, email });
    const [job = {}] = jobs();
    assert.deepEqual(await service.sendBatch(job), { retryAfterSeconds: 3600 });
    await database.query('UPDATE recipients SET invited_at = unixepoch() - 3601');
    await database.query('UPDATE registration_jobs SET retry_at = unixepoch() - 1');
    await service.sendBatch(job);
    assert.deepEqual(concurrent, [200, 429, 201]);
    assert.equal(jobs().length, 2);
    assert.equal(sent().length, 2);
    const { rows: [{ accepted = 0 } = {}] = [] } = await database.query('SELECT invite_sent_at IS NOT NULL AS accepted FROM recipients WHERE list_id = ?', [id]);
    assert.equal(accepted, 1);
});

test('a resend after an interrupted SMTP attempt preserves its unknown outcome', async (t) => {
    const { id = '', database = {}, service = {}, jobs, sent } = await fixture(t);
    await service.invite({ list_id: id, email }, owner);
    const [interrupted = {}] = jobs();
    await database.query('UPDATE recipients SET invited_at = unixepoch() - 301');
    await database.query("UPDATE registration_jobs SET state = 'sending', attempted_at = unixepoch() - 300");
    await database.query('UPDATE registration_mail_log SET attempted_at = unixepoch() - 300');
    await service.invite({ list_id: id, email }, owner);
    await service.sendBatch(interrupted);
    await service.sendBatch(jobs().at(-1));
    const { events = [] } = await service.registrationMail(owner);
    assert.deepEqual(events.map(({ status = '' }) => status), ['accepted', 'unknown']);
    assert.equal(sent().length, 1);
});

test('a new invitation cannot revive a manager confirmation link that already expired', async (t) => {
    const { id = '', database = {}, service = {}, request, jobs, sent } = await fixture(t);
    const target = `/api/v1/lists/${id}/memberships`;
    await request(target, { email }, true);
    await service.sendBatch(jobs().at(-1));
    const { token: expired = '' } = invitationLinks(sent().at(-1));
    await database.query('UPDATE recipients SET invited_at = unixepoch() - 604801, invite_sent_at = unixepoch() - 604801');
    await assert.rejects(service.confirm(expired, '127.0.0.1'), { status: 409 });
    await request(target, { email }, true);
    await service.sendBatch(jobs().at(-1));
    await assert.rejects(service.confirm(expired, '127.0.0.1'), { status: 409 });
    const { token = '' } = invitationLinks(sent().at(-1));
    assert.deepEqual(await service.confirm(token, '127.0.0.1'), { status: 'confirmed' });
});

test('a stale owner roster cannot approve an expired public signup after it released its spot', async (t) => {
    const { id = '', database = {}, service = {}, request, jobs } = await fixture(t);
    await service.subscribe({ list_id: id, email });
    const [{ id: membership = '' } = {}] = jobs();
    await database.query('UPDATE recipients SET invited_at = unixepoch() - 604801');
    const { status = 0 } = await request(`/api/v1/lists/${id}/memberships/${membership}/approve`, {}, true);
    assert.equal(status, 404);
    const { recipients = [] } = await service.memberships(id, owner);
    assert.deepEqual(recipients, []);
});

test('directory invitations keep selected email IDs when replacing expired public signups on the same list', async (t) => {
    const { database = {}, service = {}, id = '' } = await fixture(t);
    await service.subscribe({ list_id: id, email });
    await service.subscribe({ list_id: id, email: 'second@example.test' });
    await database.query('UPDATE recipients SET invited_at = unixepoch() - 604801');
    const { recipients: [{ id: first = '', lists = -1 } = {}, { id: second = '' } = {}] = [] } = await service.allRecipients(owner);
    assert.equal(lists, 0);
    await service.invite({ list_id: id, email_id: first }, owner);
    await service.invite({ list_id: id, email_id: second }, owner);
    const { rows = [] } = await database.query('SELECT email_id FROM recipients WHERE list_id = ?', [id]);
    assert.deepEqual(new Set(rows.map(({ email_id: key = '' }) => key)), new Set([first, second]));
    const { rows: publicSignups = [] } = await database.query('SELECT * FROM public_signup_memberships');
    assert.deepEqual(publicSignups, []);
});

test('a directory invitation can reuse an expired signup spot without breaking backup restore', async (t) => {
    const { database = {}, service = {}, id = '', createList } = await fixture(t);
    const { id: other = '' } = await createList('Other');
    await service.invite({ list_id: other, email }, owner);
    const { recipients: [{ id: address = '' } = {}] = [] } = await service.allRecipients(owner);
    const emails = Array.from({ length: storedRecipientLimit - 1 }, (_, i) => `member${i}@example.test`).join(',');
    await service.importRecipients({ list_id: id, emails }, owner);
    await service.subscribe({ list_id: id, email: 'expired@example.test' });
    await database.query('UPDATE recipients SET invited_at = unixepoch() - 604801 WHERE list_id = ? AND invited_at IS NOT NULL', [id]);
    await service.invite({ list_id: id, email_id: address }, owner);

    const archive = await new Response(exportBackup(database)).json();
    await purgeDatabase(database);
    await restoreBackup(database, archive);
    const { rows = [] } = await database.query('SELECT list_id FROM recipients WHERE email_id = ?', [address]);
    assert.deepEqual(new Set(rows.map(({ list_id: list = '' }) => list)), new Set([id, other]));
});

test('public signup on a full list keeps membership private and managers can still invite a pending member', async (t) => {
    const { service = {}, id = '', request, jobs } = await fixture(t);
    const emails = Array.from({ length: storedRecipientLimit }, (_, i) => `member${i}@example.test`).join(',');
    await service.importRecipients({ list_id: id, emails }, owner);
    const signup = address => request('/api/v1/subscribe', { list_id: id, email: address });
    const known = await signup('member0@example.test');
    const unknown = await signup(email);
    const { status: memberStatus = 0 } = known;
    const { status: newStatus = 0 } = unknown;
    assert.deepEqual([memberStatus, newStatus], [409, 409]);
    assert.deepEqual(await known.json(), await unknown.json());
    assert.equal(jobs().length, 0);
    await service.invite({ list_id: id, email: 'member0@example.test' }, owner);
    await service.subscribeSelf(id, { email: 'member1@example.test' });
    assert.equal(jobs().length, 2);
});

test('only an active registration claim prevents deleting its list or purging the database', async (t) => {
    const { database = {}, service = {}, createList, id = '' } = await fixture(t);
    const { id: other = '' } = await createList('Other');
    await service.invite({ list_id: id, email }, owner);
    await database.query("UPDATE registration_jobs SET state = 'sending'");
    await assert.rejects(service.deleteList({ id }, owner), { status: 409 });
    await assert.rejects(purgeDatabase(database), { status: 409 });
    await service.invite({ list_id: other, email }, owner);
    assert.deepEqual(await service.deleteList({ id: other }, owner), { removed: 1 });
    await database.query('UPDATE registration_mail_log SET attempted_at = unixepoch() - 121');
    assert.deepEqual(await service.deleteList({ id }, owner), { removed: 1 });
    assert.deepEqual(await purgeDatabase(database), { purged: true });
});

test('approving a membership during SMTP protects the receipt until the worker finishes', async (t) => {
    const { database = {}, service = {}, id = '', jobs, whileSending } = await fixture(t);
    await service.invite({ list_id: id, email }, owner);
    const [job = {}] = jobs();
    const { id: membership = '' } = job;
    await whileSending(job, async () => {
        await service.approveMembership({ list_id: id, id: membership }, owner);
        await assert.rejects(service.deleteList({ id }, owner), { status: 409 });
        await assert.rejects(purgeDatabase(database), { status: 409 });
    });
    const { rows = [] } = await database.query('SELECT status FROM registration_mail_log');
    assert.deepEqual(rows, [{ status: 'accepted' }]);
    assert.deepEqual(await service.deleteList({ id }, owner), { removed: 1 });
});

test('removing a membership during a retry protects only the current attempt until it goes stale', async (t) => {
    const { database = {}, service = {}, id = '', jobs, onSend, whileSending } = await fixture(t);
    await service.invite({ list_id: id, email }, owner);
    const [job = {}] = jobs();
    const { id: membership = '' } = job;
    onSend(() => { throw { responseCode: 451, response: '451 4.7.1 Try later' }; });
    assert.deepEqual(await service.sendBatch(job), { retryAfterSeconds: 3600 });
    await database.query('UPDATE registration_jobs SET retry_at = unixepoch() - 1');
    await whileSending(job, async () => {
        await service.removeRecipient({ list_id: id, id: membership }, owner);
        await assert.rejects(purgeDatabase(database), { status: 409 });
        await assert.rejects(service.deleteList({ id }, owner), { status: 409 });
        await database.query("UPDATE registration_mail_log SET attempted_at = unixepoch() - 121 WHERE status = 'sending'");
        assert.deepEqual(await purgeDatabase(database), { purged: true });
    });
});

test('cancelling an unclaimed invitation does not block cleanup', async (t) => {
    const { database = {}, service = {}, id = '', jobs } = await fixture(t);
    await service.invite({ list_id: id, email }, owner);
    const [{ id: membership = '' } = {}] = jobs();
    await service.approveMembership({ list_id: id, id: membership }, owner);
    assert.deepEqual(await service.deleteList({ id }, owner), { removed: 1 });
    assert.deepEqual(await purgeDatabase(database), { purged: true });
});

test('a registration retry uses its own claim time for cleanup protection', async (t) => {
    const { database = {}, service = {}, id = '' } = await fixture(t);
    await service.invite({ list_id: id, email }, owner);
    await database.query("UPDATE registration_mail_log SET attempted_at = unixepoch() - 3601, status = 'deferred'");
    await database.query(`INSERT INTO registration_mail_log (list_id, recipient_id, sender_email, source, resend, status)
        SELECT list_id, recipient_id, sender_email, source, resend, 'sending' FROM registration_mail_log`);
    await database.query("UPDATE registration_jobs SET state = 'sending', retry_log_id = (SELECT max(id) FROM registration_mail_log)");
    await assert.rejects(service.deleteList({ id }, owner), { status: 409 });
    await assert.rejects(purgeDatabase(database), { status: 409 });
    await database.query("UPDATE registration_mail_log SET attempted_at = unixepoch() - 121 WHERE status = 'sending'");
    assert.deepEqual(await purgeDatabase(database), { purged: true });
});

test('replacing an admin invitation cannot purge its in-flight SMTP receipt', async (t) => {
    const { database = {}, request, jobs, whileSending } = await fixture(t);
    const invite = () => request('/api/v1/admins', { name: 'New Admin', email }, true);
    const { status = 0 } = await invite();
    assert.equal(status, 200);
    const [job = {}] = jobs();
    await whileSending(job, async () => {
        const { status: replaced = 0 } = await invite();
        assert.equal(replaced, 200);
        await assert.rejects(purgeDatabase(database), { status: 409 });
    });
    const { rows = [] } = await database.query('SELECT status FROM smtp_receipts');
    assert.deepEqual(rows, [{ status: 'accepted' }]);
    assert.deepEqual(await purgeDatabase(database), { purged: true });
});

test('a password reset receipt without a job protects a removed admin only until the attempt goes stale', async (t) => {
    const { database = {} } = await fixture(t);
    await database.query(`INSERT INTO admin_accounts (id, email, name, session_version, removed_at)
        VALUES ('admin', 'admin@example.test', 'Admin', 'version', unixepoch())`);
    await database.query(`INSERT INTO smtp_receipts (kind, admin_id, sender_email, retry)
        VALUES ('password_reset', 'admin', ?, 1)`, [sender]);
    await assert.rejects(purgeDatabase(database), { status: 409 });
    await database.query('UPDATE smtp_receipts SET attempted_at = unixepoch() - 121');
    assert.deepEqual(await purgeDatabase(database), { purged: true });
});

test('account mail blocks a database purge only while the worker has a recent sending claim', async (t) => {
    const { database = {} } = await fixture(t);
    await database.query(`INSERT INTO admin_accounts (id, email, name, session_version)
        VALUES ('admin', 'admin@example.test', 'Admin', 'version')`);
    await database.query(`INSERT INTO account_mail_jobs (id, admin_id, reset, sender_email, reply_to, preview, state, attempted_at)
        VALUES ('job', 'admin', 0, ?, ?, 0, 'sending', unixepoch())`, [sender, reply]);
    await assert.rejects(purgeDatabase(database), { status: 409 });
    await database.query('UPDATE account_mail_jobs SET attempted_at = unixepoch() - 121');
    assert.deepEqual(await purgeDatabase(database), { purged: true });
    const { rows = [] } = await database.query('SELECT id FROM account_mail_jobs');
    assert.deepEqual(rows, []);
});
