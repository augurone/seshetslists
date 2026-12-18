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
const placementAsset = ([key = '', { assetKey = '' } = {}] = []) => assetKey || key;

export const activeImages = ({ attachments = [], inlineImages = new Map() } = {}) => {
    const keys = new Set([...inlineImages].map(placementAsset));

    return attachments.filter(file => keys.has(imageKey(file)));
};

export const draftImage = ({ attachments = [], inlineImages = new Map() } = {}, placement = '') => {
    const settings = inlineImages.get(placement);

    if (!settings) return false;

    const key = placementAsset([placement, settings]);

    return attachments.find(file => imageKey(file) === key) || false;
};

const savedPlacements = (images, attachments) => {
    const keys = new Set(attachments.map(imageKey));

    return new Map([...images].filter(placement => keys.has(placementAsset(placement))));
};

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
    const { id = '', subject = '', html = '', editorContent = {}, images = [], excludedRecipientIds = [] } = edit;

    if (!Object.hasOwn(edit, 'subject')) return stored || {};

    const saved = stored ? stored : {};
    const { id: savedId = '', attachments: savedAttachments = [] } = saved;
    const editImages = new Map(images);
    const attachments = savedId === id ? activeImages({ attachments: savedAttachments, inlineImages: editImages }) : [];
    const inlineImages = savedPlacements(editImages, attachments);
    const { innerHTML: markup = '' } = draftTemplate(html, inlineImages);

    return { id, subject, html: markup, editorContent, attachments, inlineImages, excludedRecipientIds };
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

    const { id = '', key = '', name = '', type = '', size = 0, format = '', list_id: listId = '', mailing_id: mailingId = '' } = file;
    const source = listId && mailingId ? { list_id: listId, mailing_id: mailingId } : {};

    if (!prepared) return [{ id, key, name, type, size, format, ...source }];

    const { file: blob = false } = prepared;

    if (!blob) return [];

    const { size: optimizedSize = size } = blob;

    return [{ id, key, name, type, size: optimizedSize, format, file: blob, prepared, ...source }];
};

const draftSnapshot = (draft) => {
    const { id = '', subject = '', html = '', editorContent = {}, inlineImages: images = new Map(), excludedRecipientIds = [] } = draft;
    const attachments = activeImages(draft).flatMap(persistentAttachment);
    const inlineImages = savedPlacements(images, attachments);
    const { innerHTML: markup = '', content: { textContent = '' } = {} } = draftTemplate(html, inlineImages);

    if (!subject.trim() && !textContent.trim() && !attachments.length) return {};

    return { id, subject, html: markup, editorContent, attachments, inlineImages, excludedRecipientIds };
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
    const unsavedImages = attachments.length < activeImages(draft).length;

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

    const { id = '', subject = '', html = '', editorContent = {}, inlineImages = new Map(), excludedRecipientIds = [] } = draft;
    const draftId = id || crypto.randomUUID();

    if (!id) updateDraft(draft, { id: draftId });

    const revision = writeDraftEdit(key, { id: draftId, subject, html, editorContent, images: [...inlineImages], excludedRecipientIds });

    pendingSave = { draft, key, revision, status, timer: setTimeout(() => { void flushDraftSave(); }, 300) };
};

export const discardDraft = async (key = [], matchingId = '') => {
    const [, listId = ''] = key;
    const { key: [, pendingList = ''] = [], draft: pendingDraft = {} } = pendingSave ? pendingSave : {};
    const matches = ({ id = '' } = {}) => !matchingId || matchingId === id;

    if (pendingList === listId && matches(pendingDraft)) cancelDraftSave();

    // eslint-disable-next-line resilient/prefer-safe-transformations -- Discarding a draft removes its live editor record from the private registry.
    if (matches(findDraft(listId))) drafts.delete(listId);

    if (matches(readDraftEdit(key))) clearDraftEdit(key);

    await deleteStoredDraft(key, matchingId).catch(() => false);
};

export const purgeDrafts = async () => {
    cancelDraftSave();
    clearDrafts();
    clearDraftEdits();
    await clearStoredDrafts().catch(() => false);
};

export const reviewAttachments = (draft) => {
    const images = activeImages(draft);
    const reused = images.filter(reuseSavedImage);
    const uploaded = images.filter(file => !reuseSavedImage(file));
    const prepared = uploaded.map((file) => {
        const upload = reviewedUpload(file);

        if (!upload) throw new Error('Review the images before sending.');

        return upload;
    });
    const assets = [
        ...reused.map(({ id = '', ...file }) => ({ key: imageKey({ id, ...file }), attachment_id: id })),
        ...uploaded.map((file, uploadIndex) => {
            const { proof = '' } = prepared.at(uploadIndex);

            return { key: imageKey(file), upload_index: uploadIndex, proof };
        })
    ];

    return { assets, images: [...reused, ...uploaded], files: prepared.map(({ file = false }) => file) };
};

export const mailingPayload = (message, files, recipientIds) => {
    const payload = { ...message, audience: { mode: 'selected', recipient_ids: recipientIds } };

    if (!files.length) return payload;

    const data = new FormData();

    data.append('message', JSON.stringify(payload));
    files.forEach(file => data.append('images', file));

    return data;
};
