import { readBounceMailbox } from './bounce-imap.js';
import { createBounceService } from './bounces.js';
import { acknowledgeMailing, noteQueueFailure, queueMailing, sendBatch } from './delivery.js';
import { accessibleList, canViewRoster } from './list-access.js';
import { bulkLists, deleteList, duplicateList, listDetail, listTeam, overview, saveList, saveListTeam } from './lists.js';
import { archiveReader } from './mailing-archive.js';
import { createMailing, deliveryDetails, mailingAttachment, mailingDetail, previewPortableMailing } from './mailings.js';
import { isQueuedEmail, noteEmailFailure, sendQueuedEmail } from './queued-email.js';
import { allRecipients, bulkRemoveRecipients, importRecipients, listRecipients, purgeRecipients, removeRecipient, setRecipientActive } from './recipients.js';
import { registrationMail } from './registration-mail.js';
import { requestError } from './security.js';
import { findSmtpReceipts } from './smtp-receipts.js';
import { approveMembership, confirm, confirmationPage, invite, ownSubscriptions, signupPage, signupQrUrl, subscribe, subscribeSelf,
    unsubscribe, unsubscribePage, unsubscribeSelf } from './subscriptions.js';

export const createService = (database, config, transportFactory, { enqueueMailing, readMailbox = readBounceMailbox } = {}) => ({
    bounces: createBounceService(database, config, readMailbox),
    archive: archiveReader(database, config),
    overview: actor => overview(database, config, { actor }),
    listDetail: ({ list_id: id = '', includeMailings = true } = {}, actor) => listDetail(database, config, { id, actor, includeMailings }),
    memberships: (id, actor) => database.snapshot(async (client) => {
        const list = await accessibleList(client, id, actor, config);

        if (!canViewRoster(list)) throw requestError(403, 'Only list managers and instance owners can view this roster.');

        return { recipients: await listRecipients(client, list, config) };
    }),
    listTeam: (id, actor) => listTeam(database, config, { id, actor }),
    saveList: (input, actor) => saveList(database, config, { input, actor }),
    duplicateList: (input, actor) => duplicateList(database, config, { input, actor }),
    deleteList: (input, actor) => deleteList(database, config, { input, actor }),
    saveListTeam: (input, actor) => saveListTeam(database, config, { input, actor }),
    bulkLists: (input, actor) => bulkLists(database, config, { input, actor }),
    signupPage: id => signupPage(database, config, { id }),
    signupQrUrl: (id, actor) => signupQrUrl(database, config, { id, actor }),
    invite: (input, actor) => invite(database, config, enqueueMailing, { input, actor }),
    subscribe: input => subscribe(database, config, enqueueMailing, { input }),
    ownSubscriptions: actor => ownSubscriptions(database, actor),
    subscribeSelf: (id, actor) => subscribeSelf(database, config, enqueueMailing, id, actor),
    unsubscribeSelf: (id, actor) => unsubscribeSelf(database, id, actor),
    approveMembership: (input, actor) => approveMembership(database, config, { input, actor }),
    removeRecipient: (input, actor) => removeRecipient(database, config, { input, actor }),
    setRecipientActive: (input, actor) => setRecipientActive(database, config, { input, actor }),
    importRecipients: (input, actor) => importRecipients(database, config, { input, actor }),
    bulkRemoveRecipients: (input, actor) => bulkRemoveRecipients(database, config, { input, actor }),
    allRecipients: (actor, offset = 0) => allRecipients(database, config, { actor, offset }),
    registrationMail: (actor, offset = 0) => registrationMail(database, actor, offset),
    smtpReceipts: (input, actor) => findSmtpReceipts(database, actor, input),
    purgeRecipients: (input, actor) => purgeRecipients(database, { input, actor }),
    confirmationPage: token => confirmationPage(database, config, { token }),
    confirm: (token, ip) => confirm(database, config, { token, ip }),
    unsubscribePage: token => unsubscribePage(database, config, { token }),
    unsubscribe: (token, scope = 'list') => unsubscribe(database, config, { token, scope }),
    deliveryDetails: (id, actor) => deliveryDetails(database, config, { id, actor }),
    mailingDetail: (id, listId, actor) => mailingDetail(database, config, { id, listId, actor }),
    mailingAttachment: ({ id = '', actor = {} } = {}) => mailingAttachment(database, config, { id, actor }),
    previewPortableMailing: async ({ list_id: id = '', ...input } = {}, actor) => {
        await accessibleList(database, id, actor, config, true);

        const preview = await previewPortableMailing(database, id, input);
        const list = await listDetail(database, config, { id, actor, includeMailings: false });

        return { ...preview, list };
    },
    createPortableMailing: (input, actor) => createMailing(database, config, { input, actor, portable: true }),
    createMailing: (input, actor) => createMailing(database, config, { input, actor }),
    queueMailing: (id, actor, { listId = '', create = false } = {}) => queueMailing(database, config, { id, actor, listId, create }),
    acknowledgeMailing: job => acknowledgeMailing(database, job),
    noteQueueFailure: (job, retryScheduled = false) => isQueuedEmail(job)
        ? noteEmailFailure(database, job, retryScheduled) : noteQueueFailure(database, { job, retryScheduled }),
    sendBatch: job => isQueuedEmail(job)
        ? sendQueuedEmail(database, config, transportFactory, job) : sendBatch(database, config, transportFactory, { job })
});
