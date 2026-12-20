import { restoreBackupFile } from './backup-restore.js';
import { directoryInvitations, sendInvitations } from './bulk-invitations.js';
import { createComposeActions } from './compose-actions.js';
import { purgeDrafts } from './compose-drafts.js';
import { apiPost, apiWrite, currentListId, state, updateState } from './controller-state.js';
import {
    body, clearSelection, dialog, discardDraft, editorModule, focusHeading, focusListPanel, invitationDestination, loadList, messageEditor, ownerSelection,
    prepareDraftImage, queueDraftSave, recipientSelection, refreshDashboard, refreshList, refreshOverview, refreshOwner, reviewDialog, say,
    searchMessageId, selectedRecipient, showImageMenu, showSendResult, syncSelection
} from './dashboard.js';
import { setControlValue } from './dom.js';
import { adminPath, adminsPath, databasePurgePath, listPath, listsPath, membershipPath, membershipsPath, recipientsPath } from './requests.js';

const adminAssignment = id => ({ admin_id: id === 'owner' ? '' : id });

const ownerEditLists = async ({
    data: { sender_email: sender = '', reply_to: replyTo = '', public_signup: signup = '', admin_id: admin = '' } = {},
    action = ''
} = {}) => {
    const ids = [...ownerSelection];
    const payload = {
        ids,
        operation: action === 'owner-edit-lists' ? 'update' : 'delete',
        ...(sender ? { sender_email: sender } : {}),
        ...(replyTo ? { reply_to: replyTo } : {}),
        ...(signup ? { public_signup: signup === 'true' } : {}),
        ...(admin ? adminAssignment(admin) : {})
    };
    const { removed = 0, updated = 0 } = await apiPost(`${listsPath}/bulk`, payload);

    if (removed) await Promise.all(ids.map(discardDraft));

    dialog.close();
    await refreshOwner('lists');
    say(removed ? `${removed} lists deleted.` : `${updated} lists updated.`);
};

const ownerInviteRecipients = async ({ data: { list_id: listId = '' } = {} } = {}) => {
    const { ownerData: { recipients = [] } = {} } = state;
    const targets = directoryInvitations(recipients, ownerSelection, listId);
    const skipped = ownerSelection.size - targets.length;

    if (!targets.length) throw new Error('Everyone selected is already confirmed on this list.');

    dialog.close();
    const summary = await sendInvitations(targets, invitationDestination(), (target, position) => {
        say(`Queuing invitation ${position} of ${targets.length}…`, true);

        return apiPost(membershipsPath(listId), target);
    });

    await refreshOwner('recipients');
    say(skipped ? `${summary} ${skipped} already confirmed on this list.` : summary);
};

const importRecipients = async ({ data: { emails = '' } = {} } = {}) => {
    const { added = 0, existing = 0, inactive = 0 } = await apiPost(`${membershipsPath(currentListId())}/import`, { emails });
    const paused = inactive ? ` ${inactive} added with sending turned off.` : '';

    dialog.close();
    await refreshList('recipients');
    focusListPanel();
    say(`${added} pending memberships added. ${existing} addresses were already on the list.${paused}`);
};

const saveListForm = async ({ data = {}, form = false } = {}) => {
    if (!form) return;

    const { id: original = '' } = data;
    const control = form.querySelector('[name="public_signup"]');
    const { checked = false } = control;
    const { checked: privateRoster = false } = form.querySelector('[name="roster_private"]');
    const settings = { ...data, public_signup: checked, roster_private: privateRoster };
    const { id = '' } = original ? await apiWrite('PUT', listPath(original), settings) : await apiPost(listsPath, settings);

    dialog.close();
    await refreshOverview();
    await loadList(id, 'recipients', true);
    say(original ? 'List settings saved.' : 'Mailing list created.');
};

const saveListTeamForm = async ({ data = {}, form = false } = {}) => {
    const { admin_id: admin = '' } = data;
    const payload = {
        coadmins: new FormData(form).getAll('coadmins'),
        ...(Object.hasOwn(data, 'admin_id') ? adminAssignment(admin) : {})
    };

    await apiWrite('PUT', `${listPath(currentListId())}/admins`, payload);
    dialog.close();
    await refreshList();
    focusHeading();
    say('List admins updated.');
};

const deleteListForm = async () => {
    await apiWrite('DELETE', listPath(currentListId()));
    await discardDraft(currentListId());
    dialog.close();
    await refreshDashboard();
    focusHeading();
    say('List deleted.');
};

const inviteAdminForm = async ({ data = {} } = {}) => {
    await apiPost(adminsPath, data);
    dialog.close();
    await refreshOwner('admins');
    say(`Administrator invitation queued for ${invitationDestination()}.`);
};

const restartPromotion = async (listId, recipientId, error) => {
    const { status = 0 } = error;

    if (!listId || status !== 503) return;

    await loadList(listId);

    const retry = document.getElementById(`command-resend-promotion--${recipientId}`);

    if (!retry) return;

    dialog.close();
    retry.focus();
};

const markOwnerPromotion = (member) => {
    const { ownerData = {} } = state;
    const { recipients = [] } = ownerData;
    const updated = recipients.map(item => item === member ? { ...item, has_admin_account: true } : item);

    updateState({ ownerData: { ...ownerData, recipients: updated } });
    clearSelection('owner');
    syncSelection('owner');
};

const promoteMemberForm = async ({ data = {} } = {}) => {
    const { list_id: listId = '', recipient_id: recipientId = '' } = data;
    const member = selectedRecipient(listId ? 'recipients' : 'owner');

    try {
        const target = listId ? membershipPath(listId, recipientId) : `${recipientsPath}/${encodeURIComponent(recipientId)}`;

        await apiPost(`${target}/admin-invitation`, data);
    } catch (error) {
        await restartPromotion(listId, recipientId, error);
        throw error;
    }

    dialog.close();

    if (listId) {
        await loadList(listId);
        focusListPanel();
        say(`Co-admin invitation queued for ${invitationDestination()}.`);

        return;
    }

    markOwnerPromotion(member);

    const selectAllControl = body.querySelector('#command-select-all--owner');

    if (selectAllControl) selectAllControl.focus();

    say(`Administrator invitation queued for ${invitationDestination()}.`);
};

const removeAdminForm = async ({ data: { id = '' } = {} } = {}) => {
    await apiWrite('DELETE', adminPath(id));
    dialog.close();
    await refreshOwner('admins');
    say('Administrator removed.');
};

const coownerForm = async ({ data: { admin_id: admin = '' } = {} } = {}) => {
    await apiWrite('PUT', `${adminsPath}/co-owner`, adminAssignment(admin));
    await refreshOwner('admins');
    say('Co-owner updated.');
};

const restoreBackupForm = async ({ data: { backup = false } = {}, form = false } = {}) => {
    if (!form) return;

    const progress = form.querySelector('output');

    try {
        const { restored: { lists = 0, recipients = 0, mailings = 0 } = {} } = await restoreBackupFile(backup, apiWrite, message => progress.replaceChildren(message));

        await refreshOwner('lists');
        say(`Restored ${lists} lists, ${recipients} memberships, and ${mailings} mailings.`);
    } finally {
        setControlValue(progress, '');
    }
};

const purgeDatabaseForm = async ({ data = {}, form = false } = {}) => {
    if (!form) return;

    setControlValue(form.querySelector('[name="password"]'), '');
    await apiPost(databasePurgePath, data);
    await purgeDrafts();
    clearSelection('recipients');
    updateState({ list: {} });
    dialog.close();
    await refreshOwner('backup');
    say('Database purged.');
};

const ownerPurgeRecipientsForm = async () => {
    const { removed = 0 } = await apiPost(`${recipientsPath}/purge`, { ids: [...ownerSelection] });
    dialog.close();
    await refreshOwner('recipients');
    say(`${removed} recipient addresses removed.`);
};

const bulkRemoveForm = async () => {
    const { removed = 0 } = await apiPost(`${membershipsPath(currentListId())}/bulk-remove`, { ids: [...recipientSelection] });
    dialog.close();
    await refreshList('recipients');
    focusListPanel();
    say(`${removed} recipients removed from this list.`);
};

const inviteForm = async ({ data = {} } = {}) => {
    try {
        await apiPost(membershipsPath(currentListId()), data);
    } catch (error) {
        await refreshList();
        throw error;
    }
    dialog.close();
    await refreshList();
    body.querySelector('#list-panel').focus();
    say(`Invitation queued for ${invitationDestination()}.`);
};

const removeRecipientForm = async ({ data: { id = '' } = {} } = {}) => {
    await apiWrite('DELETE', membershipPath(currentListId(), id));
    dialog.close();
    await refreshList();
    body.querySelector('#list-panel').focus();
    say('Recipient removed.');
};

const { compose: composeForm, send: sendMailingForm } = createComposeActions({
    readEditor: () => messageEditor, readContent: editor => editorModule.readPortableText(editor),
    showImageMenu, prepareDraftImage, queueDraftSave, discardDraft, reviewDialog,
    say, showSendResult, closeDialog: () => dialog.close()
});

const dispatchForm = (action, details = {}) => {
    switch (action) {
        case 'save-list': return saveListForm(details);
        case 'save-list-team': return saveListTeamForm(details);
        case 'delete-list': return deleteListForm();
        case 'invite-admin': return inviteAdminForm(details);
        case 'promote-member': return promoteMemberForm(details);
        case 'remove-admin': return removeAdminForm(details);
        case 'coowner': return coownerForm(details);
        case 'restore-backup': return restoreBackupForm(details);
        case 'purge-database': return purgeDatabaseForm(details);
        case 'owner-edit-lists': return ownerEditLists(details);
        case 'owner-delete-lists': return ownerEditLists(details);
        case 'owner-purge-recipients': return ownerPurgeRecipientsForm();
        case 'import-recipients': return importRecipients(details);
        case 'owner-add-to-list': return ownerInviteRecipients(details);
        case 'smtp-receipts': return searchMessageId(details);
        case 'bulk-remove': return bulkRemoveForm();
        case 'invite': return inviteForm(details);
        case 'remove-recipient': return removeRecipientForm(details);
        case 'compose': return composeForm(details);
        case 'send-mailing': return sendMailingForm(details);
        default: return false;
    }
};

export { dispatchForm };
