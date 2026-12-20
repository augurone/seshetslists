import { activityView } from './mail-activity.js';
import { recipientOverageMessage } from './message-limits.js';
import { adminOptions } from './owner-views.js';
import { activeCountLabel, alertLine, alertText, approveAction, approveIcon, danger, date, dateTime, dialogFormActions, emptyText, escape, field, formatButton, formStack,
    heading, help, input, inviteAction, listRoute, mailIcon, menuStrip, notice, panel, panelHeader, pill, plus, primary, quiet, recordActions, recordLabel, recordPicker, removeAction, richText,
    scrollTable, secondary, sectionTitle, selectableRecordTitle, subtitle, tabPanel, trashIcon } from './ui.js';

const rowPicker = (selection, id, label) => {
    return `<label class="inline-flex size-8 items-center justify-center"><input class="size-4 accent-ruby" type="checkbox"
    name="recipients-selection" value="${escape(id)}"${selection.has(id) ? ' checked' : ''}><span class="sr-only">Select ${escape(label)}</span></label>`;
};

const recipientOverflow = (confirmed, active, limit) => {
    const confirmedExcess = confirmed - limit;

    if (confirmedExcess > 0) return recipientOverageMessage(confirmedExcess);

    const activeExcess = active - limit;

    return activeExcess > 0 ? `Turn off ${activeExcess} ${activeExcess === 1 ? 'address' : 'addresses'} to fit the ${limit} active spots.` : '';
};

const invitationProgress = (delivery, sent) => {
    if (!delivery) return sent ? `Invited ${date(sent)}` : 'Invitation not sent';

    const when = sent && ['accepted', 'preview'].includes(delivery) ? ` · ${date(sent)}` : '';

    return `Invitation ${pill(delivery)}${when}`;
};

const recipientsView = ({ id: listId = '', recipients = [], name = '', roster_full: full = false } = {},
    { configured = false, owner = false, selected = new Set(), toolbar = '', limit = 93, active = 0, confirmed = 0 } = {}) => {
    const overflowError = recipientOverflow(confirmed, active, limit);
    const waiting = recipients.some(({ invite_delivery: delivery = '' } = {}) => ['queued', 'sending', 'retry_scheduled'].includes(delivery));
    const entries = recipients.map(({ id: memberId = '', email: address = '', status = '', active: sending = false, invite_sent_at: sent = 0,
        invite_delivery: delivery = '', confirmed_at: confirmedAt = 0, can_resend_admin_invite: resendAdmin = false } = {}) => {
        const email = escape(address);
        const id = escape(memberId);
        const pending = status === 'pending';
        const inviteLabel = sent || delivery ? 'Resend invite' : 'Send invite';
        const invite = pending ? `<small class="mt-1 block text-xs font-normal text-slate">${invitationProgress(delivery, sent)}</small>` : '';
        const controls = `<div class="flex flex-wrap items-center gap-1 lg:flex-nowrap">
      ${pending ? `<button class="${inviteAction}" type="button" id="command-reinvite--${id}" title="${inviteLabel}"
        aria-label="${inviteLabel} to ${email}"${configured ? '' : ' disabled'}>${mailIcon}</button>` : ''}
      ${pending && owner ? `<button class="${approveAction}" type="button" id="command-approve-membership--${id}" title="Approve membership"
        aria-label="Approve membership for ${email}">${approveIcon}</button>` : ''}
      ${resendAdmin ? `<button class="${inviteAction}" type="button" id="command-resend-promotion--${id}" title="Resend admin invitation"
        aria-label="Resend admin invitation to ${email}">${mailIcon} Admin</button>` : ''}
      <button class="${removeAction}" type="button" id="command-remove--${id}" title="Remove recipient" aria-label="Remove ${email}">${trashIcon}</button>
    </div>`;
        const activeControl = `<label class="inline-flex min-h-11 cursor-pointer items-center gap-2 whitespace-nowrap">
      <input class="size-4 accent-ruby" type="checkbox" name="recipient-active" value="${id}"${sending ? ' checked' : ''}>
      <span aria-hidden="true">${sending ? 'Active' : 'Off'}</span>
      <span class="sr-only">Active for sends to ${email}</span>
    </label>`;

        return { email, invite, picker: rowPicker(selected, memberId, address), status: pill(status),
            confirmation: status === 'confirmed' ? dateTime(confirmedAt) : '', controls, activeControl };
    });

    return `<section ${tabPanel('recipients')} class="${panel} mt-5">
    <header class="${panelHeader}">
      <hgroup><h2 class="${sectionTitle}">Recipients</h2><p class="${help} mt-1">${Math.max(0, limit - active)} of ${limit} active spots available</p>
      ${full ? `<p class="${help} mt-1">This list has no room for new addresses.</p>` : ''}</hgroup>
      <menu role="list" class="flex flex-wrap gap-2">
        ${waiting ? `<li><a class="${quiet}" href="/${escape(listRoute(listId))}">Refresh status</a></li>` : ''}
        <li><button class="${secondary}" type="button" id="command-import-recipients"${full ? ' disabled' : ''}>Import emails</button></li>
        <li><button class="${primary}" type="button" id="command-add-recipient"${configured && !full ? '' : ' disabled'}>${plus} Add recipient</button></li>
      </menu>
    </header>
    ${overflowError ? `<p class="${alertText} px-5 pb-3 sm:px-6" role="alert">${overflowError}</p>` : ''}
    ${entries.length ? toolbar + scrollTable(`Recipients of ${escape(name)}`, [
        '<span class="sr-only">Select</span>', 'Email address', 'Status', 'Sending', 'Confirmed on', 'Actions'
    ], entries.map(({ email = '', invite = '', picker = '', status = '', confirmation = '', controls = '', activeControl = '' } = {}) => `<tr role="row">
      <td class="${recordPicker}" role="cell">${picker}</td>
      <th scope="row" role="rowheader" class="${selectableRecordTitle} wrap-anywhere font-semibold">${email}${invite}</th>
      <td role="cell">${status}</td>
      <td role="cell">${recordLabel('Sending')}${activeControl}</td>
      <td role="cell" class="max-lg:col-span-full text-slate${confirmation ? '' : ' max-lg:sr-only'}">
        ${confirmation ? recordLabel('Confirmed on') + confirmation : '—'}</td>
      <td class="${recordActions}" role="cell">${controls}</td>
    </tr>`).join(''), 'lg:min-w-[43rem]') : `<p class="${emptyText}">Add a recipient to send them a confirmation invitation.</p>`}
  </section>`;
};

const formatIcon = path => `<svg class="size-6 shrink-0" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="currentColor">
    <path fill-rule="evenodd" d="${path}"/>
  </svg>`;

const textFormats = [
    ['bold', 'Bold', 'M6 4h6.5C15.4 4 17 5.8 17 8.2c0 1.5-.7 2.7-2 3.4 1.9.6 3 2 3 3.9C18 18.3 16 20 13 20H6zm3.2 2.8v3.6H12a1.8 1.8 0 0 0 0-3.6zm0 6.3v4.1h3.4a2.05 2.05 0 0 0 0-4.1z'],
    ['italic', 'Italic', 'M10 4h10v3h-3.6l-5.5 10H14v3H4v-3h3.6l5.5-10H10z'],
    ['underline', 'Underline', 'M6 3h3v8a3 3 0 0 0 6 0V3h3v8a6 6 0 0 1-12 0zM4 19h16v2H4z'],
    ['heading', 'Heading', 'M2 5h2.5v5.7h5V5H12v14H9.5v-5.8h-5V19H2zm12 7.5a4 4 0 1 1 6.8 2.8L18 18h4v2h-8v-1.7l5.3-4.6A1.9 1.9 0 1 0 16 12.5z']
];
const blockFormats = [
    ['bullets', 'Bulleted list', 'M2 6a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0M2 12a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0M2 18a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0M8 5h14v2H8zm0 6h14v2H8zm0 6h14v2H8z'],
    ['numbers', 'Numbered list', 'M2 3h2.5v5H3V4.3H2zm0 6.5h3.5v3.1H3.3v.7h2.2v1.2H2v-3.1h2.2v-.7H2zM2 16h3.5v5H2v-1.2h2.2v-.7H3v-1.2h1.2v-.7H2zM8 5h14v2H8zm0 6h14v2H8zm0 6h14v2H8z'],
    ['quote', 'Quote', 'M4 6h7v7l-3 5H5l3-5H4zm10 0h7v7l-3 5h-3l3-5h-4z']
];
const linkIcon = formatIcon('M9 7H7a5 5 0 0 0 0 10h3v-2H7a3 3 0 0 1 0-6h3V7zm5 0h3a5 5 0 0 1 0 10h-3v-2h3a3 3 0 0 0 0-6h-3zM8 11h8v2H8z');
const imageIcon = formatIcon('M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zm0 2v14h14V5zM6 17l3.5-4.5 2 2.5 3-4 3.5 6zM7 9a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0');

const formatButtons = formats => formats.map(([key = '', label = '', path = ''] = []) => `
    <button class="${formatButton}" type="button" name="format" value="${key}" aria-pressed="false"
      title="${label}" aria-label="${label}">${formatIcon(path)}</button>`).join('');

const composeView = ({ subject = '', confirmed = 0, limit = 93, configured = false, images = '' } = {}) => {
    return `<section ${tabPanel('compose')} class="${panel} mt-5 p-5 sm:p-6">
    <h2 class="${sectionTitle}">New message</h2>
    <form class="${formStack} mt-5 min-w-0 grid-cols-[minmax(0,1fr)]" id="form-compose">
      <label class="${field}">Subject<input class="${input}" name="subject" maxlength="160" value="${escape(subject)}" required></label>
      <p id="draft-save-status" class="${help}" role="status">Drafts are saved in this browser.</p>
      <fieldset class="min-w-0">
        <legend id="message-label" class="mb-1.5 text-sm font-semibold">Message</legend>
        <menu role="list" aria-label="Message formatting" class="flex flex-wrap gap-y-0.5 rounded-t-md border border-control border-b-line bg-canvas p-1
            *:flex *:flex-wrap sm:gap-0.5 sm:divide-x sm:divide-line sm:*:gap-0.5">
          <li class="sm:pe-1">${formatButtons(textFormats)}</li>
          <li class="sm:px-1">${formatButtons(blockFormats)}</li>
          <li class="sm:ps-1">
            <button class="${formatButton}" type="button" aria-expanded="false" aria-pressed="false" aria-controls="message-link-fields"
              title="Link" aria-label="Link">${linkIcon}</button>
            <input id="message-images" class="peer sr-only" type="file" accept="image/*,.heic,.heif,.avif,.tif,.tiff,.jp2,.jxl" multiple>
            <label class="${formatButton} peer-focus-visible:outline-2 peer-focus-visible:outline-offset-3 peer-focus-visible:outline-oxblood"
              for="message-images" title="Insert image">${imageIcon}<span class="sr-only">Insert image</span></label>
          </li>
        </menu>
        <fieldset id="message-link-fields" class="border-x border-control border-b border-b-line bg-parchment/60 p-3" hidden>
          <legend class="sr-only">Message link</legend>
          <label class="${field}" for="message-link-url">Link URL</label>
          <input id="message-link-url" class="${input} mt-1" type="text" inputmode="url" autocomplete="off" aria-describedby="message-link-error">
          <footer class="mt-1 flex flex-wrap items-center gap-2">
            <button class="${secondary}" type="button" id="apply-message-link">Apply link</button>
            <button class="${quiet}" type="button" id="remove-message-link" hidden>Remove link</button>
            <a class="${quiet}" id="open-message-link" target="_blank" rel="noopener noreferrer" hidden>Open link <span class="sr-only">(opens in a new tab)</span></a>
          </footer>
          <p id="message-link-error" class="mt-1 text-sm text-oxblood empty:sr-only" role="alert"></p>
        </fieldset>
        <div class="${richText} border border-control border-t-0" role="textbox" aria-labelledby="message-label" aria-multiline="true" aria-describedby="message-help" aria-required="true"></div>
        <p class="${help} mt-1.5" id="message-help">Insert, paste, or drop an image in the message area to add it at the cursor.
          Click an image or select it and press Enter for settings. Press Delete to remove a selected image.</p>
      </fieldset>
      <dialog id="message-image-menu" popover aria-labelledby="image-menu-title" class="fixed inset-auto top-[var(--image-menu-top,8px)] left-[var(--image-menu-left,8px)]
          m-0 max-h-[calc(100dvh-1rem)] w-[min(23rem,calc(100%-1rem))] overflow-y-auto rounded-xl border border-line bg-paper p-4 text-ink shadow-xl">
        <h3 id="image-menu-title" class="${sectionTitle}">Image settings</h3>
        <p class="mt-2 text-sm text-oxblood empty:sr-only" id="image-settings-error" role="alert"></p>
        <fieldset id="image-settings-fields" class="mt-3 grid gap-3 border-t border-line pt-3 empty:hidden">${images}</fieldset>
      </dialog>
      ${alertLine}
      <footer class="flex flex-wrap items-center justify-between gap-3">
        <p class="${help}">${activeCountLabel(confirmed, limit)} active and confirmed</p>
        <button type="submit" class="${primary}"${confirmed && configured ? '' : ' disabled'}>Review &amp; send</button>
      </footer>
    </form>
  </section>`;
};

const listPanel = (view, list, options) => {
    if (view === 'compose') return composeView(options);

    if (view === 'activity') return activityView(list);

    return recipientsView(list, options);
};

const readOnlyRoster = ({ recipients = [] } = {}) => {
    const rows = recipients.map(({ email = '', active = false, status = '', confirmed_at: confirmedAt = 0 } = {}) => `<tr role="row">
    <th scope="row" role="rowheader" class="wrap-anywhere font-semibold">${escape(email)}</th>
    <td role="cell">${pill(status)}</td>
    <td class="text-slate" role="cell">${recordLabel('Sending')}${active ? 'Active' : 'Off'}</td>
    <td class="max-lg:col-span-full text-slate${confirmedAt ? '' : ' max-lg:sr-only'}" role="cell">
      ${confirmedAt ? recordLabel('Confirmed on') + dateTime(confirmedAt) : '—'}</td>
  </tr>`).join('');

    return `<section class="${panel} mt-5" aria-labelledby="read-only-roster-title">
    <hgroup class="px-5 py-5 sm:px-6"><h2 id="read-only-roster-title" class="${sectionTitle}">Recipients</h2>
      <p class="${help} mt-1">Read only</p></hgroup>
    ${rows ? scrollTable('Recipient roster', ['Email address', 'Status', 'Sending', 'Confirmed on'], rows)
        : `<p class="${emptyText}">This list has no recipients.</p>`}
  </section>`;
};

const privateRosterNotice = () => `<section class="${panel} mt-5" aria-labelledby="private-roster-title">
    <header class="${panelHeader}"><h2 class="${sectionTitle}" id="private-roster-title">Recipients</h2></header>
    <p class="${emptyText}">Only list admins, co-admins and instance owners can view this roster.</p>
  </section>`;

const views = [['recipients', 'Recipients'], ['compose', 'Compose'], ['activity', 'Activity']];

export const listActions = ({ can_manage: manage = false, signup_url: signup = false } = {}) => {
    return `<menu id="list-actions" role="list" aria-label="List actions" class="${menuStrip}">
    ${manage ? `<li><button class="${secondary}" type="button" id="command-edit-list" aria-haspopup="dialog" aria-controls="dialog">List settings</button></li>
      <li><button class="${secondary}" type="button" id="command-list-team" aria-haspopup="dialog" aria-controls="dialog">List admins</button></li>` : ''}
    ${manage && signup ? `<li><button class="${secondary}" type="button" id="command-share-signup" aria-haspopup="dialog" aria-controls="dialog">Signup link &amp; QR</button></li>` : ''}
    <li><button class="${secondary}" type="button" id="command-duplicate-list">Duplicate list</button></li>
  </menu>`;
};

export const eligibleRecipients = ({ recipients = [] } = {}) => recipients.filter(({ active = false, status = '' } = {}) => active && status === 'confirmed');
export const activeRecipientCount = ({ recipients = [] } = {}) => recipients.filter(({ active = false } = {}) => active).length;

export const listView = ({ list = {}, view = 'recipients', configured = false, owner = false, selected = new Set(), toolbar = '', subject = '', images = '' } = {}) => {
    const { name = '', description = '', active_recipient_limit: limit = 93, can_manage: manage = false,
        sender_email: sender = '', reply_to: reply = '', admin_name: admin = '', public_signup: signupOpen = false, roster_private: privateRoster = false } = list;
    const active = activeRecipientCount(list);
    const { length: confirmed = 0 } = eligibleRecipients(list);
    const available = Math.max(0, limit - active);
    const roster = privateRoster ? privateRosterNotice : readOnlyRoster;
    const content = manage ? listPanel(view, list, { limit, active, confirmed, configured, owner, selected, toolbar, subject, images }) : roster(list);

    return `${listActions(list)}<header>
    <hgroup class="min-w-0 max-w-full">
      ${heading(name)}
      ${description ? `<p class="${subtitle}">${escape(description)}</p>` : ''}
    </hgroup>
  </header>
  <section aria-label="List overview" class="mt-6 grid gap-4 rounded-xl border border-line bg-linear-to-br from-paper to-parchment/70
      px-5 py-4 sm:mt-7 sm:gap-6 sm:px-6 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center">
    <dl class="grid min-w-0 gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
      <div><dt class="font-semibold text-slate">From</dt><dd class="mt-0.5 wrap-anywhere">${escape(sender)}</dd></div>
      <div><dt class="font-semibold text-slate">Reply-to</dt><dd class="mt-0.5 wrap-anywhere">${escape(reply)}</dd></div>
      <div><dt class="font-semibold text-slate">List admin</dt><dd class="mt-0.5 wrap-anywhere">${escape(admin)}</dd></div>
      <div><dt class="font-semibold text-slate">Public signups</dt><dd class="mt-0.5">${signupOpen ? 'Open' : 'Closed'}</dd></div>
    </dl>
    ${manage ? `<dl class="grid grid-cols-3 gap-3 border-t border-line pt-4 text-sm sm:gap-6 lg:border-t-0 lg:border-l lg:ps-6 lg:pt-0">
      ${[['Active confirmed', confirmed], ['Active pending', active - confirmed], ['Active spots available', available]].map(([label = '', number = 0] = []) => `<div>
        <dt class="text-xs font-semibold text-slate">${label}</dt>
        <dd class="mt-1 font-display text-2xl leading-none tabular-nums">${activeCountLabel(number, limit)}</dd>
      </div>`).join('')}
    </dl>` : ''}
  </section>
  ${manage ? `
  ${configured ? '' : `<p class="${notice}">Sending is paused. Choose a configured From mailbox and Reply-to forwarder in List settings.</p>`}
  <nav class="mt-6 flex flex-wrap gap-x-3 border-b border-line px-1 sm:mt-8 sm:gap-x-6" role="tablist" aria-label="List views">
    ${views.map(([key = '', label = ''] = []) => `<button id="tab-${key}" class="min-h-11 border-b-2 border-transparent px-2.5 text-sm font-semibold text-slate hover:text-ink
        aria-selected:border-ruby aria-selected:text-oxblood" type="button" role="tab" aria-selected="${key === view}"
        aria-controls="list-panel"${key === view ? '' : ' tabindex="-1"'}>${label}</button>`).join('')}
  </nav>
  ` : ''}${content}`;
};

const mailboxOptions = (addresses, current = '', placeholder = '') => {
    const [only = ''] = addresses.length === 1 ? addresses : [];
    const selected = addresses.includes(current) ? current : '';
    const chosen = current ? selected : only;
    const items = addresses.map(email => `<option value="${escape(email)}"${email === chosen ? ' selected' : ''}>${escape(email)}</option>`);

    return `<option value="" disabled${chosen ? '' : ' selected'}>${placeholder}</option>${items.join('')}`;
};

export const listEditForm = ({ list = {}, senders = [], forwarders = [] } = {}) => {
    const { id = '', name = '', description = '', sender_email: sender = '', reply_to: replyTo = '',
        public_signup: publicSignup = false, roster_private: privateRoster = false } = list;
    const deleteButton = id ? `<button class="${danger}" type="button" id="command-delete-list">Delete list</button>` : '';

    return `<form class="${formStack}" id="form-save-list">
    <input type="hidden" name="id" value="${escape(id)}">
    <label class="${field}">List name<input class="${input}" name="name" maxlength="80" value="${escape(name)}" required autofocus></label>
    <label class="${field}">Description<textarea class="${input} resize-y" name="description"
      maxlength="320" rows="2" aria-describedby="description-help" required>${escape(description)}</textarea></label>
    <p id="description-help" class="${help} -mt-2">Recipients will see this in their invitation.</p>
    <label class="${field}">From mailbox<select class="${input}" name="sender_email" required>${mailboxOptions(senders, sender, 'Choose a no-reply mailbox')}</select></label>
    <label class="${field}">Reply-to forwarder<select class="${input}" name="reply_to" required>${mailboxOptions(forwarders, replyTo, 'Choose a forwarder')}</select></label>
    <fieldset class="rounded-lg border border-line bg-parchment/60 px-3 pb-3">
      <legend class="sr-only">List visibility settings</legend>
      <label class="flex min-h-11 cursor-pointer items-center gap-2.5 text-sm font-semibold">
        <input class="size-4 accent-ruby" type="checkbox" name="public_signup" aria-describedby="public-signup-help"${publicSignup ? ' checked' : ''}> Allow public signups
      </label>
      <p id="public-signup-help" class="ps-6 ${help}">Anyone with the link can request to join.</p>
      <label class="mt-2 flex min-h-11 cursor-pointer items-center gap-2.5 text-sm font-semibold">
        <input class="size-4 accent-ruby" type="checkbox" name="roster_private" aria-describedby="roster-privacy-help"${privateRoster ? ' checked' : ''}> Hide recipient roster
      </label>
      <p id="roster-privacy-help" class="ps-6 ${help}">Only list admins, co-admins and instance owners can view this roster.</p>
    </fieldset>
    ${dialogFormActions(id ? 'Save changes' : 'Create list', { autofocus: false, before: deleteButton })}
  </form>`;
};

const coadminChoice = ({ id = '', name = '', email = '', coadmin = false } = {}) => `<li><label class="flex min-h-11 items-center gap-3 text-sm">
    <input class="size-4 shrink-0 accent-ruby" type="checkbox" name="coadmins" value="${escape(id)}"${coadmin ? ' checked' : ''}>
    <span class="flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-0.5 wrap-anywhere">
      <span class="font-semibold text-ink">${escape(name)}</span>
      <span class="text-slate">${escape(email)}</span>
    </span></label></li>`;

export const listTeamForm = ({ admins = [], assigned = '', owner = false } = {}) => {
    const choices = admins.filter(({ id = '' } = {}) => id !== assigned);
    const primaryAdmin = owner ? `
    <label class="${field}">Primary list admin<select name="admin_id" class="${input}">${adminOptions(admins, assigned)}</select></label>` : '';
    const coadmins = choices.length ? `<ul role="list" class="max-h-60 overflow-y-auto">${choices.map(coadminChoice).join('')}</ul>`
        : `<p class="${help}">No other administrators are available.</p>`;

    return `<form class="${formStack}" id="form-save-list-team">
      ${primaryAdmin}
      <fieldset class="grid gap-1">
        <legend class="mb-2 text-sm font-semibold">Co-admins</legend>
        <p class="${help}">Co-admins share full control of this list.</p>
        ${coadmins}
      </fieldset>
      ${dialogFormActions('Save list admins')}
    </form>`;
};

export const recipientImportForm = `<form class="${formStack}" id="form-import-recipients">
    <label class="${field}">Email addresses<textarea class="${input}" name="emails" rows="5" aria-describedby="import-help" required autofocus></textarea></label>
    <p id="import-help" class="${help}">Separate addresses with commas or new lines. Imported recipients stay pending until they confirm an invitation.</p>
    ${dialogFormActions('Import recipients', { autofocus: false })}
  </form>`;

export const recipientInviteForm = ({ existing = false, email = '' } = {}) => `<form class="${formStack}" id="form-invite">
    <label class="${field}">Email address
      <input class="${input}" type="email" name="email" aria-describedby="invite-help" value="${escape(email)}" ${existing ? 'readonly' : 'autofocus'} required>
    </label>
    <p id="invite-help" class="${help}">Invite someone who has asked to join. The app will queue a confirmation email for this list.
      ${existing ? 'A new invitation replaces any scheduled retry.' : ''}</p>
    ${dialogFormActions('Send invitation', { autofocus: existing })}
  </form>`;

export const recipientRemoveForm = ({ id = '', email = '', listName = '' } = {}) => `<form class="${formStack}" id="form-remove-recipient">
    <input type="hidden" name="id" value="${escape(id)}">
    <p class="wrap-anywhere">Remove ${escape(email)} from future messages to ${escape(listName)}?</p>
    ${dialogFormActions('Remove recipient')}
  </form>`;
