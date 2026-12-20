import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import test from 'node:test';
import tls from 'node:tls';

import { readBounceMailbox } from '../lib/bounce-imap.js';

const settings = { host: 'imap.example.test', sender: 'sender@example.test', password: 'simulated', timeoutMs: 1000 };
const content = uid => Buffer.from(`Subject: Delivery notice ${uid}\r\n\r\nReturned mail\r\n`);
const receivedAt = Date.parse('2026-01-01T12:00:00Z') / 1000;
const expected = uid => ({ uid, receivedAt, source: content(uid) });

const fetchReply = (command, uids, ordinary = [], mode = '') => {
    const [, byUid = '', range = ''] = /^(UID )?FETCH ([\d,:]+) /.exec(command) ?? [];
    const [from = 0, to = from] = range.split(':').map(Number);

    return uids.map((uid, index) => {
        const position = index + 1;
        const number = byUid ? uid : position;

        if (byUid ? !range.split(',').includes(String(number)) : number < from || number > to) return '';

        const prefix = `* ${position} FETCH (UID ${uid}`;

        if (command.includes('HEADER.FIELDS')) {
            const type = ordinary.includes(uid) ? 'text/plain' : 'multipart/report;\r\n report-type=delivery-status';
            const headers = `Content-Type: ${type}\r\n\r\n`;
            const field = `BODY[HEADER.FIELDS (CONTENT-TYPE)] {${headers.length}}\r\n${headers}`;
            const conflict = mode === 'conflicting-uid' ? `* ${position} FETCH (UID ${uid + 1})\r\n` : '';

            return mode === 'split' ? `${prefix})\r\n* ${position} FETCH (${field})\r\n` : `${conflict}${prefix} ${field})\r\n`;
        }

        if (!command.includes('BODY.PEEK[]<0.262144>')) return `${prefix})\r\n`;

        const source = content(uid);
        const body = `BODY[]<0> {${source.length}}\r\n${source}`;
        const date = 'INTERNALDATE "01-Jan-2026 12:00:00 +0000"';

        if (mode === 'split') return `${prefix} ${body})\r\n${prefix} ${date})\r\n`;

        if (mode === 'conflicting-seq') return `* ${position + 1} FETCH (UID ${uid} ${date} ${body})\r\n`;

        return `${prefix} ${date} ${body})\r\n`;
    }).join('');
};

// Replace only the TLS socket. ImapFlow negotiates the session, encodes the
// commands and parses the IMAP literals exactly as it would against a server.
const mailbox = (t, { uids = [10, 20, 30], fail = '', ordinary = [], split = false } = {}) => {
    let commands = [];
    let options = {};
    let socket;

    const reply = (tag, command) => {
        const ok = `${tag} OK Done\r\n`;

        if (command === 'CAPABILITY') return `* CAPABILITY IMAP4rev1 NAMESPACE\r\n${ok}`;

        if (command.startsWith('LOGIN ')) return fail === 'auth' ? `${tag} NO [AUTHENTICATIONFAILED] PRIVATE simulated\r\n` : ok;

        if (command === 'NAMESPACE') return `* NAMESPACE (("" "/")) NIL NIL\r\n${ok}`;

        if (command.startsWith('LIST ')) return `* LIST () "/" "INBOX"\r\n${ok}`;

        if (command.startsWith('LSUB ')) return ok;

        if (command === 'EXAMINE INBOX') {
            const next = (uids.at(-1) ?? 0) + 1;

            return `* ${uids.length} EXISTS\r\n* OK [UIDVALIDITY 77] UIDs\r\n* OK [UIDNEXT ${next}] Next\r\n${tag} OK [READ-ONLY] Done\r\n`;
        }

        if (!command.includes('FETCH ')) return `${tag} BAD Unexpected command\r\n`;

        if (fail === 'stall') return '';

        if (fail === 'expunge') return `* 1 EXPUNGE\r\n${ok}`;

        if (fail === 'oversize') return '* 1 FETCH (UID 10 BODY[]<0> {262145}\r\n';

        if (fail === 'incomplete') return fetchReply(command, uids.slice(0, 1)) + ok;

        if (fail === 'duplicate') return fetchReply(command, [10, 10, 30]) + ok;

        return fetchReply(command, uids, ordinary, split ? 'split' : fail) + ok;
    };

    t.mock.method(tls, 'connect', (config, onConnect) => {
        options = config;
        socket = new Duplex({
            read() {},
            write(chunk, _encoding, done) {
                const [, tag = '', command = ''] = /^(\S+) (.*)$/.exec(chunk.toString().trim()) ?? [];
                commands = [...commands, command.startsWith('LOGIN ') ? 'LOGIN' : command];
                const response = reply(tag, command);

                // eslint-disable-next-line resilient/prefer-safe-transformations -- Feed the IMAP response into the in-memory socket.
                if (response) this.push(response);

                done();
            }
        });
        // eslint-disable-next-line resilient/prefer-safe-transformations -- ImapFlow expects a socket timeout hook.
        Object.assign(socket, { setTimeout() {} });
        queueMicrotask(() => {
            onConnect();
            // eslint-disable-next-line resilient/prefer-safe-transformations -- Supply the greeting on the simulated stream.
            socket.push('* OK Ready\r\n');
        });

        return socket;
    });

    return () => {
        const { destroyed: closed = false } = socket;

        return { commands, options, closed };
    };
};

test('read-only IMAP fetches the oldest page and follows its UID across sessions', async (t) => {
    const inspect = mailbox(t, { uids: [350, 9000, 120000] });
    const first = await readBounceMailbox({ ...settings, limit: 2 });
    assert.deepEqual(first, { uidValidity: '77', lastUid: 9000, more: true, messages: [expected(350), expected(9000)] });
    const { commands = [], options = {}, closed = false } = inspect();
    const { host = '', port = 0, servername = '', rejectUnauthorized = false, minVersion = '' } = options;
    assert.deepEqual([host, port, servername, rejectUnauthorized, minVersion], [settings.host, 993, settings.host, true, 'TLSv1.2']);
    assert.equal(closed, true);
    assert.ok(commands.includes('EXAMINE INBOX'));
    assert.ok(commands.includes('UID FETCH 350,9000 (UID INTERNALDATE BODY.PEEK[]<0.262144>)'));
    assert.doesNotMatch(commands.join('\n'), /SELECT|STORE|EXPUNGE|DELETE|MOVE|CLOSE|SEARCH|\*/);

    const second = await readBounceMailbox({ ...settings, uidValidity: '77', lastUid: 9000 });
    assert.deepEqual(second, { uidValidity: '77', lastUid: 120000, more: false, messages: [expected(120000)] });
    const { commands: session = [] } = inspect();
    assert.ok(session.includes('UID FETCH 9000 UID'));
    assert.ok(session.includes('UID FETCH 120000 (UID INTERNALDATE BODY.PEEK[]<0.262144>)'));
});

test('an ordinary message advances the cursor without downloading its body', async (t) => {
    const inspect = mailbox(t, { ordinary: [10, 30] });
    const page = await readBounceMailbox(settings);
    assert.deepEqual(page, { uidValidity: '77', lastUid: 30, more: false, messages: [expected(20)] });
    const { commands = [] } = inspect();
    assert.deepEqual(commands.filter(line => line.includes('BODY.PEEK[]')), ['UID FETCH 20 (UID INTERNALDATE BODY.PEEK[]<0.262144>)']);
});

test('split FETCH replies reunite the UID, headers, date and body without downloading ordinary mail', async (t) => {
    const inspect = mailbox(t, { split: true, ordinary: [20] });
    const page = await readBounceMailbox(settings);
    assert.deepEqual(page, { uidValidity: '77', lastUid: 30, more: false, messages: [expected(10), expected(30)] });
    const { commands = [] } = inspect();
    assert.deepEqual(commands.filter(line => line.includes('BODY.PEEK[]')), ['UID FETCH 10,30 (UID INTERNALDATE BODY.PEEK[]<0.262144>)']);
});

test('the current UID is never fetched again when caught up', async (t) => {
    const inspect = mailbox(t);
    const page = await readBounceMailbox({ ...settings, uidValidity: '77', lastUid: 30 });
    assert.deepEqual(page, { uidValidity: '77', lastUid: 30, more: false, messages: [] });
    const { commands = [] } = inspect();
    assert.doesNotMatch(commands.join('\n'), /FETCH|SEARCH/);
});

test('an expunged UID resumes at the first greater UID even after a large gap', async (t) => {
    mailbox(t, { uids: [9, 15, 999999, 1000000] });
    const page = await readBounceMailbox({ ...settings, uidValidity: '77', lastUid: 17, limit: 1 });
    assert.deepEqual(page, { uidValidity: '77', lastUid: 999999, more: true, messages: [expected(999999)] });
});

test('UIDVALIDITY changes restart at the oldest available message', async (t) => {
    mailbox(t);
    const page = await readBounceMailbox({ ...settings, uidValidity: '76', lastUid: 999, limit: 1 });
    assert.deepEqual(page, { uidValidity: '77', lastUid: 10, more: true, messages: [expected(10)] });
});

test('an empty replacement folder resets its cursor', async (t) => {
    mailbox(t, { uids: [] });
    const page = await readBounceMailbox({ ...settings, uidValidity: '76', lastUid: 999 });
    assert.deepEqual(page, { uidValidity: '77', lastUid: 0, more: false, messages: [] });
});

[
    ['auth', 'IMAP_AUTH'], ['stall', 'IMAP_TIMEOUT'], ['expunge', 'IMAP_FAILED'], ['oversize', 'IMAP_FAILED'],
    ['incomplete', 'IMAP_FAILED'], ['duplicate', 'IMAP_FAILED'], ['conflicting-uid', 'IMAP_FAILED'], ['conflicting-seq', 'IMAP_FAILED']
].forEach(([fail = '', code = '']) => {
    test(`IMAP ${fail} closes the connection and returns a safe error`, { timeout: 2000 }, async (t) => {
        const inspect = mailbox(t, { fail });
        await assert.rejects(readBounceMailbox({ ...settings, timeoutMs: fail === 'stall' ? 100 : 1000 }), (error) => {
            const { code: actual = '', message = '' } = error;
            assert.equal(actual, code);
            assert.doesNotMatch(message + JSON.stringify(error), /PRIVATE|simulated|sender@/);

            return true;
        });
        const { closed = false } = inspect();
        assert.equal(closed, true);
    });
});
