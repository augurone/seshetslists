import {
    activeCountLabel, alertLine, danger, emptyText, escape, field, formStack, heading, help, input, inviteAction, listRoute, mailIcon, menuStrip, navItem,
    notice, panel, panelHeader, plus, primary, quiet, recordActions, recordLabel, recordPicker, removeAction,
    scrollTable, secondary, sectionTitle, selectableRecordTitle, subtitle, textLink, trashIcon
} from './ui.js';

export const ownerPages = { lists: 'Lists', recipients: 'Recipients', admins: 'Administrators', backup: 'Backup' };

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

const ownerRecipients = ({ recipients = [], offset = 0, more = false } = {}, { selected = new Set(), controls = '' } = {}) => {
    const rows = recipients.map(({ id = '', email = '', lists = 0, confirmed_lists: confirmed = [] } = {}) => {
        const links = confirmed.map(({ id: listId = '', name = '' } = {}) => `<a class="${textLink}" href="/${escape(listRoute(listId))}">${escape(name)}</a>`);

        return `<tr role="row">
          <td class="${recordPicker}" role="cell">${ownerPicker(selected, id, email)}</td>
          <th scope="row" role="rowheader" class="${selectableRecordTitle} wrap-anywhere">${escape(email)}</th>
          <td role="cell">${recordLabel('Lists')}${lists}</td>
          <td class="wrap-anywhere" role="cell">${recordLabel('Confirmed memberships')}${links.join(', ') || '—'}</td>
        </tr>`;
    });

    return `<section class="${panel} mt-5" aria-labelledby="owner-recipients-title">
    <header class="${panelHeader}"><h2 id="owner-recipients-title" class="${sectionTitle}">All recipients</h2></header>
    ${rows.length ? controls + scrollTable('All recipients',
        ['<span class="sr-only">Select</span>', 'Email address', 'Lists', 'Confirmed memberships'], rows.join(''))
        : `<p class="${emptyText}">No recipients to show.</p>`}
    ${offset || more ? `<nav class="flex flex-wrap items-center gap-3 border-t border-line px-5 py-3" aria-label="Recipient pages">
      ${offset ? `<a class="${quiet}" href="/#owner/recipients/${offset - 100}">Previous page</a>` : ''}
      <p class="${help}">Page ${1 + offset / 100}</p>
      ${more ? `<a class="${quiet}" href="/#owner/recipients/${offset + 100}">Next page</a>` : ''}</nav>` : ''}
  </section>`;
};

export const adminOptions = (admins = [], selected = '', placeholder = 'App owner') => {
    const options = admins.map(({ id = '', name = '', email = '' } = {}) => `<option value="${escape(id)}"${id === selected ? ' selected' : ''}>${escape(name)} (${escape(email)})</option>`);

    return `<option value="owner"${!selected ? ' selected' : ''}>${placeholder}</option>` + options.join('');
};

export const ownerAdminTable = (admins = [], primaryOwner = false) => {
    if (!admins.length) return `<p class="${emptyText}">Invited administrators will appear here.</p>`;

    const rows = admins.map(({ id = '', name = '', email = '', status = '', coowner = false } = {}) => {
        const key = escape(id);
        const label = escape(name);
        const resend = status === 'invited' ? `<button class="${inviteAction}" id="command-resend-admin--${key}" type="button"
            title="Resend admin invitation" aria-label="Resend admin invitation to ${label}">${mailIcon} Admin</button>` : '';
        const remove = !coowner || primaryOwner ? `<button class="${removeAction}" id="command-remove-admin--${key}" type="button"
            title="Remove administrator" aria-label="Remove administrator ${label}">${trashIcon}</button>` : '';

        return `<tr role="row">
          <th scope="row" role="rowheader" class="wrap-anywhere">${label}</th>
          <td role="cell" class="max-lg:col-span-full wrap-anywhere">${escape(email)}</td>
          <td role="cell">${coowner ? 'Co-owner · ' : ''}${status === 'active' ? 'Active' : 'Invited'}</td>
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

    if (page === 'admins') return ownerAdmins(data, primaryOwner);

    return ownerBackup(primaryOwner);
};

export const ownerView = ({ page = 'lists', overview = {}, data = {}, primaryOwner = false, selected = new Set(), controls = '' } = {}) => {
    const { [page]: title = '' } = ownerPages;
    const menu = Object.entries(ownerPages).map(([id = '', label = ''] = []) => `<li><a class="${navItem}" href="/#owner/${id}"${id === page ? ' aria-current="page"' : ''}>${label}</a></li>`);

    return `<nav aria-label="Owner tools"><ul id="owner-navigation" role="list" class="${menuStrip}">${menu.join('')}</ul></nav>
        <header>${heading(title)}</header>${ownerContent({ page, overview, data, primaryOwner, selected, controls })}`;
};
