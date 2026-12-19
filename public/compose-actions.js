import { activeImages, draftFor, flushDraftSave, mailingPayload, reuseSavedImage, reviewAttachments, reviewedUpload, updateDraft } from './compose-drafts.js';
import { apiPost, currentListId, updateState } from './controller-state.js';
import { missingHandler } from './dom.js';
import { maxMessageHtmlBytes, messageLink } from './message-limits.js';
import { mailingsPath } from './requests.js';

export const createComposeActions = ({
    readEditor = missingHandler('readEditor'), readContent = missingHandler('readContent'),
    showImageMenu = missingHandler('showImageMenu'), prepareDraftImage = missingHandler('prepareDraftImage'),
    queueDraftSave = missingHandler('queueDraftSave'), discardDraft = missingHandler('discardDraft'),
    reviewDialog = missingHandler('reviewDialog'), say = missingHandler('say'), showSendResult = missingHandler('showSendResult'), closeDialog = missingHandler('closeDialog')
} = {}) => {
    if (typeof readEditor !== 'function' || typeof readContent !== 'function' || typeof showImageMenu !== 'function' || typeof prepareDraftImage !== 'function' ||
        typeof queueDraftSave !== 'function' || typeof discardDraft !== 'function' || typeof reviewDialog !== 'function' ||
        typeof say !== 'function' || typeof showSendResult !== 'function' || typeof closeDialog !== 'function') {
        throw new TypeError('The compose workflow needs editor, draft, and view handlers.');
    }

    const reviews = new WeakMap();

    const invalidImageKey = (images) => {
        const match = [...images].find(([, { href = '' } = {}] = []) => href.trim() && !messageLink(href));
        const [key = ''] = match ?? [];

        return key;
    };

    const reviewImageLinks = (form, draft, key) => {
        const anchor = form.querySelector(`#${CSS.escape(`inline-image-${key}`)}`);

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
                await prepareDraftImage(listId, draft, file);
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

        const review = form.querySelector('button[type="submit"]');
        let reviewed;

        form.toggleAttribute('inert', true);

        try {
            const html = messageEditor.getHTML();
            const { byteLength = 0 } = new TextEncoder().encode(html);

            if (byteLength > maxMessageHtmlBytes) throw new Error('The formatted message is too large. Shorten it or paste text without formatting.');

            const content = readContent(messageEditor);
            const draftId = id || crypto.randomUUID();

            updateDraft(draft, { subject, html, id: draftId, editorContent: messageEditor.getJSON() });

            const pending = activeImages(draft).filter(file => !reuseSavedImage(file) && !reviewedUpload(file));

            await optimizePendingImages(listId, draft, pending);

            const { assets = [], images = [], files = [] } = reviewAttachments(draft);
            const message = { id: draftId, subject, content, assets };
            const preview = await apiPost(`${mailingsPath(listId)}/preview`, message);

            reviewed = { message, files, images, preview };
        } finally {
            form.toggleAttribute('inert', false);
            review.focus({ preventScroll: true });
        }

        const { message = {}, files = [], images = [], preview: { list = {}, subject: previewSubject = '', html: previewHtml = '' } = {} } = reviewed;

        updateState({ list });

        const reviewForm = reviewDialog(draft, { subject: previewSubject, html: previewHtml, images }, review);

        // eslint-disable-next-line resilient/prefer-safe-transformations -- Each dialog form owns its reviewed body and prepared uploads until it is replaced.
        reviews.set(reviewForm, { listId, message, files });
    };

    const send = async ({ form = false } = {}) => {
        if (!form) return;

        const { listId = '', message = {}, files = [] } = reviews.get(form) ?? {};

        if (!listId || listId !== currentListId()) throw new Error('Review the message again before sending.');

        const recipientIds = new FormData(form).getAll('send-recipient');
        const recipients = form.querySelector('#send-recipient-selection');

        const data = mailingPayload(message, files, recipientIds);

        recipients.toggleAttribute('disabled', true);

        const result = await apiPost(mailingsPath(listId), data).catch((error) => {
            const { code = '', id = '' } = error;

            if (code === 'queue_unavailable' && id) return { id, state: 'awaiting_queue' };

            throw error;
        }).finally(() => recipients.toggleAttribute('disabled', false));

        const { state = '' } = result;
        const { id: reviewedId = '' } = message;

        if (state !== 'awaiting_queue' && reviewedId) await discardDraft(listId, reviewedId);

        closeDialog();
        await showSendResult(result);
    };

    return { compose, send };
};
