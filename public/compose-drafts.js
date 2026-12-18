import { parseMarkup } from './dom.js';
import { clearDraftEdit, clearDraftEdits, clearStoredDrafts, deleteStoredDraft, readDraftEdit, readStoredDraft, writeDraftEdit, writeStoredDraft } from './draft-storage.js';

let drafts = new Map();
let pendingSave = false;

export const rememberDraft = (id, draft) => {
    // eslint-disable-next-line resilient/prefer-safe-transformations -- This private registry owns the live editor record for each list.
    drafts.set(id, draft);

    return draft;
};
export const findDraft = id => drafts.get(id);
export const draftFor = id => findDraft(id) ?? rememberDraft(id, { subject: '', attachments: [], inlineImages: new Map() });
export const clearDrafts = () => {
    drafts = new Map();
};

export const updateDraft = (draft, changes = {}) => {
    // eslint-disable-next-line resilient/prefer-safe-transformations -- The live editor and queued saves share this owned draft record.
    Object.assign(draft, changes);
};

export const imageKey = ({ key = '', id = '' } = {}) => key || id;
export const activeImages = ({ attachments = [], inlineImages = new Map() } = {}) => attachments.filter(file => inlineImages.has(imageKey(file)));

export const preferredFormat = (type = '', name = '') => type === 'image/jpeg' || /\.jpe?g$/i.test(name) ? 'jpg' : 'png';
export const reviewedUpload = ({ prepared = false, format = '' } = {}) => {
    if (!prepared) return false;

    const { format: preparedFormat = '' } = prepared;

    return preparedFormat === format ? prepared : false;
};
export const reuseSavedImage = ({ id = '', format = '', type = '', name = '' } = {}) => Boolean(id && format === preferredFormat(type, name));

const draftTemplate = (html, images) => {
    const template = parseMarkup(html ?? '<p></p>');
    const { content = false } = template;

    if (!content) return template;

    const nodes = Array.from(content.querySelectorAll('img[data-image]'));
    const missing = nodes.filter(({ dataset: { image = '' } = {} } = {}) => !images.has(image));

    missing.forEach(node => node.remove());

    return template;
};

export const recoverDraft = async (key = []) => {
    const stored = await readStoredDraft(key).catch(() => false);
    const edit = readDraftEdit(key);
    const { id = '', subject = '', html = '', images = [], excludedRecipientIds = [] } = edit;

    if (!Object.hasOwn(edit, 'subject')) return stored || {};

    const saved = stored ? stored : {};
    const { id: savedId = '', attachments: savedAttachments = [] } = saved;
    const editImages = new Map(images);
    const attachments = savedId === id ? savedAttachments.filter(file => editImages.has(imageKey(file))) : [];
    const inlineImages = new Map(attachments.map(file => [imageKey(file), editImages.get(imageKey(file))]));
    const { innerHTML: markup = '' } = draftTemplate(html, inlineImages);

    return { id, subject, html: markup, attachments, inlineImages, excludedRecipientIds };
};

export const restoreDraft = async (key = []) => {
    const [, listId = ''] = key;

    if (findDraft(listId)) return;

    const draft = await recoverDraft(key);

    if (Object.hasOwn(draft, 'subject') && !findDraft(listId)) rememberDraft(listId, draft);
};

const persistentAttachment = (file) => {
    const prepared = reviewedUpload(file);

    if (!prepared && !reuseSavedImage(file)) return [];

    const { id = '', key = '', name = '', type = '', size = 0, format = '' } = file;

    if (!prepared) return [{ id, key, name, type, size, format }];

    const { file: blob = false } = prepared;

    if (!blob) return [];

    const { size: optimizedSize = size } = blob;

    return [{ id, key, name, type, size: optimizedSize, format, file: blob, prepared }];
};

const draftSnapshot = (draft) => {
    const { id = '', subject = '', html = '', inlineImages: images = new Map(), excludedRecipientIds = [] } = draft;
    const attachments = activeImages(draft).flatMap(persistentAttachment);
    const inlineImages = new Map(attachments.map(file => [imageKey(file), images.get(imageKey(file))]));
    const { innerHTML: markup = '', content: { textContent = '' } = {} } = draftTemplate(html, inlineImages);

    if (!subject.trim() && !textContent.trim() && !attachments.length) return {};

    return { id, subject, html: markup, attachments, inlineImages, excludedRecipientIds };
};

const cancelDraftSave = () => {
    if (!pendingSave) return;

    const { timer = 0 } = pendingSave;

    clearTimeout(timer);
    pendingSave = false;
};

const updateDraftStatus = (status, message) => {
    if (!status) return;

    const { isConnected = false } = status;

    if (isConnected) status.replaceChildren(message);
};

export const flushDraftSave = async () => {
    if (!pendingSave) return;

    const { draft = {}, key = [], status = false, revision = '' } = pendingSave;

    cancelDraftSave();

    const snapshot = draftSnapshot(draft);
    const { attachments = [] } = snapshot;
    const { inlineImages = new Map() } = draft;
    const unsavedImages = attachments.length < inlineImages.size;

    try {
        await (Object.hasOwn(snapshot, 'subject') ? writeStoredDraft(key, snapshot) : deleteStoredDraft(key));

        clearDraftEdit(key, revision);
        updateDraftStatus(status, unsavedImages ? 'Save each image to keep it after reloading.' : 'Draft saved in this browser.');
    } catch {
        updateDraftStatus(status, 'This browser could not save your draft.');
    }
};

export const scheduleDraftSave = ({ key = [], draft = {}, status = false } = {}) => {
    const { draft: previous = false } = pendingSave ? pendingSave : {};

    if (previous && previous !== draft) void flushDraftSave();

    cancelDraftSave();

    const { id = '', subject = '', html = '', inlineImages = new Map(), excludedRecipientIds = [] } = draft;
    const draftId = id || crypto.randomUUID();

    if (!id) updateDraft(draft, { id: draftId });

    const revision = writeDraftEdit(key, { id: draftId, subject, html, images: [...inlineImages], excludedRecipientIds });

    pendingSave = { draft, key, revision, status, timer: setTimeout(() => { void flushDraftSave(); }, 300) };
};

export const discardDraft = async (key = []) => {
    const [, listId = ''] = key;
    const { key: [, pendingList = ''] = [] } = pendingSave ? pendingSave : {};

    if (pendingList === listId) cancelDraftSave();

    // eslint-disable-next-line resilient/prefer-safe-transformations -- Discarding a draft removes its live editor record from the private registry.
    drafts.delete(listId);
    clearDraftEdit(key);
    await deleteStoredDraft(key).catch(() => false);
};

export const purgeDrafts = async () => {
    cancelDraftSave();
    clearDrafts();
    clearDraftEdits();
    await clearStoredDrafts().catch(() => false);
};

const renumberInlineImages = (html, positions) => {
    const template = parseMarkup(html);
    const { content = false } = template;
    const nodes = content ? Array.from(content.querySelectorAll('img[data-image]')) : [];

    nodes.forEach((image) => {
        const { dataset: { image: key = '' } = {} } = image;

        if (!positions.has(key)) throw new Error('An inline image is missing. Remove it or insert the image again.');

        image.setAttribute('data-image', positions.get(key));
    });

    const { innerHTML = '' } = template;

    return innerHTML;
};

export const draftMailingContent = ({ html = '', ...draft } = {}) => {
    const images = activeImages(draft);
    const reused = images.filter(reuseSavedImage);
    const uploaded = images.filter(file => !reuseSavedImage(file));
    const ordered = [...reused, ...uploaded];
    const positions = new Map(ordered.map((file, index) => [imageKey(file), String(index)]));

    return { html: renumberInlineImages(html, positions), reused, uploaded };
};

export const mailingPayload = (draft, { listId = '', recipientIds = [] } = {}) => {
    const data = new FormData();
    const { id = '', subject = '' } = draft;
    const { html: markup = '', reused = [], uploaded = [] } = draftMailingContent(draft);
    const proofs = uploaded.map((file) => {
        const prepared = reviewedUpload(file);

        if (!prepared) throw new Error('Review the images before sending.');

        const { file: blob = false, proof = '' } = prepared;

        data.append('images', blob);

        return proof;
    });
    const attachmentIds = reused.map(({ id: attachmentId = '' } = {}) => attachmentId);

    data.append('message', JSON.stringify({
        id, list_id: listId, subject, html: markup, image_proofs: proofs, attachment_ids: attachmentIds, recipient_ids: recipientIds
    }));

    return data;
};
