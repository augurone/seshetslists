import { activeImages, draftFor, draftMailingContent, flushDraftSave, mailingPayload, reuseSavedImage, reviewedUpload, updateDraft } from './compose-drafts.js';
import { api, currentListId, updateState } from './controller-state.js';
import { missingHandler } from './dom.js';
import { maxMessageHtmlBytes, messageLink } from './message-limits.js';

export const createComposeActions = ({
    readEditor = missingHandler('readEditor'), showImageMenu = missingHandler('showImageMenu'), prepareDraftImage = missingHandler('prepareDraftImage'),
    queueDraftSave = missingHandler('queueDraftSave'), discardDraft = missingHandler('discardDraft'),
    reviewDialog = missingHandler('reviewDialog'), say = missingHandler('say'), showQueuedMailing = missingHandler('showQueuedMailing'), closeDialog = missingHandler('closeDialog')
} = {}) => {
    if (typeof readEditor !== 'function' || typeof showImageMenu !== 'function' || typeof prepareDraftImage !== 'function' ||
        typeof queueDraftSave !== 'function' || typeof discardDraft !== 'function' || typeof reviewDialog !== 'function' ||
        typeof say !== 'function' || typeof showQueuedMailing !== 'function' || typeof closeDialog !== 'function') {
        throw new TypeError('The compose workflow needs editor, draft, and view handlers.');
    }

    const invalidImageKey = (images) => {
        const match = [...images].find(([, { href = '' } = {}] = []) => href.trim() && !messageLink(href));
        const [key = ''] = match ?? [];

        return key;
    };

    const reviewImageLinks = (form, draft, key) => {
        const anchor = form.querySelector(`#inline-image-${key}`);

        showImageMenu(form, draft, anchor, key, undefined, true);
        form.querySelector('#image-settings-error').replaceChildren('Enter a full image link beginning with https://, http://, or mailto:.');
        form.querySelector('[name="imageHref"]').focus();
    };

    const optimizePendingImages = async (listId, draft, pending) => {
        const { length = 0 } = pending;

        try {
            await pending.reduce(async (previous, file, index) => {
                await previous;
                say(`Optimizing image ${index + 1} of ${length}…`, true);
                await prepareDraftImage(draft, file);
            }, Promise.resolve());
        } finally {
            queueDraftSave(listId, draft);
            await flushDraftSave();

            if (length) say('');
        }
    };

    const compose = async ({ data: { subject = '' } = {}, form = false } = {}) => {
        if (!form) return;

        const listId = currentListId();
        const draft = draftFor(listId);
        const { inlineImages = new Map(), id = '' } = draft;
        const { size = 0 } = inlineImages;
        const invalid = invalidImageKey(inlineImages);

        if (invalid) {
            reviewImageLinks(form, draft, invalid);

            return;
        }

        const messageEditor = readEditor();

        if (!messageEditor.getText().trim() && !size) {
            const { commands = {} } = messageEditor;

            commands.focus();
            throw new Error('Enter a message before reviewing.');
        }

        const html = messageEditor.getHTML();
        const { byteLength = 0 } = new TextEncoder().encode(html);

        if (byteLength > maxMessageHtmlBytes) throw new Error('The formatted message is too large. Shorten it or paste text without formatting.');

        updateDraft(draft, { subject, html, id: id || crypto.randomUUID() });

        const pending = activeImages(draft).filter(file => !reuseSavedImage(file) && !reviewedUpload(file));
        const review = form.querySelector('button[type="submit"]');
        let preview;
        let images;

        form.toggleAttribute('inert', true);

        try {
            await optimizePendingImages(listId, draft, pending);

            const { html: markup = '', reused = [], uploaded = [] } = draftMailingContent(draft);

            images = [...reused, ...uploaded];
            preview = await api('review-mailing', {
                data: { list_id: listId, subject, html: markup, image_count: images.length }
            });
        } finally {
            form.toggleAttribute('inert', false);
            review.focus({ preventScroll: true });
        }

        const { list = {}, subject: previewSubject = '', html: previewHtml = '' } = preview;

        updateState({ list });
        reviewDialog(draft, { subject: previewSubject, html: previewHtml, images });
    };

    const send = async ({ form = false } = {}) => {
        if (!form) return;

        const listId = currentListId();
        const draft = draftFor(listId);
        const recipientIds = new FormData(form).getAll('send-recipient');
        const recipients = form.querySelector('#send-recipient-selection');

        const data = mailingPayload(draft, { listId, recipientIds });

        recipients.toggleAttribute('disabled', true);

        const { id = '' } = await api('create-mailing', { data }).finally(() => recipients.toggleAttribute('disabled', false));

        await discardDraft(listId);
        closeDialog();
        await showQueuedMailing(id);
    };

    return { compose, send };
};
