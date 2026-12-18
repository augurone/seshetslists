import assert from 'node:assert/strict';
import test from 'node:test';

import { parseBounce } from '../lib/bounce-parser.js';

const messageId = '<04e33e45-a948-48d1-aaff-f75e7021bf99@lists.example.test>';
const recipient = 'reader+news@example.test';
const returned = [
    'Return-Path: <sender@lists.example.test>',
    'From: News <sender@lists.example.test>',
    'To: sender@lists.example.test',
    'List-Unsubscribe: <https://lists.example.test/unsubscribe?token=private-unsubscribe>',
    'Message-ID: ' + messageId,
    'Subject: Confirm your subscription'
].join('\n');
const failure = { messageId, recipient, action: 'failed', statusCode: '5.1.1', diagnostic: 'Mailbox unavailable' };

const report = ({
    media = 'multipart/report', reportType = 'delivery-status', machine = 'message/delivery-status',
    status = '5.1.1', action = 'failed', address = 'Final-Recipient: rfc822; Reader+News@EXAMPLE.TEST',
    metadata = '', extra = '', originalType = 'text/rfc822-headers', headers = returned, encoding = '7bit',
    eol = '\r\n'
} = {}) => {
    const lines = [
        'Return-Path: <>',
        'From: Mail Delivery System <MAILER-DAEMON@relay.example.test>',
        'To: sender@lists.example.test',
        'Subject: Undelivered Mail Returned to Sender',
        'Auto-Submitted: auto-replied',
        'Message-ID: <outer@relay.example.test>',
        'In-Reply-To: <thread@relay.example.test>',
        'MIME-Version: 1.0',
        `Content-Type: ${media}; boundary="abc-ABC.123";`,
        ` report-type="${reportType}"`, '',
        'This is a MIME-encapsulated message.', '',
        '--abc-ABC.123', 'Content-Type: text/plain; charset=utf-8', '',
        'Delivery failed. Message-ID: <human@example.test>', '',
        '--abc-ABC.123', `Content-Type: ${machine}`, '',
        'Reporting-MTA: dns; relay.example.test',
        'Original-Envelope-ID: <envelope@relay.example.test>',
        ...(metadata ? [metadata] : []), '',
        address, `Action: ${action}`, `Status: ${status}`,
        'Remote-MTA: dns; mx.example.test',
        'Diagnostic-Code: smtp; 550 5.1.1 <private@example.test>: unknown user',
        ' https://lists.example.test/confirm/private-confirmation',
        ...(extra ? [extra] : []),
        ...(originalType ? ['--abc-ABC.123', `Content-Type: ${originalType}`, `Content-Transfer-Encoding: ${encoding}`, '', headers] : []),
        '--abc-ABC.123--', ''
    ];

    return Buffer.from(lines.join('\n').replaceAll('\n', eol));
};

test('a Postfix-style failure uses the original Message-ID and final recipient, without echoing message text or diagnostics', async () => {
    assert.deepEqual(await parseBounce(report()), failure);
});

test('a delayed report with a returned message uses only its headers, even when the IMAP fetch stops mid-body', async () => {
    const headers = [
        returned.replace('Message-ID: ', 'Message-Id:\n\t'), 'Content-Type: text/plain', '',
        'Message-ID: <body@example.test>', 'https://lists.example.test/?action=admin-account&token=private-account',
        'body'.repeat(70_000)
    ].join('\n');
    const source = report({ headers, originalType: 'message/rfc822', action: 'delayed', status: '4.2.2 (mailbox full)' });
    const partial = source.subarray(0, 256 * 1024);
    assert.ok(partial.length < source.length);
    assert.deepEqual(await parseBounce(partial), { messageId, recipient, action: 'delayed', statusCode: '4.2.2', diagnostic: 'Mailbox full' });
});

test('encoded returned headers and a folded Final-Recipient survive a successful DSN', async () => {
    const headers = Buffer.from(returned).toString('base64');
    const source = report({ headers, encoding: 'base64', action: 'Delivered', status: '2.0.0',
        address: 'Final-Recipient: RFC822;\n <READER+news@EXAMPLE.TEST>', reportType: 'Delivery-Status', eol: '\n' });
    assert.deepEqual(await parseBounce(source), { messageId, recipient, action: 'delivered', statusCode: '2.0.0', diagnostic: 'Delivered' });
});

test('explicit Original-Message-ID metadata can identify the attempt when the original was omitted', async () => {
    const source = report({ metadata: `Original-Message-ID: ${messageId}`, originalType: '', status: '5.7.1',
        address: `Original-Recipient: rfc822; ${recipient}` });
    assert.deepEqual(await parseBounce(source), { ...failure, statusCode: '5.7.1', diagnostic: 'Blocked by delivery policy' });
});

test('the structured X-Original-Message-ID identifies a missing original but cannot override a conflicting ID', async () => {
    assert.deepEqual(await parseBounce(report({ metadata: `X-Original-Message-ID: ${messageId}`, originalType: '' })), failure);
    const conflict = report({ metadata: 'X-Original-Message-ID: <other@example.test>' });
    assert.deepEqual(await parseBounce(conflict), { ...failure, messageId: '' });
});

test('missing, untrusted, invalid and conflicting IDs leave a real failure unmatched', async () => {
    const unmatched = { ...failure, messageId: '' };
    const variants = [
        { originalType: '' },
        { originalType: 'text/plain' },
        { originalType: 'message/rfc822', headers: 'Subject: No ID\n\nMessage-ID: <body@example.test>' },
        { headers: 'Message-ID: <malformed ID@example.test>' },
        { headers: `${returned}\nMessage-ID: <another@example.test>` },
        { metadata: 'Original-Message-ID: <conflict@example.test>' }
    ];

    await Promise.all(variants.map(async (options) => {
        assert.deepEqual(await parseBounce(report(options)), unmatched);
    }));
});

test('international delivery reports use the same ID and recipient checks for returned headers and messages', async () => {
    const address = `Original-Recipient: utf-8; ${recipient}\nFinal-Recipient: rfc822; ${recipient}`;
    const options = { reportType: 'global-delivery-status', machine: 'message/global-delivery-status', address };
    assert.deepEqual(await parseBounce(report({ ...options, originalType: 'message/global-headers' })), failure);
    assert.deepEqual(await parseBounce(report({ ...options, originalType: 'message/global' })), failure);
});

test('a delayed report with no usable address, original ID or status code cannot leak diagnostic text', async () => {
    const source = report({ action: 'delayed', status: 'private-status', address: 'Final-Recipient: rfc822; private-invalid', originalType: '' });
    assert.deepEqual(await parseBounce(source), { messageId: '', recipient: '', recipientConflict: true, action: 'delayed', statusCode: '', diagnostic: 'Delivery delayed' });
});

test('ordinary mail, other MIME reports and ambiguous recipient outcomes are ignored', async () => {
    const inputs = [
        Buffer.from('Auto-Submitted: auto-replied\nSubject: Out of office\n\nAction: failed\nStatus: 5.1.1'),
        report({ media: 'multipart/mixed' }),
        report({ reportType: 'disposition-notification' }),
        report({ machine: 'text/plain' }),
        report({ action: 'relayed' }),
        report({ extra: '\nFinal-Recipient: rfc822; other@example.test\nAction: delayed\nStatus: 4.2.0' }),
        report({ headers: 'x'.repeat(256 * 1024) }),
        Buffer.from('Subject: ' + 'x'.repeat(70_000) + '\n\nToo large')
    ];
    await Promise.all(inputs.map(async (source) => {
        assert.equal(await parseBounce(source), null);
    }));
});
