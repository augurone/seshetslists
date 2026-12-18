import { draftFor } from './compose-drafts.js';
import { apiGetFile, apiPost, apiWrite, currentListId, state } from './controller-state.js';
import {
    adminInviteDialog, body, confirmChange, copyArchivedMailing, deliveryProvider, dialog, discardDraft, downloadAttachment, downloadBlob, editorModule, findRecipient,
    focusComposer, focusListPanel, hasMailboxes, importRecipientsDialog, inviteDialog, isOwner, listDialog, loadEarlierMailings, loadList, messageEditor,
    openDialog, ownerAddRecipientsDialog, ownerBulkListsDialog, ownerSelection, purgeDatabaseDialog, recipientSelection,
    refreshList, refreshOverview, refreshOwner, removeDialog, say, selectedMember, selectedPendingRecipients, selectionInputs, setSelection, showAddresses,
    showLogin, showSendResult, syncSelection
} from './dashboard.js';
import { adminsPath, backupExportPath, listPath, mailingPath, membershipPath, membershipsPath, recoveryLogExportPath, sessionPath } from './requests.js';
import { danger, dialogFormActions, escape, formStack } from './ui.js';

const selectAll = ({ id: scope = '', action = '' } = {}) => {
    const values = action === 'select-all' ? Array.from(selectionInputs(scope), ({ value = '' } = {}) => value) : [];

    setSelection(scope, new Set(values));
    syncSelection(scope);
};

const cancelDialogCommand = () => {
    dialog.close();
};

const addressesCommand = () => {
    showAddresses(true);
};

const newListCommand = () => {
    if (hasMailboxes()) {
        listDialog();

        return;
    }

    if (isOwner()) showAddresses(true);

    say('An app owner needs to configure a From mailbox and a Reply-to forwarder before you can create a list.');
};

const editListCommand = () => {
    const { list = {} } = state;

    const { id = '' } = list;

    if (id) listDialog(list);
};

const duplicateListCommand = async () => {
    const result = await apiPost(`${listPath(currentListId())}/duplicate`);
    const { id: copy = '' } = result;

    await refreshOverview();
    await loadList(copy, 'recipients', true);
    say('Private copy created.');
};

const deleteListCommand = () => {
    const { list = {} } = state;

    const { id = '', name = '' } = list;

    if (!id) return;

    confirmChange('Delete this list?',
        `Delete ${name}, its memberships, messages, and delivery history?`, 'delete-list', 'Delete list');
};

const inviteAdminCommand = () => {
    adminInviteDialog();
};

const promoteMemberCommand = () => {
    const { section = 'list' } = state;
    const member = selectedMember(section === 'owner' ? 'owner' : 'recipients');
    const { id = '' } = member;

    if (id) adminInviteDialog(member);
};

const findAdmin = (id) => {
    const { ownerData: { admins = [] } = {} } = state;

    return admins.find(({ id: accountId = '' } = {}) => accountId === id);
};

const resendAdminCommand = async ({ id = '' } = {}) => {
    const account = findAdmin(id);

    if (!account) return;

    const { name = '', email = '' } = account;

    await apiPost(adminsPath, { name, email });
    await refreshOwner();
    say('Administrator invitation sent.');
};

const removeAdminCommand = ({ id = '' } = {}) => {
    const account = findAdmin(id);

    if (!account) return;

    const { name = '' } = account;

    openDialog('Remove administrator?', `<form class="${formStack}" id="form-remove-admin">
      <input type="hidden" name="id" value="${escape(id)}">
      <p class="wrap-anywhere">Remove ${escape(name)}’s access? Any lists they administer will be assigned to the app owner.</p>
      ${dialogFormActions('Remove administrator', { tone: danger })}
    </form>`);
};

const exportBackupCommand = async () => {
    downloadBlob(await apiGetFile(backupExportPath), 'seshets-lists-backup.json');
};

const purgeDatabaseCommand = () => {
    purgeDatabaseDialog();
};

const exportRecoveryLogCommand = async () => {
    downloadBlob(await apiGetFile(recoveryLogExportPath), 'seshets-lists-recovery-log.json');
};

const ownerEditListsCommand = async () => {
    await ownerBulkListsDialog();
};

const ownerDeleteListsCommand = () => {
    const { size = 0 } = ownerSelection;

    confirmChange('Delete selected lists?',
        `Delete ${size} lists and their memberships, messages, and delivery history?`, 'owner-delete-lists', 'Delete selected lists');
};

const ownerPurgeRecipientsCommand = () => {
    const { size = 0 } = ownerSelection;

    confirmChange('Remove selected recipients?',
        `Remove ${size} recipient addresses from all lists and delete their memberships?`, 'owner-purge-recipients', 'Remove from all lists');
};

const ownerAddToListCommand = async () => {
    await ownerAddRecipientsDialog();
};

const copySignupCommand = async ({ button = false } = {}) => {
    const input = dialog.querySelector('#share-link');

    if (!input || !button) return;

    const { value = '' } = input;

    try {
        await navigator.clipboard.writeText(value);
        dialog.querySelector('#copy-status').replaceChildren('Signup link copied.');
        button.replaceChildren('Copied');
    } catch {
        input.focus();
        input.select();
    }
};

const addRecipientCommand = () => {
    inviteDialog();
};

const importRecipientsCommand = () => {
    importRecipientsDialog();
};

const reinviteCommand = ({ id = '' } = {}) => {
    const recipient = findRecipient(id);

    if (!recipient) return;

    inviteDialog(recipient);
};

const approveMembershipCommand = async ({ id = '' } = {}) => {
    const recipient = findRecipient(id);

    if (!recipient || !isOwner()) return;

    const { status = '', email = '' } = recipient;

    if (status !== 'pending') return;

    await apiPost(`${membershipPath(currentListId(), id)}/approve`);
    await refreshList('recipients');
    focusListPanel();
    say(`Membership approved for ${email}.`);
};

const resendPromotionCommand = async ({ id = '' } = {}) => {
    const recipient = findRecipient(id);

    if (!recipient) return;

    await apiPost(`${membershipPath(currentListId(), id)}/admin-invitation/resend`);
    say('Administrator invitation sent.');
};

const removeCommand = ({ id = '' } = {}) => {
    const recipient = findRecipient(id);

    if (!recipient) return;

    removeDialog(recipient);
};

const bulkRemoveCommand = () => {
    const { list = {} } = state;

    const { id = '', name = '' } = list;

    if (!id) return;

    const { size = 0 } = recipientSelection;

    confirmChange('Remove selected recipients?',
        `Remove ${size} recipients from ${name}? Their other memberships stay in place.`, 'bulk-remove', 'Remove selected recipients');
};

const sendInvitations = async (pending, listId, total, progress = { accepted: 0, failures: [] }) => {
    const [recipient = false, ...remaining] = pending;

    if (!recipient) return progress;

    const { email = '' } = recipient;
    const { accepted = 0, failures = [] } = progress;

    say(`Sending invitation ${accepted + failures.length + 1} of ${total}…`, true);

    try {
        await apiPost(membershipsPath(listId), { email });
    } catch (error) {
        const { status = 0, message = '' } = error;

        if (status === 401 || status === 403) throw error;

        const updated = { accepted, failures: [...failures, message] };

        if (status === 429) return updated;

        return sendInvitations(remaining, listId, total, updated);
    }

    return sendInvitations(remaining, listId, total, { accepted: accepted + 1, failures });
};

const bulkInviteCommand = async () => {
    const pending = selectedPendingRecipients();

    if (!pending.length) throw new Error('Select pending recipients to send invitations.');

    const { accepted = 0, failures: [first = ''] = [] } = await sendInvitations(pending, currentListId(), pending.length);

    await refreshList('recipients');
    focusListPanel();
    say(`${accepted} of ${pending.length} invitations accepted by ${deliveryProvider()}.${first ? ` ${first}` : ''}`);
};

const downloadAttachmentCommand = async ({ id = '' } = {}) => {
    await downloadAttachment(id);
};

const copyMailingCommand = async () => {
    const { mailing = {} } = state;
    const { id = '' } = mailing;

    if (!id) return;

    await copyArchivedMailing(mailing);
    body.querySelector('[name="subject"]').focus();
};

const detachImageCommand = () => {
    const { selectedImage = '' } = draftFor(currentListId());

    editorModule.changeImage(messageEditor, selectedImage);
    focusComposer();
    say('Image removed.');
};

const resumeCommand = async ({ id = '' } = {}) => {
    const listId = currentListId();
    const result = await apiWrite('POST', `${mailingPath(listId, id)}/resume`);

    await discardDraft(listId, id);
    await showSendResult(result);
};

const logoutCommand = async () => {
    await apiWrite('DELETE', sessionPath);
    say('');
    showLogin('', true);
};

const dispatchCommand = (action, details = {}) => {
    switch (action) {
        case 'cancel-dialog': return cancelDialogCommand();
        case 'addresses': return addressesCommand();
        case 'new-list': return newListCommand();
        case 'edit-list': return editListCommand();
        case 'duplicate-list': return duplicateListCommand();
        case 'delete-list': return deleteListCommand();
        case 'invite-admin': return inviteAdminCommand();
        case 'promote-member': return promoteMemberCommand();
        case 'resend-admin': return resendAdminCommand(details);
        case 'remove-admin': return removeAdminCommand(details);
        case 'export-backup': return exportBackupCommand();
        case 'purge-database': return purgeDatabaseCommand();
        case 'export-recovery-log': return exportRecoveryLogCommand();
        case 'select-all': return selectAll(details);
        case 'clear-selection': return selectAll(details);
        case 'owner-edit-lists': return ownerEditListsCommand();
        case 'owner-delete-lists': return ownerDeleteListsCommand();
        case 'owner-purge-recipients': return ownerPurgeRecipientsCommand();
        case 'owner-add-to-list': return ownerAddToListCommand();
        case 'copy-signup': return copySignupCommand(details);
        case 'add-recipient': return addRecipientCommand();
        case 'import-recipients': return importRecipientsCommand();
        case 'reinvite': return reinviteCommand(details);
        case 'approve-membership': return approveMembershipCommand(details);
        case 'resend-promotion': return resendPromotionCommand(details);
        case 'remove': return removeCommand(details);
        case 'bulk-remove': return bulkRemoveCommand();
        case 'bulk-invite': return bulkInviteCommand();
        case 'download-attachment': return downloadAttachmentCommand(details);
        case 'copy-mailing': return copyMailingCommand();
        case 'earlier-mailings': return loadEarlierMailings();
        case 'detach-image': return detachImageCommand();
        case 'resume': return resumeCommand(details);
        case 'logout': return logoutCommand();
        default: return false;
    }
};

export { dispatchCommand };
