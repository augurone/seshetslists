import { bounceLink, bounceNotice, receiptSearchLink, smtpResult } from './smtp-receipts.js';
import {
    activeCountLabel, activityRoute, alertLine, danger, dateTime, emptyText, escape, field, formStack, heading, help, input, inviteAction, listRoute, mailIcon, menuStrip, navItem,
    notice, panel, panelHeader, plus, primary, quiet, recordActions, recordLabel, recordPicker, removeAction,
    scrollTable, secondary, sectionTitle, selectableRecordTitle, subtitle, textLink, trashIcon
} from './ui.js';

export const ownerPages = {
    lists: 'Lists', recipients: 'Recipients', 'registration-mail': 'Registration mail', 'smtp-receipts': 'Message-ID search',
    bounces: 'Bounces', admins: 'Administrators', backup: 'Backup'
};

const ownerPicker = (selection, id, label) => `<label class="inline-flex size-8 items-center justify-center">
    <input class="size-4 accent-ruby" type="checkbox" name="owner-selection" value="${escape(id)}"${selection.has(id) ? ' checked' : ''}>
    <span class="sr-only">Select ${escape(label)}</span></label>`;

const addressPanel = (id, title, addresses, variable) => {
    return `<section class="${panel}" aria-labelledby="${id}">
    <header class="border-b border-line bg-linear-to-br from-paper to-parchment/60 px-5 py-5">
      <h2 id="${id}" class="${sectionTitle}">${title}</h2>
      <p class="mt-2 text-xs wrap-anywhere text-slate"><code>${variable}</code></p>
    </header>
    ${addresses.length ? `<ul role="list" class="divide-y divide-line px-5">${addresses.map(email => `<li class="py-4 wrap-anywhere">${escape(email)}</li>`).join('')}</ul>`
        : '<p class="px-5 py-5 text-sm text-slate">No addresses configured.</p>'}
  </section>`;
};

export const addressesView = ({
    smtp: { host = '', port = 0, security = '' } = {}, preview_mail: previewMail = false,
    address_config_error: addressError = '', senders = [], forwarders = []
} = {}) => {
    const transport = [
        ['Delivery mode', previewMail ? 'Mail preview' : 'SMTP'], ['SMTP host', host],
        ['Port', port], ['Encryption', security === 'tls' ? 'Implicit TLS' : 'STARTTLS (required)']
    ];

    return `<header>
    ${heading('System Settings')}
    <p class="${subtitle}">Mail settings come from the server environment.</p>
  </header>
  ${addressError ? `<p class="${notice}">${escape(addressError)}</p>` : ''}
  <section class="${panel} mt-7" aria-labelledby="mail-transport-title">
    <h2 id="mail-transport-title" class="${sectionTitle} border-b border-line bg-linear-to-br from-paper to-parchment/60 px-5 py-5">Mail transport</h2>
    <dl class="grid gap-x-6 gap-y-4 px-5 py-5 text-sm sm:grid-cols-2">
      ${transport.map(([label = '', value = ''] = []) => `<div><dt class="font-semibold text-slate">${label}</dt><dd class="mt-1 wrap-anywhere">${escape(value)}</dd></div>`).join('')}
    </dl>
  </section>
  <div class="mt-4 grid gap-4 sm:mt-5 sm:grid-cols-2 sm:gap-5">
    ${addressPanel('from-addresses', 'From mailboxes', senders, 'MAIL_SENDERS')}
    ${addressPanel('reply-addresses', 'Reply-to forwarders', forwarders, 'MAIL_REPLY_FORWARDERS')}
  </div>`;
};

const ownerLists = ({ lists = [], active_recipient_limit: limit = 93 } = {}, { selected = new Set(), controls = '' } = {}) => {
    const rows = lists.map(({ id = '', name = '', admin_name: admin = '', public_signup: signup = false, active_confirmed: active = 0 } = {}) => `<tr role="row">
        <td class="${recordPicker}" role="cell">${ownerPicker(selected, id, name)}</td>
        <th scope="row" role="rowheader" class="${selectableRecordTitle} wrap-anywhere">
          <a class="${textLink} inline-flex min-h-6 items-center" href="/#${escape(id)}">${escape(name)}</a></th>
        <td class="wrap-anywhere" role="cell">${recordLabel('Primary admin')}${escape(admin)}</td>
        <td role="cell">${recordLabel('Public signups')}${signup ? 'Open' : 'Closed'}</td>
        <td role="cell">${recordLabel('Active confirmed')}${activeCountLabel(active, limit)}</td>
      </tr>`);

    return `<section class="${panel} mt-5" aria-labelledby="owner-lists-title">
    <header class="${panelHeader}"><h2 id="owner-lists-title" class="${sectionTitle}">All lists</h2>
      <button class="${primary}" type="button" id="command-new-list--owner">${plus} New list</button></header>
    ${rows.length ? controls + scrollTable('All mailing lists',
        ['<span class="sr-only">Select</span>', 'List', 'Primary admin', 'Public signups', 'Active confirmed'], rows.join(''))
        : `<p class="${emptyText}">Create a list to get started.</p>`}
  </section>`;
};

const ownerPagination = (page, label, offset, more) => {
    if (!offset && !more) return '';

    return `<nav class="flex flex-wrap items-center gap-3 border-t border-line px-5 py-3" aria-label="${label}">
      ${offset ? `<a class="${quiet}" href="/#owner/${page}/${Math.max(0, offset - 100)}">Previous page</a>` : ''}
      <p class="${help}">Page ${1 + Math.floor(offset / 100)}</p>
      ${more ? `<a class="${quiet}" href="/#owner/${page}/${offset + 100}">Next page</a>` : ''}</nav>`;
};

const membershipLinks = lists => lists.map(({ id = '', name = '' } = {}) => `<a class="${textLink}" href="/${escape(listRoute(id))}">${escape(name)}</a>`).join(', ') || '—';

const ownerRecipients = ({ recipients = [], offset = 0, more = false } = {}, { selected = new Set(), controls = '' } = {}) => {
    const rows = recipients.map(({ id = '', email = '', lists = 0, confirmed_lists: confirmed = [], pending_lists: pending = [] } = {}) => {
        return `<tr role="row">
          <td class="${recordPicker}" role="cell">${ownerPicker(selected, id, email)}</td>
          <th scope="row" role="rowheader" class="${selectableRecordTitle} wrap-anywhere">${escape(email)}</th>
          <td role="cell">${recordLabel('Lists')}${lists}</td>
          <td class="wrap-anywhere" role="cell">${recordLabel('Confirmed')}${membershipLinks(confirmed)}</td>
          <td class="wrap-anywhere" role="cell">${recordLabel('Pending')}${membershipLinks(pending)}</td>
        </tr>`;
    });

    return `<section class="${panel} mt-5" aria-labelledby="owner-recipients-title">
    <header class="${panelHeader}"><h2 id="owner-recipients-title" class="${sectionTitle}">All recipients</h2></header>
    ${rows.length ? controls + scrollTable('All recipients',
        ['<span class="sr-only">Select</span>', 'Email address', 'Lists', 'Confirmed', 'Pending'], rows.join(''))
        : `<p class="${emptyText}">No recipients to show.</p>`}
    ${ownerPagination('recipients', 'Recipient pages', offset, more)}
  </section>`;
};

const receiptSource = (kind, source, listId, mailingId) => {
    const signup = source === 'signup' ? 'Signup' : 'Invitation';

    if (!kind) return signup;

    if (kind === 'registration') return `<a class="${textLink}" href="/#owner/registration-mail">${source ? signup : 'Registration'}</a>`;

    if (kind === 'announcement' && (!listId || !mailingId)) return 'Announcement';

    if (kind === 'announcement') {
        return `<a class="${textLink}" href="/${escape(activityRoute(listId, mailingId))}">Announcement</a>`;
    }

    return kind === 'password_reset' ? 'Password reset' : 'Admin invitation';
};

const receiptRow = ({
    email = '', list_name: list = '', sender_email: sender = '', source = '', resend = false, attempted_at: attempted = 0, retry = false,
    kind = '', list_id: listId = '', mailing_id: mailingId = '', subject = '', ...result
} = {}) => {
    const request = receiptSource(kind, source, listId, mailingId);
    const retryLabel = kind === 'announcement' ? 'Retry' : 'Automatic retry';

    return `<tr role="row">
      <th scope="row" role="rowheader" class="wrap-anywhere lg:w-1/4">${escape(email || 'Address unavailable')}</th>
      <td role="cell" class="wrap-anywhere lg:w-1/5">${recordLabel('List and sender')}${escape(list || '—')}
        <span class="mt-1 block text-xs text-slate">${escape(sender)}</span></td>
      <td role="cell" class="wrap-anywhere lg:w-1/5">${recordLabel('Request')}${request}${resend ? ' · Resend' : ''}${retry ? ` · ${retryLabel}` : ''}
        ${subject ? `<p class="mt-1">${escape(subject)}</p>` : ''}
        <span class="mt-1 block text-xs text-slate">${dateTime(attempted)}</span></td>
      <td role="cell" class="wrap-anywhere max-lg:col-span-full">${recordLabel('Result')}${smtpResult(result)}</td>
    </tr>`;
};

const receiptTable = (events, title, empty) => events.length
    ? scrollTable(title, ['Recipient', 'List and sender', 'Request', 'Result'], events.map(receiptRow).join(''))
    : `<p class="${emptyText}">${empty}</p>`;

const receiptSearch = ({ messageId = '', events = [], offset = 0, more = false } = {}) => {
    const results = messageId ? `<section class="${panel} mt-5" aria-labelledby="receipt-results-title">
      <header class="${panelHeader}"><h2 id="receipt-results-title" class="${sectionTitle}">Matching attempts</h2>
        <code class="wrap-anywhere text-sm text-slate">${escape(messageId)}</code></header>
      ${receiptTable(events, 'Matching attempts', 'No recorded SMTP attempts match this Message-ID.')}
      ${ownerPagination('smtp-receipts', 'Message-ID search pages', offset, more)}
    </section>` : '';

    return `<form class="${panel} mt-5 grid gap-3 p-5 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end sm:p-6" id="form-smtp-receipts" method="post" autocomplete="off">
      <label class="${field}">Message-ID
        <input class="${input}" type="text" name="message_id" required spellcheck="false" autocapitalize="none"
          aria-describedby="message-id-help" value="${escape(messageId)}" placeholder="&lt;example@mail.example&gt;"></label>
      <div class="flex flex-wrap gap-2">
        <button class="${primary}" type="submit">Search</button>
        <button class="${quiet}" type="button" id="command-clear-receipt-search">Clear</button>
        ${bounceLink}
      </div>
      <p class="${help} sm:col-span-2" id="message-id-help">Paste the original email’s Message-ID, with or without angle brackets. The bounce notice has its own ID.
        Search covers registrations, announcements, admin invitations and password resets.</p>
      <p class="text-sm text-oxblood empty:sr-only sm:col-span-2" role="alert"></p>
    </form>${results}`;
};

const registrationMail = ({ events = [], offset = 0, more = false } = {}) => {
    return `<section class="${panel} mt-5" aria-labelledby="registration-mail-title">
    <header class="px-5 py-5 sm:px-6">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 id="registration-mail-title" class="${sectionTitle}">Signups and invitations</h2>
        <div class="flex flex-wrap gap-3">${receiptSearchLink}${bounceLink}
          <a class="${secondary}" href="/#owner/registration-mail${offset ? `/${offset}` : ''}">Refresh report</a></div>
      </div>
      <p class="${help} mt-2">The queue retries temporary failures once after an hour. Each automatic retry appears in a separate row.
        SMTP acceptance does not guarantee inbox delivery. Matched delivery notices appear beside the original SMTP result.</p>
    </header>
    ${receiptTable(events, 'Registration mail', 'No registration mail to show.')}
    ${ownerPagination('registration-mail', 'Registration mail pages', offset, more)}
  </section>`;
};

const mailboxRow = ({ sender_email: sender = '', last_checked_at: checked = 0, error = '', busy = false, more = false } = {}) => {
    const status = [
        busy ? 'Check in progress' : '',
        error ? `<span class="text-oxblood">${escape(error)}</span>` : '',
        more ? 'More messages to check' : ''
    ].filter(Boolean);

    return `<tr role="row">
      <th scope="row" role="rowheader" class="wrap-anywhere">${escape(sender)}</th>
      <td role="cell">${recordLabel('Last successful check')}${checked ? dateTime(checked) : 'No successful checks'}</td>
      <td role="cell" class="wrap-anywhere">${recordLabel('Status')}${status.join(' · ') || '—'}</td>
    </tr>`;
};

const bounceRow = ({
    matched = false, email = '', sender_email: sender = '', message_id: messageId = '', kind = '', retry = false,
    list_name: list = '', list_id: listId = '', mailing_id: mailingId = '', subject = '', ...result
} = {}) => {
    const { source = '' } = result;
    const request = matched && kind ? receiptSource(kind, source, listId, mailingId) : '';

    return `<tr role="row">
      <th scope="row" role="rowheader" class="wrap-anywhere lg:w-1/4">
        ${matched ? escape(email || 'Address unavailable') : 'Unmatched notice'}
        <span class="mt-1 block text-xs font-normal text-slate">Mailbox ${escape(sender)}</span></th>
      <td role="cell" class="wrap-anywhere lg:w-1/3">${recordLabel('Original message')}
        ${request}${matched && retry ? ' · Retry' : ''}
        ${matched && list ? `<p class="mt-1">${escape(list)}</p>` : ''}
        ${matched && subject ? `<p class="mt-1">${escape(subject)}</p>` : ''}
        <p class="mt-1 text-xs text-slate">${messageId ? `Message-ID <code>${escape(messageId)}</code>` : 'Message-ID unavailable'}</p></td>
      <td role="cell" class="wrap-anywhere max-lg:col-span-full">${recordLabel('Delivery notice')}${bounceNotice(result)}</td>
    </tr>`;
};

const bounceReport = ({
    enabled = false, automatic = false, reason = '', mailboxes = [], events = [], offset = 0, more = false,
    checked = false, added = 0, failed = 0, busy = 0
} = {}) => {
    const mode = automatic ? 'Daily mailbox checks are on.' : 'Manual checks only.';
    const summary = checked === false ? '' : `<p role="status" class="${help} px-5 pb-4 sm:px-6">
        Mailboxes checked ${escape(checked)} · New notices ${escape(added)} · Errors ${escape(failed)} · Already running ${escape(busy)}</p>`;

    return `<section class="${panel} mt-5" aria-labelledby="bounce-mailboxes-title">
      <header class="${panelHeader}">
        <div><h2 id="bounce-mailboxes-title" class="${sectionTitle}">Sending mailboxes</h2>
          <p class="${help} mt-1 wrap-anywhere">${enabled ? mode : 'Mailbox checks are off.'} ${escape(reason)}</p></div>
        <button class="${primary}" type="button" id="command-check-bounces"${enabled ? '' : ' disabled'}>Check mailboxes</button>
      </header>
      ${summary}
      ${mailboxes.length ? scrollTable('Sending mailboxes', ['Mailbox', 'Last successful check', 'Status'], mailboxes.map(mailboxRow).join(''))
        : `<p class="${emptyText}">No mailboxes available to check.</p>`}
    </section>
    <section class="${panel} mt-5" aria-labelledby="bounce-notices-title">
      <header class="${panelHeader}">
        <h2 id="bounce-notices-title" class="${sectionTitle}">Delivery notices</h2>
        <div class="flex flex-wrap gap-3">${receiptSearchLink}
          <a class="${secondary}" href="/#owner/bounces${offset ? `/${offset}` : ''}">Refresh report</a></div>
      </header>
      <p class="${help} px-5 pb-4 sm:px-6">Unmatched notices could not be linked to a recorded send. A missing notice does not confirm delivery.</p>
      ${events.length ? scrollTable('Delivery notices', ['Recipient', 'Original message', 'Delivery notice'], events.map(bounceRow).join(''))
        : `<p class="${emptyText}">No delivery notices to show.</p>`}
      ${ownerPagination('bounces', 'Bounce pages', offset, more)}
    </section>`;
};

export const adminOptions = (admins = [], selected = '', placeholder = 'App owner') => {
    const options = admins.map(({ id = '', name = '', email = '' } = {}) => `<option value="${escape(id)}"${id === selected ? ' selected' : ''}>${escape(name)} (${escape(email)})</option>`);

    return `<option value="owner"${!selected ? ' selected' : ''}>${placeholder}</option>` + options.join('');
};

export const ownerAdminTable = (admins = [], primaryOwner = false) => {
    if (!admins.length) return `<p class="${emptyText}">Invited administrators will appear here.</p>`;

    const rows = admins.map(({ id = '', name = '', email = '', status = '', coowner = false, invitation = false } = {}) => {
        const key = escape(id);
        const label = escape(name);
        const resend = status === 'invited' ? `<button class="${inviteAction}" id="command-resend-admin--${key}" type="button"
            title="Resend admin invitation" aria-label="Resend admin invitation to ${label}">${mailIcon} Admin</button>` : '';
        const remove = !coowner || primaryOwner ? `<button class="${removeAction}" id="command-remove-admin--${key}" type="button"
            title="Remove administrator" aria-label="Remove administrator ${label}">${trashIcon}</button>` : '';

        return `<tr role="row">
          <th scope="row" role="rowheader" class="wrap-anywhere">${label}</th>
          <td role="cell" class="max-lg:col-span-full wrap-anywhere">${escape(email)}</td>
          <td role="cell" class="wrap-anywhere max-lg:col-span-full">${coowner ? 'Co-owner · ' : ''}${status === 'active' ? 'Active' : 'Invited'}
            ${invitation ? `<div class="mt-1 text-xs">${smtpResult(invitation)}</div>` : ''}</td>
          <td role="cell" class="${recordActions}${resend || remove ? '' : ' max-lg:sr-only'}">
            <div class="flex flex-wrap items-center gap-1 lg:flex-nowrap">${resend}${remove}</div></td>
        </tr>`;
    });

    return scrollTable('Administrator accounts', ['Name', 'Email address', 'Status', 'Actions'], rows.join(''));
};

const ownerAdmins = ({ admins = [] } = {}, primaryOwner = false) => {
    const coowner = admins.find(({ coowner: shared = false } = {}) => shared);
    const { id: coownerId = '' } = coowner ?? {};

    return `<section class="${panel} mt-5" aria-labelledby="administrators-title">
    <header class="${panelHeader}"><h2 id="administrators-title" class="${sectionTitle}">Administrator accounts</h2>
      <menu role="list" aria-label="Administrator actions" class="flex flex-wrap gap-2">
        <li><a class="${quiet}" href="/#owner/admins">Refresh status</a></li>
        <li><button class="${secondary}" type="button" id="command-export-recovery-log">Download recovery log</button></li>
        <li><button class="${primary}" type="button" id="command-invite-admin">${plus} Invite admin</button></li>
      </menu></header>
    ${ownerAdminTable(admins, primaryOwner)}
  </section>
  ${primaryOwner ? `<section class="${panel} mt-5 p-5 sm:p-6" aria-labelledby="coowner-title">
    <h2 id="coowner-title" class="${sectionTitle}">Co-owner</h2>
    <p class="${help} mt-2">One administrator can share app ownership. The app owner controls this slot.</p>
    <form id="form-coowner" class="mt-4 grid max-w-lg gap-3">
      <label class="${field}">Co-owner<select name="admin_id" class="${input}">${adminOptions(admins, coownerId, 'No co-owner')}</select></label>
      ${alertLine}<button class="${secondary} justify-self-start" type="submit">Save co-owner</button>
    </form></section>` : ''}`;
};

const ownerBackup = (primaryOwner = false) => {
    return `<section class="${panel} mt-5 p-5 sm:p-6" aria-labelledby="owner-backup-title">
    <h2 id="owner-backup-title" class="${sectionTitle}">Download a backup</h2>
    <p class="${help} mt-2">The JSON includes lists, recipients, account records, messages, images, and delivery history.</p>
    <button class="${primary} mt-4" type="button" id="command-export-backup">Download JSON</button>
  </section>
  <section class="${panel} mt-5 p-5 sm:p-6" aria-labelledby="owner-restore-title">
    <h2 id="owner-restore-title" class="${sectionTitle}">Restore a backup</h2>
    <p class="${help} mt-2" id="restore-help">Restore to an empty database. Backups up to 64 MiB can be restored here.</p>
    <form class="${formStack} mt-4" id="form-restore-backup">
      <label class="${field}">Backup JSON<input class="${input}" name="backup" type="file" accept=".json,application/json" aria-describedby="restore-help" required></label>
      ${alertLine}<output class="${help} empty:sr-only"></output>
      <button class="${secondary} justify-self-start" type="submit">Restore backup</button>
    </form>
  </section>
  ${primaryOwner ? `<section class="${panel} mt-5 p-5 sm:p-6" aria-labelledby="owner-purge-title">
    <h2 id="owner-purge-title" class="${sectionTitle}">Purge database</h2>
    <p class="${help} mt-2">Delete all app data from the database connected to this deployment. Download a backup first if you may need to restore your data.</p>
    <button class="${danger} mt-4" type="button" id="command-purge-database" aria-haspopup="dialog">Purge database</button>
  </section>` : ''}`;
};

const ownerContent = ({ page = '', overview = {}, data = {}, primaryOwner = false, selected = new Set(), controls = '' } = {}) => {
    if (page === 'lists') return ownerLists(overview, { selected, controls });

    if (page === 'recipients') return ownerRecipients(data, { selected, controls });

    if (page === 'registration-mail') return registrationMail(data);

    if (page === 'smtp-receipts') return receiptSearch(data);

    if (page === 'bounces') return bounceReport(data);

    if (page === 'admins') return ownerAdmins(data, primaryOwner);

    return ownerBackup(primaryOwner);
};

export const ownerView = ({ page = 'lists', overview = {}, data = {}, primaryOwner = false, selected = new Set(), controls = '' } = {}) => {
    const { [page]: title = '' } = ownerPages;
    const menu = Object.entries(ownerPages).map(([id = '', label = ''] = []) => `<li><a class="${navItem}" href="/#owner/${id}"${id === page ? ' aria-current="page"' : ''}>${label}</a></li>`);

    return `<nav aria-label="Owner tools"><ul id="owner-navigation" role="list" class="${menuStrip}">${menu.join('')}</ul></nav>
        <header>${heading(title)}</header>${ownerContent({ page, overview, data, primaryOwner, selected, controls })}`;
};
