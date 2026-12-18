import { readBounceMailbox } from './bounce-imap.js';
import { bounceHistory } from './bounce-report.js';
import { mailboxSettings } from './bounce-settings.js';
import { beginPoll, claimMailbox, failMailbox, mailboxKey, recordPage } from './bounce-store.js';
import { serializedDatabase } from './db.js';
import { requireOwner } from './list-access.js';
import { requestError } from './security.js';

const mailboxStatus = async (database, settings) => {
    const { addresses = [] } = settings;
    const { rows = [] } = await database.query(`SELECT mailbox, last_checked_at, error, more, lease_until >= unixepoch() AS busy
        FROM bounce_mailboxes`);
    const byKey = new Map(rows.map(({ mailbox = '', ...state }) => [mailbox, state]));

    return addresses.map((sender) => {
        const { last_checked_at = 0, error = '', more = false, busy = false } = byKey.get(mailboxKey(settings, sender)) ?? {};

        return { sender_email: sender, last_checked_at, error: error || '', more: Boolean(more), busy: Boolean(busy) };
    });
};

const checkError = ({ code = '' } = {}) => {
    if (code === 'IMAP_AUTH') return 'IMAP sign-in failed. Check the mailbox password.';

    if (code === 'IMAP_TIMEOUT') return 'The incoming server timed out. Check again later.';

    if (code === 'IMAP_FAILED') return 'Could not read the mailbox. Check the IMAP server and folder.';

    return 'The check could not be saved. Try again later.';
};

const checkPage = async (database, settings, read, sender, password, token) => {
    const claim = await claimMailbox(database, mailboxKey(settings, sender), token);

    if (!Object.hasOwn(claim, 'cursor')) return claim;

    const { cursor = {} } = claim;
    const { host = '', port = 993, folder = 'INBOX' } = settings;

    try {
        const page = await read({ host, port, folder, sender, password, ...cursor });
        const { more = false } = page;
        const added = await recordPage(database, sender, claim, page);

        return { added, more };
    } catch (error) {
        const { rowCount = 0 } = await failMailbox(database, claim, checkError(error));

        return { failed: true, invalidated: !rowCount };
    }
};

// Run bounded groups in rounds so an old backlog doesn't monopolize a run.
// Leave room for the last IMAP timeout and the database write on Vercel.
const poll = async (database, settings, senders, read) => {
    const { enabled = false, reason = '' } = settings;

    if (!enabled) throw requestError(409, reason, 'bounce_checks_disabled');

    const deadline = Date.now() + 60000;
    const token = await beginPoll(database);
    const states = await mailboxStatus(database, settings);
    const oldest = states.toSorted(({ last_checked_at: a = 0 }, { last_checked_at: b = 0 }) => a - b);
    const initial = oldest.map(({ sender_email: sender = '' }) => ({ sender, round: 1 }));
    let attempted = 0;
    let added = 0;
    let failed = 0;
    let busy = 0;

    const group = async (pending) => {
        if (!pending.length || Date.now() >= deadline) return;

        const batch = pending.slice(0, 3);
        // A failed claim or error write must not abandon other in-flight reads.
        const results = await Promise.allSettled(batch.map(({ sender = '' }) => checkPage(database, settings, read, sender, senders.get(sender), token)));
        const next = results.flatMap(({ value = { failed: true } }, index) => {
            const { sender = '', round = 1 } = batch.at(index);
            const { added: count = 0, failed: error = false, busy: locked = false, more = false } = value;

            if (round === 1) attempted += 1;

            added += count;
            failed += Number(error);
            busy += Number(locked);

            return more && round < 4 ? [{ sender, round: round + 1 }] : [];
        });

        if (results.some(({ value: { invalidated = false } = {} }) => invalidated)) return;

        await group([...pending.slice(batch.length), ...next]);
    };

    await group(initial);

    return { checked: attempted - failed - busy, added, failed, busy };
};

export const createBounceService = (database, { senders = new Map(), ...config } = {}, read = readBounceMailbox) => {
    const settings = mailboxSettings({ ...config, senders });
    const { enabled = false, automatic = false, reason = '' } = settings;
    // IMAP reads can run in parallel. Claims and checkpoint transactions
    // from this worker must not compete for the same database write lock.
    const writer = serializedDatabase(database);
    const scheduled = () => poll(writer, settings, senders, read);
    const report = async (actor, offset = 0) => {
        requireOwner(actor);

        if (!Number.isSafeInteger(offset) || offset < 0) throw requestError(400, 'Invalid page.');

        const mailboxes = await mailboxStatus(database, settings);
        const history = await bounceHistory(database, offset);

        return { enabled, automatic, reason, mailboxes, ...history };
    };

    return {
        report,
        async check(actor) {
            requireOwner(actor);

            return scheduled();
        },
        scheduled
    };
};
