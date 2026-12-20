const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escape = (value = '') => String(value ?? '').replace(/[&<>"']/g, (character) => {
    const { [character]: replacement = character } = entities;

    return replacement;
});
export const brand = `<p class="flex items-center gap-3.5">
  <img class="size-11 shrink-0 object-contain sm:size-12" src="/favicon.ico" alt="" width="48" height="48">
  <span class="font-display text-[1.375rem] leading-none tracking-tight text-ink sm:text-2xl">Seshet's Lists</span>
</p>`;
export const plus = '<span class="text-lg leading-none" aria-hidden="true">+</span>';
export const mailIcon = `<svg class="size-5 shrink-0" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
  stroke-linejoin="round">
  <rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>
</svg>`;
export const approveIcon = `<svg class="size-5 shrink-0" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
  stroke-linecap="round" stroke-linejoin="round">
  <circle cx="12" cy="12" r="9"/><path d="m8 12 2.5 2.5L16 9"/>
</svg>`;
export const trashIcon = `<svg class="size-5 shrink-0" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
  stroke-linecap="round" stroke-linejoin="round">
  <path d="M4 6h16M9 6V4h6v2M6 6v13a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V6M10 10v6m4-6v6"/>
</svg>`;
const controlBase = [
    'inline-flex min-h-11 items-center justify-center rounded-md py-2 text-center text-sm leading-snug',
    'font-semibold transition-colors motion-reduce:transition-none disabled:cursor-not-allowed',
    'disabled:border-mist disabled:bg-mist disabled:text-slate aria-disabled:cursor-wait',
    'aria-disabled:opacity-75'
].join(' ');
const control = `${controlBase} gap-2 px-3.5`;
const rowControl = `${controlBase} min-w-11 gap-1 px-2 whitespace-nowrap`;
export const primary = `${control} border border-transparent bg-ruby text-white hover:bg-oxblood`;
export const secondary = `${control} border border-control bg-paper text-ink hover:border-ink hover:bg-parchment`;
const quietTone = 'text-slate hover:bg-parchment hover:text-ink';
const dangerTone = 'text-oxblood hover:bg-blush';
export const quiet = `${control} ${quietTone}`;
export const danger = `${control} ${dangerTone}`;
export const inviteAction = `${rowControl} ${quietTone}`;
export const approveAction = `${rowControl} text-leaf hover:bg-dew`;
export const removeAction = `${rowControl} ${dangerTone}`;
export const navItem = [
    'flex min-h-11 items-center gap-2 rounded-md px-3 py-2 text-sm font-semibold text-slate',
    'hover:bg-parchment hover:text-ink aria-[current=page]:bg-parchment aria-[current=page]:text-oxblood'
].join(' ');
export const titleStyle = 'font-display text-4xl leading-[1.08] tracking-[-0.045em] text-pretty wrap-break-word sm:text-5xl lg:text-6xl';
export const sectionTitle = 'font-display text-2xl leading-tight tracking-tight sm:text-[1.75rem]';
export const subtitle = 'mt-3 max-w-prose wrap-break-word leading-relaxed text-slate';
export const field = 'grid min-w-0 gap-1.5 text-sm font-semibold';
export const input = 'min-h-11 w-full min-w-0 rounded-md border border-control bg-paper px-3 py-2 text-base font-normal text-ink';
export const formStack = 'grid gap-4';
export const actions = 'flex flex-wrap items-center justify-end gap-2';
export const help = 'text-sm leading-relaxed text-slate';
export const textLink = 'font-medium text-oxblood underline decoration-1 underline-offset-4 hover:text-ruby';
export const notice = 'mt-6 rounded-lg border border-goldenrod bg-parchment px-4 py-3 text-sm leading-relaxed text-bronze';
export const panel = 'overflow-hidden rounded-xl border border-line bg-paper shadow-sheet';
export const panelHeader = 'flex flex-wrap items-start justify-between gap-4 px-5 py-5 sm:px-6';
export const emptyText = 'border-t border-line px-5 py-7 text-slate sm:px-6';
const tableRegion = 'overflow-x-auto border-t border-line focus-visible:outline-offset-[-3px]';
export const tableHead = 'bg-canvas text-left text-xs font-semibold text-slate [&_th]:px-4 [&_th]:py-3 [&_tr>th:first-child]:pl-5 sm:[&_tr>th:first-child]:pl-6';
export const tableBody = [
    'divide-y divide-line text-left text-sm [&_td]:px-4 [&_td]:py-3 [&_td]:align-middle',
    '[&_th]:px-4 [&_th]:py-3 [&_th]:align-middle [&_tr>:first-child]:pl-5 sm:[&_tr>:first-child]:pl-6'
].join(' ');
const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const timeFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export const date = value => dateFormatter.format(new Date(value * 1000));
export const dateTime = (value = 0) => value ? `<time datetime="${new Date(value * 1000).toISOString()}">${timeFormatter.format(new Date(value * 1000))}</time>` : '—';
export const richText = [
    'wrap-anywhere leading-relaxed [&_a]:text-oxblood [&_a]:underline [&_blockquote]:my-3',
    '[&_blockquote]:border-s-2 [&_blockquote]:border-goldenrod [&_blockquote]:ps-3 [&_h2]:my-3',
    '[&_h2]:font-display [&_h2]:text-2xl [&_h3]:my-2 [&_h3]:font-display [&_h3]:text-xl [&_ol]:my-2',
    '[&_ol]:list-decimal [&_ol]:ps-6 [&_p+p]:mt-2 [&_ul]:my-2 [&_ul]:list-disc [&_ul]:ps-6'
].join(' ');
export const formatButton = `${rowControl} ${quietTone} cursor-pointer aria-pressed:bg-parchment aria-pressed:text-oxblood`;
export const activityRoute = (listId = '', id = '') => `#${listId}/activity${id ? `/${id}` : ''}`;
export const listRoute = (id = '', view = '') => `#${id}${view === 'activity' || view === 'compose' ? `/${view}` : ''}`;
export const dashboardLayout = 'grid content-start items-start gap-y-6 pb-14 sm:gap-y-9 lg:grid-cols-[minmax(2rem,1fr)_13rem_2.5rem_minmax(0,60.5rem)_minmax(2rem,1fr)] lg:gap-y-12'.split(' ');
export const menuStrip = 'flex h-16 min-w-0 items-start gap-2 overflow-x-auto overflow-y-hidden px-1 pt-1 whitespace-nowrap [scrollbar-width:thin] [&>li]:shrink-0';

export const heading = (title) => {
    return `<h1 tabindex="-1" class="${titleStyle} focus-visible:outline-none">${escape(title)}</h1>`;
};

const recordTableBody = [
    'text-left text-sm max-lg:grid max-lg:gap-3 max-lg:bg-canvas max-lg:p-3',
    'max-lg:*:grid max-lg:*:grid-cols-2 max-lg:*:items-start max-lg:*:gap-x-3 max-lg:*:gap-y-2.5',
    'max-lg:*:rounded-lg max-lg:*:border max-lg:*:border-line max-lg:*:bg-paper max-lg:*:p-3.5',
    'max-lg:[&_:is(th,td)]:min-w-0 max-lg:[&_th]:col-span-full max-lg:[&_th]:font-semibold',
    'lg:divide-y lg:divide-line lg:[&_:is(th,td)]:px-4 lg:[&_:is(th,td)]:py-3',
    'lg:[&_:is(th,td)]:align-middle lg:[&_tr>:first-child]:pl-6'
].join(' ');

export const recordPicker = 'max-lg:z-10 max-lg:col-start-1 max-lg:row-start-1 max-lg:justify-self-start max-lg:[&>label]:size-11';
export const selectableRecordTitle = 'max-lg:row-start-1 max-lg:self-center max-lg:ps-12';
export const recordActions = 'max-lg:col-span-full max-lg:border-t max-lg:border-line max-lg:pt-1';
export const recordLabel = label => `<span class="block text-xs font-semibold text-slate lg:hidden" aria-hidden="true">${label}</span>`;

export const scrollTable = (title, headers, rows, width = 'lg:min-w-[25rem]') => {
    return `<div class="${tableRegion}" role="region" aria-label="${title} table" tabindex="0">
    <table class="w-full max-lg:block ${width}" role="table">
      <caption class="sr-only">${title}</caption>
      <thead class="${tableHead} max-lg:sr-only" role="rowgroup">
        <tr role="row">${headers.map(label => `<th scope="col" role="columnheader">${label}</th>`).join('')}</tr>
      </thead>
      <tbody class="${recordTableBody}" role="rowgroup">${rows}</tbody>
    </table>
  </div>`;
};

export const activeCountLabel = (count, limit) => count > limit ? `${limit}+` : count;

export const alertText = 'text-sm leading-relaxed text-oxblood empty:sr-only';
export const alertLine = `<p class="${alertText}" role="alert"></p>`;

export const dialogFormActions = (label, { autofocus = true, tone = primary, disabled = false, before = '' } = {}) => `
    ${alertLine}<footer class="${actions}">${before}
      <button class="${secondary}" type="button" id="command-cancel-dialog"${autofocus ? ' autofocus' : ''}>Cancel</button>
      <button class="${tone}" type="submit"${disabled ? ' disabled' : ''}>${escape(label)}</button>
    </footer>`;

export const tabPanel = view => `id="list-panel" role="tabpanel" aria-labelledby="tab-${view}" tabindex="0"`;

const deliveryStatuses = {
    confirmed: ['Confirmed', 'bg-dew text-leaf'],
    pending: ['Pending', 'bg-parchment text-bronze'],
    queued: ['Queued', 'bg-parchment text-bronze'],
    retry_scheduled: ['Retry scheduled', 'bg-parchment text-bronze'],
    deferred: ['Deferred', 'bg-parchment text-bronze'],
    cancelled: ['Cancelled', 'bg-mist text-slate'],
    preview: ['Preview only', 'bg-mist text-slate'],
    sending: ['Sending', 'bg-parchment text-bronze'],
    accepted: ['Accepted by SMTP', 'bg-dew text-leaf'],
    notice_failed: ['Delivery failed', 'bg-blush text-oxblood'],
    notice_delayed: ['Delivery delayed', 'bg-parchment text-bronze'],
    notice_delivered: ['Reported delivered', 'bg-dew text-leaf'],
    failed: ['Failed', 'bg-blush text-oxblood'],
    unknown: ['Outcome unknown', 'bg-blush text-oxblood'],
    skipped: ['Skipped', 'bg-mist text-slate']
};

export const pill = (status = '') => {
    const { [status]: [label = status, color = 'bg-mist text-slate'] = [] } = deliveryStatuses;

    return `<span class="inline-block rounded-full px-2.5 py-1 text-xs font-semibold ${color}">${escape(label)}</span>`;
};

export const legacyMarkup = (text = '') => {
    return escape(text).split(/\r?\n\r?\n/).map(paragraph => `<p>${paragraph.replace(/\r?\n/g, '<br>')}</p>`).join('');
};
