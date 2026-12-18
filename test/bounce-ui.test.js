import assert from 'node:assert/strict';
import test from 'node:test';

import { ownerView } from '../public/owner-views.js';
import { deliveryTable } from '../public/smtp-receipts.js';

const report = data => ownerView({ page: 'bounces', data });
const bounce = { received_at: 1735693200, action: 'failed', status_code: '5.1.1', diagnostic: '550 <address> refused' };
const messageId = '<retry@mail.example>';

test('the owner can review notices even when mailbox checks are disabled', () => {
    const html = report({ enabled: false, reason: 'Check <host> settings.', events: [bounce] });

    assert.match(html, /href="\/#owner\/bounces" aria-current="page">Bounces/);
    assert.match(html, /id="command-check-bounces" disabled/);
    assert.match(html, /Check &lt;host&gt; settings/);
    assert.match(html, /No mailboxes available to check/);
    assert.match(html, /Unmatched notice/);
    assert.match(html, /Message-ID unavailable/);
    assert.match(html, /Delivery failed/);
    assert.doesNotMatch(html, /Mailboxes checked|<host>/);
});

test('mailbox checks show partial results, errors, pending work and the automatic check setting', () => {
    const mailboxes = [
        { sender_email: 'one@example.test', last_checked_at: 1735689600, more: true },
        { sender_email: 'two@example.test', error: 'Unable to read <mailbox>' },
        { sender_email: 'three@example.test', busy: true }
    ];
    const html = report({ enabled: true, automatic: true, checked: 1, added: 0, failed: 1, busy: 1, mailboxes });

    assert.match(html, /Daily mailbox checks are on/);
    assert.match(html, /id="command-check-bounces">Check mailboxes/);
    assert.match(html, /Mailboxes checked 1 · New notices 0 · Errors 1 · Already running 1/);
    assert.match(html, /one@example\.test[\s\S]+2025-01-01T00:00:00\.000Z[\s\S]+More messages to check/);
    assert.match(html, /Last successful check/);
    assert.match(html, /two@example\.test[\s\S]+No successful checks[\s\S]+Unable to read &lt;mailbox&gt;/);
    assert.match(html, /three@example\.test[\s\S]+Check in progress/);
    assert.match(html, /No delivery notices to show/);
    assert.doesNotMatch(html, /<mailbox>/);

    const manual = report({ enabled: true, checked: 0, busy: 3, reason: 'Daily checks require configuration.', mailboxes });
    assert.match(manual, /Manual checks only\. Daily checks require configuration\./);
    assert.match(manual, /Mailboxes checked 0 · New notices 0 · Errors 0 · Already running 3/);
});

test('delivery notices link to matched reports, leave unmatched notices unassigned and keep raw mail out of the UI', () => {
    const events = [
        {
            ...bounce, matched: true, kind: 'announcement', sender_email: 'sender@example.test', email: 'reader@example.test',
            message_id: messageId, list_id: 'news', list_name: 'My <list>', mailing_id: 'post', subject: 'A <subject>', retry: true
        },
        { matched: true, kind: 'registration', action: 'delayed', diagnostic: 'Try later' },
        { matched: true, kind: 'admin_invitation', action: 'delivered' },
        { matched: true, kind: 'password_reset', action: 'delivered' },
        { matched: false, action: 'failed', email: 'guessed@example.test', message_id: '<unmatched@mail.example>', raw: 'Private email body' }
    ];
    const html = report({ events, offset: 100, more: true });

    assert.match(html, /reader@example\.test/);
    assert.match(html, /Mailbox sender@example\.test/);
    assert.match(html, /href="\/#news\/activity\/post">Announcement<\/a> · Retry/);
    assert.match(html, /My &lt;list&gt;[\s\S]+A &lt;subject&gt;[\s\S]+&lt;retry@mail\.example&gt;/);
    assert.match(html, /Delivery failed[\s\S]+2025-01-01T01:00:00\.000Z[\s\S]+5\.1\.1[\s\S]+550 &lt;address&gt; refused/);
    assert.match(html, /href="\/#owner\/registration-mail">Registration<\/a>[\s\S]+Delivery delayed[\s\S]+Try later/);
    assert.match(html, /Address unavailable/);
    assert.match(html, /Admin invitation[\s\S]+Reported delivered/);
    assert.match(html, /Password reset/);
    assert.match(html, /Unmatched notice[\s\S]+&lt;unmatched@mail\.example&gt;/);
    assert.match(html, /href="\/#owner\/smtp-receipts">Search by Message-ID/);
    assert.match(html, /href="\/#owner\/bounces\/0">Previous page/);
    assert.match(html, /href="\/#owner\/bounces\/100">Refresh report/);
    assert.match(html, /href="\/#owner\/bounces\/200">Next page/);
    assert.doesNotMatch(html, /<list>|<subject>|<address>|href="[^"]*@|guessed@example|Private email body/);
});

test('owner reports keep the original SMTP receipt and show the notice only on the matching attempt', () => {
    const events = [
        { status: 'accepted', retry: true, message_id: messageId, smtp_response: '250 queued', bounce },
        { status: 'deferred', message_id: '<first@mail.example>', smtp_response: '451 deferred' }
    ];
    const deliveries = [{ status: 'accepted', email: 'reader@example.test', attempts: events }];
    const registration = ownerView({ page: 'registration-mail', data: { events } });
    const search = ownerView({ page: 'smtp-receipts', data: { messageId, events: events.slice(0, 1) } });

    [registration, search].forEach((html) => {
        assert.match(html, /<\/nav>[\s\S]+href="\/#owner\/bounces">Bounces/);
        assert.match(html, /Automatic retry[\s\S]+Accepted by SMTP[\s\S]+250 queued[\s\S]+Delivery failed/);
        assert.match(html, /550 &lt;address&gt; refused/);
    });

    const owner = deliveryTable(deliveries, true);
    assert.match(owner, /Retry · [\s\S]+250 queued[\s\S]+Delivery failed[\s\S]+451 deferred/);
    assert.equal(owner.match(/Delivery failed/g).length, 1);
    assert.doesNotMatch(deliveryTable(deliveries, false), /Delivery failed|Notice received|550|5\.1\.1|mail\.example/);
});
