import assert from 'node:assert/strict';
import test from 'node:test';

import { sendInvitations } from '../public/bulk-invitations.js';
import { ownerView } from '../public/owner-views.js';
import { deliveryTable, loadReceiptSearch } from '../public/smtp-receipts.js';

const recipients = ['one', 'two', 'three', 'four'].map(name => ({ email: `${name}@example.test` }));

test('a recipient cooldown skips only that address and keeps the invitation order', async () => {
    let calls = [];
    const summary = await sendInvitations(recipients, 'delivery', ({ email = '' }, position) => {
        calls = [...calls, [email, position]];

        if (position === 2) throw { status: 429, code: 'invitation_cooldown' };
    });

    assert.deepEqual(calls, recipients.map(({ email = '' }, index) => [email, index + 1]));
    assert.match(summary, /3 of 4 invitations queued for delivery/);
    assert.match(summary, /1 skipped during the five-minute wait/);
});

test('a rate limit stops the batch and reports all unqueued invitations, including the blocked one', async () => {
    let calls = [];
    const summary = await sendInvitations(recipients, 'delivery', ({ email = '' }, position) => {
        calls = [...calls, email];

        if (position === 1) throw { status: 502, message: 'Rejected.' };

        if (position === 3) throw { status: 429, code: 'rate_limited', message: 'Try again later.' };
    });

    assert.deepEqual(calls, recipients.slice(0, 3).map(({ email = '' }) => email));
    assert.match(summary, /1 of 4 invitations queued/);
    assert.match(summary, /Rejected\. 2 not queued due to a sending limit\. Try again later\./);
});

test('bulk invitations propagate authentication and authorization errors', async () => {
    const denied = status => sendInvitations(recipients, 'delivery', () => { throw { status }; });

    await assert.rejects(denied(401), { status: 401 });
    await assert.rejects(denied(403), { status: 403 });
});

test('a queued preview never claims SMTP acceptance', async () => {
    const summary = await sendInvitations(recipients.slice(0, 1), 'preview', () => ({ status: 'pending' }));

    assert.equal(summary, '1 of 1 invitation queued for preview.');
});

test('the owner registration report distinguishes queued requests, scheduled retries and follow-up attempts', () => {
    const events = [
        { status: 'queued' }, { status: 'cancelled' },
        { status: 'retry_scheduled', retry_at: 1735689600, smtp_response: '451 4.7.1' },
        { status: 'accepted', retry: true, message_id: '<retry@example.test>' }, { status: 'deferred' }
    ];
    const html = ownerView({ page: 'registration-mail', data: { events } });

    assert.match(html, />Queued</);
    assert.match(html, />Cancelled</);
    assert.match(html, />Retry scheduled</);
    assert.match(html, /Next attempt <time datetime="2025-01-01T00:00:00.000Z"/);
    assert.match(html, /451 4\.7\.1/);
    assert.match(html, /Automatic retry/);
    assert.match(html, /&lt;retry@example\.test&gt;/);
    assert.match(html, />Deferred</);
    assert.match(html, /href="\/#owner\/smtp-receipts">Search by Message-ID/);
});

test('Message-ID lookup accepts pasted headers and keeps the ID out of dashboard links', async () => {
    const messageId = '<Example+1@mail.example>';
    const get = (path, params) => {
        assert.equal(path, '/api/v1/smtp-receipts');
        assert.deepEqual(params, { message_id: messageId, offset: 100 });

        return { events: [], offset: 100, more: true };
    };

    await assert.rejects(loadReceiptSearch(get, 'Message-ID:   '), /Enter a Message-ID/);
    const bare = await loadReceiptSearch(get, '  Example+1@mail.example  ', 100);
    assert.deepEqual(await loadReceiptSearch(get, ' Message-ID: <Example+1@mail.example> ', 100), bare);
    assert.deepEqual(await loadReceiptSearch(get, messageId, 100), bare);
    const html = ownerView({ page: 'smtp-receipts', data: bare });
    assert.match(html, /id="form-smtp-receipts"/);
    assert.match(html, /id="command-clear-receipt-search"/);
    assert.match(html, /value="&lt;Example\+1@mail.example&gt;"/);
    assert.match(html, /No recorded SMTP attempts match/);
    assert.match(html, /href="\/#owner\/smtp-receipts\/200"/);
    assert.doesNotMatch(html, /href="[^"]*(?:Example|message_id)/);
});

test('Message-ID results link to the original reports and escape receipt details', () => {
    const messageId = '<abc@mail.example>';
    const events = [
        { kind: 'announcement', list_id: 'news', mailing_id: 'post', list_name: 'My <list>', subject: 'A <subject>', retry: true },
        { kind: 'registration', source: 'signup', email: 'reader@example.test', smtp_response: '250 2.0.0 queued as Q123' },
        { kind: 'admin_invitation', detail: '<img src=error>', email: 'admin@example.test' },
        { kind: 'password_reset' }
    ].map(row => ({ ...row, message_id: messageId, attempted_at: 1735689600, status: 'accepted', sender_email: 'from@example.test' }));
    const html = ownerView({ page: 'smtp-receipts', data: { messageId, events } });

    assert.match(html, /href="\/#news\/activity\/post">Announcement<\/a> · Retry/);
    assert.match(html, /href="\/#owner\/registration-mail">Signup/);
    assert.match(html, /My &lt;list&gt;/);
    assert.match(html, /A &lt;subject&gt;/);
    assert.match(html, /from@example.test/);
    assert.match(html, /250 2\.0\.0 queued as Q123/);
    assert.match(html, /Admin invitation/);
    assert.match(html, /Password reset/);
    assert.match(html, /Address unavailable/);
    assert.doesNotMatch(html, /<img src=error>|<subject>|<list>|href="[^"]*abc/);
});

test('announcement reports show each SMTP attempt only to owners, in the order returned by the API', () => {
    const attempts = [
        { status: 'accepted', retry: true, attempted_at: 1735693200, smtp_response: '250 2.0.0', message_id: '<second@example.test>' },
        { status: 'deferred', attempted_at: 1735689600, smtp_response: '451 4.7.1', message_id: '<first@example.test>' }
    ];
    const deliveries = [{ email: 'reader@example.test', status: 'accepted', attempts }, { status: 'skipped' }];
    const html = deliveryTable(deliveries, true);

    assert.match(html, /Retry · <time/);
    assert.match(html, /250 2\.0\.0[\s\S]*&lt;second@example.test&gt;[\s\S]*451 4\.7\.1[\s\S]*&lt;first@example.test&gt;/);
    const manager = deliveryTable(deliveries, false);
    assert.match(manager, /reader@example.test/);
    assert.match(manager, /Accepted by SMTP/);
    assert.doesNotMatch(manager, /Message-ID|first@example.test|second@example.test|451|250|SMTP attempts/);
});
