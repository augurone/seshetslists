import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createClient } from '@libsql/client';

import { runBounceCron } from '../api/bounce-check.js';
import { purgeDatabase } from '../lib/backup.js';
import { createBounceService } from '../lib/bounces.js';
import { databaseQueries } from '../lib/db.js';
import { readConfig } from '../lib/security.js';
import { findSmtpReceipts } from '../lib/smtp-receipts.js';

const schema = await readFile(new URL('../lib/schema.sql', import.meta.url), 'utf8');
const sender = 'sender@example.test';
const other = 'second@example.test';
const id = '<attempt@example.test>';
const owner = { role: 'owner', primary: false };
const production = { VERCEL_ENV: 'production', CRON_SECRET: 'production-cron-test-secret' };
const settings = (options = {}) => readConfig({
    APP_ORIGIN: 'https://lists.example.test', APP_SECRET: 'local-test-secret-at-least-32-characters',
    ADMIN_PASSWORD: 'test-account-password', MAIL_SENDERS: JSON.stringify({ [sender]: 'mock-secret' }), ...options
}, production);

const fixture = async (t) => {
    const client = createClient({ url: 'file::memory:', concurrency: 1 });
    t.after(() => client.close());
    await client.execute('PRAGMA foreign_keys = ON');
    await client.executeMultiple(schema);
    const database = databaseQueries(client, { local: true });
    await database.query(`INSERT INTO admin_accounts (id, email, name, session_version) VALUES ('a', 'reader@example.test', 'Reader', 'v1')`, []);
    await database.query(`INSERT INTO smtp_receipts (kind, admin_id, sender_email, message_id, retry, status)
        VALUES ('password_reset', 'a', ?, ?, 1, 'accepted')`, [sender, id]);

    return database;
};

const mail = (uid, { action = 'failed', recipient = 'reader@example.test', messageId = id, address = `Final-Recipient: rfc822; ${recipient}` } = {}) => ({
    uid, receivedAt: 1890000000 + uid, source: Buffer.from([
        `Message-ID: <notice-${uid}@relay.test>`, 'Content-Type: multipart/report; report-type=delivery-status; boundary=sample', '',
        '--sample', 'Content-Type: text/plain', '', 'PRIVATE', '--sample', 'Content-Type: message/delivery-status', '',
        'Reporting-MTA: dns; mx.example.test', '', address, `Action: ${action}`,
        action === 'failed' ? 'Status: 5.1.1' : 'Status: 4.2.2', '', '--sample', 'Content-Type: text/rfc822-headers', '',
        `Message-ID: ${messageId}`, 'Subject: PRIVATE', '', '--sample--', ''
    ].join('\r\n'))
});
const page = (messages = [], lastUid = 1, more = false) => ({ uidValidity: '5', lastUid, more, messages });
const scheduled = (checkBounces, { secret = 'production-cron-test-secret', method = 'GET', env = production } = {}) => {
    const request = new Request('https://lists.example.test/api/bounce-check', { method, headers: { Authorization: `Bearer ${secret}` } });

    return runBounceCron(request, env, () => ({ checkBounces }));
};

test('daily trigger requires the production bearer secret and shares the manual cursor without exposing the report', async (t) => {
    const database = await fixture(t);
    let reads = [];
    const service = createBounceService(database, settings(), ({ lastUid = 0, uidValidity = '', host = '', folder = '' }) => {
        reads = [...reads, [lastUid, uidValidity, host, folder]];

        return page(lastUid ? [] : [mail(1)]);
    });
    const { scheduled: run = false } = service;
    assert.equal((await scheduled(run, { secret: '' })).status, 401);
    assert.equal((await scheduled(run, { env: { VERCEL_ENV: 'production' } })).status, 401);
    assert.equal((await scheduled(run, { env: { ...production, VERCEL_ENV: 'preview' } })).status, 401);
    assert.equal((await scheduled(run, { method: 'POST' })).status, 405);
    assert.deepEqual(reads, []);
    const response = await scheduled(run);
    const { status = 0 } = response;
    assert.equal(status, 200);
    assert.deepEqual(await response.json(), { checked: 1, added: 1, failed: 0, busy: 0 });
    assert.deepEqual(await service.check(owner), { checked: 1, added: 0, failed: 0, busy: 0 });
    const { automatic = false, events = [] } = await service.report(owner);
    assert.deepEqual([automatic, events.length], [true, 1]);
    assert.deepEqual(reads, [[0, '', 'imap.dreamhost.com', 'INBOX'], [1, '5', 'imap.dreamhost.com', 'INBOX']]);
});

test('a manual check cannot overlap a scheduled mailbox read and a failed write is retried from the last saved UID', async (t) => {
    const database = await fixture(t);
    const { promise: open = false, resolve: opened = false } = Promise.withResolvers();
    const { promise: hold = false, resolve: release = false } = Promise.withResolvers();
    let reads = [];
    const service = createBounceService(database, settings(), async ({ lastUid = 0 }) => {
        reads = [...reads, lastUid];
        opened();
        await hold;

        return page([mail(1)]);
    });
    await database.query("CREATE TRIGGER interrupt BEFORE INSERT ON bounce_notices BEGIN SELECT RAISE(ABORT, 'PRIVATE'); END");
    const checking = service.scheduled();
    await open;
    const { busy = 0 } = await service.check(owner);
    assert.equal(busy, 1);
    release();
    assert.deepEqual(await checking, { checked: 0, added: 0, failed: 1, busy: 0 });
    assert.doesNotMatch(JSON.stringify(await service.report(owner)), /PRIVATE/);
    await database.query('DROP TRIGGER interrupt');
    const { added = 0 } = await service.check(owner);
    const { events = [] } = await service.report(owner);
    assert.deepEqual([added, events.length, reads], [1, 1, [0, 0]]);
});

test('a failed mailbox does not block other senders or expose credentials', async (t) => {
    const database = await fixture(t);
    const config = settings({ MAIL_SENDERS: JSON.stringify({ [sender]: 'mock-secret', [other]: 'mock-secret-2' }) });
    const service = createBounceService(database, config, ({ sender: from = '' }) => {
        if (from === other) throw { code: 'IMAP_AUTH', message: 'PRIVATE mock-secret-2' };

        return page([mail(1)]);
    });
    const result = await service.check(owner);
    const { checked = 0, failed = 0, added = 0 } = result;
    const { mailboxes = [] } = await service.report(owner);
    assert.deepEqual([checked, failed, added, mailboxes.length], [1, 1, 1, 2]);
    assert.doesNotMatch(JSON.stringify({ result, mailboxes }), /PRIVATE|mock-secret/);
    assert.match(JSON.stringify(mailboxes), /sign-in failed/);
});

test('replayed pages do not duplicate notices and a late delay cannot override a final bounce', async (t) => {
    const database = await fixture(t);
    const service = createBounceService(database, settings(), ({ lastUid = 0 }) => lastUid
        ? page([mail(1), mail(2, { action: 'delayed' }), mail(3, { recipient: 'wrong@example.test' }), mail(4, { messageId: '' })], 4)
        : page([mail(1)], 1, true));
    const { added = 0 } = await service.check(owner);
    const { events = [] } = await service.report(owner);
    assert.equal(added, 4);
    assert.deepEqual(events.map(({ matched = false }) => matched), [false, false, true, true]);
    const { added: repeated = 1 } = await service.check(owner);
    assert.equal(repeated, 0);
    const { events: [{ kind = '', status = '', retry = false, bounce: { action = '' } = {} } = {}] = [] }
        = await findSmtpReceipts(database, owner, { message_id: id });
    assert.deepEqual([kind, status, retry, action], ['password_reset', 'accepted', true, 'failed']);
    await purgeDatabase(database);
    assert.deepEqual((await service.report(owner)).events, []);
    const { rows = [] } = await database.query('SELECT * FROM bounce_mailboxes');
    assert.deepEqual(rows, []);
});

test('malformed, duplicate or conflicting recipients stay unmatched without blocking the next notice', async (t) => {
    const database = await fixture(t);
    const valid = 'Final-Recipient: rfc822; reader@example.test';
    const messages = [
        mail(1, { address: 'Final-Recipient: utf-8; wrong@example.test' }),
        mail(2, { address: `${valid}\r\nFinal-Recipient: rfc822; wrong@example.test` }),
        mail(3, { address: `Original-Recipient: rfc822; wrong@example.test\r\n${valid}` }),
        mail(4, { address: 'Final-Recipient: X400; invalid' }),
        { uid: 5, source: Buffer.from('not a delivery report') },
        mail(6)
    ];
    const service = createBounceService(database, settings(), () => page(messages, 6));
    assert.deepEqual(await service.scheduled(), { checked: 1, added: 5, failed: 0, busy: 0 });
    const { events = [] } = await service.report(owner);
    assert.deepEqual(events.map(({ matched = false }) => matched), [true, false, false, false, false]);
    assert.ok(events.every(({ message_id: original = '' }) => original === id));
    assert.doesNotMatch(JSON.stringify(events), /wrong@example|invalid/);
});

test('preview, unconfigured provider and non-owner checks never open a mailbox', async (t) => {
    const database = await fixture(t);
    let reads = 0;
    const reader = () => {
        reads += 1;

        return page();
    };
    await Promise.all([settings({ MAIL_TRANSPORT: 'preview' }), settings({ SMTP_HOST: 'custom.example.test' })].map(async (config) => {
        const service = createBounceService(database, config, reader);
        const { enabled = true } = await service.report(owner);
        assert.equal(enabled, false);
        await assert.rejects(service.check(owner), { status: 409 });
    }));
    const service = createBounceService(database, settings(), reader);
    await assert.rejects(service.check({ role: 'admin' }), { status: 403 });
    await assert.rejects(service.report(owner, -1), { status: 400 });
    assert.equal(reads, 0);
});

const fourSenders = ['a@example.test', 'b@example.test', 'c@example.test', 'd@example.test'];
const fourMailboxSettings = () => settings({ MAIL_SENDERS: JSON.stringify(Object.fromEntries(fourSenders.map(address => [address, 'mock-secret']))) });

test('six concurrent mailbox checks save every cursor on a database with a single writer', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'bounce-db-'));
    const client = createClient({ url: `file:${join(dir, 'mail.sqlite')}` });
    t.after(async () => {
        client.close();
        await rm(dir, { recursive: true, force: true });
    });
    await client.executeMultiple(schema);
    // The regular local fixture already serializes all database operations.
    // Exercise the concurrent adapter used for a hosted database here.
    const database = databaseQueries(client);
    const senders = new Map([...fourSenders, sender, other].map(address => [address, 'mock-secret']));
    const service = createBounceService(database, { ...settings(), senders }, ({ lastUid = 0 }) => page(lastUid ? [mail(2)] : [], lastUid + 1));
    assert.deepEqual(await service.scheduled(), { checked: 6, added: 0, failed: 0, busy: 0 });
    assert.deepEqual(await service.check(owner), { checked: 6, added: 6, failed: 0, busy: 0 });
    const { rows = [] } = await database.query('SELECT last_uid FROM bounce_mailboxes');
    assert.deepEqual(rows.map(({ last_uid: uid = 0 }) => uid), [2, 2, 2, 2, 2, 2]);
});

test('a database error claiming one mailbox still lets the other senders finish, including the next group', async (t) => {
    const database = await fixture(t);
    await database.query(`CREATE TRIGGER reject_claim BEFORE INSERT ON bounce_mailboxes
        WHEN NEW.mailbox LIKE '%a@example.test%' BEGIN SELECT RAISE(ABORT, 'PRIVATE'); END`, []);
    let reads = [];
    const service = createBounceService(database, fourMailboxSettings(), ({ sender: address = '' }) => {
        reads = [...reads, address];

        return page([mail(1)]);
    });

    assert.deepEqual(await service.scheduled(), { checked: 3, added: 3, failed: 1, busy: 0 });
    assert.deepEqual(reads.toSorted(), fourSenders.slice(1));
    const report = await service.report(owner);
    const { events = [] } = report;
    assert.deepEqual(events.map(({ sender_email: address = '' }) => address).toSorted(), fourSenders.slice(1));
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE/);
});

test('a purge during a mailbox read invalidates the lease and stops the poll before it can re-create any data', async (t) => {
    const database = await fixture(t);
    let reads = 0;
    const service = createBounceService(database, settings(), async () => {
        reads += 1;

        if (reads === 1) await purgeDatabase(database);

        return page([mail(1)], 1, reads === 1);
    });

    const counts = await service.scheduled();
    assert.equal(reads, 1);
    assert.deepEqual(counts, { checked: 0, added: 0, failed: 1, busy: 0 });
    const { rows = [] } = await database.query('SELECT 1 FROM bounce_mailboxes UNION ALL SELECT 1 FROM bounce_notices');
    assert.deepEqual(rows, []);
});

test('a purge during the first read blocks later claims in the same group and subsequent groups', async (t) => {
    const database = await fixture(t);
    const senders = new Map([...fourSenders, sender, other].map(address => [address, 'mock-secret']));
    let reads = 0;
    const service = createBounceService(database, { ...settings(), senders }, async () => {
        reads += 1;

        if (reads === 1) await purgeDatabase(database);

        return page([mail(1)]);
    });
    await service.scheduled();
    assert.ok(reads > 0 && reads <= 3);
    const { rows = [] } = await database.query('SELECT 1 FROM bounce_mailboxes UNION ALL SELECT 1 FROM bounce_notices');
    assert.deepEqual(rows, []);
    assert.deepEqual(await service.check(owner), { checked: 6, added: 6, failed: 0, busy: 0 });
});

test('purge invalidates successful and failed reads, including follow-up pages, across workers', async (t) => {
    const database = await fixture(t);
    const { promise: hold = false, resolve: release = false } = Promise.withResolvers();
    const { promise: ready = false, resolve: started = false } = Promise.withResolvers();
    let reads = 0;
    const service = createBounceService(database, fourMailboxSettings(), async ({ sender: address = '' }) => {
        reads += 1;

        if (reads === 3) started();

        await hold;

        if (address === fourSenders.at(0)) throw { code: 'IMAP_TIMEOUT' };

        return page([mail(1)], 1, true);
    });
    const checking = service.check(owner);
    await ready;
    await purgeDatabase(database);
    const fresh = createBounceService(database, fourMailboxSettings(), () => page([], 8));
    assert.deepEqual(await fresh.scheduled(), { checked: 4, added: 0, failed: 0, busy: 0 });
    release();
    assert.deepEqual(await checking, { checked: 0, added: 0, failed: 3, busy: 0 });
    assert.equal(reads, 3);
    const { rows = [] } = await database.query('SELECT 1 FROM bounce_mailboxes WHERE last_uid <> 8 OR error IS NOT NULL UNION ALL SELECT 1 FROM bounce_notices');
    assert.deepEqual(rows, []);
});

test('backlogged mailboxes each get a page before any starts the next round, up to four pages per check', async (t) => {
    const database = await fixture(t);
    let reads = [];
    const service = createBounceService(database, fourMailboxSettings(), ({ sender: address = '', lastUid = 0 }) => {
        reads = [...reads, [address, lastUid]];

        return page([], lastUid + 1, true);
    });

    assert.deepEqual(await service.scheduled(), { checked: 4, added: 0, failed: 0, busy: 0 });
    assert.equal(reads.length, 16);
    [0, 1, 2, 3].forEach((round) => {
        const batch = reads.slice(round * 4, (round + 1) * 4);
        assert.deepEqual(batch.map(([address = '']) => address).toSorted(), fourSenders);
        assert.deepEqual(batch.map(([, uid = -1]) => uid), fourSenders.map(() => round));
    });
});

test('a later page failure counts the mailbox once as failed and keeps notices and progress from earlier pages', async (t) => {
    const database = await fixture(t);
    let reads = [];
    const service = createBounceService(database, settings(), ({ lastUid = 0 }) => {
        reads = [...reads, lastUid];

        if (reads.length === 2) throw { code: 'IMAP_TIMEOUT' };

        return page([mail(lastUid + 1)], lastUid + 1, !lastUid);
    });

    assert.deepEqual(await service.scheduled(), { checked: 0, added: 1, failed: 1, busy: 0 });
    const { events = [], mailboxes: [{ error = '', more = false } = {}] = [] } = await service.report(owner);
    assert.equal(events.length, 1);
    assert.equal(more, true);
    assert.match(error, /timed out/);
    assert.deepEqual(await service.scheduled(), { checked: 1, added: 1, failed: 0, busy: 0 });
    assert.deepEqual(reads, [0, 1, 1]);
});
