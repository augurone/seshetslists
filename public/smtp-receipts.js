import { smtpReceiptsPath } from './requests.js';
import { dateTime, escape, pill, recordLabel, scrollTable, textLink } from './ui.js';

export const receiptSearchLink = `<a class="${textLink} inline-flex min-h-11 items-center text-sm" href="/#owner/smtp-receipts">Search by Message-ID</a>`;
export const bounceLink = `<a class="${textLink} inline-flex min-h-11 items-center text-sm" href="/#owner/bounces">Bounces</a>`;

// Keep the lookup in memory so copied dashboard links never include a Message-ID.
export const loadReceiptSearch = async (get, value = '', offset = 0) => {
    if (typeof get !== 'function') throw new TypeError('A receipt search requires an API client.');

    const id = value.trim().replace(/^message-id\s*:\s*/i, '');

    if (!id) throw new Error('Enter a Message-ID.');

    const messageId = id.startsWith('<') || id.endsWith('>') ? id : `<${id}>`;
    const result = await get(smtpReceiptsPath, { message_id: messageId, offset });

    return { ...result, messageId };
};

export const bounceNotice = ({ action = '', received_at: received = 0, status_code: code = '', diagnostic = '' } = {}) => `${pill(`notice_${action}`)}
    <p class="mt-1 text-xs text-slate">Notice received ${dateTime(received)}</p>
    ${code ? `<code class="mt-1 block text-xs">${escape(code)}</code>` : ''}
    ${diagnostic ? `<p class="mt-1">${escape(diagnostic)}</p>` : ''}`;

export const smtpResult = ({
    status = '', detail = '', smtp_response: response = '', message_id: messageId = '', retry_at: retryAt = 0, bounce = false
} = {}) => `${pill(status)}
    ${status === 'retry_scheduled' && retryAt ? `<p class="mt-1">Next attempt ${dateTime(retryAt)}</p>` : ''}
    ${detail ? `<p class="mt-1">${escape(detail)}</p>` : ''}
    ${response ? `<code class="mt-1 block text-xs">${escape(response)}</code>` : ''}
    ${messageId ? `<p class="mt-1 text-xs text-slate">Message-ID <code>${escape(messageId)}</code></p>` : ''}
    ${bounce ? `<div class="mt-2 border-t border-line pt-2">${bounceNotice(bounce)}</div>` : ''}`;

const attemptHistory = (attempts) => {
    if (!attempts.length) return '—';

    const rows = attempts.map(({ attempted_at: attempted = 0, retry = false, ...result } = {}) => `<li class="py-2 first:pt-0 last:pb-0">
      <p class="mb-1 text-xs text-slate">${retry ? 'Retry · ' : ''}${dateTime(attempted)}</p>
      ${smtpResult(result)}
    </li>`);

    return `<ol role="list" class="divide-y divide-line">${rows.join('')}</ol>`;
};

export const deliveryTable = (deliveries, owner = false) => {
    const headers = ['Recipient', 'Status', ...(owner ? ['SMTP attempts · newest first'] : [])];
    const rows = deliveries.map(({ email = 'Removed recipient', status = '', attempts = [] } = {}) => `<tr role="row">
      <th scope="row" role="rowheader" class="wrap-anywhere font-normal">${escape(email ?? 'Removed recipient')}</th>
      <td role="cell">${recordLabel('Status')}${pill(status)}</td>
      ${owner ? `<td role="cell" class="wrap-anywhere max-lg:col-span-full lg:w-1/2">${recordLabel('SMTP attempts · newest first')}${attemptHistory(attempts)}</td>` : ''}
    </tr>`);

    return scrollTable('Delivery outcomes by recipient', headers, rows.join(''));
};
