import { createHash } from 'node:crypto';

import { maxMessageImages } from '../public/message-limits.js';
import { selectedIds } from './list-access.js';
import { reviewedImages } from './message-images.js';
import { normalizePortableText } from './portable-text-content.js';
import { isRequestError, requestError, textField, uuidPattern } from './security.js';

const invalid = (field, message, code = 'invalid_assets') => {
    // eslint-disable-next-line resilient/prefer-safe-transformations -- Include field details on the native request error.
    throw Object.assign(requestError(400, message), { field, code });
};

const readAsset = (value, index) => {
    const path = `assets[${index}]`;

    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(path, 'Choose a valid image asset.');

    const { key = '', attachment_id: attachment = '', upload_index: upload = -1, proof = '' } = value;
    const saved = Object.hasOwn(value, 'attachment_id');
    const prepared = Object.hasOwn(value, 'upload_index');

    if (saved === prepared) invalid(path, 'Each asset needs a saved attachment or a prepared upload.');

    if (saved && (typeof attachment !== 'string' || !uuidPattern.test(attachment))) invalid(`${path}.attachment_id`, 'Choose a valid saved attachment.');

    if (prepared && (!Number.isInteger(upload) || upload < 0 || upload >= maxMessageImages)) {
        invalid(`${path}.upload_index`, 'Choose a valid image upload position.');
    }

    if (prepared && (typeof proof !== 'string' || !/^[\w-]{43}$/.test(proof))) invalid(`${path}.proof`, 'Review the images before sending.');

    return saved ? { key, attachment_id: attachment } : { key, upload_index: upload, proof };
};

const readManifest = (assets) => {
    if (!Array.isArray(assets) || assets.length > maxMessageImages) invalid('assets', `Attach up to ${maxMessageImages} images per message.`);

    const entries = assets.map(readAsset);
    const copied = entries.filter(asset => Object.hasOwn(asset, 'attachment_id'));
    const uploads = entries.filter(asset => Object.hasOwn(asset, 'upload_index'));
    const ids = copied.map(({ attachment_id: id = '' }) => id);
    const uploadIndexes = new Set(uploads.map(({ upload_index: index = -1 }) => index));

    if (new Set(ids).size !== ids.length) invalid('assets', 'Use each saved attachment only once in the asset manifest.');

    if (uploadIndexes.size !== uploads.length || uploads.some(({ upload_index: index = -1 }) => index >= uploads.length)) {
        invalid('assets', 'Each image upload needs a unique position in the asset manifest.');
    }

    return { entries, ids, uploads };
};

export const portableMailing = ({ content = false, subject: title = '', assets = [] } = {}) => {
    const manifest = readManifest(assets);
    const { entries = [] } = manifest;
    const assetKeys = entries.map(({ key = '' }) => key);
    const subject = textField(title, 'Subject', 160);
    const { html = '', text: body = '' } = normalizePortableText(content, { assetKeys });

    return { ...manifest, subject, html, body, content, assetKeys };
};

export const portableAudience = ({ audience = false } = {}) => {
    if (!audience || typeof audience !== 'object' || Array.isArray(audience)) invalid('audience', 'Choose a mailing audience.', 'invalid_audience');

    const { mode = '', recipient_ids: selection = [] } = audience;

    if (mode === 'active_confirmed' && !Object.hasOwn(audience, 'recipient_ids')) return [];

    if (mode !== 'selected') invalid('audience.mode', 'Choose selected recipients or the active, confirmed audience.', 'invalid_audience');

    try {
        return selectedIds(selection);
    } catch (error) {
        if (!isRequestError(error)) throw error;

        return invalid('audience.recipient_ids', 'Choose at least one valid recipient.', 'invalid_audience');
    }
};

const canonicalJson = value => JSON.stringify(value, (_key, entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;

    return Object.fromEntries(Object.keys(entry).toSorted().map((name) => {
        const { [name]: field = false } = entry;

        return [name, field];
    }));
});

export const portableSendIntent = ({ subject = '', content = false, entries = [], source = {} } = {}, recipientIds = []) => {
    const { system = '' } = source;
    const audience = recipientIds.length ? { mode: 'selected', recipient_ids: recipientIds.toSorted() } : { mode: 'active_confirmed' };
    const intent = canonicalJson({ subject, content, assets: entries, audience, ...(system ? { source } : {}) });

    return createHash('sha256').update(intent).digest('hex');
};

export const portableAttachments = async (config, id, { entries = [], ids = [], uploads = [] } = {}, copied = [], files = []) => {
    if (uploads.length !== files.length) invalid('assets', 'The image files must match the asset manifest.');

    const proofs = uploads.toSorted(({ upload_index: first = 0 }, { upload_index: second = 0 }) => first - second)
        .map(({ proof = '' }) => proof);
    const prepared = await reviewedImages(config, id, files, proofs);
    const saved = new Map(ids.map((attachment, index) => [attachment, copied.at(index)]));

    return entries.map(({ attachment_id: attachment = '', upload_index: index = -1 }) => attachment ? saved.get(attachment) : prepared.at(index));
};
