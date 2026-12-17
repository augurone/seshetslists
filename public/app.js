import { maxMessageHtmlBytes, maxMessageImages, messageLink, recipientOverageMessage } from '/message-limits.js';
import { imageAlignments, imageContentClasses, imageDisplayWidth, imageSettings, imageSizeLimit } from '/image-defaults.js';
import { clearDraftEdit, clearDraftEdits, clearStoredDrafts, deleteStoredDraft,
  readDraftEdit, readStoredDraft, writeDraftEdit, writeStoredDraft } from '/draft-storage.js';

const body = document.body;
const skipLink = document.getElementById('skip-link');
const dialog = document.querySelector('#dialog');
const toast = document.querySelector('#toast');
const query = new URLSearchParams(location.search);
const publicRoutes = { '/subscribe': 'subscribe', '/privacy': 'unsubscribe', '/unsubscribe': 'unsubscribe' };
const confirmationPath = /^\/confirm\/([^/]+)\/?$/.exec(location.pathname);
const publicAction = confirmationPath ? 'confirm' : publicRoutes[location.pathname] ?? query.get('action');
const token = confirmationPath?.[1] ?? query.get('token');
const signupListId = query.get('list');
const sessionKey = 'seshets-lists-admin';
let adminToken = ['subscribe', 'unsubscribe', 'confirm', 'admin-account', 'reset-admin-password'].includes(publicAction) ? null : sessionStorage.getItem(sessionKey);
const state = { overview: { lists: [], senders: [], forwarders: [] }, user: null, list: null, mailing: null,
  section: 'list', view: 'recipients', ownerPage: 'lists', ownerData: {}, busy: false };
const recipientSelection = new Set();
const ownerSelection = new Set();
const ownerPages = { lists: 'Lists', recipients: 'Recipients', admins: 'Administrators', backup: 'Backup' };
const drafts = new Map();
let pendingDraftSave;
let toastTimer;
let qrImageUrl;
let dialogOpener;
let editorModule;
let messageEditor;
const reportImageUrls = new Set();

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = value => String(value ?? '').replace(/[&<>"']/g, character => entities[character]);
const brand = `<p class="flex items-center gap-3.5">
  <img class="size-11 shrink-0 object-contain sm:size-12" src="/favicon.ico" alt="" width="48" height="48">
  <span class="font-display text-[1.375rem] leading-none tracking-tight text-ink sm:text-2xl">Seshet's Lists</span>
</p>`;
const plus = '<span class="text-lg leading-none" aria-hidden="true">+</span>';
const mailIcon = `<svg class="size-5 shrink-0" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round">
  <rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>
</svg>`;
const approveIcon = `<svg class="size-5 shrink-0" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <circle cx="12" cy="12" r="9"/><path d="m8 12 2.5 2.5L16 9"/>
</svg>`;
const trashIcon = `<svg class="size-5 shrink-0" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <path d="M4 6h16M9 6V4h6v2M6 6v13a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V6M10 10v6m4-6v6"/>
</svg>`;
const controlBase = 'inline-flex min-h-11 items-center justify-center rounded-md py-2 text-center text-sm leading-snug font-semibold transition-colors motion-reduce:transition-none disabled:cursor-not-allowed disabled:border-mist disabled:bg-mist disabled:text-slate aria-disabled:cursor-wait aria-disabled:opacity-75';
const control = `${controlBase} gap-2 px-3.5`;
const rowControl = `${controlBase} min-w-11 gap-1 px-2 whitespace-nowrap`;
const primary = `${control} border border-transparent bg-ruby text-white hover:bg-oxblood`;
const secondary = `${control} border border-control bg-paper text-ink hover:border-ink hover:bg-parchment`;
const quietTone = 'text-slate hover:bg-parchment hover:text-ink';
const dangerTone = 'text-oxblood hover:bg-blush';
const quiet = `${control} ${quietTone}`;
const danger = `${control} ${dangerTone}`;
const inviteAction = `${rowControl} ${quietTone}`;
const approveAction = `${rowControl} text-leaf hover:bg-dew`;
const removeAction = `${rowControl} ${dangerTone}`;
const navItem = 'flex min-h-11 items-center gap-2 rounded-md px-3 py-2 text-sm font-semibold text-slate hover:bg-parchment hover:text-ink aria-[current=page]:bg-parchment aria-[current=page]:text-oxblood';
const titleStyle = 'font-display text-4xl leading-[1.08] tracking-[-0.045em] text-pretty wrap-break-word sm:text-5xl lg:text-6xl';
const sectionTitle = 'font-display text-2xl leading-tight tracking-tight sm:text-[1.75rem]';
const subtitle = 'mt-3 max-w-prose wrap-break-word leading-relaxed text-slate';
const field = 'grid min-w-0 gap-1.5 text-sm font-semibold';
const input = 'min-h-11 w-full min-w-0 rounded-md border border-control bg-paper px-3 py-2 text-base font-normal text-ink';
const formStack = 'grid gap-4';
const actions = 'flex flex-wrap items-center justify-end gap-2';
const help = 'text-sm leading-relaxed text-slate';
const textLink = 'font-medium text-oxblood underline decoration-1 underline-offset-4 hover:text-ruby';
const notice = 'mt-6 rounded-lg border border-goldenrod bg-parchment px-4 py-3 text-sm leading-relaxed text-bronze';
const panel = 'overflow-hidden rounded-xl border border-line bg-paper shadow-sheet';
const panelHeader = 'flex flex-wrap items-start justify-between gap-4 px-5 py-5 sm:px-6';
const emptyText = 'border-t border-line px-5 py-7 text-slate sm:px-6';
const tableRegion = 'overflow-x-auto border-t border-line focus-visible:outline-offset-[-3px]';
const tableHead = 'bg-canvas text-left text-xs font-semibold text-slate [&_th]:px-4 [&_th]:py-3 [&_tr>th:first-child]:pl-5 sm:[&_tr>th:first-child]:pl-6';
const tableBody = 'divide-y divide-line text-left text-sm [&_td]:px-4 [&_td]:py-3 [&_td]:align-middle [&_th]:px-4 [&_th]:py-3 [&_th]:align-middle [&_tr>:first-child]:pl-5 sm:[&_tr>:first-child]:pl-6';
const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const timeFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const date = value => dateFormatter.format(new Date(value * 1000));
const dateTime = value => value ? `<time datetime="${new Date(value * 1000).toISOString()}">${timeFormatter.format(new Date(value * 1000))}</time>` : '—';
const deliveryProvider = () => state.overview.preview_mail ? 'the mail preview' : 'the SMTP server';
const richText = 'wrap-anywhere leading-relaxed [&_a]:text-oxblood [&_a]:underline [&_blockquote]:my-3 [&_blockquote]:border-s-2 [&_blockquote]:border-goldenrod [&_blockquote]:ps-3 [&_h2]:my-3 [&_h2]:font-display [&_h2]:text-2xl [&_h3]:my-2 [&_h3]:font-display [&_h3]:text-xl [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:ps-6 [&_p+p]:mt-2 [&_ul]:my-2 [&_ul]:list-disc [&_ul]:ps-6';
const formatButton = `${quiet} aria-pressed:bg-parchment aria-pressed:text-oxblood`;
const activityRoute = (listId, id) => `#${listId}/activity${id ? `/${id}` : ''}`;
const listRoute = (id, view) => `#${id}${view === 'activity' || view === 'compose' ? `/${view}` : ''}`;
const dashboardLayout = 'grid content-start items-start gap-y-6 pb-14 sm:gap-y-9 lg:grid-cols-[minmax(2rem,1fr)_13rem_2.5rem_minmax(0,60.5rem)_minmax(2rem,1fr)] lg:gap-y-12'.split(' ');
const menuStrip = 'flex h-16 min-w-0 items-start gap-2 overflow-x-auto overflow-y-hidden px-1 pt-1 whitespace-nowrap [scrollbar-width:thin] [&>li]:shrink-0';

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function api(action, { data, params, file = false } = {}) {
  const subscriptionRoute = action === 'subscribe' || action === 'unsubscribe';
  const url = new URL(subscriptionRoute ? `/api/${action}` : '/api/mail', location.origin);
  url.search = new URLSearchParams(subscriptionRoute ? params : { action, ...params });
  const headers = new Headers();
  if (adminToken) headers.set('Authorization', `Bearer ${adminToken}`);
  const multipart = data instanceof FormData;
  if (data !== undefined && !multipart) headers.set('Content-Type', 'application/json');
  const response = await fetch(url, {
    method: data === undefined ? 'GET' : 'POST', headers, body: multipart ? data : JSON.stringify(data)
  });
  if (file && response.ok) {
    const blob = await response.blob();
    if (action !== 'prepare-image') return blob;
    const name = decodeURIComponent(response.headers.get('X-Image-Name') ?? '');
    const proof = response.headers.get('X-Image-Proof');
    if (!name || !proof) throw new Error('The image could not be prepared. Try saving it again.');
    return { file: new File([blob], name, { type: blob.type }), proof };
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(result.error || "Seshet's Lists could not complete the request.", response.status);
  return result;
}

function say(message, persistent = false) {
  clearTimeout(toastTimer);
  toast.replaceChildren();
  if (!message) return;
  const item = document.createElement('p');
  item.className = 'max-w-md rounded-lg border border-slate bg-ink px-4 py-3 text-sm leading-relaxed text-white shadow-lg';
  item.textContent = message;
  toast.append(item);
  if (!persistent) toastTimer = setTimeout(() => toast.replaceChildren(), 6000);
}

skipLink.addEventListener('click', event => {
  event.preventDefault();
  document.querySelector('#main-content').focus();
});

function renderPage(markup, showDashboard = false) {
  const scrollPositions = ['list-navigation', 'list-actions', 'owner-navigation'].map(id => [id, document.getElementById(id)?.scrollLeft ?? 0]);
  const page = document.createRange();
  page.setStartAfter(skipLink);
  page.setEndBefore(dialog);
  page.deleteContents();
  skipLink.insertAdjacentHTML('afterend', markup);
  if (showDashboard) body.classList.add(...dashboardLayout);
  else body.classList.remove(...dashboardLayout);
  for (const [id, offset] of scrollPositions) {
    const menu = document.getElementById(id);
    if (menu && offset) menu.scrollLeft = offset;
  }
}

function focusHeading() {
  body.querySelector('main h1')?.focus({ preventScroll: true });
}

function pageTitle(title) {
  document.title = `${title} | Seshet's Lists`;
}

function heading(title) {
  return `<h1 tabindex="-1" class="${titleStyle} focus-visible:outline-none">${escape(title)}</h1>`;
}

function publicCard(title, content, moveFocus = false) {
  clearMessagePreviews();
  pageTitle(title);
  renderPage(`<header class="mx-auto flex max-w-6xl items-center px-5 py-6 sm:px-8 sm:py-8">${brand}</header>
    <main id="main-content" tabindex="-1" class="mx-auto mt-6 mb-14 grid w-[calc(100%-2rem)] max-w-[38rem] gap-4 rounded-2xl border border-line bg-linear-to-br from-paper to-parchment/50 px-5 py-8 leading-relaxed shadow-sheet sm:mt-12 sm:px-10 sm:py-11">
      ${heading(title)}
      ${content}
    </main>`);
  if (moveFocus) focusHeading();
}

function showLogin(message = '', moveFocus = false, email = '') {
  adminToken = null;
  sessionStorage.removeItem(sessionKey);
  state.list = null;
  state.mailing = null;
  state.user = null;
  state.overview = { lists: [], senders: [], forwarders: [] };
  drafts.clear();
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
}

function showAdminAccount(account) {
  publicCard(account.reset ? 'Reset your password' : 'Set your administrator password', `
    <p class="wrap-anywhere">${escape(account.name)}</p>
    <form class="${formStack}" id="form-admin-account">
      <label class="${field}">Email address<input class="${input}" type="email" readonly autocomplete="username" value="${escape(account.email)}"></label>
      <label class="${field}">New password<input class="${input}" type="password" name="password" autocomplete="new-password" maxlength="1024" required></label>
      ${alertLine}<button class="${primary} justify-self-start" type="submit">Save password</button>
    </form>`);
}

function ownerPasswordHelp() {
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  return `<p class="${help}">The app owner changes their password by updating <code>ADMIN_PASSWORD</code> ${local
    ? 'in <code>.env.local</code> and restarting the dev server.'
    : 'in the deployment configuration.'}</p>`;
}

function showPasswordReset() {
  publicCard('Reset password', `<form class="${formStack}" id="form-reset-admin-password">
    <label class="${field}">Administrator email<input class="${input}" type="email" name="email" autocomplete="email" aria-describedby="reset-admin-help" required></label>
    <p id="reset-admin-help" class="${help}">Use the email of an invited admin who has already set a password.</p>
    ${alertLine}<footer class="flex flex-wrap items-center gap-4"><button class="${primary}" type="submit">Send reset link</button><a class="${textLink}" href="/">Back to sign in</a></footer>
  </form>
  ${ownerPasswordHelp()}`);
}

function dashboard() {
  clearMessagePreviews();
  const { list, user } = state;
  const showingAddresses = state.section === 'addresses';
  const showingOwner = state.section === 'owner';
  pageTitle(showingOwner ? ownerPages[state.ownerPage] : showingAddresses ? 'System Settings' : (state.mailing?.subject ?? list?.name ?? 'Mailing lists'));
  renderPage(`<header class="col-span-full flex flex-wrap items-center justify-between gap-x-5 gap-y-2 border-b border-line bg-header px-4 py-3 sm:px-[max(2rem,calc((100%_-_76rem)/2))] sm:py-5">
      ${brand}
      <nav class="min-w-0 max-w-full" aria-label="Administration">
        <ul class="flex flex-wrap items-center gap-1 sm:gap-3">
          ${user?.role === 'owner' ? `<li><a class="${navItem}" href="/#owner/lists"${showingOwner ? ' aria-current="page"' : ''}>Owner</a></li>` : ''}
          ${user?.role === 'owner' ? `<li><a class="${navItem}" href="/#addresses"${showingAddresses ? ' aria-current="page"' : ''}>System Settings</a></li>` : ''}
          <li class="flex min-w-0 max-w-full items-center gap-1 sm:gap-3">
            <button class="${quiet} shrink-0 whitespace-nowrap" type="button" id="command-logout">Sign out</button>
          </li>
        </ul>
      </nav>
    </header>
    <nav aria-labelledby="list-navigation-title" class="mx-4 min-w-0 border-b border-line pb-4 sm:mx-8 lg:col-start-2 lg:row-start-2 lg:mx-0 lg:border-r lg:border-b-0 lg:pr-5">
      <header class="flex items-center justify-between gap-3 lg:grid lg:justify-stretch">
        <p id="list-navigation-title" class="px-2 text-sm font-semibold text-ink">Mailing lists</p>
        <button class="${primary} ms-1" type="button" id="command-new-list">${plus} New list</button>
      </header>
      <ul id="list-navigation" role="list" class="${menuStrip} mt-2 lg:grid lg:h-auto lg:gap-1 lg:overflow-visible lg:whitespace-normal lg:[&>li]:min-w-0">${state.overview.lists.map(item => `<li class="max-w-full">
          <a class="${navItem} justify-between" href="/#${escape(item.id)}"${state.section === 'list' && list?.id === item.id ? ' aria-current="page"' : ''}>
            <span class="min-w-0 truncate lg:overflow-visible lg:whitespace-normal lg:wrap-break-word">${escape(item.name)}</span>
            <span class="shrink-0 text-xs tabular-nums" aria-hidden="true">${activeCountLabel(item.active_confirmed, state.overview.active_recipient_limit)}</span>
          </a></li>`).join('')}</ul>
      ${user ? `<span class="font-semibold text-xs leading-snug wrap-anywhere text-ink px-2">Signed in as ${escape(user.name || user.email)}</span>` : ''}
      ${state.overview.preview_mail ? '<p class="px-2 text-xs font-medium text-slate lg:mt-3">Mail preview is on</p>' : ''}
    </nav>
    <main id="main-content" tabindex="-1" class="mx-4 min-w-0 sm:mx-8 lg:col-start-4 lg:row-start-2 lg:mx-0${showingAddresses || (!showingOwner && !list) ? ' pt-16' : ''}">
      ${showingOwner ? ownerView() : showingAddresses ? addressesView() : state.mailing ? mailingDetailView(state.mailing) : list ? listView(list) : emptyView()}
    </main>`, true);
  if (state.section === 'list' && list?.can_manage && state.view === 'compose' && !state.mailing) {
    const draft = draftFor(list.id);
    const form = body.querySelector('#form-compose');
    messageEditor = editorModule.mountMessageEditor(form, {
      content: draft.html ?? '<p></p>',
      findImage: key => draft.attachments.find(file => imageKey(file) === key),
      loadImage: file => reviewedUpload(file)?.file ?? loadImage(file),
      openSettings: (key, anchor, y, focus) => {
        if (!state.busy) showImageMenu(form, draft, anchor, key, y, focus);
      },
      onFiles: (files, position) => insertDraftImages(form, draft, files, position),
      onSelectImage: key => selectImage(form, draft, key),
      onUpdate: (html, images) => updateDraftContent(form, draft, html, images)
    });
    form.querySelector('#message-image-menu').addEventListener('keydown', event => {
      if (event.key === 'Enter' && ['imageAlt', 'imageHref', 'imageSize'].includes(event.target.name)) {
        event.preventDefault();
        form.querySelector('#command-save-image').click();
      }
    });
  }
  if (state.section === 'list' && state.mailing) loadReportImages(state.mailing.attachments);
}

function clearMessagePreviews() {
  flushDraftSave();
  messageEditor?.destroy();
  messageEditor = null;
  for (const url of reportImageUrls) URL.revokeObjectURL(url);
  reportImageUrls.clear();
}

function draftFor(listId) {
  if (!drafts.has(listId)) drafts.set(listId, { subject: '', attachments: [], inlineImages: new Map() });
  return drafts.get(listId);
}

const imageKey = file => file.key ?? file.id;
const activeImages = draft => draft.attachments.filter(file => draft.inlineImages.has(imageKey(file)));
const preferredFormat = (type, name) => type === 'image/jpeg' || /\.jpe?g$/i.test(name) ? 'jpg' : 'png';
const reviewedUpload = file => file.prepared?.format === file.format ? file.prepared : null;
const reuseSavedImage = file => file.id && file.format === preferredFormat(file.type, file.name);

function draftKey(listId) {
  return [state.user.id ?? 'owner', listId];
}

function draftTemplate(html, images) {
  const template = messageTemplate(html ?? '<p></p>');
  for (const image of template.content.querySelectorAll('img[data-image]')) {
    if (!images.has(image.dataset.image)) image.remove();
  }
  return template;
}

async function recoverDraft(key) {
  const saved = await readStoredDraft(key).catch(() => null);
  const edit = readDraftEdit(key);
  if (!edit) return saved;
  const images = new Map(edit.images);
  const attachments = saved?.id === edit.id ? (saved?.attachments ?? []).filter(image => images.has(imageKey(image))) : [];
  const inlineImages = new Map(attachments.map(image => [imageKey(image), images.get(imageKey(image))]));
  return { id: edit.id, subject: edit.subject, html: draftTemplate(edit.html, inlineImages).innerHTML, attachments, inlineImages,
    excludedRecipientIds: edit.excludedRecipientIds };
}

function draftSnapshot(draft) {
  const attachments = [];
  for (const image of activeImages(draft)) {
    const prepared = reviewedUpload(image);
    if (!prepared && !reuseSavedImage(image)) continue;
    // Only keep the optimized file or a reference to an image from a sent message.
    attachments.push({ id: image.id, key: image.key, name: image.name, type: image.type,
      size: prepared?.file.size ?? image.size, format: image.format, file: prepared?.file, prepared });
  }
  const inlineImages = new Map(attachments.map(image => [imageKey(image), draft.inlineImages.get(imageKey(image))]));
  const template = draftTemplate(draft.html, inlineImages);
  if (!draft.subject.trim() && !template.content.textContent.trim() && !attachments.length) return null;
  return { id: draft.id, subject: draft.subject, html: template.innerHTML, attachments, inlineImages,
    excludedRecipientIds: draft.excludedRecipientIds };
}

function cancelDraftSave() {
  clearTimeout(pendingDraftSave?.timer);
  pendingDraftSave = undefined;
}

function flushDraftSave() {
  if (!pendingDraftSave) return;
  const { draft, key, status, revision } = pendingDraftSave;
  cancelDraftSave();
  const snapshot = draftSnapshot(draft);
  const unsavedImages = (snapshot?.attachments.length ?? 0) < draft.inlineImages.size;
  const operation = snapshot ? writeStoredDraft(key, snapshot) : deleteStoredDraft(key);
  return operation.then(() => {
    clearDraftEdit(key, revision);
    if (status?.isConnected) status.textContent = unsavedImages ? 'Save each image to keep it after reloading.' : 'Draft saved in this browser.';
  }).catch(() => {
    if (status?.isConnected) status.textContent = 'This browser could not save your draft.';
  });
}

function queueDraftSave(listId, draft) {
  if (pendingDraftSave && pendingDraftSave.draft !== draft) flushDraftSave();
  cancelDraftSave();
  const key = draftKey(listId);
  draft.id ??= crypto.randomUUID();
  const revision = writeDraftEdit(key, { id: draft.id, subject: draft.subject, html: draft.html, images: [...draft.inlineImages],
    excludedRecipientIds: draft.excludedRecipientIds });
  pendingDraftSave = { draft, key, revision, status: document.getElementById('draft-save-status'),
    timer: setTimeout(flushDraftSave, 300) };
}

async function discardDraft(listId) {
  if (pendingDraftSave?.key[1] === listId) cancelDraftSave();
  drafts.delete(listId);
  const key = draftKey(listId);
  clearDraftEdit(key);
  await deleteStoredDraft(key).catch(() => {});
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushDraftSave();
});
window.addEventListener('pagehide', flushDraftSave);

function updateDraftContent(form, draft, html, images) {
  const previous = draft.inlineImages;
  draft.html = html;
  draft.inlineImages = images;
  queueDraftSave(state.list.id, draft);
  if (images.size !== previous.size || [...images.keys()].some(key => !previous.has(key))) {
    if (!images.has(draft.selectedImage)) {
      draft.selectedImage = undefined;
      form.querySelector('#message-image-menu').hidePopover();
    }
    renderImageControls(form, draft);
  }
}

function emptyView() {
  const configured = state.overview.senders.length > 0 && state.overview.forwarders.length > 0;
  return `${heading('Mailing lists')}
    <section aria-labelledby="empty-title" class="mt-7 rounded-xl border border-line border-l-goldenrod bg-paper px-5 py-7 shadow-sheet sm:px-8 sm:py-9">
      <h2 id="empty-title" class="${sectionTitle}">${configured ? 'Create your first list' : 'Set up your email addresses'}</h2>
      <p class="${subtitle}">${configured ? 'Choose a no-reply From mailbox and a Reply-to forwarder for the list.'
        : 'An app owner needs to configure a no-reply mailbox and a reply forwarder.'}</p>
      ${configured || state.user?.role === 'owner' ? `<button class="${configured ? primary : secondary} mt-5" type="button" id="command-${configured ? 'new-list' : 'addresses'}--empty">${configured ? 'Create list' : 'View email addresses'}</button>` : ''}
    </section>`;
}

function addressPanel(id, title, addresses, variable) {
  return `<section class="${panel}" aria-labelledby="${id}">
    <header class="border-b border-line bg-linear-to-br from-paper to-parchment/60 px-5 py-5">
      <h2 id="${id}" class="${sectionTitle}">${title}</h2>
      <p class="mt-2 text-xs wrap-anywhere text-slate"><code>${variable}</code></p>
    </header>
    ${addresses.length ? `<ul role="list" class="divide-y divide-line px-5">${addresses.map(email => `<li class="py-4 wrap-anywhere">${escape(email)}</li>`).join('')}</ul>`
      : '<p class="px-5 py-5 text-sm text-slate">No addresses configured.</p>'}
  </section>`;
}

function addressesView() {
  const { smtp, preview_mail: previewMail, address_config_error: addressError, senders, forwarders } = state.overview;
  const transport = [
    ['Delivery mode', previewMail ? 'Mail preview' : 'SMTP'], ['SMTP host', smtp.host],
    ['Port', smtp.port], ['Encryption', smtp.security === 'tls' ? 'Implicit TLS' : 'STARTTLS (required)']
  ];
  return `<header>
    ${heading('System Settings')}
    <p class="${subtitle}">Mail settings come from the server environment.</p>
  </header>
  ${addressError ? `<p class="${notice}">${escape(addressError)}</p>` : ''}
  <section class="${panel} mt-7" aria-labelledby="mail-transport-title">
    <h2 id="mail-transport-title" class="${sectionTitle} border-b border-line bg-linear-to-br from-paper to-parchment/60 px-5 py-5">Mail transport</h2>
    <dl class="grid gap-x-6 gap-y-4 px-5 py-5 text-sm sm:grid-cols-2">
      ${transport.map(([label, value]) => `<div><dt class="font-semibold text-slate">${label}</dt><dd class="mt-1 wrap-anywhere">${escape(value)}</dd></div>`).join('')}
    </dl>
  </section>
  <div class="mt-4 grid gap-4 sm:mt-5 sm:grid-cols-2 sm:gap-5">
    ${addressPanel('from-addresses', 'From mailboxes', senders, 'MAIL_SENDERS')}
    ${addressPanel('reply-addresses', 'Reply-to forwarders', forwarders, 'MAIL_REPLY_FORWARDERS')}
  </div>`;
}

function scrollTable(title, headers, rows, width = 'min-w-[25rem]') {
  return `<div class="${tableRegion}" role="region" aria-label="${title} table" tabindex="0">
    <table class="w-full ${width}">
      <caption class="sr-only">${title}</caption>
      <thead class="${tableHead}"><tr>${headers.map(label => `<th scope="col">${label}</th>`).join('')}</tr></thead>
      <tbody class="${tableBody}">${rows}</tbody>
    </table>
  </div>`;
}

function ownerView() {
  const page = state.ownerPage;
  const title = ownerPages[page];
  return `<nav aria-label="Owner tools"><ul id="owner-navigation" role="list" class="${menuStrip}">
      ${Object.entries(ownerPages).map(([id, label]) => `<li><a class="${navItem}" href="/#owner/${id}"${id === page ? ' aria-current="page"' : ''}>${label}</a></li>`).join('')}
    </ul></nav>
    <header>${heading(title)}</header>
    ${page === 'lists' ? ownerLists() : page === 'recipients' ? ownerRecipients() : page === 'admins' ? ownerAdmins() : ownerBackup()}`;
}

function ownerLists() {
  const lists = state.overview.lists;
  return `<section class="${panel} mt-5" aria-labelledby="owner-lists-title">
    <header class="${panelHeader}"><h2 id="owner-lists-title" class="${sectionTitle}">All lists</h2>
      <button class="${primary}" type="button" id="command-new-list--owner">${plus} New list</button></header>
    ${lists.length ? selectionControls('owner', [['owner-edit-lists', 'Edit selected'], ['owner-delete-lists', 'Delete selected', danger]]) +
      scrollTable('All mailing lists', ['<span class="sr-only">Select</span>', 'List', 'Primary admin', 'Public signups', 'Active confirmed'], lists.map(list => `<tr>
        <td>${rowPicker('owner', list.id, list.name)}</td><th scope="row" class="wrap-anywhere"><a class="${textLink} inline-flex min-h-6 items-center" href="/#${escape(list.id)}">${escape(list.name)}</a></th>
        <td class="wrap-anywhere">${escape(list.admin_name)}</td><td>${list.public_signup ? 'Open' : 'Closed'}</td><td>${activeCountLabel(list.active_confirmed, state.overview.active_recipient_limit)}</td></tr>`).join(''))
      : `<p class="${emptyText}">Create a list to get started.</p>`}
  </section>`;
}

function ownerRecipients() {
  const { recipients = [], offset = 0, more = false } = state.ownerData;
  return `<section class="${panel} mt-5" aria-labelledby="owner-recipients-title">
    <header class="${panelHeader}"><h2 id="owner-recipients-title" class="${sectionTitle}">All recipients</h2></header>
    ${recipients.length ? selectionControls('owner', [
      ['owner-add-to-list', 'Add to a list'], ['promote-member', 'Promote to admin'], ['owner-purge-recipients', 'Remove selected', danger]
    ]) +
      scrollTable('All recipients', ['<span class="sr-only">Select</span>', 'Email address', 'Lists', 'Confirmed memberships'], recipients.map(person => {
        const links = person.confirmed_lists.map(list => `<a class="${textLink}" href="/${escape(listRoute(list.id))}">${escape(list.name)}</a>`).join(', ');
        return `<tr><td>${rowPicker('owner', person.id, person.email)}</td><th scope="row" class="wrap-anywhere">${escape(person.email)}</th>
          <td>${person.lists}</td><td class="wrap-anywhere">${links || '—'}</td></tr>`;
      }).join(''))
      : `<p class="${emptyText}">No recipients to show.</p>`}
    ${offset || more ? `<nav class="flex flex-wrap items-center gap-3 border-t border-line px-5 py-3" aria-label="Recipient pages">
      ${offset ? `<a class="${quiet}" href="/#owner/recipients/${offset - 100}">Previous page</a>` : ''}
      <p class="${help}">Page ${1 + offset / 100}</p>
      ${more ? `<a class="${quiet}" href="/#owner/recipients/${offset + 100}">Next page</a>` : ''}</nav>` : ''}
  </section>`;
}

function adminOptions(admins, selected, placeholder = 'App owner') {
  return `<option value="owner"${!selected ? ' selected' : ''}>${placeholder}</option>` + admins.map(admin =>
    `<option value="${escape(admin.id)}"${admin.id === selected ? ' selected' : ''}>${escape(admin.name)} (${escape(admin.email)})</option>`).join('');
}

function ownerAdmins() {
  const admins = state.ownerData.admins ?? [];
  const coowner = admins.find(account => account.coowner);
  return `<section class="${panel} mt-5" aria-labelledby="administrators-title">
    <header class="${panelHeader}"><h2 id="administrators-title" class="${sectionTitle}">Administrator accounts</h2>
      <menu role="list" aria-label="Administrator actions" class="flex flex-wrap gap-2">
        <li><button class="${secondary}" type="button" id="command-export-recovery-log">Download recovery log</button></li>
        <li><button class="${primary}" type="button" id="command-invite-admin">${plus} Invite admin</button></li>
      </menu></header>
    ${ownerAdminTable(admins)}
  </section>
  ${state.user.primary ? `<section class="${panel} mt-5 p-5 sm:p-6" aria-labelledby="coowner-title">
    <h2 id="coowner-title" class="${sectionTitle}">Co-owner</h2>
    <p class="${help} mt-2">One administrator can share app ownership. The app owner controls this slot.</p>
    <form id="form-coowner" class="mt-4 grid max-w-lg gap-3">
      <label class="${field}">Co-owner<select name="admin_id" class="${input}">${adminOptions(admins, coowner?.id, 'No co-owner')}</select></label>
      ${alertLine}<button class="${secondary} justify-self-start" type="submit">Save co-owner</button>
    </form></section>` : ''}`;
}

function ownerAdminTable(admins) {
  if (!admins.length) return `<p class="${emptyText}">Invited administrators will appear here.</p>`;
  return scrollTable('Administrator accounts', ['Name', 'Email address', 'Status', 'Actions'], admins.map(account => `<tr>
    <th scope="row" class="wrap-anywhere">${escape(account.name)}</th><td class="wrap-anywhere">${escape(account.email)}</td>
    <td>${account.coowner ? 'Co-owner · ' : ''}${account.status === 'active' ? 'Active' : 'Invited'}</td>
    <td><div class="flex items-center gap-1">
      ${account.status === 'invited' ? `<button class="${inviteAction}" id="command-resend-admin--${escape(account.id)}" type="button" title="Resend admin invitation" aria-label="Resend admin invitation to ${escape(account.name)}">${mailIcon} Admin</button>` : ''}
      ${!account.coowner || state.user.primary ? `<button class="${removeAction}" id="command-remove-admin--${escape(account.id)}" type="button" title="Remove administrator" aria-label="Remove administrator ${escape(account.name)}">${trashIcon}</button>` : ''}
    </div></td></tr>`).join(''));
}

function ownerBackup() {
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
  ${state.user.primary ? `<section class="${panel} mt-5 p-5 sm:p-6" aria-labelledby="owner-purge-title">
    <h2 id="owner-purge-title" class="${sectionTitle}">Purge database</h2>
    <p class="${help} mt-2">Delete all app data from the database connected to this deployment. Download a backup first if you may need to restore your data.</p>
    <button class="${danger} mt-4" type="button" id="command-purge-database" aria-haspopup="dialog">Purge database</button>
  </section>` : ''}`;
}

async function restoreRequest(action, data) {
  try {
    return await api(action, { data });
  } catch (error) {
    if (!(error instanceof TypeError) && !(error.status >= 500)) throw error;
    await new Promise(resolve => setTimeout(resolve, 500));
    return api(action, { data });
  }
}

async function restoreBackupFile(file, progress) {
  if (!file?.size) throw new Error('Choose a JSON backup.');
  if (file.size > 64 * 1024 * 1024) throw new Error('Use npm run db:restore for backups larger than 64 MiB.');
  progress.value = 'Reading backup…';
  let backup;
  try {
    backup = JSON.parse(await file.text());
  } catch {
    throw new Error('Choose a valid JSON backup.');
  }
  if (!backup?.tables || typeof backup.tables !== 'object' || !Object.values(backup.tables).every(Array.isArray)) {
    throw new Error('Choose a supported Seshet’s Lists JSON backup.');
  }
  const id = crypto.randomUUID();
  const { mailing_html: messageHtml, ...otherTables } = backup.tables;
  const tables = { ...otherTables, mailing_html: messageHtml ?? [] };
  const manifest = Object.fromEntries(Object.entries(backup.tables).map(([table, rows]) => [table, rows.length]));
  const count = Object.values(manifest).reduce((total, rows) => total + rows, 0);
  const encoder = new TextEncoder();
  let uploaded = 0;
  try {
    await restoreRequest('start-backup-restore', { id, format: backup.format, version: backup.version, tables: manifest });
    for (const [table, rows] of Object.entries(tables)) {
      let start = 0;
      while (start < rows.length) {
        const records = [];
        let bytes = 0;
        for (let index = start; index < rows.length && records.length < 200; index++) {
          const size = encoder.encode(JSON.stringify(rows[index])).byteLength + 1;
          if (size > 900_000) throw new Error('A record is too large for web restore. Use npm run db:restore for this backup.');
          if (bytes + size > 900_000) break;
          bytes += size;
          records.push(rows[index]);
        }
        await restoreRequest('stage-backup-rows', { id, table, start, records });
        start += records.length;
        uploaded += records.length;
        progress.value = `Uploaded ${uploaded} of ${count} records.`;
      }
    }
    progress.value = 'Applying the backup…';
    return await restoreRequest('finish-backup-restore', { id });
  } catch (error) {
    await api('cancel-backup-restore', { data: { id } }).catch(() => {});
    throw error;
  }
}

function listAddressesConfigured(list) {
  return state.overview.senders.includes(list.sender_email) && state.overview.forwarders.includes(list.reply_to);
}

const views = [['recipients', 'Recipients'], ['compose', 'Compose'], ['activity', 'Activity']];
const tabPanel = view => `id="list-panel" role="tabpanel" aria-labelledby="tab-${view}" tabindex="0"`;

function listActions(list) {
  return `<menu id="list-actions" role="list" aria-label="List actions" class="${menuStrip}">
    ${list.can_manage ? `<li><button class="${secondary}" type="button" id="command-edit-list" aria-haspopup="dialog" aria-controls="dialog">List settings</button></li>
      <li><button class="${secondary}" type="button" id="command-list-team" aria-haspopup="dialog" aria-controls="dialog">List admins</button></li>` : ''}
    ${list.can_manage && list.signup_url ? `<li><button class="${secondary}" type="button" id="command-share-signup" aria-haspopup="dialog" aria-controls="dialog">Signup link &amp; QR</button></li>` : ''}
    <li><button class="${secondary}" type="button" id="command-duplicate-list">Duplicate list</button></li>
  </menu>`;
}

const eligibleRecipients = list => list.recipients.filter(recipient => recipient.active && recipient.status === 'confirmed');
const activeRecipientCount = list => list.recipients.filter(recipient => recipient.active).length;
const activeCountLabel = (count, limit) => count > limit ? `${limit}+` : count;

function listView(list) {
  const limit = list.active_recipient_limit;
  const active = activeRecipientCount(list);
  const confirmed = eligibleRecipients(list).length;
  const available = Math.max(0, limit - active);
  const configured = listAddressesConfigured(list);
  return `${listActions(list)}<header>
    <hgroup class="min-w-0 max-w-full">
      ${heading(list.name)}
      ${list.description ? `<p class="${subtitle}">${escape(list.description)}</p>` : ''}
    </hgroup>
  </header>
  <section aria-label="List overview" class="mt-6 grid gap-4 rounded-xl border border-line bg-linear-to-br from-paper to-parchment/70 px-5 py-4 sm:mt-7 sm:gap-6 sm:px-6 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center">
    <dl class="grid min-w-0 gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
      <div><dt class="font-semibold text-slate">From</dt><dd class="mt-0.5 wrap-anywhere">${escape(list.sender_email)}</dd></div>
      <div><dt class="font-semibold text-slate">Reply-to</dt><dd class="mt-0.5 wrap-anywhere">${escape(list.reply_to)}</dd></div>
      <div><dt class="font-semibold text-slate">List admin</dt><dd class="mt-0.5 wrap-anywhere">${escape(list.admin_name)}</dd></div>
      <div><dt class="font-semibold text-slate">Public signups</dt><dd class="mt-0.5">${list.public_signup ? 'Open' : 'Closed'}</dd></div>
    </dl>
    ${list.can_manage ? `<dl class="grid grid-cols-3 gap-3 border-t border-line pt-4 text-sm sm:gap-6 lg:border-t-0 lg:border-l lg:ps-6 lg:pt-0">
      ${[['Active confirmed', confirmed], ['Active pending', active - confirmed], ['Active spots available', available]].map(([label, number]) => `<div>
        <dt class="text-xs font-semibold text-slate">${label}</dt>
        <dd class="mt-1 font-display text-2xl leading-none tabular-nums">${activeCountLabel(number, limit)}</dd>
      </div>`).join('')}
    </dl>` : ''}
  </section>
  ${list.can_manage ? `
  ${configured ? '' : `<p class="${notice}">Sending is paused. Choose a configured From mailbox and Reply-to forwarder in List settings.</p>`}
  <nav class="mt-6 flex flex-wrap gap-x-3 border-b border-line px-1 sm:mt-8 sm:gap-x-6" role="tablist" aria-label="List views">
    ${views.map(([key, label]) => `<button id="tab-${key}" class="min-h-11 border-b-2 border-transparent px-2.5 text-sm font-semibold text-slate hover:text-ink aria-selected:border-ruby aria-selected:text-oxblood" type="button" role="tab" aria-selected="${key === state.view}" aria-controls="list-panel"${key === state.view ? '' : ' tabindex="-1"'}>${label}</button>`).join('')}
  </nav>
  ${state.view === 'compose' ? composeView(list, confirmed, configured) : state.view === 'activity' ? activityView(list) : recipientsView(list, configured)}` : readOnlyRoster(list)}`;
}

const deliveryStatuses = {
  confirmed: ['Confirmed', 'bg-dew text-leaf'],
  pending: ['Pending', 'bg-parchment text-bronze'],
  sending: ['Sending', 'bg-parchment text-bronze'],
  accepted: ['Accepted by SMTP', 'bg-dew text-leaf'],
  failed: ['Failed', 'bg-blush text-oxblood'],
  unknown: ['Outcome unknown', 'bg-blush text-oxblood'],
  skipped: ['Skipped', 'bg-mist text-slate']
};

function pill(status) {
  const [label, color] = deliveryStatuses[status] ?? [status, 'bg-mist text-slate'];
  return `<span class="inline-block rounded-full px-2.5 py-1 text-xs font-semibold ${color}">${escape(label)}</span>`;
}

function readOnlyRoster(list) {
  const rows = list.recipients.map(recipient => `<tr>
    <th scope="row" class="wrap-anywhere font-semibold">${escape(recipient.email)}</th>
    <td>${pill(recipient.status)}</td>
    <td class="text-slate">${recipient.active ? 'Active' : 'Off'}</td>
    <td class="text-slate">${dateTime(recipient.confirmed_at)}</td></tr>`).join('');
  return `<section class="${panel} mt-5" aria-labelledby="read-only-roster-title">
    <hgroup class="px-5 py-5 sm:px-6"><h2 id="read-only-roster-title" class="${sectionTitle}">Recipients</h2>
      <p class="${help} mt-1">Read only</p></hgroup>
    ${rows ? scrollTable('Recipient roster', ['Email address', 'Status', 'Sending', 'Confirmed on'], rows)
      : `<p class="${emptyText}">This list has no recipients.</p>`}
  </section>`;
}

function rowPicker(scope, id, label) {
  const selection = scope === 'recipients' ? recipientSelection : ownerSelection;
  return `<label class="inline-flex size-8 items-center justify-center"><input class="size-4 accent-ruby" type="checkbox"
    name="${scope}-selection" value="${escape(id)}"${selection.has(id) ? ' checked' : ''}><span class="sr-only">Select ${escape(label)}</span></label>`;
}

function selectedRecipient(scope) {
  const selection = scope === 'owner' ? ownerSelection : recipientSelection;
  if (selection.size !== 1) return null;
  const [id] = selection;
  if (scope === 'owner') return state.ownerData.recipients?.find(recipient => recipient.id === id && recipient.recipient_id);
  return state.list?.can_manage ? state.list.recipients.find(recipient => recipient.id === id) : null;
}

function selectedMember(scope) {
  const member = selectedRecipient(scope);
  if (!member || member.has_admin_account) return null;
  if (scope === 'owner') return { id: member.recipient_id, email: member.email };
  return { id: member.id, email: member.email, listId: state.list.id, listName: state.list.name };
}

function selectedPendingRecipients() {
  return state.list.recipients.filter(recipient => recipientSelection.has(recipient.id) && recipient.status === 'pending');
}

function selectionActionEnabled(action, scope, selection) {
  if (action === 'promote-member') return Boolean(selectedMember(scope));
  if (action === 'bulk-invite') return selectedPendingRecipients().length > 0;
  return selection.size > 0;
}

function promotionMessage(scope) {
  return selectedRecipient(scope)?.has_admin_account ? 'This recipient already has administrator access or an invitation.' : '';
}

function selectionControls(scope, actions) {
  const selection = scope === 'recipients' ? recipientSelection : ownerSelection;
  return `<fieldset id="${scope}-selection" class="flex min-w-0 flex-wrap items-center gap-2 border-t border-line px-5 py-2 sm:px-6">
    <legend class="sr-only">${scope === 'recipients' ? 'Recipient selection' : 'Row selection'}</legend>
    <button class="${quiet}" type="button" id="command-select-all--${scope}">Select all</button>
    <button class="${quiet}" type="button" id="command-clear-selection--${scope}">Clear selection</button>
    <output class="${help}">${selection.size} selected</output>
    ${actions.map(([action, label, classes = secondary]) => `<button class="${classes}" type="button" id="command-${action}" name="selection-action"${selectionActionEnabled(action, scope, selection) ? '' : ' disabled'}>${label}</button>`).join('')}
    ${actions.some(([action]) => action === 'promote-member') ? `<p id="${scope}-promotion-status" class="${help} basis-full empty:sr-only" role="status">${promotionMessage(scope)}</p>` : ''}
  </fieldset>`;
}

const selectionInputs = scope => body.querySelectorAll(`input[type="checkbox"][name="${scope}-selection"]`);

function syncSelection(scope) {
  const selection = scope === 'recipients' ? recipientSelection : ownerSelection;
  for (const checkbox of selectionInputs(scope)) checkbox.checked = selection.has(checkbox.value);
  const controls = document.getElementById(`${scope}-selection`);
  if (!controls) return;
  controls.querySelector('output').value = `${selection.size} selected`;
  for (const button of controls.querySelectorAll('button[name="selection-action"]')) {
    button.disabled = !selectionActionEnabled(button.id.slice('command-'.length), scope, selection);
  }
  const status = document.getElementById(`${scope}-promotion-status`);
  if (status) status.textContent = promotionMessage(scope);
}

function recipientsView(list, configured) {
  const limit = list.active_recipient_limit;
  const active = activeRecipientCount(list);
  const excess = eligibleRecipients(list).length - limit;
  const activeExcess = active - limit;
  const overflowError = excess > 0 ? recipientOverageMessage(excess) : activeExcess > 0
    ? `Turn off ${activeExcess} ${activeExcess === 1 ? 'address' : 'addresses'} to fit the ${limit} active spots.` : '';
  const full = list.roster_full;
  const entries = list.recipients.map(recipient => {
    const email = escape(recipient.email);
    const id = escape(recipient.id);
    const pending = recipient.status === 'pending';
    const inviteLabel = recipient.invite_sent_at ? 'Resend invite' : 'Send invite';
    const invite = pending ? `<small class="mt-1 block text-xs font-normal text-slate">${recipient.invite_sent_at ? `Invited ${date(recipient.invite_sent_at)}` : 'Invitation not sent'}</small>` : '';
    const controls = `<div class="flex items-center gap-1">
      ${pending ? `<button class="${inviteAction}" type="button" id="command-reinvite--${id}" title="${inviteLabel}" aria-label="${inviteLabel} to ${email}"${configured ? '' : ' disabled'}>${mailIcon}</button>` : ''}
      ${pending && state.user.role === 'owner' ? `<button class="${approveAction}" type="button" id="command-approve-membership--${id}" title="Approve membership" aria-label="Approve membership for ${email}">${approveIcon}</button>` : ''}
      ${recipient.can_resend_admin_invite ? `<button class="${inviteAction}" type="button" id="command-resend-promotion--${id}" title="Resend admin invitation" aria-label="Resend admin invitation to ${email}">${mailIcon} Admin</button>` : ''}
      <button class="${removeAction}" type="button" id="command-remove--${id}" title="Remove recipient" aria-label="Remove ${email}">${trashIcon}</button>
    </div>`;
    const activeControl = `<label class="inline-flex min-h-11 cursor-pointer items-center gap-2 whitespace-nowrap">
      <input class="size-4 accent-ruby" type="checkbox" name="recipient-active" value="${id}"${recipient.active ? ' checked' : ''}>
      <span aria-hidden="true">${recipient.active ? 'Active' : 'Off'}</span>
      <span class="sr-only">Active for sends to ${email}</span>
    </label>`;
    return { email, invite, picker: rowPicker('recipients', recipient.id, recipient.email), status: pill(recipient.status),
      confirmation: recipient.status === 'confirmed' ? dateTime(recipient.confirmed_at) : '', controls, activeControl };
  });
  return `<section ${tabPanel('recipients')} class="${panel} mt-5">
    <header class="${panelHeader}">
      <hgroup><h2 class="${sectionTitle}">Recipients</h2><p class="${help} mt-1">${Math.max(0, limit - active)} of ${limit} active spots available</p>
      ${full ? `<p class="${help} mt-1">This list has no room for new addresses.</p>` : ''}</hgroup>
      <menu role="list" class="flex flex-wrap gap-2">
        <li><button class="${secondary}" type="button" id="command-import-recipients"${full ? ' disabled' : ''}>Import emails</button></li>
        <li><button class="${primary}" type="button" id="command-add-recipient"${configured && !full ? '' : ' disabled'}>${plus} Add recipient</button></li>
      </menu>
    </header>
    ${overflowError ? `<p class="${alertText} px-5 pb-3 sm:px-6" role="alert">${overflowError}</p>` : ''}
    ${entries.length ? selectionControls('recipients', [
      ...(configured ? [['bulk-invite', 'Send invitations']] : []), ['promote-member', 'Promote to admin'],
      ['bulk-remove', 'Remove selected', danger]
    ]) + scrollTable(`Recipients of ${escape(list.name)}`, [
      '<span class="sr-only">Select</span>', 'Email address', 'Status', 'Sending', 'Confirmed on', 'Actions'
    ], entries.map(({ email, invite, picker, status, confirmation, controls, activeControl }) => `<tr>
      <td>${picker}</td>
      <th scope="row" class="wrap-anywhere font-semibold">${email}${invite}</th>
      <td>${status}</td><td>${activeControl}</td><td class="text-slate">${confirmation || '—'}</td>
      <td>${controls}</td>
    </tr>`).join(''), 'min-w-[43rem]') : `<p class="${emptyText}">Add a recipient to send them a confirmation invitation.</p>`}
  </section>`;
}

function composeView(list, confirmed, configured) {
  const draft = draftFor(list.id);
  const formats = [['bold', 'Bold'], ['italic', 'Italic'], ['underline', 'Underline'], ['heading', 'Heading'],
    ['bullets', 'Bullets'], ['numbers', 'Numbered list'], ['quote', 'Quote']];
  return `<section ${tabPanel('compose')} class="${panel} mt-5 p-5 sm:p-6">
    <h2 class="${sectionTitle}">New message</h2>
    <form class="${formStack} mt-5 min-w-0 grid-cols-[minmax(0,1fr)]" id="form-compose">
      <label class="${field}">Subject<input class="${input}" name="subject" maxlength="160" value="${escape(draft.subject)}" required></label>
      <p id="draft-save-status" class="${help}" role="status">Drafts are saved in this browser.</p>
      <fieldset class="min-w-0">
        <legend id="message-label" class="mb-1.5 text-sm font-semibold">Message</legend>
        <menu role="list" aria-label="Message formatting" class="flex flex-wrap gap-0.5 rounded-t-md border border-control border-b-line bg-canvas px-1 py-1">
          ${formats.map(([key, label]) => `<li><button class="${formatButton}" type="button" name="format" value="${key}" aria-pressed="false">${label}</button></li>`).join('')}
          <li><button class="${formatButton}" type="button" aria-expanded="false" aria-pressed="false" aria-controls="message-link-fields">Link</button></li>
          <li>
            <input id="message-images" class="peer sr-only" type="file" accept="image/*,.heic,.heif,.avif,.tif,.tiff,.jp2,.jxl" multiple>
            <label class="${quiet} cursor-pointer peer-focus-visible:outline-2 peer-focus-visible:outline-offset-3 peer-focus-visible:outline-oxblood" for="message-images">${plus} Insert image</label>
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
        <p class="${help} mt-1.5" id="message-help">Insert, paste, or drop an image in the message area to add it at the cursor. Click an image or select it and press Enter for settings. Press Delete to remove a selected image.</p>
      </fieldset>
      <dialog id="message-image-menu" popover aria-labelledby="image-menu-title" class="fixed inset-auto top-[var(--image-menu-top,8px)] left-[var(--image-menu-left,8px)] m-0 max-h-[calc(100dvh-1rem)] w-[min(23rem,calc(100%-1rem))] overflow-y-auto rounded-xl border border-line bg-paper p-4 text-ink shadow-xl">
        <h3 id="image-menu-title" class="${sectionTitle}">Image settings</h3>
        <p class="mt-2 text-sm text-oxblood empty:sr-only" id="image-settings-error" role="alert"></p>
        <fieldset id="image-settings-fields" class="mt-3 grid gap-3 border-t border-line pt-3 empty:hidden">${imageControlFields(draft)}</fieldset>
      </dialog>
      ${alertLine}
      <footer class="flex flex-wrap items-center justify-between gap-3">
        <p class="${help}">${activeCountLabel(confirmed, list.active_recipient_limit)} active and confirmed</p>
        <button type="submit" class="${primary}"${confirmed && configured ? '' : ' disabled'}>Review &amp; send</button>
      </footer>
    </form>
  </section>`;
}

function imageSize(bytes) {
  return bytes < 1024 ? `${bytes} B` : `${Math.ceil(bytes / 1024)} KiB`;
}

function imageControlFields(draft) {
  const files = activeImages(draft);
  const file = files.find(file => imageKey(file) === draft.selectedImage);
  if (!file) return '';
  const settings = draft.inlineImages.get(draft.selectedImage);
  return `<legend class="sr-only">Image properties</legend><p class="text-sm font-semibold wrap-anywhere">${escape(file.name)}</p>
    <fieldset class="flex flex-wrap items-center gap-3 text-sm">
      <legend class="mb-1 font-semibold">Preferred format</legend>
      ${[['jpg', 'JPG'], ['png', 'PNG']].map(([value, label]) => `<label class="flex min-h-8 items-center gap-2">
        <input type="radio" name="imageFormat" value="${value}" class="size-4 accent-ruby"${value === file.format ? ' checked' : ''}> ${label}
      </label>`).join('')}
    </fieldset>
    <div class="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-3">
      <label class="${field}">Alignment
        <select name="imageAlignment" class="${input}">${imageAlignments.map(value => `<option value="${value}"${value === settings.alignment ? ' selected' : ''}>${value[0].toUpperCase() + value.slice(1)}</option>`).join('')}</select>
      </label>
      <label class="flex min-h-11 items-center gap-2 text-sm font-semibold">
        <input name="imageWrap" type="checkbox" class="size-4 accent-ruby" aria-describedby="image-wrap-help"${settings.wrap ? ' checked' : ''}${settings.alignment === 'center' ? ' disabled' : ''}> Wrap text
      </label>
    </div>
    <p id="image-wrap-help" class="${help} -mt-2"${settings.alignment === 'center' ? '' : ' hidden'}>Centered images sit on their own line.</p>
    <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,7rem)] gap-2">
      <label class="${field}">Size
        <select name="imageDimension" class="${input}" aria-describedby="image-size-help">
          ${[['auto', 'Optimized size'], ['width', 'Set width'], ['height', 'Set height']].map(([value, label]) => `<option value="${value}"${value === settings.dimension ? ' selected' : ''}>${label}</option>`).join('')}
        </select>
      </label>
      <label class="${field}"${settings.dimension === 'auto' ? ' hidden' : ''}>Pixels
        <input name="imageSize" class="${input}" type="number" min="1" max="${imageSizeLimit}" step="1" value="${settings.size ?? ''}" aria-describedby="image-size-help">
      </label>
    </div>
    <p id="image-size-help" class="${help} -mt-2">Width or height scales proportionally within the available space.</p>
    <label class="${field}">Alt text<input class="${input}" type="text" name="imageAlt" maxlength="240" value="${escape(settings.alt)}"></label>
    <label class="${field}">Link URL <span class="sr-only">(optional)</span>
      <input class="${input}" type="text" name="imageHref" inputmode="url" autocomplete="off" value="${escape(settings.href)}">
    </label>
    <footer class="flex flex-wrap justify-between gap-2">
      <button type="button" class="${danger}" id="command-detach-image" aria-label="Remove image ${escape(file.name)}">Remove image</button>
      <button type="button" class="${primary}" id="command-save-image">Save image</button>
    </footer>`;
}

function renderImageControls(form, draft) {
  form.querySelector('#image-settings-fields').innerHTML = imageControlFields(draft);
  const menu = form.querySelector('#message-image-menu');
  if (menu.matches(':popover-open')) {
    const { left, top } = menu.getBoundingClientRect();
    positionImageMenu(menu, left, top);
  }
}

function selectImage(form, draft, key) {
  if (draft.inlineImages.has(key) && key !== draft.selectedImage) {
    draft.selectedImage = key;
    renderImageControls(form, draft);
    form.querySelector('#image-settings-error').textContent = '';
  }
}

function showImageMenu(form, draft, anchor, key, y, focus) {
  const menu = form.querySelector('#message-image-menu');
  if (!draft.inlineImages.has(key)) return;
  draft.selectedImage = key;
  renderImageControls(form, draft);
  form.querySelector('#image-settings-error').textContent = '';
  if (!menu.matches(':popover-open')) menu.showPopover({ source: anchor });
  const rect = anchor.getBoundingClientRect();
  positionImageMenu(menu, rect.left, (y ?? rect.bottom) + 8);
  if (focus) form.elements.imageAlignment?.focus({ preventScroll: true });
  else messageEditor.view.focus();
}

function positionImageMenu(menu, x, y) {
  const left = Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8));
  const top = Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8));
  menu.style.setProperty('--image-menu-left', `${left}px`);
  menu.style.setProperty('--image-menu-top', `${top}px`);
}

window.addEventListener('resize', () => {
  const menu = body.querySelector('#message-image-menu:popover-open');
  if (!menu) return;
  const { left, top } = menu.getBoundingClientRect();
  positionImageMenu(menu, left, top);
});

function activityView(list) {
  const entries = list.mailings.map(mailing => {
    const id = escape(mailing.id);
    const subject = escape(mailing.subject);
    const counts = [`${mailing.accepted} accepted`, mailing.remaining && `${mailing.remaining} remaining`,
      mailing.failed && `${mailing.failed} failed`, mailing.unknown && `${mailing.unknown} unknown`,
      mailing.skipped && `${mailing.skipped} skipped`].filter(Boolean).join(' · ');
    const note = mailing.notice ? `<small class="mt-1 block text-xs font-normal text-slate">${escape(mailing.notice)}</small>` : '';
    const link = `<a class="${textLink} inline-flex min-h-6 items-center" href="/${activityRoute(list.id, id)}">${subject}</a>`;
    const controls = mailing.remaining ? `<button class="${secondary}" type="button" id="command-resume--${id}" aria-label="Resume ${subject}">Resume</button>` : '';
    return { link, note, counts, date: dateTime(mailing.created_at), controls };
  });
  const showActions = list.mailings.some(mailing => mailing.remaining);
  return `<section ${tabPanel('activity')} class="${panel} mt-5">
    <header class="${panelHeader}"><h2 class="${sectionTitle}">Mailing activity</h2></header>
    ${entries.length ? scrollTable(`Messages sent to ${escape(list.name)}`, [
      'Subject', 'Created', 'Delivery', ...(showActions ? ['Actions'] : [])
    ], entries.map(({ link, note, counts, date, controls }) => `<tr>
      <th scope="row" class="w-2/5 wrap-anywhere font-semibold">${link}${note}</th>
      <td class="text-slate">${date}</td><td>${counts}</td>
      ${showActions ? `<td>${controls || '—'}</td>` : ''}
    </tr>`).join('')) : `<p class="${emptyText}">Messages you send to this list will appear here.</p>`}
  </section>`;
}

function releaseQrImage() {
  if (qrImageUrl) URL.revokeObjectURL(qrImageUrl);
  qrImageUrl = undefined;
}

function openDialog(title, content, opener = document.activeElement) {
  releaseQrImage();
  dialogOpener = opener;
  dialog.innerHTML = `<h2 id="dialog-title" class="${sectionTitle} mb-5">${title}</h2>${content}`;
  dialog.showModal();
}

async function loadDialogSection(status, load, render) {
  try {
    const result = await load();
    if (status.isConnected && dialog.open) render(result);
  } catch (error) {
    if (!status.isConnected || !dialog.open) return;
    if (error.status === 401) {
      showLogin(error.message, true);
      return;
    }
    status.setAttribute('role', 'alert');
    status.className = 'text-sm leading-relaxed text-oxblood';
    status.textContent = error.message;
  }
}

const cancelButton = (autofocus = true) => `<button class="${secondary}" type="button" id="command-cancel-dialog"${autofocus ? ' autofocus' : ''}>Cancel</button>`;
const alertText = 'text-sm leading-relaxed text-oxblood empty:sr-only';
const alertLine = `<p class="${alertText}" role="alert"></p>`;

function guardInvitationAddress(messageFor) {
  const email = dialog.querySelector('input[name="email"]');
  const error = email.form.querySelector('[role="alert"]');
  const submit = email.form.querySelector('button[type="submit"]');
  error.id = `${email.form.id}-error`;
  email.setAttribute('aria-describedby', [email.getAttribute('aria-describedby'), error.id].filter(Boolean).join(' '));
  email.addEventListener('input', () => {
    const message = messageFor(email.value.trim().toLowerCase());
    email.setCustomValidity(message);
    email.setAttribute('aria-invalid', String(Boolean(message)));
    error.textContent = message;
    submit.disabled = Boolean(message);
  });
}

function listDialog(list) {
  function options(addresses, current, placeholder) {
    const selected = addresses.includes(current) ? current : !current && addresses.length === 1 ? addresses[0] : '';
    return `<option value="" disabled${selected ? '' : ' selected'}>${placeholder}</option>` + addresses.map(email =>
      `<option value="${escape(email)}"${email === selected ? ' selected' : ''}>${escape(email)}</option>`).join('');
  }
  openDialog(list ? 'List settings' : 'New mailing list', `<form class="${formStack}" id="form-save-list">
    <input type="hidden" name="id" value="${escape(list?.id)}">
    <label class="${field}">List name<input class="${input}" name="name" maxlength="80" value="${escape(list?.name)}" required autofocus></label>
    <label class="${field}">Description<textarea class="${input} resize-y" name="description" maxlength="320" rows="2" aria-describedby="description-help" required>${escape(list?.description)}</textarea></label>
    <p id="description-help" class="${help} -mt-2">Recipients will see this in their invitation.</p>
    <label class="${field}">From mailbox<select class="${input}" name="sender_email" required>${options(state.overview.senders, list?.sender_email, 'Choose a no-reply mailbox')}</select></label>
    <label class="${field}">Reply-to forwarder<select class="${input}" name="reply_to" required>${options(state.overview.forwarders, list?.reply_to, 'Choose a forwarder')}</select></label>
    <fieldset class="rounded-lg border border-line bg-parchment/60 px-3 pb-3">
      <legend class="sr-only">Public signup settings</legend>
      <label class="flex min-h-11 cursor-pointer items-center gap-2.5 text-sm font-semibold">
        <input class="size-4 accent-ruby" type="checkbox" name="public_signup" aria-describedby="public-signup-help"${list?.public_signup ? ' checked' : ''}> Allow public signups
      </label>
      <p id="public-signup-help" class="ps-6 ${help}">Anyone with the link can request to join.</p>
    </fieldset>
    ${alertLine}<footer class="${actions}">${list ? `<button class="${danger}" type="button" id="command-delete-list">Delete list</button>` : ''}${cancelButton(false)}<button class="${primary}" type="submit">${list ? 'Save changes' : 'Create list'}</button></footer>
  </form>`);
}

function listTeamDialog(list, opener) {
  openDialog('List admins', `<form class="${formStack}" method="dialog">
    <p class="${help}" role="status">Loading list admins…</p>
    <footer class="${actions}"><button class="${secondary}" type="submit" autofocus>Close</button></footer>
  </form>`, opener);
  const loading = dialog.querySelector('form');
  void loadDialogSection(loading.querySelector('[role="status"]'), () => api('list-team', { params: { id: list.id } }), ({ admins, admin_id: assigned }) => {
    const choices = admins.filter(admin => admin.id !== assigned);
    loading.outerHTML = `<form class="${formStack}" id="form-save-list-team">
      ${state.user.role === 'owner' ? `<label class="${field}">Primary list admin<select name="admin_id" class="${input}">${adminOptions(admins, assigned)}</select></label>` : ''}
      <fieldset class="grid gap-1">
        <legend class="mb-2 text-sm font-semibold">Co-admins</legend>
        <p class="${help}">Co-admins share full control of this list.</p>
        ${choices.length ? `<ul role="list" class="max-h-60 overflow-y-auto">${choices.map(admin => `<li><label class="flex min-h-11 items-center gap-3 text-sm">
          <input class="size-4 shrink-0 accent-ruby" type="checkbox" name="coadmins" value="${escape(admin.id)}"${admin.coadmin ? ' checked' : ''}>
          <span class="flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-0.5 wrap-anywhere">
            <span class="font-semibold text-ink">${escape(admin.name)}</span>
            <span class="text-slate">${escape(admin.email)}</span>
          </span></label></li>`).join('')}</ul>` : `<p class="${help}">No other administrators are available.</p>`}
      </fieldset>
      ${alertLine}<footer class="${actions}">${cancelButton()}<button class="${primary}" type="submit">Save list admins</button></footer>
    </form>`;
    dialog.querySelector('button[autofocus]').focus();
  });
}

function importRecipientsDialog() {
  openDialog('Import emails', `<form class="${formStack}" id="form-import-recipients">
    <label class="${field}">Email addresses<textarea class="${input}" name="emails" rows="5" aria-describedby="import-help" required autofocus></textarea></label>
    <p id="import-help" class="${help}">Separate addresses with commas or new lines. Imported recipients stay pending until they confirm an invitation.</p>
    ${alertLine}<footer class="${actions}">${cancelButton(false)}<button class="${primary}" type="submit">Import recipients</button></footer>
  </form>`);
}

function confirmChange(title, description, action, label) {
  if (dialog.open) dialog.close();
  openDialog(title, `<form class="${formStack}" id="form-${action}">
    <p class="wrap-anywhere">${escape(description)}</p>
    ${alertLine}<footer class="${actions}">${cancelButton()}<button class="${danger}" type="submit">${label}</button></footer>
  </form>`);
}

function purgeDatabaseDialog() {
  openDialog('Purge the database?', `<form class="${formStack}" id="form-purge-database">
    <p>This deletes every list, recipient, message, image, delivery report, administrator account, and log. The app owner can still sign in and restore a backup.</p>
    <label class="${field}">App owner password
      <input class="${input}" name="password" type="password" autocomplete="current-password" required>
    </label>
    ${alertLine}<footer class="${actions}">${cancelButton()}<button class="${danger}" type="submit">Purge database</button></footer>
  </form>`);
}

function adminInviteDialog(member) {
  const action = member ? 'promote-member' : 'invite-admin';
  openDialog(member ? 'Promote to admin' : 'Invite administrator', `<form class="${formStack}" id="form-${action}">
    <label class="${field}">Name<input class="${input}" name="name" maxlength="100" autocomplete="off" required autofocus></label>
    ${member ? `${member.listId ? `<input type="hidden" name="list_id" value="${escape(member.listId)}">` : ''}
      <input type="hidden" name="recipient_id" value="${escape(member.id)}">
      <label class="${field}">Email address<input class="${input}" type="email" value="${escape(member.email)}" readonly></label>
      <p class="${help}">${member.listId ? `This member will become a co-admin of <strong>${escape(member.listName)}</strong> after accepting the invitation.` : 'This member will get app administrator access after accepting the invitation.'}</p>` :
    `<label class="${field}">Email address<input class="${input}" name="email" type="email" autocomplete="off" required></label>`}
    ${alertLine}<footer class="${actions}">${cancelButton(false)}<button class="${primary}" type="submit">Send invitation</button></footer>
  </form>`);
  if (!member) guardInvitationAddress(email => {
    if (state.user.primary && email === state.user.email) return 'This address already belongs to the app owner.';
    const account = state.ownerData.admins?.find(admin => admin.email === email);
    if (!account) return '';
    return account.status === 'active' ? 'This administrator already has an active account.' : 'This address already has an invitation. Use the Admin mail button in Administrators.';
  });
}

async function ownerBulkListsDialog() {
  const { admins } = await api('admin-users');
  const options = addresses => `<option value="">Leave as is</option>${addresses.map(email => `<option value="${escape(email)}">${escape(email)}</option>`).join('')}`;
  openDialog('Edit selected lists', `<form class="${formStack}" id="form-owner-edit-lists">
    <p class="${help}">Apply changes to ${ownerSelection.size} selected lists.</p>
    <label class="${field}">From mailbox<select class="${input}" name="sender_email">${options(state.overview.senders)}</select></label>
    <label class="${field}">Reply-to forwarder<select class="${input}" name="reply_to">${options(state.overview.forwarders)}</select></label>
    <label class="${field}">Public signups<select class="${input}" name="public_signup"><option value="">Leave as is</option><option value="true">Open</option><option value="false">Close</option></select></label>
    <label class="${field}">Primary list admin<select class="${input}" name="admin_id"><option value="">Leave as is</option>${adminOptions(admins, 'leave')}</select></label>
    ${alertLine}<footer class="${actions}">${cancelButton()}<button class="${primary}" type="submit">Apply to selected lists</button></footer>
  </form>`);
}

function ownerAddRecipientsDialog() {
  openDialog('Add selected recipients to a list', `<form class="${formStack}" id="form-owner-add-to-list">
    <label class="${field}">Mailing list<select class="${input}" name="list_id" required autofocus>
      <option value="" selected disabled>Choose a list</option>${state.overview.lists.map(list => `<option value="${escape(list.id)}">${escape(list.name)}</option>`).join('')}</select></label>
    <p class="${help}">New memberships stay pending until their recipients confirm an invitation.</p>
    ${alertLine}<footer class="${actions}">${cancelButton(false)}<button class="${primary}" type="submit">Add selected recipients</button></footer>
  </form>`);
}

function shareDialog(list, opener) {
  openDialog('Share signup', `<form method="dialog" class="${formStack}">
    <p class="${help}" role="status">Generating QR code…</p>
    <img class="mx-auto max-w-full rounded-lg border border-line bg-paper" alt="Signup QR code for ${escape(list.name)}" width="220" height="220" hidden>
    <label class="${field}">Signup link<input class="${input}" id="share-link" type="url" value="${escape(list.signup_url)}" readonly></label>
    <footer class="${actions}">
      <a class="${quiet}" href="${escape(list.signup_url)}" target="_blank" rel="noopener noreferrer">Open form <span class="sr-only">(opens in a new tab)</span></a>
      <button class="${secondary}" type="button" id="command-copy-signup">Copy link</button>
      <a class="${primary}" download="seshets-lists-signup-qr.png" hidden>Download QR</a>
      <button class="${quiet}" type="submit" autofocus>Close</button>
    </footer>
    <p id="copy-status" class="sr-only" role="status"></p>
  </form>`, opener);
  const status = dialog.querySelector('[role="status"]');
  void loadDialogSection(status, () => api('signup-qr', { params: { id: list.id }, file: true }), blob => {
    if (blob.type !== 'image/png') throw new Error('The signup QR code could not be loaded.');
    qrImageUrl = URL.createObjectURL(blob);
    const image = dialog.querySelector('img');
    const download = dialog.querySelector('a[download]');
    image.src = qrImageUrl;
    download.href = qrImageUrl;
    image.hidden = false;
    download.hidden = false;
    status.remove();
  });
}

dialog.addEventListener('close', () => {
  if (dialog.open) return;
  releaseQrImage();
  if (dialogOpener?.isConnected) dialogOpener.focus({ preventScroll: true });
  dialogOpener = undefined;
});

function inviteDialog(recipient) {
  openDialog(recipient ? 'Send invitation' : 'Add recipient', `<form class="${formStack}" id="form-invite">
    <label class="${field}">Email address
      <input class="${input}" type="email" name="email" aria-describedby="invite-help" value="${escape(recipient?.email)}" ${recipient ? 'readonly' : 'autofocus'} required>
    </label>
    <p id="invite-help" class="${help}">Invite someone who has asked to join. They’ll receive a link to confirm their subscription.</p>
    ${alertLine}<footer class="${actions}">${cancelButton(Boolean(recipient))}<button class="${primary}" type="submit">Send invitation</button></footer>
  </form>`);
  if (!recipient) guardInvitationAddress(email => state.list.recipients.some(member => member.status === 'confirmed' && member.email === email)
    ? 'This recipient has already confirmed their subscription.' : '');
}

function removeDialog(recipient) {
  openDialog('Remove recipient', `<form class="${formStack}" id="form-remove-recipient">
    <input type="hidden" name="id" value="${escape(recipient.id)}">
    <p class="wrap-anywhere">Remove ${escape(recipient.email)} from future messages to ${escape(state.list.name)}?</p>
    ${alertLine}<footer class="${actions}">${cancelButton()}<button class="${primary}" type="submit">Remove recipient</button></footer>
  </form>`);
}

function recipientCountLabel(count, limit) {
  return count > limit ? `Limit of ${limit} recipients per send` : `${count} selected for this send`;
}

function reviewDialog(draft) {
  const recipients = eligibleRecipients(state.list);
  const excluded = new Set(draft.excludedRecipientIds ?? []);
  const count = recipients.filter(recipient => !excluded.has(recipient.id)).length;
  const limit = state.list.active_recipient_limit;
  const images = activeImages(draft);
  const bytes = images.reduce((total, file) => total + (reuseSavedImage(file) ? file.size : reviewedUpload(file).file.size), 0);
  openDialog('Send this message?', `<form class="${formStack}" id="form-send-mailing">
    <p class="wrap-anywhere"><strong>${escape(draft.subject)}</strong></p>
    ${images.length ? `<p class="${help}">${images.length} ${images.length === 1 ? 'inline image' : 'inline images'} · ${imageSize(bytes)} optimized</p>` : ''}
    <fieldset class="grid min-w-0 gap-2" id="send-recipient-selection">
      <legend class="text-sm font-semibold">Recipients for this send</legend>
      ${recipients.length ? `<p class="${help}">Uncheck someone to skip this message.${state.overview.preview_mail ? ' Mail preview is on.' : ''}</p>
        <ul role="list" class="max-h-52 overflow-y-auto rounded-md border border-line px-3 py-1">
        ${recipients.map(recipient => `<li><label class="flex min-h-8 cursor-pointer items-center gap-2 text-sm wrap-anywhere">
          <input class="size-4 shrink-0 accent-ruby" type="checkbox" name="send-recipient" value="${escape(recipient.id)}"${excluded.has(recipient.id) ? '' : ' checked'}>
          ${escape(recipient.email)}</label></li>`).join('')}</ul>` : '<p class="text-sm text-slate">No active and confirmed recipients are available.</p>'}
      <p class="${help}" id="send-recipient-count" role="status">${recipientCountLabel(count, limit)}</p>
      <p class="${alertText}" id="send-recipient-error" role="alert">${count > limit ? recipientOverageMessage(count - limit) : ''}</p>
    </fieldset>
    ${alertLine}<footer class="${actions}">${cancelButton()}<button class="${primary}" type="submit"${count && count <= limit ? '' : ' disabled'}>Send message</button></footer>
  </form>`);
}

function legacyMarkup(text) {
  return escape(text).split(/\r?\n\r?\n/).map(paragraph => `<p>${paragraph.replace(/\r?\n/g, '<br>')}</p>`).join('');
}

function mailingDetailView(mailing) {
  const draft = drafts.get(state.list.id);
  const replaceDraft = Boolean(draft?.subject || draft?.inlineImages.size || (draft?.html && draft.html !== '<p></p>'));
  return `${listActions(state.list)}<header class="mb-6 grid items-start gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
    <hgroup class="min-w-0 max-w-prose">
      ${heading(mailing.subject)}
      <p class="${subtitle}">${escape(state.list.name)} · Created ${dateTime(mailing.created_at)}</p>
    </hgroup>
    <button class="${primary} justify-self-start sm:max-w-60 sm:self-start sm:justify-self-end" type="button" id="command-copy-mailing"${replaceDraft ? ' aria-describedby="replace-draft-help"' : ''}>${replaceDraft ? 'Replace current draft' : 'Create new message from this'}</button>
    <a class="${textLink} inline-flex min-h-11 items-center gap-2 justify-self-start text-sm" href="/${activityRoute(state.list.id)}"><span aria-hidden="true">←</span> Back to activity</a>
    ${replaceDraft ? `<p id="replace-draft-help" class="${help} sm:col-start-2 sm:max-w-60 sm:justify-self-end">This list has an open draft. Starting from this message replaces it.</p>` : ''}
  </header>
  <article class="${panel} p-5 sm:p-6" aria-labelledby="sent-message-title">
    <h2 id="sent-message-title" class="${sectionTitle}">Message</h2>
    <dl class="mt-3 grid gap-2 text-sm sm:grid-cols-2">
      <div><dt class="font-semibold text-slate">From</dt><dd class="wrap-anywhere">${escape(mailing.sender_email)}</dd></div>
      <div><dt class="font-semibold text-slate">Reply-to</dt><dd class="wrap-anywhere">${escape(mailing.reply_to)}</dd></div>
    </dl>
    <div id="sent-message" class="${richText} flow-root mt-5 border-t border-line pt-5 [&_img]:rounded-md">${mailing.html ?? legacyMarkup(mailing.body)}</div>
    ${mailing.attachments.length ? `<footer class="mt-5 border-t border-line pt-4">
      <h3 class="text-sm font-semibold" id="sent-attachments-title">Image files</h3>
      <ul role="list" aria-labelledby="sent-attachments-title" class="mt-1 divide-y divide-line">${mailing.attachments.map(file => `<li class="flex flex-wrap items-center gap-x-3 py-1 text-sm wrap-anywhere">
        <button class="${textLink} min-h-11 break-all text-start" type="button" id="command-download-attachment--${escape(file.id)}" aria-label="Download ${escape(file.name)}">${escape(file.name)}</button>
        <span class="text-slate">${imageSize(file.size)}</span>
      </li>`).join('')}</ul>
    </footer>` : ''}
  </article>
  ${deliveryReport(mailing)}`;
}

function deliveryReport(mailing) {
  const counts = [['Accepted', mailing.accepted], ['Remaining', mailing.remaining], ['Failed', mailing.failed],
    ['Unknown', mailing.unknown], ['Skipped', mailing.skipped]];
  return `<section id="delivery-report" class="${panel} mt-5" aria-labelledby="delivery-report-title">
    <header class="${panelHeader}">
      <hgroup><h2 id="delivery-report-title" tabindex="-1" class="${sectionTitle}">Delivery report</h2><p class="${help} mt-1">${mailing.total} ${mailing.total === 1 ? 'recipient' : 'recipients'}</p></hgroup>
      ${mailing.remaining ? `<button class="${secondary}" type="button" id="command-resume--${escape(mailing.id)}">Resume sending</button>` : ''}
    </header>
    <dl class="grid grid-cols-2 gap-x-5 gap-y-3 px-5 pb-4 sm:grid-cols-5 sm:px-6">
      ${counts.map(([name, count]) => `<div><dt class="text-xs font-semibold text-slate">${name}</dt><dd class="font-display text-2xl tabular-nums">${count}</dd></div>`).join('')}
    </dl>
    ${mailing.notice ? `<p class="${notice} mx-5 mt-0 mb-4 sm:mx-6">${escape(mailing.notice)}</p>` : ''}
    <table class="w-full border-t border-line">
      <caption class="sr-only">Delivery outcomes by recipient</caption>
      <thead class="${tableHead}"><tr><th scope="col">Recipient</th><th scope="col">Status</th></tr></thead>
      <tbody class="${tableBody}">${mailing.deliveries.map(entry => `<tr>
        <th scope="row" class="wrap-anywhere font-normal">${escape(entry.email ?? 'Removed recipient')}</th>
        <td>${pill(entry.status)}</td></tr>`).join('')}</tbody>
    </table>
  </section>`;
}

async function showMailing(id, navigate = true) {
  state.mailing = await api('mailing-detail', { params: { id, list: state.list.id } });
  state.view = 'activity';
  const route = activityRoute(state.list.id, id);
  if (location.hash !== route) history[navigate ? 'pushState' : 'replaceState'](null, '', route);
  dashboard();
  refreshDeliveryReport(state.mailing);
  if (navigate) focusHeading();
}

function refreshDeliveryReport(mailing, delay = mailing.notice ? 15000 : 4000) {
  if (!mailing.remaining) return;
  setTimeout(async () => {
    if (state.mailing !== mailing) return;
    if (document.hidden || state.busy) {
      refreshDeliveryReport(mailing, delay);
      return;
    }
    try {
      const updated = await api('mailing-detail', { params: { id: mailing.id, list: mailing.list_id } });
      if (state.mailing !== mailing) return;
      if (state.busy) {
        refreshDeliveryReport(mailing, delay);
        return;
      }
      const report = document.getElementById('delivery-report');
      if (!report) return;
      const rendered = deliveryReport(updated);
      if (rendered !== deliveryReport(mailing)) {
        const focusedId = report.contains(document.activeElement) ? document.activeElement.id : null;
        report.outerHTML = rendered;
        if (focusedId !== null) {
          const focus = document.getElementById(focusedId) ?? document.getElementById('delivery-report-title');
          focus?.focus({ preventScroll: true });
        }
      }
      state.mailing = updated;
      refreshDeliveryReport(updated);
    } catch (error) {
      if (state.mailing !== mailing) return;
      if ([401, 403, 404].includes(error.status)) say(error.message);
      else refreshDeliveryReport(mailing, Math.min(delay * 2, 30000));
    }
  }, delay);
}

function loadImage(file) {
  return file.file ?? api('mailing-attachment', { params: { id: file.id }, file: true });
}

async function prepareDraftImage(draft, file, format = file.format) {
  if (file.id && format === preferredFormat(file.type, file.name)) return null;
  if (file.prepared?.format === format) return file.prepared;
  draft.id ??= crypto.randomUUID();
  const source = await loadImage(file);
  const original = file.file ?? new File([source], file.name, { type: source.type });
  const data = new FormData();
  data.set('message', JSON.stringify({ id: draft.id, format }));
  data.set('images', await editorModule.prepareImageUpload(original, format));
  const prepared = await api('prepare-image', { data, file: true });
  file.prepared = { ...prepared, format };
  return file.prepared;
}

function readImageSettings(image) {
  const settings = imageSettings({ alignment: image.dataset.align, dimension: image.dataset.dimension, size: image.dataset.size,
    wrap: image.dataset.wrap === undefined ? undefined : image.dataset.wrap === 'true' });
  return { ...settings, href: messageLink(image.dataset.href ?? '') };
}

async function loadReportImages(files) {
  const images = [...body.querySelectorAll('#sent-message img[data-image]')];
  await Promise.all(files.map(async file => {
    const nodes = images.filter(image => image.dataset.image === String(file.position));
    if (!nodes.length) return;
    try {
      const blob = await loadImage(file);
      if (!nodes.some(image => image.isConnected)) return;
      const url = URL.createObjectURL(blob);
      reportImageUrls.add(url);
      for (const image of nodes) {
        const settings = readImageSettings(image);
        const frame = document.createElement(settings.href ? 'a' : 'span');
        frame.className = settings.classes;
        image.className = imageContentClasses;
        if (settings.href) {
          const parentLink = image.closest('a');
          if (parentLink) parentLink.replaceWith(...parentLink.childNodes);
          frame.href = settings.href;
          frame.target = '_blank';
          frame.rel = 'noopener noreferrer';
          image.alt ||= new URL(settings.href).hostname || settings.href;
        }
        image.replaceWith(frame);
        frame.append(image);
        image.addEventListener('load', () => {
          const width = imageDisplayWidth(settings, { width: image.naturalWidth, height: image.naturalHeight });
          frame.style.setProperty('--inline-image-width', `${width}px`);
        }, { once: true });
        image.src = url;
      }
    } catch {
      for (const image of nodes) image.replaceWith(document.createTextNode(image.alt || file.name));
    }
  }));
}

function messageTemplate(html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  return template;
}

function copyMessageDraft(mailing) {
  const template = messageTemplate(mailing.html ?? legacyMarkup(mailing.body));
  const attachments = mailing.attachments.map(file => ({ ...file, format: preferredFormat(file.type, file.name) }));
  const positions = new Map(attachments.map(file => [String(file.position), file]));
  const inlineImages = new Map();
  for (const image of template.content.querySelectorAll('img[data-image]')) {
    const file = positions.get(image.dataset.image);
    if (!file) image.remove();
    else {
      image.dataset.image = file.id;
      inlineImages.set(file.id, { alt: image.alt, ...readImageSettings(image) });
    }
  }
  for (const file of attachments) {
    if (inlineImages.has(file.id)) continue;
    const block = document.createElement('p');
    const image = document.createElement('img');
    image.dataset.image = file.id;
    image.alt = '';
    block.append(image);
    template.content.append(block);
    inlineImages.set(file.id, { alt: '', href: '', ...imageSettings() });
  }
  return { subject: mailing.subject, html: template.innerHTML, attachments, inlineImages, selectedImage: inlineImages.keys().next().value };
}

async function downloadAttachment(id) {
  const file = state.mailing.attachments.find(file => file.id === id);
  if (!file) return;
  downloadBlob(await loadImage(file), file.name);
}

function downloadBlob(blob, name) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  const url = link.href;
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function loadList(id, view = 'recipients', navigate = false) {
  const list = id ? await api('list', { params: { id } }) : null;
  const nextView = list?.can_manage ? view : 'recipients';
  if (list?.can_manage && !drafts.has(id)) {
    const draft = await recoverDraft(draftKey(id));
    if (draft) drafts.set(id, draft);
  }
  if (nextView === 'compose') editorModule ??= await import('/editor.js');
  state.list = list;
  state.mailing = null;
  state.section = 'list';
  state.view = nextView;
  recipientSelection.clear();
  const route = state.list ? listRoute(state.list.id, state.view) : location.pathname;
  if (navigate && location.hash !== route) history.pushState(null, '', route);
  else history.replaceState(null, '', route);
  dashboard();
  if (navigate) focusHeading();
}

async function loadOwnerPage(page, offset = 0, navigate = false) {
  if (state.user?.role !== 'owner' || !Object.hasOwn(ownerPages, page)) return;
  if (page === 'lists' && navigate) {
    state.overview = await api('overview');
    state.user = state.overview.user;
    if (state.user.role !== 'owner') {
      await refreshDashboard();
      return;
    }
  }
  let data = {};
  if (page === 'recipients') data = await api('all-recipients', { params: { offset } });
  if (page === 'admins') data = await api('admin-users');
  ownerSelection.clear();
  state.section = 'owner';
  state.mailing = null;
  state.ownerPage = page;
  state.ownerData = data;
  const route = `#owner/${page}${page === 'recipients' && offset ? `/${offset}` : ''}`;
  if (navigate && location.hash !== route) history.pushState(null, '', route);
  else history.replaceState(null, '', route);
  dashboard();
  if (navigate) focusHeading();
}

function showAddresses(navigate = false) {
  if (state.user?.role !== 'owner') return;
  state.section = 'addresses';
  state.mailing = null;
  if (navigate && location.hash !== '#addresses') history.pushState(null, '', '#addresses');
  dashboard();
  if (navigate) focusHeading();
}

async function refreshDashboard() {
  state.overview = await api('overview');
  state.user = state.overview.user;
  if (state.user?.role === 'owner' && location.hash === '#addresses') {
    showAddresses();
    return;
  }
  const [listId, view, mailingId] = location.hash.slice(1).split('/');
  if (listId === 'owner' && state.user?.role === 'owner') {
    const page = Object.hasOwn(ownerPages, view) ? view : 'lists';
    const offset = Number(mailingId ?? 0);
    await loadOwnerPage(page, Number.isSafeInteger(offset) && offset >= 0 ? offset : 0);
    return;
  }
  const preferred = state.overview.lists.find(list => list.id === listId);
  const activity = preferred && view === 'activity';
  await loadList(preferred?.id ?? state.overview.lists[0]?.id, preferred && ['activity', 'compose'].includes(view) ? view : 'recipients');
  if (activity && mailingId && state.list?.can_manage) {
    try {
      await showMailing(mailingId, false);
    } catch (error) {
      if (error.status !== 400 && error.status !== 404) throw error;
      say(error.message);
    }
  }
}

async function refreshList(view = state.view) {
  state.overview = await api('overview');
  state.user = state.overview.user;
  await loadList(state.list.id, view);
}

async function refreshOwner(page = state.ownerPage, offset = state.ownerData.offset ?? 0) {
  state.overview = await api('overview');
  state.user = state.overview.user;
  await loadOwnerPage(page, offset);
  if (page === 'recipients' && offset && !state.ownerData.recipients.length) await loadOwnerPage(page, offset - 100);
  focusHeading();
}

document.addEventListener('visibilitychange', async () => {
  const section = body.querySelector('section[aria-labelledby="administrators-title"]');
  if (!section || document.hidden || dialog.open || state.busy) return;
  const previous = state.ownerData;
  try {
    const data = await api('admin-users');
    if (!section.isConnected || document.hidden || dialog.open || state.busy || previous !== state.ownerData) return;
    if (JSON.stringify(data.admins) === JSON.stringify(previous.admins)) return;
    const results = section.querySelector(':scope > :is([role="region"], p)');
    const focused = results.contains(document.activeElement) ? document.activeElement : null;
    const scrollLeft = results.scrollLeft;
    results.outerHTML = ownerAdminTable(data.admins);
    const table = section.querySelector('[role="region"]');
    if (table) table.scrollLeft = scrollLeft;
    if (focused) (document.getElementById(focused.id) ?? table ?? document.getElementById('command-invite-admin')).focus({ preventScroll: true });
    const picker = document.querySelector('#form-coowner select');
    if (picker) {
      const selected = picker.value;
      const saved = previous.admins.find(account => account.coowner)?.id ?? 'owner';
      picker.innerHTML = adminOptions(data.admins, data.admins.find(account => account.coowner)?.id, 'No co-owner');
      if (selected !== saved && [...picker.options].some(option => option.value === selected)) picker.value = selected;
    }
    state.ownerData = data;
  } catch (error) {
    if (section.isConnected && !document.hidden) say(error.message);
  }
});

async function showQueuedMailing(id) {
  say('Mailing queued. You can close this tab while it sends.');
  await refreshList('activity');
  await showMailing(id, false);
  focusHeading();
}

async function openView(view, draft) {
  if (view === 'compose') editorModule ??= await import('/editor.js');
  if (draft) {
    drafts.set(state.list.id, draft);
    queueDraftSave(state.list.id, draft);
  }
  if (state.view !== view || state.mailing) {
    state.view = view;
    state.mailing = null;
    history.replaceState(null, '', listRoute(state.list.id, view));
    dashboard();
  }
  body.querySelector('[role="tab"][aria-selected="true"]').focus();
}

async function run(action, form, alert = form?.querySelector(':scope > [role="alert"]')) {
  if (state.busy) return;
  state.busy = true;
  const submit = form ? [...form.querySelectorAll('button[type="submit"]:enabled')] : [];
  submit.forEach(button => button.setAttribute('aria-disabled', 'true'));
  if (alert) alert.textContent = '';
  try {
    await action();
  } catch (error) {
    if (alert?.isConnected && (!dialog.contains(alert) || dialog.open)) alert.textContent = error.message;
    else say(error.message);
    if (error.status === 401 && form?.getAttribute('id') !== 'form-login') showLogin(error.message, true);
  } finally {
    state.busy = false;
    submit.forEach(button => button.removeAttribute('aria-disabled'));
  }
}

function loadConfirmation() {
  return api('confirm', { params: { token: token ?? '' } });
}

function showConfirmation(result, moveFocus = false) {
  if (result.status === 'approved') {
    publicCard('Subscription approved by admin', '', moveFocus);
    return;
  }
  if (result.status === 'confirmed') {
    publicCard('Subscription confirmed', `<p class="wrap-anywhere text-slate">You’ll receive new messages from ${escape(result.name)}.</p>`, moveFocus);
    return;
  }
  if (!result.invitation_valid) {
    publicCard('Invitation expired', '<p class="text-slate">Ask the list owner to send you a new invitation.</p>', moveFocus);
    return;
  }
  publicCard('Confirm subscription', `
    <p class="wrap-anywhere">Mailing list <strong>${escape(result.name)}</strong></p>
    <p class="wrap-break-word text-slate">${escape(result.description)}</p>
    <p class="${help}">Your email address will be used to send you messages from this list.
      <a class="${textLink}" href="${escape(result.privacy_url)}" rel="noreferrer">Privacy and unsubscribe</a>
    </p>
    <form class="grid justify-items-start gap-3" id="form-confirm">
      ${alertLine}<button class="${primary}" type="submit">Confirm subscription</button>
    </form>`, moveFocus);
}

const privacyNotice = `<section aria-label="Privacy notice" class="space-y-3 border-s-2 border-goldenrod ps-4 text-slate">
  <p>We use your email address and subscription information only to confirm your signup, send messages from the lists you chose, and manage your subscription.</p>
  <p>We do not sell your data. Seshet’s Lists does not use cookies. The administrator dashboard uses browser session storage to keep administrators signed in.</p>
</section>`;

function showUnsubscribe(result, moveFocus = false) {
  if (!result) {
    publicCard('Privacy and unsubscribe', `${privacyNotice}
      <p class="${help}">Your personal unsubscribe link from a list email opens the removal options on this page.</p>`, moveFocus);
    return;
  }
  if (result.all_unsubscribed) {
    publicCard('Unsubscribed from all lists', `<p>Your email address was removed from Seshet’s Lists.</p>${privacyNotice}`, moveFocus);
    return;
  }
  const removed = result.status === 'unsubscribed';
  const list = escape(result.name ?? 'this list');
  publicCard(removed ? 'Unsubscribed' : 'Privacy and unsubscribe', `
    <p class="wrap-anywhere">${removed ? 'You were removed from' : 'Mailing list'} <strong>${list}</strong>.</p>
    ${privacyNotice}
    <form class="${formStack} mt-2 justify-items-start" id="form-unsubscribe">
      ${alertLine}
      <footer class="flex flex-wrap gap-2">
        ${removed ? '' : `<button type="submit" class="${primary}" value="list">Unsubscribe from this list</button>`}
        <button type="submit" class="${secondary}" value="all" aria-describedby="all-lists-help">Unsubscribe from all lists</button>
      </footer>
      <p id="all-lists-help" class="${help}">Unsubscribing from all lists deletes your email address and every list membership.</p>
    </form>`, moveFocus);
}

function showSignup(list) {
  publicCard(list.name, `<p class="wrap-break-word text-slate">${escape(list.description)}</p>
    ${list.accepting_signups ? `<form class="${formStack} mt-2" id="form-subscribe">
      <label class="${field}">Email address<input class="${input}" type="email" name="email" autocomplete="email" aria-describedby="signup-help" required></label>
      <p id="signup-help" class="${help}">We’ll email you a link to confirm your subscription.
        <a class="${textLink}" href="${escape(list.privacy_url)}" rel="noreferrer">Privacy and unsubscribe</a>
      </p>
      ${alertLine}<button class="${primary} justify-self-start" type="submit">Subscribe</button>
    </form>` : `<p class="text-slate">${list.list_full ? 'This list is full.' : 'Signups for this list are paused. Try again later.'}</p>`}`);
}

window.addEventListener('popstate', () => {
  if (adminToken) run(async () => {
    await refreshDashboard();
    focusHeading();
  });
});

body.addEventListener('keydown', event => {
  const tab = event.target.closest('button[role="tab"][aria-controls="list-panel"]');
  if (!tab) return;
  const tabs = [...tab.parentElement.querySelectorAll('[role="tab"]')];
  const index = tabs.indexOf(tab);
  const keys = {
    ArrowLeft: (index + tabs.length - 1) % tabs.length,
    ArrowRight: (index + 1) % tabs.length,
    Home: 0,
    End: tabs.length - 1
  };
  if (!Object.hasOwn(keys, event.key)) return;
  event.preventDefault();
  tabs[keys[event.key]].click();
});

body.addEventListener('input', event => {
  const input = event.target;
  if (state.list && input instanceof HTMLInputElement && input.form?.id === 'form-compose' && input.name === 'subject') {
    const draft = draftFor(state.list.id);
    draft.subject = input.value;
    queueDraftSave(state.list.id, draft);
  }
});

body.addEventListener('change', event => {
  const input = event.target;
  if (input.matches('input[type="checkbox"]:is([name="recipients-selection"], [name="owner-selection"])')) {
    const scope = input.name.slice(0, -'-selection'.length);
    const selection = scope === 'recipients' ? recipientSelection : ownerSelection;
    if (input.checked) selection.add(input.value);
    else selection.delete(input.value);
    syncSelection(scope);
    return;
  }
  if (input.name === 'recipient-active') {
    const recipient = state.list?.recipients.find(item => item.id === input.value);
    if (!recipient) return;
    if (state.busy) {
      input.checked = Boolean(recipient.active);
      return;
    }
    run(async () => {
      input.disabled = true;
      try {
        const { active } = await api('set-recipient-active', { data: { list_id: state.list.id, id: recipient.id, active: input.checked } });
        recipient.active = active;
        const summary = state.overview.lists.find(list => list.id === state.list.id);
        if (summary) summary.active_confirmed = eligibleRecipients(state.list).length;
        dashboard();
        body.querySelector(`input[name="recipient-active"][value="${CSS.escape(recipient.id)}"]`)?.focus({ preventScroll: true });
        say(`${recipient.email} is ${active ? 'active' : 'off for future sends'}.`);
      } finally {
        input.disabled = false;
        input.checked = Boolean(recipient.active);
      }
    });
    return;
  }
  if (input.name === 'send-recipient' && input.form?.id === 'form-send-mailing') {
    const form = input.form;
    const draft = draftFor(state.list.id);
    const available = [...form.querySelectorAll('input[name="send-recipient"]')];
    draft.excludedRecipientIds = available.filter(checkbox => !checkbox.checked).map(checkbox => checkbox.value);
    const count = available.length - draft.excludedRecipientIds.length;
    const limit = state.list.active_recipient_limit;
    form.querySelector('#send-recipient-count').textContent = recipientCountLabel(count, limit);
    form.querySelector('#send-recipient-error').textContent = count > limit ? recipientOverageMessage(count - limit) : '';
    form.querySelector('button[type="submit"]').disabled = count === 0 || count > limit;
    queueDraftSave(state.list.id, draft);
    return;
  }
  if (state.busy || !state.list || input.form?.id !== 'form-compose') return;
  const form = input.form;
  if (input.name === 'imageAlignment') {
    const centered = input.value === 'center';
    form.elements.imageWrap.disabled = centered;
    if (centered) form.elements.imageWrap.checked = false;
    form.querySelector('#image-wrap-help').hidden = !centered;
  }
  if (input.name === 'imageDimension') {
    form.elements.imageSize.parentElement.hidden = input.value === 'auto';
    form.elements.imageSize.value = '';
  }
  if (input.id === 'message-images') {
    const files = [...input.files];
    input.value = '';
    insertDraftImages(form, draftFor(state.list.id), files);
  }
});

function insertDraftImages(form, draft, files, position) {
  if (!files.length || state.busy) return;
  run(() => {
    if (files.length + draft.inlineImages.size > maxMessageImages) {
      throw new Error(`Insert up to ${maxMessageImages} images per message.`);
    }
    const entries = files.map(file => ({
      key: crypto.randomUUID(), file, name: file.name, size: file.size, format: preferredFormat(file.type, file.name)
    }));
    draft.attachments.push(...entries);
    const key = entries[0].key;
    draft.selectedImage = key;
    editorModule.insertImages(messageEditor, entries.map(imageKey), position);
    messageEditor.commands.focus(undefined, { scrollIntoView: false });
    const anchor = form.querySelector(`#inline-image-${key}`);
    if (anchor) showImageMenu(form, draft, anchor, key, undefined, true);
  }, form);
}

async function saveImageSettings(button, draft) {
  const form = button.form;
  const fields = form.elements;
  const key = draft.selectedImage;
  const file = activeImages(draft).find(file => imageKey(file) === key);
  if (!file) return;
  const href = messageLink(fields.imageHref.value);
  if (fields.imageHref.value.trim() && !href) {
    fields.imageHref.focus();
    throw new Error('Enter a full image link beginning with https://, http://, or mailto:.');
  }
  if (fields.imageDimension.value !== 'auto' && !fields.imageSize.reportValidity()) return;
  const settings = { alignment: fields.imageAlignment.value, wrap: fields.imageWrap.checked,
    dimension: fields.imageDimension.value, size: fields.imageSize.value, alt: fields.imageAlt.value, href };
  const format = fields.imageFormat.value;
  const menu = form.querySelector('#message-image-menu');
  button.disabled = true;
  say('Optimizing image…', true);
  try {
    await prepareDraftImage(draft, file, format);
    file.format = format;
    editorModule.changeImage(messageEditor, key, { ...settings, revision: crypto.randomUUID() });
    await flushDraftSave();
    menu.hidePopover();
    messageEditor.commands.focus(undefined, { scrollIntoView: false });
    say('Image saved.');
  } finally {
    button.disabled = false;
    if (menu.matches(':popover-open')) {
      say('');
      button.focus({ preventScroll: true });
    }
  }
}

async function createMailing(draft, listId, recipientIds) {
  const data = new FormData();
  const proofs = [];
  const images = activeImages(draft);
  const reused = images.filter(reuseSavedImage);
  const uploaded = images.filter(file => !reuseSavedImage(file));
  const ordered = [...reused, ...uploaded];
  const positions = new Map(ordered.map((file, index) => [imageKey(file), String(index)]));
  const markup = messageTemplate(draft.html);
  for (const image of markup.content.querySelectorAll('img[data-image]')) {
    const position = positions.get(image.dataset.image);
    if (position === undefined) throw new Error('An inline image is missing. Remove it or insert the image again.');
    image.dataset.image = position;
  }
  for (const file of uploaded) {
    const prepared = reviewedUpload(file);
    if (!prepared) throw new Error('Review the images before sending.');
    data.append('images', prepared.file);
    proofs.push(prepared.proof);
  }
  data.set('message', JSON.stringify({
    id: draft.id, list_id: listId, subject: draft.subject, html: markup.innerHTML,
    image_proofs: proofs, attachment_ids: reused.map(file => file.id), recipient_ids: recipientIds
  }));
  return api('create-mailing', { data });
}

body.addEventListener('click', event => {
  const link = event.target.closest('a[href^="/#"]');
  if (link) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const [listId, view, id] = link.hash.slice(1).split('/');
    run(async () => {
      if (listId === 'addresses') showAddresses(true);
      else if (listId === 'owner') await loadOwnerPage(view, Number(id ?? 0), true);
      else if (view === 'activity' && id) await showMailing(id);
      else await loadList(listId, view, true);
    });
    return;
  }
  const tab = event.target.closest('button[role="tab"][aria-controls="list-panel"]');
  if (tab) {
    run(() => openView(tab.id.slice('tab-'.length)));
    return;
  }
  const button = event.target.closest('button[type="button"][id^="command-"]');
  if (!button) return;
  const [action, id] = button.id.slice('command-'.length).split('--');
  if (action === 'list-team' || action === 'share-signup') {
    if (state.busy || !state.list?.can_manage) return;
    if (action === 'list-team') listTeamDialog(state.list, button);
    else if (state.list.signup_url) shareDialog(state.list, button);
    return;
  }
  if (action === 'save-image') {
    const form = button.form;
    run(() => saveImageSettings(button, draftFor(state.list.id)), form, form.querySelector('#image-settings-error'));
    return;
  }
  run(async () => {
    const recipient = state.list?.recipients.find(item => item.id === id);
    if (action === 'cancel-dialog') dialog.close();
    if (action === 'addresses') showAddresses(true);
    if (action === 'new-list') {
      if (state.overview.senders.length && state.overview.forwarders.length) listDialog();
      else {
        if (state.user?.role === 'owner') showAddresses(true);
        say('An app owner needs to configure a From mailbox and a Reply-to forwarder before you can create a list.');
      }
    }
    if (action === 'edit-list') listDialog(state.list);
    if (action === 'duplicate-list') {
      const { id: copy } = await api('duplicate-list', { data: { id: state.list.id } });
      state.overview = await api('overview');
      await loadList(copy, 'recipients', true);
      say('Private copy created.');
    }
    if (action === 'delete-list') confirmChange('Delete this list?',
      `Delete ${state.list.name}, its memberships, messages, and delivery history?`, 'delete-list', 'Delete list');
    if (action === 'invite-admin') adminInviteDialog();
    if (action === 'promote-member') {
      const member = selectedMember(state.section === 'owner' ? 'owner' : 'recipients');
      if (member) adminInviteDialog(member);
    }
    if (action === 'resend-admin') {
      const account = state.ownerData.admins.find(item => item.id === id);
      await api('invite-admin', { data: { name: account.name, email: account.email } });
      await refreshOwner();
      say('Administrator invitation sent.');
    }
    if (action === 'remove-admin') {
      const account = state.ownerData.admins.find(item => item.id === id);
      openDialog('Remove administrator?', `<form class="${formStack}" id="form-remove-admin">
        <input type="hidden" name="id" value="${escape(id)}"><p class="wrap-anywhere">Remove ${escape(account.name)}’s access? Any lists they administer will be assigned to the app owner.</p>
        ${alertLine}<footer class="${actions}">${cancelButton()}<button class="${danger}" type="submit">Remove administrator</button></footer>
      </form>`);
    }
    if (action === 'export-backup') downloadBlob(await api('export-backup', { file: true }), 'seshets-lists-backup.json');
    if (action === 'purge-database') purgeDatabaseDialog();
    if (action === 'export-recovery-log') downloadBlob(await api('export-recovery-log', { file: true }), 'seshets-lists-recovery-log.json');
    if (action === 'select-all' || action === 'clear-selection') {
      const selection = id === 'recipients' ? recipientSelection : ownerSelection;
      selection.clear();
      if (action === 'select-all') {
        for (const checkbox of selectionInputs(id)) selection.add(checkbox.value);
      }
      syncSelection(id);
    }
    if (action === 'owner-edit-lists') await ownerBulkListsDialog();
    if (action === 'owner-delete-lists') confirmChange('Delete selected lists?',
      `Delete ${ownerSelection.size} lists and their memberships, messages, and delivery history?`, 'owner-delete-lists', 'Delete selected lists');
    if (action === 'owner-purge-recipients') confirmChange('Remove selected recipients?',
      `Remove ${ownerSelection.size} recipient addresses from all lists and delete their memberships?`, 'owner-purge-recipients', 'Remove from all lists');
    if (action === 'owner-add-to-list') await ownerAddRecipientsDialog();
    if (action === 'copy-signup') {
      const input = dialog.querySelector('#share-link');
      try {
        await navigator.clipboard.writeText(input.value);
        dialog.querySelector('#copy-status').textContent = 'Signup link copied.';
        button.textContent = 'Copied';
      } catch {
        input.focus();
        input.select();
      }
    }
    if (action === 'add-recipient') inviteDialog();
    if (action === 'import-recipients') importRecipientsDialog();
    if (action === 'reinvite' && recipient) inviteDialog(recipient);
    if (action === 'approve-membership' && recipient?.status === 'pending' && state.user.role === 'owner') {
      await api('approve-membership', { data: { list_id: state.list.id, id: recipient.id } });
      await refreshList('recipients');
      body.querySelector('#list-panel')?.focus();
      say(`Membership approved for ${recipient.email}.`);
    }
    if (action === 'resend-promotion' && recipient) {
      await api('resend-promotion', { data: { list_id: state.list.id, recipient_id: recipient.id } });
      say('Administrator invitation sent.');
    }
    if (action === 'remove' && recipient) removeDialog(recipient);
    if (action === 'bulk-remove') confirmChange('Remove selected recipients?',
      `Remove ${recipientSelection.size} recipients from ${state.list.name}? Their other memberships stay in place.`, 'bulk-remove', 'Remove selected recipients');
    if (action === 'bulk-invite') {
      const pending = selectedPendingRecipients();
      if (!pending.length) throw new Error('Select pending recipients to send invitations.');
      const failures = [];
      let accepted = 0;
      for (const item of pending) {
        say(`Sending invitation ${accepted + failures.length + 1} of ${pending.length}…`, true);
        try {
          await api('invite', { data: { list_id: state.list.id, email: item.email } });
          accepted++;
        } catch (error) {
          if (error.status === 401 || error.status === 403) throw error;
          failures.push(error.message);
          if (error.status === 429) break;
        }
      }
      await refreshList('recipients');
      body.querySelector('#list-panel')?.focus();
      say(`${accepted} of ${pending.length} invitations accepted by ${deliveryProvider()}.${failures.length ? ` ${failures[0]}` : ''}`);
    }
    if (action === 'download-attachment') await downloadAttachment(id);
    if (action === 'copy-mailing') {
      await openView('compose', copyMessageDraft(state.mailing));
      body.querySelector('[name="subject"]').focus();
    }
    if (action === 'detach-image') {
      editorModule.changeImage(messageEditor, draftFor(state.list.id).selectedImage);
      messageEditor.commands.focus(undefined, { scrollIntoView: false });
      say('Image removed.');
    }
    if (action === 'resume') {
      await api('resume-mailing', { data: { id } });
      await showQueuedMailing(id);
    }
    if (action === 'logout') {
      await api('logout', { data: {} });
      say('');
      showLogin('', true);
    }
  });
});

dialog.addEventListener('cancel', event => {
  if (state.busy) event.preventDefault();
});

body.addEventListener('submit', event => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  if (form.method === 'dialog') {
    if (state.busy) event.preventDefault();
    return;
  }
  const id = form.getAttribute('id');
  if (!id?.startsWith('form-')) return;
  const action = id.slice('form-'.length);
  event.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  run(async () => {
    if (action === 'login') {
      const session = await api('login', { data });
      adminToken = session.token;
      sessionStorage.setItem(sessionKey, adminToken);
      await refreshDashboard();
      focusHeading();
    }
    if (action === 'admin-account') {
      const session = await api('admin-account', { data: { token, password: data.password } });
      adminToken = session.token;
      sessionStorage.setItem(sessionKey, adminToken);
      history.replaceState(null, '', '/');
      await refreshDashboard();
      focusHeading();
    }
    if (action === 'reset-admin-password') {
      const { preview_mail: preview } = await api('reset-admin-password', { data });
      const instructions = preview
        ? 'If an invited admin has already set a password for this email, open the reset link from the mail preview in the server log.'
        : 'If an invited admin has already set a password for this email, they’ll receive a password reset link by email.';
      publicCard(preview ? 'Check the mail preview' : 'Check your inbox',
        `<p class="text-slate">${instructions}</p>${ownerPasswordHelp()}<p><a class="${textLink}" href="/">Back to sign in</a></p>`, true);
    }
    if (action === 'confirm') {
      const info = await loadConfirmation();
      if (info.status === 'approved') return showConfirmation(info, true);
      const outcome = await api('confirm', { data: { token } });
      showConfirmation({ ...info, ...outcome }, true);
    }
    if (action === 'unsubscribe') {
      showUnsubscribe(await api('unsubscribe', { data: { token, scope: event.submitter?.value ?? 'list' } }), true);
    }
    if (action === 'subscribe') {
      await api('subscribe', { data: { list_id: signupListId, email: data.email } });
      publicCard('Check your inbox', '<p class="text-slate">If the address is eligible, you’ll receive an email with a link to confirm your subscription.</p>', true);
    }
    if (action === 'save-list') {
      const { id } = await api('save-list', { data: { ...data, public_signup: form.elements.public_signup.checked } });
      dialog.close();
      state.overview = await api('overview');
      await loadList(id, 'recipients', true);
      say(data.id ? 'List settings saved.' : 'Mailing list created.');
    }
    if (action === 'save-list-team') {
      const payload = { id: state.list.id, coadmins: new FormData(form).getAll('coadmins') };
      if (Object.hasOwn(data, 'admin_id')) payload.admin_id = data.admin_id === 'owner' ? null : data.admin_id;
      await api('save-list-team', { data: payload });
      dialog.close();
      await refreshList();
      focusHeading();
      say('List admins updated.');
    }
    if (action === 'delete-list') {
      await api('delete-list', { data: { id: state.list.id } });
      await discardDraft(state.list.id);
      dialog.close();
      await refreshDashboard();
      focusHeading();
      say('List deleted.');
    }
    if (action === 'invite-admin') {
      await api('invite-admin', { data });
      dialog.close();
      await refreshOwner('admins');
      say('Administrator invitation sent.');
    }
    if (action === 'promote-member') {
      const scope = data.list_id ? 'recipients' : 'owner';
      const member = selectedRecipient(scope);
      try {
        await api('promote-member', { data });
      } catch (error) {
        if (data.list_id && error.status === 503) {
          await loadList(data.list_id);
          const retry = document.getElementById(`command-resend-promotion--${data.recipient_id}`);
          if (retry) {
            dialog.close();
            retry.focus();
          }
        }
        throw error;
      }
      dialog.close();
      if (data.list_id) await loadList(data.list_id);
      else {
        if (member) member.has_admin_account = true;
        ownerSelection.clear();
        syncSelection(scope);
      }
      body.querySelector(scope === 'owner' ? '#command-select-all--owner' : '#list-panel')?.focus();
      say(data.list_id ? 'Co-admin invitation sent.' : 'Administrator invitation sent.');
    }
    if (action === 'remove-admin') {
      await api('remove-admin', { data });
      dialog.close();
      await refreshOwner('admins');
      say('Administrator removed.');
    }
    if (action === 'coowner') {
      await api('set-coowner', { data: { admin_id: data.admin_id === 'owner' ? null : data.admin_id } });
      await refreshOwner('admins');
      say('Co-owner updated.');
    }
    if (action === 'restore-backup') {
      const progress = form.querySelector('output');
      try {
        const { restored } = await restoreBackupFile(data.backup, progress);
        await refreshOwner('lists');
        say(`Restored ${restored.lists} lists, ${restored.recipients} memberships, and ${restored.mailings} mailings.`);
      } finally {
        progress.value = '';
      }
    }
    if (action === 'purge-database') {
      form.elements.password.value = '';
      await api('purge-database', { data });
      cancelDraftSave();
      drafts.clear();
      clearDraftEdits();
      await clearStoredDrafts().catch(() => {});
      recipientSelection.clear();
      state.list = null;
      dialog.close();
      await refreshOwner('backup');
      say('Database purged.');
    }
    if (action === 'owner-edit-lists' || action === 'owner-delete-lists') {
      const payload = { ids: [...ownerSelection], operation: action === 'owner-edit-lists' ? 'update' : 'delete' };
      if (data.sender_email) payload.sender_email = data.sender_email;
      if (data.reply_to) payload.reply_to = data.reply_to;
      if (data.public_signup) payload.public_signup = data.public_signup === 'true';
      if (data.admin_id) payload.admin_id = data.admin_id === 'owner' ? null : data.admin_id;
      const result = await api('bulk-lists', { data: payload });
      if (result.removed) await Promise.all([...ownerSelection].map(discardDraft));
      dialog.close();
      await refreshOwner('lists');
      say(result.removed ? `${result.removed} lists deleted.` : `${result.updated} lists updated.`);
    }
    if (action === 'owner-purge-recipients') {
      const result = await api('purge-recipients', { data: { ids: [...ownerSelection] } });
      dialog.close();
      await refreshOwner('recipients');
      say(`${result.removed} recipient addresses removed.`);
    }
    if (action === 'import-recipients' || action === 'owner-add-to-list') {
      const fromOwnerTable = action === 'owner-add-to-list';
      const emails = fromOwnerTable ? state.ownerData.recipients.filter(item => ownerSelection.has(item.id)).map(item => item.email).join(',') : data.emails;
      const result = await api('import-recipients', { data: { list_id: fromOwnerTable ? data.list_id : state.list.id, emails } });
      dialog.close();
      if (fromOwnerTable) await refreshOwner('recipients');
      else {
        await refreshList('recipients');
        body.querySelector('#list-panel')?.focus();
      }
      say(`${result.added} pending memberships added. ${result.existing} addresses were already on the list.${result.inactive ? ` ${result.inactive} added with sending turned off.` : ''}`);
    }
    if (action === 'bulk-remove') {
      const result = await api('bulk-remove-recipients', { data: { list_id: state.list.id, ids: [...recipientSelection] } });
      dialog.close();
      await refreshList('recipients');
      body.querySelector('#list-panel')?.focus();
      say(`${result.removed} recipients removed from this list.`);
    }
    if (action === 'invite') {
      try {
        await api('invite', { data: { ...data, list_id: state.list.id } });
      } catch (error) {
        await refreshList();
        throw error;
      }
      dialog.close();
      await refreshList();
      body.querySelector('#list-panel').focus();
      say(`Invitation accepted by ${deliveryProvider()}.`);
    }
    if (action === 'remove-recipient') {
      await api('remove-recipient', { data: { ...data, list_id: state.list.id } });
      dialog.close();
      await refreshList();
      body.querySelector('#list-panel').focus();
      say('Recipient removed.');
    }
    if (action === 'compose') {
      const draft = draftFor(state.list.id);
      const invalidLink = [...draft.inlineImages].find(([, image]) => image.href.trim() && !messageLink(image.href));
      if (invalidLink) {
        const anchor = form.querySelector(`#inline-image-${invalidLink[0]}`);
        showImageMenu(form, draft, anchor, invalidLink[0], undefined, true);
        form.querySelector('#image-settings-error').textContent = 'Enter a full image link beginning with https://, http://, or mailto:.';
        form.elements.imageHref.focus();
        return;
      }
      if (!messageEditor.getText().trim() && !draft.inlineImages.size) {
        messageEditor.commands.focus();
        throw new Error('Enter a message before reviewing.');
      }
      const html = messageEditor.getHTML();
      if (new TextEncoder().encode(html).byteLength > maxMessageHtmlBytes) {
        throw new Error('The formatted message is too large. Shorten it or paste text without formatting.');
      }
      draft.subject = data.subject;
      draft.html = html;
      draft.id ??= crypto.randomUUID();
      const pending = activeImages(draft).filter(file => !reuseSavedImage(file) && !reviewedUpload(file));
      const review = form.querySelector('button[type="submit"]');
      if (pending.length) form.inert = true;
      try {
        for (const [index, file] of pending.entries()) {
          say(`Optimizing image ${index + 1} of ${pending.length}…`, true);
          await prepareDraftImage(draft, file);
        }
      } finally {
        queueDraftSave(state.list.id, draft);
        await flushDraftSave();
        if (pending.length) {
          form.inert = false;
          review.focus({ preventScroll: true });
          say('');
        }
      }
      state.list = await api('list', { params: { id: state.list.id } });
      if (!state.list.can_manage) throw new Error('This mailing list is read-only for your account.');
      reviewDialog(draft);
    }
    if (action === 'send-mailing') {
      const draft = draftFor(state.list.id);
      const recipientIds = new FormData(form).getAll('send-recipient');
      const recipients = form.querySelector('#send-recipient-selection');
      recipients.disabled = true;
      let id;
      try {
        ({ id } = await createMailing(draft, state.list.id, recipientIds));
      } finally {
        recipients.disabled = false;
      }
      await discardDraft(state.list.id);
      dialog.close();
      await showQueuedMailing(id);
    }
  }, form);
});

try {
  if (publicAction === 'subscribe') {
    showSignup(await api('subscribe', { params: { list: signupListId ?? '' } }));
  } else if (publicAction === 'confirm') {
    showConfirmation(await loadConfirmation());
  } else if (publicAction === 'unsubscribe') {
    showUnsubscribe(token ? await api('unsubscribe', { params: { token } }) : null);
  } else if (publicAction === 'admin-account') {
    showAdminAccount(await api('admin-account', { params: { token: token ?? '' } }));
  } else if (publicAction === 'reset-admin-password') {
    showPasswordReset();
  } else {
    const session = await api('session');
    if (session.signed_in) await refreshDashboard();
    else showLogin();
  }
} catch (error) {
  if (publicAction === 'unsubscribe') {
    publicCard('Privacy and unsubscribe', `${privacyNotice}<p class="text-oxblood">${escape(error.message)}</p>`);
  } else if (['subscribe', 'confirm', 'admin-account'].includes(publicAction)) {
    publicCard('Link unavailable', `<p class="text-slate">${escape(error.message)}</p>${publicAction === 'admin-account' ? `<p><a class="${textLink}" href="/">Back to sign in</a></p>` : ''}`);
  } else {
    showLogin(error.message);
  }
}
