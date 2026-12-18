import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import test from 'node:test';

import nodemailer from 'nodemailer';

import { sendMessage } from '../lib/mail.js';
import { mailingRetryDelay, noBatchDelay, smtpRetryDelay } from '../lib/mailing-queue.js';

// Exercise Nodemailer's real reply parsing without opening a network socket.
const smtpSocket = (stage, reply) => {
    let body = '';
    let data = false;
    const responseFor = (command) => {
        if (data) {
            body += command;
            data = !body.endsWith('\r\n.\r\n');

            return data ? [] : ['end', '250 2.0.0 Ok queued as QUEUE123'];
        }

        if (command.startsWith('EHLO')) return ['greeting', '250-test.example.test\r\n250 AUTH PLAIN'];

        if (command.startsWith('AUTH')) return ['auth', '235 2.7.0 Logged in'];

        if (command.startsWith('MAIL FROM')) return ['sender', '250 OK'];

        if (command.startsWith('RCPT TO')) return ['recipient', '250 OK'];

        if (command.startsWith('QUIT')) return ['quit', '221 Bye'];

        if (!command.startsWith('DATA')) return ['other', '500 Unrecognized command'];

        data = true;

        return ['data', '354 Send message'];
    };
    const socket = new Duplex({
        read() {},
        write(chunk, _encoding, done) {
            const [step = '', normal = ''] = responseFor(chunk.toString('utf8'));
            const response = step === stage ? reply : normal;

            if (step && !response) this.destroy();

            // eslint-disable-next-line resilient/prefer-safe-transformations -- Readable.push supplies the server reply to Nodemailer's socket.
            if (response) this.push(`${response}\r\n`);

            done();
        }
    });
    // eslint-disable-next-line resilient/prefer-safe-transformations -- Prime the in-memory stream with the SMTP greeting.
    socket.push('220 test.example.test ready\r\n');

    // eslint-disable-next-line resilient/prefer-safe-transformations -- The SMTP connection expects a socket timeout hook.
    return Object.assign(socket, { setTimeout() {}, messageBody: () => body });
};

const exercise = async (stage, reply) => {
    const socket = smtpSocket(stage, reply);
    const transport = nodemailer.createTransport({
        name: 'local.example.test', host: 'smtp.example.test', pool: true, maxConnections: 1, maxRequeues: 0,
        auth: { user: 'sender@example.test', pass: 'simulated' },
        getSocket(_options, callback) { callback(null, { connection: socket }); }
    });

    try {
        const result = await sendMessage(transport, {
            from: 'sender@example.test', to: 'reader@example.test', subject: 'Simulated mail', text: 'Test only',
            messageId: '<test-message@example.test>'
        });
        const { messageId = '' } = result;
        assert.equal(messageId, '<test-message@example.test>');

        if (stage === 'end') assert.ok(socket.messageBody().includes(`\r\nMessage-ID: ${messageId}\r\n`));

        return result;
    } finally {
        transport.close();
        socket.destroy();
    }
};

[
    ['auth', '454 4.7.0 Authentication temporarily unavailable', 'pending', mailingRetryDelay, false, '454 4.7.0'],
    ['auth', '535 5.7.8 Login failed', 'pending', noBatchDelay, false, '535 5.7.8'],
    ['sender', '452 4.5.3 Sender quota exceeded', 'pending', mailingRetryDelay, true, '452 4.5.3'],
    ['sender', '550 Sender address rejected', 'pending', noBatchDelay, false, '550'],
    ['sender', '550 5.1.7 Bad sender address', 'pending', noBatchDelay, false, '550 5.1.7'],
    ['recipient', '452 4.2.2 Recipient quota exceeded', 'pending', mailingRetryDelay, false, '452 4.2.2', false, true],
    ['recipient', '452 4.2.2 Mailbox full', 'pending', mailingRetryDelay, false, '452 4.2.2', false, true],
    ['recipient', '450 4.1.1 Recipient address rejected: try again later', 'pending', mailingRetryDelay, false, '450 4.1.1', false, true],
    ['recipient', '450 4.2.1 Mailbox disabled', 'pending', mailingRetryDelay, false, '450 4.2.1', false, true],
    ['recipient', '552 5.2.2 Sender mailbox quota exceeded', 'pending', noBatchDelay, true, '552 5.2.2'],
    ['recipient', '552 5.2.2 Recipient mailbox quota exceeded', 'failed', noBatchDelay, false, '552 5.2.2', true],
    ['recipient', '550 5.1.1 No such user', 'failed', noBatchDelay, false, '550 5.1.1', true],
    ['recipient', '550 5.1.8 Bad sender system address', 'pending', noBatchDelay, false, '550 5.1.8'],
    ['recipient', '550 5.7.1 Policy refused', 'pending', noBatchDelay, false, '550 5.7.1'],
    ['recipient', '550 Sender address rejected', 'pending', noBatchDelay, false, '550'],
    ['recipient', '550 Relaying denied', 'pending', noBatchDelay, false, '550'],
    ['recipient', '550 Blocked by policy', 'pending', noBatchDelay, false, '550'],
    ['recipient', '452 Mailbox full', 'pending', mailingRetryDelay, false, '452', false, true],
    ['recipient', '450 <reader@example.test>: Recipient address rejected: try again later', 'pending', mailingRetryDelay, false, '450', false, true],
    ['recipient', '450 Recipient not found', 'pending', mailingRetryDelay, false, '450', false, true],
    ['data', '451 4.3.0 Try later', 'pending', mailingRetryDelay, false, '451 4.3.0'],
    ['end', '452 4.2.2 Quota exceeded', 'pending', mailingRetryDelay, false, '452 4.2.2', false, true],
    ['end', '452 Recipient quota exceeded', 'pending', mailingRetryDelay, false, '452', false, true],
    ['end', '452 Recipient is over quota', 'pending', mailingRetryDelay, false, '452', false, true],
    ['end', '452 4.3.1 Recipient quota exceeded', 'pending', mailingRetryDelay, false, '452 4.3.1', false, true],
    ['end', '452 4.3.1 Recipient storage quota exceeded', 'pending', mailingRetryDelay, false, '452 4.3.1', false, true],
    ['end', '451 4.7.1 Recipient quota exceeded', 'pending', mailingRetryDelay, false, '451 4.7.1', false, true],
    ['end', '550 5.7.1 Recipient quota exceeded', 'failed', noBatchDelay, false, '550 5.7.1', true],
    ['end', '452 Daily recipient quota exceeded', 'pending', mailingRetryDelay, true, '452'],
    ['end', '452 Sender mailbox full', 'pending', mailingRetryDelay, false, '452'],
    ['end', '450 4.7.1 Recipient address rejected: greylisted', 'pending', mailingRetryDelay, false, '450 4.7.1'],
    ['end', '550 No such user here', 'failed', noBatchDelay, false, '550', true],
    ['end', '550 Mailbox does not exist', 'failed', noBatchDelay, false, '550', true],
    ['end', '550 User unknown', 'failed', noBatchDelay, false, '550', true],
    ['end', '550 5.0.0 User unknown', 'failed', noBatchDelay, false, '550 5.0.0', true],
    ['end', '552 Mailbox full', 'failed', noBatchDelay, false, '552', true],
    ['end', '452 4.2.2 User over quota', 'pending', mailingRetryDelay, false, '452 4.2.2', false, true],
    ['end', '552 5.2.2 Mailbox full', 'failed', noBatchDelay, false, '552 5.2.2', true],
    ['end', '552 5.2.3 Message too large', 'failed', noBatchDelay, false, '552 5.2.3'],
    ['end', '452 4.5.3 Sender quota exceeded', 'pending', mailingRetryDelay, true, '452 4.5.3'],
    ['end', '452 4.2.2 Sender mailbox quota exceeded', 'pending', mailingRetryDelay, true, '452 4.2.2'],
    ['end', '452 4.2.2 Sender is over quota', 'pending', mailingRetryDelay, true, '452 4.2.2'],
    ['end', '452 Authenticated user quota exceeded', 'pending', mailingRetryDelay, true, '452'],
    ['end', '452 4.2.2 Authenticated user quota exceeded', 'pending', mailingRetryDelay, true, '452 4.2.2'],
    ['end', '452 Quota exceeded', 'pending', mailingRetryDelay, true, '452'],
    ['end', '550 5.1.1 No such user', 'failed', noBatchDelay, false, '550 5.1.1', true],
    ['end', '550 5.7.1 Policy refused', 'pending', noBatchDelay, false, '550 5.7.1'],
    ['end', '451 4.7.1 Temporary refusal', 'pending', mailingRetryDelay, false, '451 4.7.1'],
    ['end', '250 2.0.0 Ok queued as ABC_123 PRIVATE', 'accepted', noBatchDelay, false, '250 2.0.0 queued as ABC_123'],
    ['end', '', 'unknown', noBatchDelay, false, '']
].forEach(([stage = '', reply = '', outcome = '', delay = 0, pauseSender = false, receipt = '', rejected = false, deferred = false]) => {
    test(`SMTP ${stage} handles ${reply || 'disconnect after message body'}`, { timeout: 2500 }, async () => {
        const result = await exercise(stage, reply);
        const { status = '', quota = false, smtpResponse = '', recipientRejected = false, recipientDeferred = false } = result;
        assert.deepEqual([recipientRejected, recipientDeferred], [rejected, deferred]);
        assert.deepEqual([status, smtpRetryDelay(result), quota, smtpResponse], [outcome, delay, pauseSender, receipt]);
        assert.doesNotMatch(JSON.stringify(result), /reader@|simulated|PRIVATE/);
    });
});
