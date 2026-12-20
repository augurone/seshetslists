import { createAccessActions } from './access-actions.js';
import {
    activeImages, clearDrafts, discardDraft as discardSavedDraft, draftFor, draftImage, findDraft, flushDraftSave, imageKey, preferredFormat,
    rememberDraft, restoreDraft, reuseSavedImage, reviewedUpload, scheduleDraftSave, updateDraft
} from './compose-drafts.js';
import {
    apiFile, apiGet, apiGetFile, apiPost, apiWrite, clearSession, currentListId, hasSession, prepareImageRequest, route, setSession, state, updateState
} from './controller-state.js';
import { dashboardMarkup, publicCardMarkup } from './dashboard-shell.js';
import { createElement, replaceBetween, replaceMarkup, replaceNode, setChecked, setControlValue } from './dom.js';
import { imageControlFields, positionImageMenu, renderImageControls, repositionImageMenu } from './image-controls.js';
import { eligibleRecipients, listEditForm, listTeamForm, listView, recipientImportForm, recipientInviteForm, recipientRemoveForm } from './list-views.js';
import { loadArchiveMailing, loadArchivePage, loadArchiveReport, pollDelivery } from './mail-activity.js';
import { mailingDetail, recipientCountLabel, reviewMailingForm } from './mailing-views.js';
import { maxMessageImages, messageLink, recipientOverageMessage } from './message-limits.js';
import { addressesView, adminOptions, ownerAdminTable, ownerPages, ownerView } from './owner-views.js';
import { adminsPath, bounceCheckPath, bouncesPath, listPath, listsPath, mailingAttachmentPath, membershipPath, recipientsPath, registrationMailPath } from './requests.js';
import { copyMessageDraft, createMessageImagePreviews } from './sent-images.js';
import { loadReceiptSearch } from './smtp-receipts.js';
import {
    actions, activityRoute, alertLine, danger, dashboardLayout, dialogFormActions, escape, field, formStack, heading, help, input,
    listRoute, primary, quiet, secondary, sectionTitle, subtitle, textLink
} from './ui.js';

const { body = false } = document;
const skipLink = document.getElementById('skip-link');
const dialog = document.querySelector('#dialog');
const toast = document.querySelector('#toast');
const sentImages = createMessageImagePreviews();
const reviewImages = createMessageImagePreviews();
const { action: publicAction = '', token = '', signupListId = '' } = route;
let recipientSelection = new Set();
let ownerSelection = new Set();
let toastTimer;
let qrImageUrl;
let dialogOpener;
let editorModule;
let messageEditor;

const isOwner = () => {
    const { user = {} } = state;
    const { role = '' } = user;

    return role === 'owner';
};

const selectionFor = scope => scope === 'recipients' ? recipientSelection : ownerSelection;

const setSelection = (scope, selection) => {
    if (scope === 'recipients') {
        recipientSelection = selection;

        return;
    }

    ownerSelection = selection;
};

const clearSelection = scope => setSelection(scope, new Set());

const invitationDestination = () => {
    const { overview: { preview_mail: preview = false } = {} } = state;

    return preview ? 'preview' : 'delivery';
};

const say = (message, persistent = false, link = '') => {
    clearTimeout(toastTimer);
    toast.replaceChildren();

    if (!message) return;

    const classes = 'max-w-md rounded-lg border border-slate bg-ink px-4 py-3 text-sm leading-relaxed text-white shadow-lg';

    const content = link ? [message, ' ', createElement('a', { href: link, class: 'pointer-events-auto font-semibold underline' }, ['View delivery report'])] : [message];

    toast.append(createElement('p', { class: classes }, content));

    if (!persistent) toastTimer = setTimeout(() => toast.replaceChildren(), 6000);
};

skipLink.addEventListener('click', (event) => {
    event.preventDefault();
    document.querySelector('#main-content').focus();
});

const navigationIds = ['list-navigation', 'list-actions', 'owner-navigation'];
const readScroll = (id) => {
    const menu = document.getElementById(id);
    const { scrollLeft = 0 } = menu ?? {};

    return [id, scrollLeft];
};

const renderPage = (markup, showDashboard = false) => {
    const scroll = navigationIds.map(readScroll);

    replaceBetween(skipLink, dialog, markup);
    dashboardLayout.forEach(name => body.classList.toggle(name, showDashboard));
    scroll.forEach(([id = '', offset = 0] = []) => {
        const menu = document.getElementById(id);

        if (menu && offset) menu.scrollTo({ left: offset });
    });
};

const focusHeading = () => {
    const headingElement = body.querySelector('main h1');

    if (headingElement) headingElement.focus({ preventScroll: true });
};

const pageTitle = (title) => {
    document.querySelector('title').replaceChildren(`${title} | Seshet's Lists`);
};

const clearMessagePreviews = () => {
    void flushDraftSave();

    if (messageEditor) messageEditor.destroy();

    messageEditor = false;
    sentImages.release();
};

const publicCard = (title, content, moveFocus = false) => {
    clearMessagePreviews();
    pageTitle(title);
    renderPage(publicCardMarkup(title, content));

    if (moveFocus) focusHeading();
};

const showLogin = (message = '', moveFocus = false, email = '') => {
    clearSession();
    clearSelection('owner');
    updateState({ list: {}, mailing: {}, user: {}, ownerData: {}, section: 'list', overview: { lists: [], senders: [], forwarders: [] } });
    clearDrafts();

    if (dialog.open) dialog.close();

    publicCard('Sign in', `<form class="${formStack}" id="form-login">
      <label class="${field}">Email address
        <input class="${input}" type="email" name="email" autocomplete="username" aria-describedby="owner-signin-help" value="${escape(email)}">
      </label>
      <p class="${help}" id="owner-signin-help">The app owner can sign in with the configured password.</p>
      <label class="${field}">Administrator password
        <input class="${input}" type="password" name="password" autocomplete="current-password" required>
      </label>
      <p class="text-sm text-oxblood empty:sr-only" role="alert">${escape(message)}</p>
      <footer class="flex flex-wrap items-center gap-4"><button class="${primary}" type="submit">Sign in</button>
        <a class="${textLink}" href="/?action=reset-admin-password">Reset password</a></footer>
    </form>`, moveFocus);
};

const showAdminAccount = ({ reset = false, name = '', email = '' } = {}) => {
    publicCard(reset ? 'Reset your password' : 'Set your administrator password', `
    <p class="wrap-anywhere">${escape(name)}</p>
    <form class="${formStack}" id="form-admin-account">
      <label class="${field}">Email address<input class="${input}" type="email" readonly autocomplete="username" value="${escape(email)}"></label>
      <label class="${field}">New password<input class="${input}" type="password" name="password" autocomplete="new-password" maxlength="1024" required></label>
      ${alertLine}<button class="${primary} justify-self-start" type="submit">Save password</button>
    </form>`);
};

const ownerPasswordHelp = () => {
    const { hostname = '' } = location;
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(hostname);

    return `<p class="${help}">The app owner changes their password by updating <code>ADMIN_PASSWORD</code> ${local
        ? 'in <code>.env.local</code> and restarting the dev server.'
        : 'in the deployment configuration.'}</p>`;
};

const showPasswordReset = () => {
    publicCard('Reset password', `<form class="${formStack}" id="form-reset-admin-password">
    <label class="${field}">Administrator email<input class="${input}" type="email" name="email" autocomplete="email" aria-describedby="reset-admin-help" required></label>
    <p id="reset-admin-help" class="${help}">Use the email of an invited admin who has already set a password.</p>
    ${alertLine}<footer class="flex flex-wrap items-center gap-4"><button class="${primary}" type="submit">Send reset link</button><a class="${textLink}" href="/">Back to sign in</a></footer>
  </form>
  ${ownerPasswordHelp()}`);
};

const draftKey = (listId) => {
    const { user = {} } = state;
    const { id = '' } = user;

    return [id || 'owner', listId];
};

const queueDraftSave = (listId, draft) => scheduleDraftSave({ key: draftKey(listId), draft, status: document.getElementById('draft-save-status') });
const discardDraft = (listId, matchingId = '') => discardSavedDraft(draftKey(listId), matchingId);

document.addEventListener('visibilitychange', () => {
    if (document.hidden) void flushDraftSave();
});
window.addEventListener('pagehide', () => { void flushDraftSave(); });

const clearHiddenImage = (form, draft, images) => {
    const { selectedImage = '' } = draft;

    if (images.has(selectedImage)) return;

    updateDraft(draft, { selectedImage: '' });
    form.querySelector('#message-image-menu').hidePopover();
};

const updateDraftContent = (form, listId, draft, html, images, editorContent) => {
    const { inlineImages: previous = new Map() } = draft;
    const { size = 0 } = images;
    const { size: previousSize = 0 } = previous;

    updateDraft(draft, { html, inlineImages: images, editorContent });
    queueDraftSave(listId, draft);

    if (size === previousSize && [...images.keys()].every(key => previous.has(key))) return;

    clearHiddenImage(form, draft, images);
    renderImageControls(form, draft);
};

const listAddressesConfigured = ({ sender_email: sender = '', reply_to: reply = '' } = {}) => {
    const { overview: { senders = [], forwarders = [] } = {} } = state;

    return senders.includes(sender) && forwarders.includes(reply);
};

const hasMailboxes = () => {
    const { overview: { senders = [], forwarders = [] } = {} } = state;

    return Boolean(senders.length && forwarders.length);
};

const selectedRecipient = (scope) => {
    const selection = selectionFor(scope);
    const { size = 0 } = selection;

    if (!size || size > 1) return {};

    const [id = ''] = selection;
    const { list = {}, ownerData: { recipients: addresses = [] } = {} } = state;

    if (scope === 'owner') return addresses.find(({ id: addressId = '', recipient_id: memberId = '' } = {}) => addressId === id && memberId) ?? {};

    const { can_manage: manage = false, recipients = [] } = list;

    if (!manage) return {};

    return recipients.find(({ id: recipientId = '' } = {}) => recipientId === id) ?? {};
};

const selectedMember = (scope) => {
    const member = selectedRecipient(scope);
    const { has_admin_account: hasAccount = false, id = '', recipient_id: ownerId = '', email = '' } = member;

    if (!id || hasAccount) return {};

    if (scope === 'owner') return { id: ownerId, email };

    const { list = {} } = state;
    const { id: listId = '', name: listName = '' } = list;

    return { id, email, listId, listName };
};

const selectedPendingRecipients = () => {
    const { list = {} } = state;
    const { recipients = [] } = list;

    return recipients.filter(({ id = '', status = '' } = {}) => recipientSelection.has(id) && status === 'pending');
};

const selectionActionEnabled = (action, scope, { size = 0 } = {}) => {
    if (action === 'promote-member') {
        const { id = '' } = selectedMember(scope);

        return Boolean(id);
    }

    if (action === 'bulk-invite') return Boolean(selectedPendingRecipients().length);

    return Boolean(size);
};

const promotionMessage = (scope) => {
    const { has_admin_account: hasAccount = false } = selectedRecipient(scope);

    return hasAccount ? 'This recipient already has administrator access or an invitation.' : '';
};

const emptyView = () => {
    const configured = hasMailboxes();

    const action = configured ? 'new-list' : 'addresses';
    const label = configured ? 'Create list' : 'View email addresses';
    const button = configured || isOwner() ? `
        <button class="${configured ? primary : secondary} mt-5" type="button" id="command-${action}--empty">${label}</button>` : '';

    return `${heading('Mailing lists')}
    <section aria-labelledby="empty-title" class="mt-7 rounded-xl border border-line border-l-goldenrod bg-paper px-5 py-7 shadow-sheet sm:px-8 sm:py-9">
      <h2 id="empty-title" class="${sectionTitle}">${configured ? 'Create your first list' : 'Set up your email addresses'}</h2>
      <p class="${subtitle}">${configured ? 'Choose a no-reply From mailbox and a Reply-to forwarder for the list.'
    : 'An app owner needs to configure a no-reply mailbox and a reply forwarder.'}</p>
      ${button}
    </section>`;
};

const selectionControls = (scope, actions) => {
    const selection = selectionFor(scope);
    const { size = 0 } = selection;
    const buttons = actions.map(([action = '', label = '', classes = secondary] = []) => {
        const disabled = selectionActionEnabled(action, scope, selection) ? '' : ' disabled';

        return `<button class="${classes}" type="button" id="command-${action}" name="selection-action"${disabled}>${label}</button>`;
    }).join('');
    const status = actions.some(([action = ''] = []) => action === 'promote-member') ? `
        <p id="${scope}-promotion-status" class="${help} basis-full empty:sr-only" role="status">${promotionMessage(scope)}</p>` : '';

    return `<fieldset id="${scope}-selection" class="flex min-w-0 flex-wrap items-center gap-2 border-t border-line px-5 py-2 sm:px-6">
    <legend class="sr-only">${scope === 'recipients' ? 'Recipient selection' : 'Row selection'}</legend>
    <button class="${quiet}" type="button" id="command-select-all--${scope}">Select all</button>
    <button class="${quiet}" type="button" id="command-clear-selection--${scope}">Clear selection</button>
    <output class="${help}">${size} selected</output>
    ${buttons}
    ${status}
  </fieldset>`;
};

const selectionInputs = scope => body.querySelectorAll(`input[type="checkbox"][name="${scope}-selection"]`);

const syncSelection = (scope) => {
    const selection = selectionFor(scope);
    const { size = 0 } = selection;

    selectionInputs(scope).forEach((checkbox) => {
        const { value = '' } = checkbox;

        setChecked(checkbox, selection.has(value));
    });

    const controls = document.getElementById(`${scope}-selection`);

    if (!controls) return;

    setControlValue(controls.querySelector('output'), `${size} selected`);

    controls.querySelectorAll('button[name="selection-action"]').forEach((button) => {
        const { id = '' } = button;

        button.toggleAttribute('disabled', !selectionActionEnabled(id.slice('command-'.length), scope, selection));
    });

    const status = document.getElementById(`${scope}-promotion-status`);

    if (status) status.replaceChildren(promotionMessage(scope));
};

const selectImage = (form, draft, key) => {
    const { inlineImages = new Map(), selectedImage = '' } = draft;

    if (!inlineImages.has(key) || key === selectedImage) return;

    updateDraft(draft, { selectedImage: key });
    renderImageControls(form, draft);
    form.querySelector('#image-settings-error').replaceChildren();
};

const showImageMenu = (form, draft, anchor, key, y, focus = false) => {
    const { inlineImages = new Map() } = draft;

    if (!inlineImages.has(key) || !anchor) return;

    const menu = form.querySelector('#message-image-menu');

    updateDraft(draft, { selectedImage: key });
    renderImageControls(form, draft);
    form.querySelector('#image-settings-error').replaceChildren();

    if (!menu.matches(':popover-open')) menu.showPopover({ source: anchor });

    positionImageMenu(menu, anchor, y);

    if (!focus) {
        const { view = {} } = messageEditor;

        view.focus();

        return;
    }

    const alignment = form.querySelector('[name="imageAlignment"]');

    if (alignment) alignment.focus({ preventScroll: true });
};

window.addEventListener('resize', () => repositionImageMenu(body.querySelector('#message-image-menu:popover-open')));

const releaseQrImage = () => {
    if (qrImageUrl) URL.revokeObjectURL(qrImageUrl);

    qrImageUrl = '';
};

const openDialog = (title, content, opener = document.activeElement) => {
    releaseQrImage();
    reviewImages.release();
    dialogOpener = opener;
    replaceMarkup(dialog, `<h2 id="dialog-title" class="${sectionTitle} mb-5">${title}</h2>${content}`);
    dialog.showModal();
};

const dialogIsCurrent = ({ isConnected = false } = {}) => {
    const { open = false } = dialog;

    return isConnected && open;
};

const loadDialogSection = async (status, load, render) => {
    try {
        const result = await load();

        if (dialogIsCurrent(status)) render(result);
    } catch (error) {
        if (!dialogIsCurrent(status)) return;

        const { status: code = 0, message = '' } = error;

        if (code === 401) {
            showLogin(message, true);

            return;
        }

        status.setAttribute('role', 'alert');
        status.setAttribute('class', 'text-sm leading-relaxed text-oxblood');
        status.replaceChildren(message);
    }
};

const guardInvitationAddress = (messageFor) => {
    const input = dialog.querySelector('input[name="email"]');
    const { form = false } = input;

    if (!form) return;

    const error = form.querySelector('[role="alert"]');
    const submit = form.querySelector('button[type="submit"]');
    const { id: formId = '' } = form;
    const errorId = `${formId}-error`;

    error.setAttribute('id', errorId);
    input.setAttribute('aria-describedby', [input.getAttribute('aria-describedby'), errorId].filter(Boolean).join(' '));
    input.addEventListener('input', () => {
        const { value = '' } = input;
        const message = messageFor(value.trim().toLowerCase());

        input.setCustomValidity(message);
        input.setAttribute('aria-invalid', String(Boolean(message)));
        error.replaceChildren(message);
        submit.toggleAttribute('disabled', Boolean(message));
    });
};

const listDialog = (list = {}) => {
    const { overview: { senders = [], forwarders = [] } = {} } = state;

    const { id = '' } = list;

    openDialog(id ? 'List settings' : 'New mailing list', listEditForm({ list, senders, forwarders }));
};

const listTeamDialog = ({ id = '' } = {}, opener) => {
    openDialog('List admins', `<form class="${formStack}" method="dialog">
    <p class="${help}" role="status">Loading list admins…</p>
    <footer class="${actions}"><button class="${secondary}" type="submit" autofocus>Close</button></footer>
  </form>`, opener);
    const loading = dialog.querySelector('form');
    void loadDialogSection(loading.querySelector('[role="status"]'), () => apiGet(`${listPath(id)}/admins`), ({ admins = [], admin_id: assigned = '' } = {}) => {
        const { user: { role = '' } = {} } = state;

        replaceNode(loading, listTeamForm({ admins, assigned, owner: role === 'owner' }));
        dialog.querySelector('button[autofocus]').focus();
    });
};

const importRecipientsDialog = () => openDialog('Import emails', recipientImportForm);

const confirmChange = (title, description, action, label) => {
    if (dialog.open) dialog.close();

    openDialog(title, `<form class="${formStack}" id="form-${action}">
    <p class="wrap-anywhere">${escape(description)}</p>
    ${dialogFormActions(label, { tone: danger })}
  </form>`);
};

const purgeDatabaseDialog = () => {
    openDialog('Purge the database?', `<form class="${formStack}" id="form-purge-database">
    <p>This deletes every list, recipient, message, image, delivery report, administrator account, and log. The app owner can still sign in and restore a backup.</p>
    <label class="${field}">App owner password
      <input class="${input}" name="password" type="password" autocomplete="current-password" required>
    </label>
    ${dialogFormActions('Purge database', { tone: danger })}
  </form>`);
};

const priorAdminInvitation = (address) => {
    const { user = {}, ownerData: { admins = [] } = {} } = state;
    const { primary: owner = false, email = '' } = user;

    if (owner && address === email) return 'This address already belongs to the app owner.';

    const account = admins.find(({ email: known = '' } = {}) => known === address);

    if (!account) return '';

    const { status = '' } = account;

    return status === 'active' ? 'This administrator already has an active account.' : 'This address already has an invitation. Use the Admin mail button in Administrators.';
};

const adminInviteDialog = ({ id = '', email = '', listId = '', listName = '' } = {}) => {
    const action = id ? 'promote-member' : 'invite-admin';
    const listField = listId ? `<input type="hidden" name="list_id" value="${escape(listId)}">` : '';
    const explanation = listId
        ? `This member will become a co-admin of <strong>${escape(listName)}</strong> after accepting the invitation.`
        : 'This member will get app administrator access after accepting the invitation.';
    const emailField = id ? `${listField}
      <input type="hidden" name="recipient_id" value="${escape(id)}">
      <label class="${field}">Email address<input class="${input}" type="email" value="${escape(email)}" readonly></label>
      <p class="${help}">${explanation}</p>`
        : `<label class="${field}">Email address<input class="${input}" name="email" type="email" autocomplete="off" required></label>`;

    openDialog(id ? 'Promote to admin' : 'Invite administrator', `<form class="${formStack}" id="form-${action}">
    <label class="${field}">Name<input class="${input}" name="name" maxlength="100" autocomplete="off" required autofocus></label>
    ${emailField}
    ${dialogFormActions('Send invitation', { autofocus: false })}
  </form>`);

    if (!id) guardInvitationAddress(priorAdminInvitation);
};

const ownerBulkListsDialog = async () => {
    const { admins = [] } = await apiGet(adminsPath);
    const { overview: { senders = [], forwarders = [] } = {} } = state;
    const { size = 0 } = ownerSelection;
    const options = addresses => `<option value="">Leave as is</option>${addresses.map(email => `<option value="${escape(email)}">${escape(email)}</option>`).join('')}`;
    openDialog('Edit selected lists', `<form class="${formStack}" id="form-owner-edit-lists">
    <p class="${help}">Apply changes to ${size} selected lists.</p>
    <label class="${field}">From mailbox<select class="${input}" name="sender_email">${options(senders)}</select></label>
    <label class="${field}">Reply-to forwarder<select class="${input}" name="reply_to">${options(forwarders)}</select></label>
    <label class="${field}">Public signups<select class="${input}" name="public_signup">
      <option value="">Leave as is</option><option value="true">Open</option><option value="false">Close</option>
    </select></label>
    <label class="${field}">Primary list admin<select class="${input}" name="admin_id"><option value="">Leave as is</option>${adminOptions(admins, 'leave')}</select></label>
    ${dialogFormActions('Apply to selected lists')}
  </form>`);
};

const ownerAddRecipientsDialog = () => {
    const { overview: { lists = [] } = {} } = state;

    openDialog('Add selected recipients to a list', `<form class="${formStack}" id="form-owner-add-to-list">
    <label class="${field}">Mailing list<select class="${input}" name="list_id" required autofocus>
      <option value="" selected disabled>Choose a list</option>${lists.map(({ id = '', name = '' } = {}) => `<option value="${escape(id)}">${escape(name)}</option>`).join('')}</select></label>
    <p class="${help}">The app will queue a confirmation email for each selected recipient, including pending members.
      Anyone already confirmed on this list will be skipped.</p>
    ${dialogFormActions('Send invitations', { autofocus: false })}
  </form>`);
};

const shareDialog = ({ id = '', name = '', signup_url: url = '' } = {}, opener) => {
    openDialog('Share signup', `<form method="dialog" class="${formStack}">
    <p class="${help}" role="status">Generating QR code…</p>
    <img class="mx-auto max-w-full rounded-lg border border-line bg-paper" alt="Signup QR code for ${escape(name)}" width="220" height="220" hidden>
    <label class="${field}">Signup link<input class="${input}" id="share-link" type="url" value="${escape(url)}" readonly></label>
    <footer class="${actions}">
      <a class="${quiet}" href="${escape(url)}" target="_blank" rel="noopener noreferrer">Open form <span class="sr-only">(opens in a new tab)</span></a>
      <button class="${secondary}" type="button" id="command-copy-signup">Copy link</button>
      <a class="${primary}" download="seshets-lists-signup-qr.png" hidden>Download QR</a>
      <button class="${quiet}" type="submit" autofocus>Close</button>
    </footer>
    <p id="copy-status" class="sr-only" role="status"></p>
  </form>`, opener);
    const status = dialog.querySelector('[role="status"]');
    void loadDialogSection(status, () => apiGetFile(`${listPath(id)}/signup-qr`), (blob) => {
        const { type = '' } = blob;

        if (type !== 'image/png') throw new Error('The signup QR code could not be loaded.');

        qrImageUrl = URL.createObjectURL(blob);
        const image = dialog.querySelector('img');
        const download = dialog.querySelector('a[download]');
        image.setAttribute('src', qrImageUrl);
        download.setAttribute('href', qrImageUrl);
        image.removeAttribute('hidden');
        download.removeAttribute('hidden');
        status.remove();
    });
};

dialog.addEventListener('close', () => {
    if (dialog.open) return;

    releaseQrImage();
    reviewImages.release();

    const opener = dialogOpener;

    dialogOpener = false;

    if (!(opener instanceof HTMLElement)) return;

    const { isConnected = false } = opener;

    if (isConnected) opener.focus({ preventScroll: true });
});

const existingInvitationMessage = (email) => {
    const { list = {} } = state;
    const { recipients = [] } = list;
    const confirmed = recipients.some(({ status = '', email: address = '' } = {}) => status === 'confirmed' && address === email);

    return confirmed ? 'This recipient has already confirmed their subscription.' : '';
};

const inviteDialog = ({ email = '' } = {}) => {
    openDialog(email ? 'Send invitation' : 'Add recipient', recipientInviteForm({ existing: Boolean(email), email }));

    if (!email) guardInvitationAddress(existingInvitationMessage);
};

const removeDialog = ({ id = '', email = '' } = {}) => {
    const { list: { name: listName = '' } = {} } = state;

    openDialog('Remove recipient', recipientRemoveForm({ id, email, listName }));
};

const reviewedImageSize = (file) => {
    const { size = 0 } = file;

    if (reuseSavedImage(file)) return size;

    const prepared = reviewedUpload(file);

    if (!prepared) return 0;

    const { file: { size: preparedSize = 0 } = {} } = prepared;

    return preparedSize;
};

const loadImage = ({ file = false, id = '', list_id: listId = '', mailing_id: mailingId = '' } = {}) => {
    if (file) return file;

    if (listId && mailingId) return apiGetFile(mailingAttachmentPath(listId, mailingId, id));

    return apiFile('mailing-attachment', { params: { id } });
};
const loadDraftImage = (file) => {
    const prepared = reviewedUpload(file);

    if (!prepared) return loadImage(file);

    const { file: blob = false } = prepared;

    return blob || loadImage(file);
};

const reviewDialog = ({ excludedRecipientIds = [] } = {}, { subject = '', html = '', images = [] } = {}, opener) => {
    const { list = {}, overview: { preview_mail: preview = false } = {} } = state;
    const { active_recipient_limit: limit = 93 } = list;
    const recipients = eligibleRecipients(list);
    const excluded = new Set(excludedRecipientIds);
    const active = recipients.filter(({ id = '' } = {}) => !excluded.has(id));
    const bytes = images.reduce((total, file) => total + reviewedImageSize(file), 0);
    const files = images.map((file, position) => ({ ...file, position }));

    openDialog('Review &amp; send', reviewMailingForm({
        recipients, excluded, count: active.length, limit, imageCount: images.length, bytes, preview, message: { list, subject, html }
    }), opener);
    void reviewImages.load(dialog.querySelector('#review-message'), files, loadDraftImage);

    return dialog.querySelector('#form-send-mailing');
};

const mailingDetailView = (mailing) => {
    const { list = {} } = state;
    const draft = findDraft(currentListId());
    const { subject = '', inlineImages: { size = 0 } = {}, html = '' } = draft ?? {};
    const replaceDraft = Boolean(subject || size || (html && html !== '<p></p>'));

    return mailingDetail({ mailing, list, replaceDraft });
};

const announceFailure = (alert, message) => {
    const { open = false } = dialog;
    const target = alert || {};
    const { isConnected = false } = target;

    if (alert instanceof Element && isConnected && (!dialog.contains(alert) || open)) {
        alert.replaceChildren(message);

        return;
    }

    say(message);
};

const run = async (action, form = {}, requestedAlert = false) => {
    const { busy = false } = state;

    if (busy) return;

    const isForm = form instanceof HTMLFormElement;
    const alert = requestedAlert || (isForm ? form.querySelector(':scope > [role="alert"]') : false);
    const { id = '' } = form;
    const submit = isForm ? Array.from(form.querySelectorAll('button[type="submit"]:enabled')) : [];

    updateState({ busy: true });
    submit.forEach(button => button.setAttribute('aria-disabled', 'true'));

    if (alert) alert.replaceChildren();

    try {
        await action();
    } catch (error) {
        const { status = 0, message = '' } = error;

        announceFailure(alert, message);

        if (status === 401 && id !== 'form-login') showLogin(message, true);
    } finally {
        updateState({ busy: false });
        submit.forEach(button => button.removeAttribute('aria-disabled'));
    }
};

const focusComposer = () => {
    const { commands = {} } = messageEditor;

    commands.focus(undefined, { scrollIntoView: false });
};

const insertDraftImages = (form, draft, files = [], position = -1) => {
    const { busy = false } = state;

    if (!files.length || busy) return;

    void run(() => {
        const { attachments = [] } = draft;
        const { length: size = 0 } = activeImages(draft);

        if (files.length + size > maxMessageImages) throw new Error(`Insert up to ${maxMessageImages} images per message.`);

        const entries = files.map((file) => {
            const { name = '', size: bytes = 0, type = '' } = file;

            return { key: crypto.randomUUID(), file, name, size: bytes, format: preferredFormat(type, name) };
        });
        const [{ key = '' } = {}] = entries;

        updateDraft(draft, { attachments: [...attachments, ...entries], selectedImage: key });
        editorModule.insertImages(messageEditor, entries.map(imageKey), position >= 0 ? position : undefined);
        focusComposer();

        const anchor = form.querySelector(`#inline-image-${key}`);

        if (anchor) showImageMenu(form, draft, anchor, key, undefined, true);
    }, form);
};

const renderOwnerPage = () => {
    const { ownerPage: page = 'lists', overview = {}, ownerData: data = {}, user = {} } = state;
    const { primary: primaryOwner = false } = user;
    const ownerActions = {
        lists: [['owner-edit-lists', 'Edit selected'], ['owner-delete-lists', 'Delete selected', danger]],
        recipients: [['owner-add-to-list', 'Add to a list'], ['promote-member', 'Promote to admin'], ['owner-purge-recipients', 'Remove selected', danger]]
    };
    const { [page]: rowActions = [] } = ownerActions;
    const controls = rowActions.length ? selectionControls('owner', rowActions) : '';

    return ownerView({ page, overview, data, selected: ownerSelection, primaryOwner, controls });
};

const renderListPage = (list) => {
    const { can_manage: manage = false, id = '' } = list;
    const { view = 'recipients', user = {} } = state;
    const { role = '' } = user;
    const configured = listAddressesConfigured(list);
    const draft = manage && view === 'compose' ? draftFor(id) : {};
    const { subject = '' } = draft;
    const images = manage && view === 'compose' ? imageControlFields(draft) : '';
    const toolbar = manage && view === 'recipients' ? selectionControls('recipients', [
        ...(configured ? [['bulk-invite', 'Send invitations']] : []), ['promote-member', 'Promote to admin'], ['bulk-remove', 'Remove selected', danger]
    ]) : '';

    return listView({ list, view, configured, owner: role === 'owner', selected: recipientSelection, toolbar, subject, images });
};

const mountComposer = (listId) => {
    const draft = draftFor(listId);
    const form = body.querySelector('#form-compose');
    const { html = '<p></p>', editorContent = {}, attachments = [] } = draft;
    const { type = '' } = editorContent;

    messageEditor = editorModule.mountMessageEditor(form, {
        content: type === 'doc' ? editorContent : html,
        findImage: (key) => {
            const { attachments: latest = attachments } = draft;

            return latest.find(file => imageKey(file) === key);
        },
        loadImage: loadDraftImage,
        openSettings: (key, anchor, y, focus) => {
            const { busy = false } = state;

            if (!busy) showImageMenu(form, draft, anchor, key, y, focus);
        },
        onFiles: (files, position) => insertDraftImages(form, draft, files, position),
        onSelectImage: key => selectImage(form, draft, key),
        onUpdate: (markup, images, document) => updateDraftContent(form, listId, draft, markup, images, document)
    });
    form.querySelector('#message-image-menu').addEventListener('keydown', (event) => {
        const { key = '', target = false } = event;

        if (key !== 'Enter' || !(target instanceof HTMLInputElement)) return;

        const { name = '' } = target;

        if (!['imageAlt', 'imageHref', 'imageSize'].includes(name)) return;

        event.preventDefault();
        form.querySelector('#command-save-image').click();
    });
};

const dashboardContent = ({ showingOwner = false, showingAddresses = false, overview = {}, mailing = {}, list = {} } = {}) => {
    if (showingOwner) return renderOwnerPage();

    if (showingAddresses) return addressesView(overview);

    const { id: mailingId = '' } = mailing;
    const { id: listId = '' } = list;

    if (mailingId) return mailingDetailView(mailing);

    if (listId) return renderListPage(list);

    return emptyView();
};

const dashboard = () => {
    clearMessagePreviews();

    const { list = {}, user = {}, mailing = {}, view = 'recipients', section = 'list', ownerPage = 'lists', overview = {} } = state;
    const { lists = [], active_recipient_limit: limit = 93, preview_mail: preview = false } = overview;
    const { role = '', name = '', email = '' } = user;
    const { id = '', name: listName = '', can_manage: manage = false } = list;
    const { id: mailingId = '', subject = '', attachments = [] } = mailing;
    const { [ownerPage]: ownerTitle = '' } = ownerPages;
    const showingAddresses = section === 'addresses';
    const showingOwner = section === 'owner';
    const owner = role === 'owner';
    const identity = name || email;
    const selected = section === 'list' ? id : '';
    const title = showingOwner ? ownerTitle : 'System Settings';
    const content = dashboardContent({ showingOwner, showingAddresses, overview, mailing, list });

    pageTitle(showingOwner || showingAddresses ? title : subject || listName || 'Mailing lists');
    renderPage(dashboardMarkup({ owner, showingOwner, showingAddresses, identity, lists, selected, limit, preview, content }), true);

    if (section !== 'list') return;

    if (mailingId) {
        void sentImages.load(body.querySelector('#sent-message'), attachments, loadImage);

        return;
    }

    if (manage && view === 'compose') mountComposer(id);
};

const reportSelection = (mailing) => {
    const { mailing: current = {}, busy = false } = state;

    if (current !== mailing) return 'stale';

    return busy ? 'busy' : 'ready';
};

const clearDeniedReport = () => {
    const { section = '', ownerPage = '', mailing: { deliveries = [] } = {} } = state;
    const report = section === 'owner' && ['registration-mail', 'smtp-receipts', 'bounces', 'admins'].includes(ownerPage);

    if (!report && !deliveries.some(delivery => Object.hasOwn(delivery, 'attempts'))) return;

    updateState({ ownerData: {}, mailing: {} });
    dashboard();
};

const refreshDeliveryReport = mailing => pollDelivery(mailing, {
    load: async (id, list) => ({ ...mailing, ...await loadArchiveReport(id, list) }),
    check: reportSelection,
    publish: (updated) => {
        const { mailing: { state: previous = '' } = {} } = state;
        const { state: status = '', list_id: listId = '', id = '' } = updated;

        updateState({ mailing: updated });

        if (status === 'paused' && previous !== status) say('Mailing needs attention.', true, `/${activityRoute(listId, id)}`);
    },
    notify: (message) => {
        clearDeniedReport();
        say(message);
    }
});

const writeRoute = (route, navigate = false) => {
    const { hash = '' } = location;

    if (navigate && hash !== route) {
        history.pushState(null, '', route);

        return;
    }

    history.replaceState(null, '', route);
};

const showMailing = async (id, navigate = true) => {
    const listId = currentListId();
    const mailing = await loadArchiveMailing(id, listId);
    const route = activityRoute(listId, id);
    const { hash = '' } = location;

    updateState({ mailing, view: 'activity' });

    if (hash !== route) writeRoute(route, navigate);

    dashboard();
    refreshDeliveryReport(mailing);

    if (navigate) focusHeading();
};

const prepareDraftImage = async (listId, draft, file, requestedFormat = '') => {
    const { id = '', type = '', name = '', file: original = false, format: currentFormat = '', prepared: saved = false } = file;
    const cached = saved || {};
    const { format: savedFormat = '' } = cached;
    const format = requestedFormat || currentFormat;

    if (id && format === preferredFormat(type, name)) return false;

    if (saved && savedFormat === format) return saved;

    const { id: existingId = '' } = draft;
    const draftId = existingId || crypto.randomUUID();

    if (!existingId) updateDraft(draft, { id: draftId });

    const source = await loadImage(file);
    const { type: sourceType = '' } = source;
    const image = original || new File([source], name, { type: sourceType });
    const data = new FormData();

    data.append('message', JSON.stringify({ id: draftId, format }));
    data.append('images', await editorModule.prepareImageUpload(image, format));

    const uploaded = await prepareImageRequest(listId, data);
    const prepared = { ...uploaded, format };

    updateDraft(file, { prepared });

    return prepared;
};

const downloadBlob = (blob, name) => {
    const url = URL.createObjectURL(blob);
    const link = createElement('a', { href: url, download: name });

    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
};

const downloadAttachment = async (id) => {
    const { mailing = {} } = state;
    const { attachments = [] } = mailing;
    const file = attachments.find(({ id: attachmentId = '' } = {}) => attachmentId === id);

    if (!file) return;

    const { name = '' } = file;

    downloadBlob(await loadImage(file), name);
};

const readRoute = (hash = '') => {
    const [page = '', view = '', detail = ''] = hash.slice(1).split('/');
    const offset = Number(detail);

    return { page, view, detail, offset: Number.isSafeInteger(offset) && offset >= 0 ? offset : 0 };
};

const headerRoute = () => {
    const { hash = '' } = location;

    return readRoute(hash);
};

const refreshOverview = async () => {
    const overview = await apiGet(listsPath);
    const { user = {}, lists = [] } = overview;

    updateState({ overview, user });

    return { lists };
};

const loadList = async (id, view = 'recipients', navigate = false) => {
    const list = id ? await apiGet(listPath(id)) : {};
    const { can_manage: manage = false, id: listId = '' } = list;
    const nextView = manage ? view || 'recipients' : 'recipients';

    if (manage) await restoreDraft(draftKey(id));

    if (nextView === 'compose') editorModule ??= await import('/editor.js');

    const activity = nextView === 'activity' ? await loadArchivePage(listId) : {};

    updateState({ list: { ...list, ...activity }, mailing: {}, ownerData: {}, section: 'list', view: nextView });
    clearSelection('recipients');

    const { pathname = '/' } = location;

    writeRoute(listId ? listRoute(listId, nextView) : pathname, navigate);
    dashboard();

    if (navigate) focusHeading();
};

const loadEarlierMailings = async () => {
    const { list = {}, view = '', mailing = {} } = state;
    const { id = '', mailings = [], next_cursor: cursor = '' } = list;

    if (view !== 'activity' || Object.hasOwn(mailing, 'id') || !cursor) return;

    const { mailings: earlier = [], next_cursor: next = '' } = await loadArchivePage(id, cursor);

    updateState({ list: { ...list, mailings: [...mailings, ...earlier], next_cursor: next } });
    dashboard();

    const focus = body.querySelector('#command-earlier-mailings') ?? body.querySelector('#mailing-activity-title');

    focus.focus({ preventScroll: true });
};

const loadOwnerData = async (page, offset, { query = false, check = false } = {}) => {
    if (page === 'recipients') return apiGet(recipientsPath, { offset });

    if (page === 'registration-mail') return apiGet(registrationMailPath, { offset });

    if (page === 'bounces') return check ? apiPost(bounceCheckPath, {}) : apiGet(bouncesPath, { offset });

    if (page === 'smtp-receipts') {
        const { ownerData: { messageId = '' } = {} } = state;
        const value = query === false ? messageId : query;

        return value ? loadReceiptSearch(apiGet, value, offset) : {};
    }

    if (page === 'admins') return apiGet(adminsPath);

    return {};
};

const loadOwnerPage = async (page, offset = 0, navigate = false, options = {}) => {
    if (!isOwner() || !Object.hasOwn(ownerPages, page)) return;

    const data = await loadOwnerData(page, offset, options).catch((error) => {
        const { status = 0 } = error;

        if (status === 403) clearDeniedReport();

        throw error;
    });
    const { offset: loadedOffset = 0 } = data;
    const pageOffset = loadedOffset ? `/${loadedOffset}` : '';

    clearSelection('owner');
    updateState({ section: 'owner', mailing: {}, ownerPage: page, ownerData: data });
    writeRoute(`#owner/${page}${pageOffset}`, navigate);
    dashboard();

    if (navigate) focusHeading();
};

const searchMessageId = ({ data: { message_id: query = '' } = {} } = {}) => loadOwnerPage('smtp-receipts', 0, true, { query });

const checkBounces = async () => {
    const { section = '', ownerPage = '', ownerData: { enabled = false } = {} } = state;

    if (!isOwner() || section !== 'owner' || ownerPage !== 'bounces' || !enabled) return;

    say('Checking mailboxes…', true);

    try {
        await loadOwnerPage('bounces', 0, true, { check: true });
    } finally {
        say('');
    }
};

const showAddresses = (navigate = false) => {
    if (!isOwner()) return;

    const { hash = '' } = location;

    updateState({ section: 'addresses', mailing: {}, ownerData: {} });

    if (navigate && hash !== '#addresses') writeRoute('#addresses', true);

    dashboard();

    if (navigate) focusHeading();
};

const refreshDashboard = async () => {
    const { lists = [] } = await refreshOverview();
    const { page = '', view = '', detail = '', offset = 0 } = headerRoute();

    if (page === 'addresses' && !view && isOwner()) {
        showAddresses();

        return;
    }

    if (page === 'owner' && isOwner()) {
        await loadOwnerPage(Object.hasOwn(ownerPages, view) ? view : 'lists', offset);

        return;
    }

    const [first = {}] = lists;
    const preferred = lists.find(({ id = '' } = {}) => id === page);
    const { id = '' } = preferred ?? first;
    const listViewName = preferred && ['activity', 'compose'].includes(view) ? view : 'recipients';

    await loadList(id, listViewName);

    const { list = {} } = state;
    const { can_manage: manage = false } = list;

    if (listViewName !== 'activity' || !detail || !manage) return;

    try {
        await showMailing(detail, false);
    } catch (error) {
        const { status = 0, message = '' } = error;

        if (status !== 400 && status !== 404) throw error;

        say(message);
    }
};

const navigateOwnerPage = async (page, offset) => {
    if (!isOwner() || !Object.hasOwn(ownerPages, page)) return;

    if (page === 'lists') await refreshOverview();

    if (!isOwner()) {
        await refreshDashboard();

        return;
    }

    await loadOwnerPage(page, offset, true);
};

const navigateList = async (hash) => {
    const { page = '', view = '', detail = '', offset = 0 } = readRoute(hash);

    if (page === 'addresses') {
        showAddresses(true);

        return;
    }

    if (page === 'owner') {
        await navigateOwnerPage(view, offset);

        return;
    }

    if (view !== 'activity' || !detail) {
        await loadList(page, view, true);

        return;
    }

    const { section = 'list' } = state;

    if (section !== 'list' || page !== currentListId()) await loadList(page, view, true);

    await showMailing(detail);
};

const refreshList = async (requestedView = '') => {
    const { view = 'recipients' } = state;

    await refreshOverview();
    await loadList(currentListId(), requestedView || view);
};

const refreshOwner = async (requestedPage = '', requestedOffset = -1) => {
    const { ownerPage = 'lists', ownerData: { offset: savedOffset = 0 } = {} } = state;
    const page = requestedPage || ownerPage;
    const offset = requestedOffset < 0 ? savedOffset : requestedOffset;

    await refreshOverview();
    await loadOwnerPage(page, offset);

    const { ownerData: { recipients = [] } = {} } = state;

    if (page === 'recipients' && offset && !recipients.length) await loadOwnerPage(page, offset - 100);

    focusHeading();
};

const visibleAdminTable = ({ isConnected = false } = {}) => {
    const { hidden = false } = document;
    const { open = false } = dialog;
    const { busy = false } = state;

    return isConnected && !hidden && !open && !busy;
};

const coownerId = (admins) => {
    const row = admins.find(({ coowner = false } = {}) => coowner);
    const { id = 'owner' } = row ?? {};

    return id;
};

const refreshCoownerPicker = (admins, previousAdmins) => {
    const picker = document.querySelector('#form-coowner select');

    if (!picker) return;

    const { value: selected = '' } = picker;
    const replacement = adminOptions(admins, coownerId(admins), 'No co-owner');

    replaceMarkup(picker, replacement);

    if (selected === coownerId(previousAdmins)) return;

    const { options = [] } = picker;
    const stillPresent = Array.from(options).some(({ value = '' } = {}) => value === selected);

    if (stillPresent) setControlValue(picker, selected);
};

const refreshAdminTable = (section, admins) => {
    const results = section.querySelector(':scope > :is([role="region"], p)');

    if (!results) return;

    const { activeElement = false } = document;
    const focused = results.contains(activeElement);
    const focusElement = activeElement || {};
    const { id: focusId = '' } = focusElement;
    const { scrollLeft = 0 } = results;
    const { user = {} } = state;
    const { primary = false } = user;

    replaceNode(results, ownerAdminTable(admins, primary));

    const table = section.querySelector('[role="region"]');

    if (table) table.scrollTo({ left: scrollLeft });

    if (!focused) return;

    const focus = document.getElementById(focusId) ?? table ?? document.getElementById('command-invite-admin');

    if (focus) focus.focus({ preventScroll: true });
};

const refreshVisibleAdmins = async () => {
    const section = body.querySelector('section[aria-labelledby="administrators-title"]');

    if (!section || !visibleAdminTable(section)) return;

    const { ownerData: previous = {} } = state;
    const { admins: previousAdmins = [] } = previous;

    try {
        const data = await apiGet(adminsPath);
        const { ownerData: current = {} } = state;

        if (!visibleAdminTable(section) || previous !== current) return;

        const { admins = [] } = data;

        if (JSON.stringify(admins) === JSON.stringify(previousAdmins)) return;

        refreshAdminTable(section, admins);
        refreshCoownerPicker(admins, previousAdmins);
        updateState({ ownerData: data });
    } catch (error) {
        const { isConnected = false } = section;
        const { hidden = false } = document;
        const { message = '', status = 0 } = error;

        if (isConnected && [401, 403].includes(status)) clearDeniedReport();

        if (isConnected && !hidden) say(message);
    }
};

document.addEventListener('visibilitychange', () => { void refreshVisibleAdmins(); });

const sendStatusMessages = new Map([
    ['queued', 'Mailing queued. You can close this tab while it sends.'],
    ['sending', 'Sending is in progress. You can close this tab while it sends.'],
    ['paused', 'Sending is paused. Review the delivery report in Activity.'],
    ['awaiting_queue', 'Mailing saved. The background queue is unavailable.'],
    ['completed', 'Sending is complete. Check Activity for delivery outcomes.']
]);

const showSendResult = async ({ id = '', state: sendState = '' } = {}) => {
    await refreshList('activity');
    await showMailing(id, false);
    focusHeading();
    const attention = ['paused', 'awaiting_queue'].includes(sendState);
    say(sendStatusMessages.get(sendState) ?? 'Mailing saved. Check Activity for delivery status.',
        attention, attention ? `/${activityRoute(currentListId(), id)}` : '');
};

const openView = async (view, draft = {}) => {
    if (view === 'compose') editorModule ??= await import('/editor.js');

    const listId = currentListId();
    const { list = {}, view: current = '', mailing: { id: mailingId = '' } = {} } = state;

    if (Object.hasOwn(draft, 'subject')) {
        rememberDraft(listId, draft);
        queueDraftSave(listId, draft);
    }

    if (current !== view || mailingId) {
        const activity = view === 'activity' ? await loadArchivePage(listId) : {};

        updateState({ list: { ...list, ...activity }, view, mailing: {} });
        writeRoute(listRoute(listId, view));
        dashboard();
    }

    const tab = body.querySelector('[role="tab"][aria-selected="true"]');

    if (tab) tab.focus();
};

const copyArchivedMailing = async (mailing) => {
    editorModule ??= await import('/editor.js');
    await openView('compose', copyMessageDraft(mailing, editorModule.readPortableDraft));
};

const { boot, forms: accessForms = {} } = createAccessActions({
    apiGet, apiPost, publicCard, showLogin, showAdminAccount, showPasswordReset, ownerPasswordHelp,
    refreshDashboard, focusHeading, setSession, action: publicAction, token, signupListId
});

window.addEventListener('popstate', () => {
    if (!hasSession()) return;

    void run(async () => {
        await refreshDashboard();
        focusHeading();
    });
});

const editSubject = ({ target = {} } = {}) => {
    if (!(target instanceof HTMLInputElement)) return;

    const { form = false, name = '', value = '' } = target;

    if (!form) return;

    const { id: formId = '' } = form;
    const listId = currentListId();

    if (!listId || formId !== 'form-compose' || name !== 'subject') return;

    const draft = draftFor(listId);

    updateDraft(draft, { subject: value });
    queueDraftSave(listId, draft);
};

const changeSelection = ({ name = '', value = '', checked = false } = {}) => {
    const scope = name.slice(0, -'-selection'.length);
    const selection = selectionFor(scope);
    const selected = checked ? [...selection, value] : [...selection].filter(id => id !== value);

    setSelection(scope, new Set(selected));
    syncSelection(scope);
};

const focusListPanel = () => {
    const panel = body.querySelector('#list-panel');

    if (panel) panel.focus();
};

const publishRecipientActive = (id, active) => {
    const { list = {}, overview = {} } = state;
    const { recipients = [], id: listId = '' } = list;
    const { lists = [] } = overview;
    const updated = recipients.map((recipient) => {
        const { id: recipientId = '' } = recipient;

        return recipientId === id ? { ...recipient, active } : recipient;
    });
    const current = { ...list, recipients: updated };
    const confirmed = { active_confirmed: eligibleRecipients(current).length };
    const summaries = lists.map((summary) => {
        const { id: summaryId = '' } = summary;

        return summaryId === listId ? { ...summary, ...confirmed } : summary;
    });

    updateState({ list: current, overview: { ...overview, lists: summaries } });
};

const findRecipient = (id) => {
    const { list = {} } = state;
    const { recipients = [] } = list;

    return recipients.find(({ id: recipientId = '' } = {}) => recipientId === id);
};

const changeRecipientActive = (input) => {
    const { value = '', checked = false } = input;
    const recipient = findRecipient(value);

    if (!recipient) return;

    const { id = '', active = false, email = '' } = recipient;
    const { busy = false } = state;

    if (busy) {
        setChecked(input, Boolean(active));

        return;
    }

    void run(async () => {
        input.toggleAttribute('disabled', true);
        let sending = Boolean(active);
        try {
            const { active: updated = false } = await apiWrite('PATCH', membershipPath(currentListId(), id), { active: checked });

            sending = Boolean(updated);
            publishRecipientActive(id, updated);
            dashboard();
            const restored = body.querySelector(`input[name="recipient-active"][value="${CSS.escape(id)}"]`);

            if (restored) restored.focus({ preventScroll: true });

            say(`${email} is ${sending ? 'active' : 'off for future sends'}.`);
        } finally {
            input.toggleAttribute('disabled', false);
            setChecked(input, sending);
        }
    });
};

const changeSendRecipients = (form) => {
    const { list = {} } = state;
    const { active_recipient_limit: limit = 93, id: listId = '' } = list;
    const draft = draftFor(listId);
    const available = Array.from(form.querySelectorAll('input[name="send-recipient"]'));
    const excluded = available.filter(({ checked = false } = {}) => !checked).map(({ value = '' } = {}) => value);
    const count = available.length - excluded.length;

    updateDraft(draft, { excludedRecipientIds: excluded });
    form.querySelector('#send-recipient-count').replaceChildren(recipientCountLabel(count, limit));
    form.querySelector('#send-recipient-error').replaceChildren(count > limit ? recipientOverageMessage(count - limit) : '');
    form.querySelector('button[type="submit"]').toggleAttribute('disabled', !count || count > limit);
    queueDraftSave(listId, draft);
};

const changeImageAlignment = (form, alignment) => {
    const centered = alignment === 'center';
    const wrap = form.querySelector('[name="imageWrap"]');

    wrap.toggleAttribute('disabled', centered);

    if (centered) setChecked(wrap, false);

    form.querySelector('#image-wrap-help').toggleAttribute('hidden', !centered);
};

const changeImageDimension = (form, dimension) => {
    const size = form.querySelector('[name="imageSize"]');
    const { parentElement: label = false } = size;

    if (label) label.toggleAttribute('hidden', dimension === 'auto');

    setControlValue(size, '');
};

const changeControl = ({ target: input = {} } = {}) => {
    if (!(input instanceof HTMLInputElement) && !(input instanceof HTMLSelectElement)) return;

    const { form = false, name = '', id = '', value = '' } = input;

    if (name === 'recipients-selection' || name === 'owner-selection') {
        changeSelection(input);

        return;
    }

    if (name === 'recipient-active') {
        changeRecipientActive(input);

        return;
    }

    if (!form) return;

    const { id: formId = '' } = form;

    if (name === 'send-recipient' && formId === 'form-send-mailing') {
        changeSendRecipients(form);

        return;
    }

    const { busy = false } = state;
    const listId = currentListId();

    if (busy || !listId || formId !== 'form-compose') return;

    if (name === 'imageAlignment') {
        changeImageAlignment(form, value);

        return;
    }

    if (name === 'imageDimension') {
        changeImageDimension(form, value);

        return;
    }

    if (id !== 'message-images' || !(input instanceof HTMLInputElement)) return;

    const { files = [] } = input;
    const pending = Array.from(files ?? []);
    setControlValue(input, '');
    insertDraftImages(form, draftFor(listId), pending);
};

const readImageFields = ({ elements = {} } = {}) => {
    const { imageHref = {}, imageDimension = {}, imageSize = {}, imageAlignment = {}, imageWrap = {}, imageAlt = {}, imageFormat = {} } = elements;
    const { value: url = '' } = imageHref;
    const { value: dimension = '' } = imageDimension;
    const { value: size = '' } = imageSize;
    const { value: alignment = '' } = imageAlignment;
    const { checked: wrap = false } = imageWrap;
    const { value: alt = '' } = imageAlt;
    const { value: format = '' } = imageFormat;
    const href = messageLink(url);

    if (url.trim() && !href) {
        imageHref.focus();
        throw new Error('Enter a full image link beginning with https://, http://, or mailto:.');
    }

    if (dimension !== 'auto' && !imageSize.reportValidity()) return {};

    return { settings: { alignment, wrap, dimension, size, alt, href }, format };
};

const saveImageSettings = async (button, draft) => {
    const { form = false } = button;
    const { selectedImage: key = '' } = draft;
    const file = draftImage(draft, key);

    if (!file || !form) return;

    const fields = readImageFields(form);

    const { settings = false, format = '' } = fields;

    if (!settings) return;

    const menu = form.querySelector('#message-image-menu');

    button.toggleAttribute('disabled', true);
    say('Optimizing image…', true);

    try {
        await prepareDraftImage(currentListId(), draft, file, format);
        updateDraft(file, { format });
        editorModule.changeImage(messageEditor, key, { ...settings, revision: crypto.randomUUID() });
        await flushDraftSave();
        menu.hidePopover();
        focusComposer();
        say('Image saved.');
    } finally {
        button.toggleAttribute('disabled', false);

        if (menu.matches(':popover-open')) {
            say('');
            button.focus({ preventScroll: true });
        }
    }
};

export {
    accessForms, adminInviteDialog, body, boot, changeControl, checkBounces, clearSelection, confirmChange, copyArchivedMailing, dialog, discardDraft, invitationDestination,
    downloadAttachment, downloadBlob, editSubject, editorModule, findRecipient, focusComposer, focusHeading, focusListPanel, hasMailboxes,
    importRecipientsDialog, inviteDialog, isOwner, listDialog, listTeamDialog, loadEarlierMailings, loadList, messageEditor, navigateList, openDialog, openView,
    ownerAddRecipientsDialog, ownerBulkListsDialog, ownerSelection, prepareDraftImage, purgeDatabaseDialog, queueDraftSave,
    recipientSelection, refreshDashboard, refreshList, refreshOverview, refreshOwner, removeDialog, reviewDialog, run, saveImageSettings,
    say, searchMessageId, selectedMember, selectedPendingRecipients, selectedRecipient, selectionInputs, setSelection, shareDialog, showAddresses,
    showImageMenu, showLogin, showSendResult, syncSelection
};
