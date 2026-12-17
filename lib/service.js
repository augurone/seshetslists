import { noteQueueFailure, queueMailing, sendBatch } from './delivery.js';
import { bulkLists, deleteList, duplicateList, listDetail, listTeam, overview, saveList, saveListTeam } from './lists.js';
import { createMailing, deliveryDetails, mailingAttachment, mailingDetail } from './mailings.js';
import { allRecipients, bulkRemoveRecipients, importRecipients, purgeRecipients, removeRecipient, setRecipientActive } from './recipients.js';
import { approveMembership, confirm, confirmationPage, invite, signupPage, signupQrUrl, subscribe, unsubscribe, unsubscribePage } from './subscriptions.js';

export const createService = (database, config, transportFactory) => ({
    overview: actor => overview(database, config, { actor }),
    listDetail: ({ list_id: id = '' } = {}, actor) => listDetail(database, config, { id, actor }),
    listTeam: (id, actor) => listTeam(database, config, { id, actor }),
    saveList: (input, actor) => saveList(database, config, { input, actor }),
    duplicateList: (input, actor) => duplicateList(database, config, { input, actor }),
    deleteList: (input, actor) => deleteList(database, config, { input, actor }),
    saveListTeam: (input, actor) => saveListTeam(database, config, { input, actor }),
    bulkLists: (input, actor) => bulkLists(database, config, { input, actor }),
    signupPage: id => signupPage(database, config, { id }),
    signupQrUrl: (id, actor) => signupQrUrl(database, config, { id, actor }),
    invite: (input, actor) => invite(database, config, transportFactory, { input, actor }),
    subscribe: input => subscribe(database, config, transportFactory, { input }),
    approveMembership: (input, actor) => approveMembership(database, config, { input, actor }),
    removeRecipient: (input, actor) => removeRecipient(database, config, { input, actor }),
    setRecipientActive: (input, actor) => setRecipientActive(database, config, { input, actor }),
    importRecipients: (input, actor) => importRecipients(database, config, { input, actor }),
    bulkRemoveRecipients: (input, actor) => bulkRemoveRecipients(database, config, { input, actor }),
    allRecipients: (actor, offset = 0) => allRecipients(database, config, { actor, offset }),
    purgeRecipients: (input, actor) => purgeRecipients(database, { input, actor }),
    confirmationPage: token => confirmationPage(database, config, { token }),
    confirm: (token, ip) => confirm(database, config, { token, ip }),
    unsubscribePage: token => unsubscribePage(database, config, { token }),
    unsubscribe: (token, scope = 'list') => unsubscribe(database, config, { token, scope }),
    deliveryDetails: (id, actor) => deliveryDetails(database, config, { id, actor }),
    mailingDetail: (id, listId, actor) => mailingDetail(database, config, { id, listId, actor }),
    mailingAttachment: ({ id = '', actor = {} } = {}) => mailingAttachment(database, config, { id, actor }),
    createMailing: (input, actor) => createMailing(database, config, { input, actor }),
    queueMailing: (id, actor) => queueMailing(database, config, { id, actor }),
    noteQueueFailure: (job, retryScheduled = false) => noteQueueFailure(database, { job, retryScheduled }),
    sendBatch: job => sendBatch(database, config, transportFactory, { job })
});
