import { imageSize } from './image-controls.js';
import { listActions } from './list-views.js';
import { deliveryReport } from './mail-activity.js';
import { recipientOverageMessage } from './message-limits.js';
import { activityRoute, alertText, dateTime, dialogFormActions, escape, formStack, heading, help, legacyMarkup, panel, primary, richText, sectionTitle, subtitle, textLink } from './ui.js';

export const recipientCountLabel = (count, limit) => count > limit ? `Limit of ${limit} recipients per send` : `${count} selected for this send`;

const reviewMessage = ({ subject = '', html = '', list: { name = '', sender_email: sender = '', reply_to: replyTo = '' } = {} } = {}) => `
    <article class="min-w-0 overflow-hidden rounded-lg border border-line bg-paper" aria-labelledby="review-message-subject">
      <header class="grid gap-2 border-b border-line bg-canvas px-4 py-3 sm:px-5">
        <h3 id="review-message-subject" class="wrap-anywhere text-lg leading-snug font-semibold" tabindex="-1" autofocus>${escape(subject)}</h3>
        <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm wrap-anywhere">
          <dt class="font-semibold text-slate">From</dt><dd>${escape(name)} &lt;${escape(sender)}&gt;</dd>
          <dt class="font-semibold text-slate">Reply-to</dt><dd>${escape(replyTo)}</dd>
        </dl>
      </header>
      <div id="review-message" role="region" aria-label="Email body" tabindex="0"
        class="${richText} flow-root max-h-[34dvh] overflow-y-auto lg:max-h-[52dvh] px-4 py-3 focus-visible:outline-offset-[-3px] sm:px-5
        [&_hr]:my-4 [&_hr]:clear-both [&_hr]:border-line">${html}</div>
    </article>`;

export const reviewMailingForm = ({
    recipients = [], excluded = new Set(), count = 0, limit = 93, imageCount = 0, bytes = 0, preview = false, message = {}
} = {}) => `<form class="${formStack} min-w-0 lg:grid-cols-[minmax(0,1fr)_minmax(15rem,0.52fr)] lg:items-start lg:gap-x-6
    lg:[&>footer]:col-span-2 lg:[&>[role=alert]]:col-span-2" id="form-send-mailing">
    <div class="grid min-w-0 gap-2">
      ${reviewMessage(message)}
      ${imageCount ? `<p class="${help}">${imageCount} ${imageCount === 1 ? 'inline image' : 'inline images'} · ${imageSize(bytes)} optimized</p>` : ''}
    </div>
    <fieldset class="grid min-w-0 gap-2" id="send-recipient-selection">
      <legend class="text-sm font-semibold">Recipients for this send</legend>
      ${recipients.length ? `<p class="${help}">Uncheck someone to skip this message.${preview ? ' Mail preview is on.' : ''}</p>
        <ul role="list" class="max-h-52 overflow-y-auto rounded-md border border-line px-3 py-1">
        ${recipients.map(({ id = '', email = '' } = {}) => `<li><label class="flex min-h-8 cursor-pointer items-center gap-2 text-sm wrap-anywhere">
          <input class="size-4 shrink-0 accent-ruby" type="checkbox" name="send-recipient" value="${escape(id)}"${excluded.has(id) ? '' : ' checked'}>
          ${escape(email)}</label></li>`).join('')}</ul>` : '<p class="text-sm text-slate">No active and confirmed recipients are available.</p>'}
      <p class="${help}" id="send-recipient-count" role="status">${recipientCountLabel(count, limit)}</p>
      <p class="${alertText}" id="send-recipient-error" role="alert">${count > limit ? recipientOverageMessage(count - limit) : ''}</p>
    </fieldset>
    ${dialogFormActions('Send message', { autofocus: false, disabled: !count || count > limit })}
  </form>`;

export const mailingDetail = ({ mailing = {}, list = {}, replaceDraft = false } = {}) => {
    const { subject = '', created_at: createdAt = 0, sender_email: sender = '', reply_to: replyTo = '', html, body = '', attachments = [] } = mailing;
    const { id: listId = '', name: listName = '' } = list;

    return `${listActions(list)}<header class="mb-6 grid items-start gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
    <hgroup class="min-w-0 max-w-prose">
      ${heading(subject)}
      <p class="${subtitle}">${escape(listName)} · Created ${dateTime(createdAt)}</p>
    </hgroup>
    <button class="${primary} justify-self-start sm:max-w-60 sm:self-start sm:justify-self-end" type="button" id="command-copy-mailing"
      ${replaceDraft ? ' aria-describedby="replace-draft-help"' : ''}>${replaceDraft ? 'Replace current draft' : 'Create new message from this'}</button>
    <a class="${textLink} inline-flex min-h-11 items-center gap-2 justify-self-start text-sm" href="/${activityRoute(listId)}"><span aria-hidden="true">←</span> Back to activity</a>
    ${replaceDraft ? `<p id="replace-draft-help" class="${help} sm:col-start-2 sm:max-w-60 sm:justify-self-end">This list has an open draft. Starting from this message replaces it.</p>` : ''}
  </header>
  <article class="${panel} p-5 sm:p-6" aria-labelledby="sent-message-title">
    <h2 id="sent-message-title" class="${sectionTitle}">Message</h2>
    <dl class="mt-3 grid gap-2 text-sm sm:grid-cols-2">
      <div><dt class="font-semibold text-slate">From</dt><dd class="wrap-anywhere">${escape(sender)}</dd></div>
      <div><dt class="font-semibold text-slate">Reply-to</dt><dd class="wrap-anywhere">${escape(replyTo)}</dd></div>
    </dl>
    <div id="sent-message" class="${richText} flow-root mt-5 border-t border-line pt-5 [&_img]:rounded-md">${html ?? legacyMarkup(body)}</div>
    ${attachments.length ? `<footer class="mt-5 border-t border-line pt-4">
      <h3 class="text-sm font-semibold" id="sent-attachments-title">Image files</h3>
      <ul role="list" aria-labelledby="sent-attachments-title" class="mt-1 divide-y divide-line">
        ${attachments.map(({ id = '', name = '', size = 0 } = {}) => `<li class="flex flex-wrap items-center gap-x-3 py-1 text-sm wrap-anywhere">
        <button class="${textLink} min-h-11 break-all text-start" type="button" id="command-download-attachment--${escape(id)}" aria-label="Download ${escape(name)}">${escape(name)}</button>
        <span class="text-slate">${imageSize(size)}</span>
      </li>`).join('')}</ul>
    </footer>` : ''}
  </article>
  ${deliveryReport(mailing)}`;
};
