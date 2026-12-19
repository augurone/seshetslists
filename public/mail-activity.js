import { apiGet } from './controller-state.js';
import { replaceNode, missingHandler } from './dom.js';
import { mailingPath, mailingsPath } from './requests.js';
import {
    activityRoute, dateTime, emptyText, escape, help, notice, panel, panelHeader, pill, recordActions, recordLabel, scrollTable, secondary, sectionTitle, tableBody,
    tableHead, tabPanel, textLink
} from './ui.js';

export const loadArchivePage = (listId, cursor = '') => apiGet(mailingsPath(listId), cursor ? { cursor } : {});

const loadArchiveDetails = async (id, listId, params) => {
    const path = mailingPath(listId, id);
    const [detail = {}, { deliveries = [] } = {}] = await Promise.all([apiGet(path, params), apiGet(`${path}/deliveries`)]);

    return { ...detail, deliveries };
};

export const loadArchiveMailing = async (id, listId) => {
    const { rendered: { html = '', text: body = '' } = {}, assets = [], ...mailing } = await loadArchiveDetails(id, listId, { rendered: '1' });
    const attachments = assets.map(file => ({ ...file, list_id: listId, mailing_id: id }));

    return { ...mailing, html, body, attachments };
};

export const loadArchiveReport = (id, listId) => loadArchiveDetails(id, listId, { summary: '1' });

const outcomes = ({ accepted = 0, remaining = 0, failed = 0, unknown = 0, skipped = 0 } = {}) => [
    ['Accepted', accepted], ['Remaining', remaining], ['Failed', failed], ['Unknown', unknown], ['Skipped', skipped]
];

const canResume = ({ remaining = 0, state = '', notice: message = '' } = {}) => {
    if (!remaining) return false;

    return ['awaiting_queue', 'paused'].includes(state) || (state === 'queued' && !message);
};

const reportNotice = ({ notice: message = '', state = '' } = {}) => {
    if (message) return message;

    if (state === 'paused') return 'A delivery outcome is unknown. Check the sending mailbox before sending that copy again.';

    return state === 'awaiting_queue' ? 'The mailing is saved and waiting to be queued. If it stays here, use Resume sending.' : '';
};

const activityRow = ({ id = '', subject = '', accepted = 0, remaining = 0, notice: message = '', created_at: created = 0, ...rest } = {}, listId, actions) => {
    const label = escape(subject);
    const activity = outcomes({ accepted, remaining, ...rest });
    const counts = activity.filter(([name = '', count = 0] = []) => name === 'Accepted' || count)
        .map(([name = '', count = 0] = []) => `${count} ${name.toLowerCase()}`);
    const link = `<a class="${textLink} inline-flex min-h-6 items-center" href="/${activityRoute(listId, escape(id))}">${label}</a>`;
    const status = reportNotice({ notice: message, ...rest });
    const note = status ? `<small class="mt-1 block text-xs font-normal text-slate">${escape(status)}</small>` : '';
    const resume = canResume({ remaining, notice: message, ...rest });
    const command = resume ? `<button class="${secondary}" type="button" id="command-resume--${escape(id)}" aria-label="Resume ${label}">Resume</button>` : '—';

    const controls = actions ? `<td role="cell" class="${recordActions}${resume ? '' : ' max-lg:sr-only'}">${command}</td>` : '';

    return `<tr role="row"><th scope="row" role="rowheader" class="wrap-anywhere font-semibold lg:w-2/5">${link}${note}</th>
      <td class="text-slate" role="cell">${recordLabel('Created')}${dateTime(created)}</td>
      <td class="text-xs text-slate" role="cell">${recordLabel('Delivery')}${counts.join(' · ')}</td>${controls}</tr>`;
};

export const activityView = ({ id = '', name = '', mailings = [], next_cursor: cursor = '' } = {}) => {
    const actions = mailings.some(canResume);
    const columns = ['Subject', 'Created', 'Delivery', ...(actions ? ['Actions'] : [])];
    const rows = mailings.map(mailing => activityRow(mailing, id, actions));
    const content = rows.length ? scrollTable(`Messages sent to ${escape(name)}`, columns, rows.join(''))
        : `<p class="${emptyText}">Messages you send to this list will appear here.</p>`;

    return `<section ${tabPanel('activity')} class="${panel} mt-5">
        <header class="${panelHeader}"><h2 id="mailing-activity-title" tabindex="-1" class="${sectionTitle}">Mailing activity</h2></header>
        ${content}
        ${cursor ? `<footer class="px-5 py-4"><button type="button" class="${secondary}" id="command-earlier-mailings">Load earlier mailings</button></footer>` : ''}
    </section>`;
};

export const deliveryReport = (mailing = {}) => {
    const { id = '', total = 0, deliveries = [] } = mailing;
    const counts = outcomes(mailing);
    const message = reportNotice(mailing);
    const rows = deliveries.map(({ email = 'Removed recipient', status = '' } = {}) => `<tr>
        <th scope="row" class="wrap-anywhere font-normal">${escape(email ?? 'Removed recipient')}</th><td>${pill(status)}</td></tr>`);

    return `<section id="delivery-report" class="${panel} mt-5" aria-labelledby="delivery-report-title">
    <header class="${panelHeader}">
      <hgroup><h2 id="delivery-report-title" tabindex="-1" class="${sectionTitle}">Delivery report</h2><p class="${help} mt-1">${total} ${total === 1 ? 'recipient' : 'recipients'}</p></hgroup>
      ${canResume(mailing) ? `<button class="${secondary}" type="button" id="command-resume--${escape(id)}">Resume sending</button>` : ''}
    </header>
    <dl class="grid grid-cols-2 gap-x-5 gap-y-3 px-5 pb-4 sm:grid-cols-5 sm:px-6">
      ${counts.map(([name = '', count = 0] = []) => `<div><dt class="text-xs font-semibold text-slate">${name}</dt><dd class="font-display text-2xl tabular-nums">${count}</dd></div>`).join('')}
    </dl>
    ${message ? `<p class="${notice} mx-5 mt-0 mb-4 sm:mx-6">${escape(message)}</p>` : ''}
    <table class="w-full border-t border-line">
      <caption class="sr-only">Delivery outcomes by recipient</caption>
      <thead class="${tableHead}"><tr><th scope="col">Recipient</th><th scope="col">Status</th></tr></thead>
      <tbody class="${tableBody}">${rows.join('')}</tbody>
    </table>
  </section>`;
};

const refreshReport = (previous, updated) => {
    const report = document.getElementById('delivery-report');

    if (!report) return false;

    const next = deliveryReport(updated);

    if (next === deliveryReport(previous)) return true;

    const { activeElement = false } = document;
    const focused = activeElement && report.contains(activeElement);
    const { id = '' } = focused ? activeElement : {};

    replaceNode(report, next);

    if (!focused) return true;

    const restore = document.getElementById(id) ?? document.getElementById('delivery-report-title');

    if (restore) restore.focus({ preventScroll: true });

    return true;
};

export const pollDelivery = (mailing, { load = missingHandler('load'), check = missingHandler('check'), publish = missingHandler('publish'), notify = missingHandler('notify') } = {}, delay = 0) => {
    const { id = '', list_id: listId = '', remaining = 0, notice: message = '' } = mailing;

    if (!remaining || typeof load !== 'function' || typeof check !== 'function' || typeof publish !== 'function' || typeof notify !== 'function') return;

    const interval = delay || (message ? 15000 : 4000);
    const sync = async () => {
        const stage = check(mailing);

        if (stage === 'stale') return;

        const { hidden = false } = document;

        if (hidden || stage === 'busy') {
            pollDelivery(mailing, { load, check, publish, notify }, interval);

            return;
        }

        try {
            const updated = await load(id, listId);
            const current = check(mailing);

            if (current === 'stale') return;

            if (current === 'busy') {
                pollDelivery(mailing, { load, check, publish, notify }, interval);

                return;
            }

            if (!refreshReport(mailing, updated)) return;

            publish(updated);
            pollDelivery(updated, { load, check, publish, notify });
        } catch ({ status = 0, message: failure = '' }) {
            if (check(mailing) === 'stale') return;

            if ([401, 403, 404].includes(status)) {
                notify(failure);

                return;
            }

            pollDelivery(mailing, { load, check, publish, notify }, Math.min(interval * 2, 30000));
        }
    };

    setTimeout(() => { void sync(); }, interval);
};
