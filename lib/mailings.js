import { randomUUID } from 'node:crypto';

import { maxMessageImages, recipientOverageMessage } from '../public/message-limits.js';
import { placeholders } from './db.js';
import { accessibleList, requireId, selectedIds } from './list-access.js';
import { requireConfiguredAddresses } from './mail.js';
import { formatMessage, plainMessageHtml } from './message-content.js';
import { optimizeImages, reviewedImages } from './message-images.js';
import { activeRecipientLimit, recipientIsActive } from './recipient-limits.js';
import { requestError, textField } from './security.js';

const summary = `SELECT m.id, m.list_id, m.subject, m.sender_email, m.reply_to, m.created_at, m.notice,
    count(d.id) AS total,
    count(*) FILTER (WHERE d.status IN ('pending', 'sending')) AS remaining,
    count(*) FILTER (WHERE d.status = 'accepted') AS accepted,
    count(*) FILTER (WHERE d.status = 'failed') AS failed,
    count(*) FILTER (WHERE d.status = 'unknown') AS unknown,
    count(*) FILTER (WHERE d.status = 'skipped') AS skipped
    FROM mailings m LEFT JOIN deliveries d ON d.mailing_id = m.id`;

export const listMailings = async (database, listId) => {
    const { rows = [] } = await database.query(`${summary}
        WHERE m.list_id = ?1 GROUP BY m.id ORDER BY m.created_at DESC LIMIT 50`, [listId]);

    return rows;
};

export const mailingListId = async (database, id) => {
    const { rows: [{ list_id: listId = '' } = {}] = [] } = await database.query(
        'SELECT list_id FROM mailings WHERE id = ?1', [requireId(id)]
    );

    if (!listId) throw requestError(404, 'Mailing not found.');

    return listId;
};

const deliveryRows = async (database, id) => {
    const { rows = [] } = await database.query(`SELECT e.address AS email, d.status FROM deliveries d
        LEFT JOIN recipients r ON r.id = d.recipient_id LEFT JOIN emails e ON e.id = r.email_id
        WHERE d.mailing_id = ?1 ORDER BY e.address IS NULL, e.address, d.id`, [id]);

    return rows;
};

export const deliveryDetails = async (database, config, { id = '', actor = {} } = {}) => {
    const listId = await mailingListId(database, id);

    await accessibleList(database, listId, actor, config, true);

    return { deliveries: await deliveryRows(database, id) };
};

export const mailingDetail = async (database, config, { id = '', listId = '', actor = {} } = {}) => {
    await accessibleList(database, listId, actor, config, true);

    const { rows: [mailing = false] = [] } = await database.query(`${summary}
        WHERE m.id = ?1 AND m.list_id = ?2 GROUP BY m.id`, [requireId(id), requireId(listId)]);

    if (!mailing) throw requestError(404, 'Mailing not found.');

    const [{ rows: [content = {}] = [] } = {}, { rows: attachments = [] } = {}, deliveries = []] = await Promise.all([
        database.query(`SELECT m.body, h.html FROM mailings m LEFT JOIN mailing_html h ON h.mailing_id = m.id WHERE m.id = ?1`, [id]),
        database.query(`SELECT id, position, name, type, length(data) AS size FROM mailing_attachments WHERE mailing_id = ?1 ORDER BY position`, [id]),
        deliveryRows(database, id)
    ]);

    return { ...mailing, ...content, attachments, deliveries };
};

export const mailingAttachment = async (database, config, { id = '', actor = {} } = {}) => {
    const { rows: [{ list_id: listId = '' } = {}] = [] } = await database.query(`SELECT m.list_id FROM mailing_attachments a
        JOIN mailings m ON m.id = a.mailing_id WHERE a.id = ?1`, [requireId(id)]);

    if (!listId) throw requestError(404, 'Attachment not found.');

    await accessibleList(database, listId, actor, config, true);

    const { rows: [file = false] = [] } = await database.query('SELECT type, data FROM mailing_attachments WHERE id = ?1', [id]);

    if (!file) throw requestError(404, 'Attachment not found.');

    return file;
};

export const savedAttachments = async (database, id) => {
    const { rows = [] } = await database.query(`SELECT id, position, name, type, data FROM mailing_attachments
        WHERE mailing_id = ?1 ORDER BY position`, [id]);

    return rows;
};

const copiedAttachments = async (database, listId, ids = []) => {
    if (!Array.isArray(ids) || ids.length > maxMessageImages || ids.length !== new Set(ids).size) {
        throw requestError(400, `Attach up to ${maxMessageImages} images per message.`);
    }

    if (!ids.length) return [];

    const { rows = [] } = await database.query(`SELECT a.id, a.name, a.type, a.data FROM mailing_attachments a
        JOIN mailings m ON m.id = a.mailing_id WHERE m.list_id = ? AND a.id IN (${placeholders(ids)})`, [listId, ...ids.map(requireId)]);

    if (rows.length !== ids.length) throw requestError(404, 'An attachment is unavailable on this list.');

    const byId = new Map(rows.map(({ id = '', ...file } = {}) => [id, { id, ...file }]));

    return ids.map(id => byId.get(id));
};

const sameAttachment = ({ name = '', type = '', data = [] } = {}, { name: previousName = '', type: previousType = '', data: previousData = [] } = {}) => {
    if (name !== previousName || type !== previousType) return false;

    const bytes = Buffer.from(data);

    return bytes.equals(Buffer.from(previousData));
};

const mailingMessage = async (database, config, { id = '', listId = '', input = {} } = {}) => {
    const { subject: title = '', body: plainText = '', html: htmlInput = '', attachment_ids: copiedIds = [], files: uploads = [],
        image_formats: formats, image_proofs: proofs = [] } = input;
    const subject = textField(title, 'Subject', 160);
    const copied = await copiedAttachments(database, listId, copiedIds ?? []);
    const files = uploads ?? [];
    const attachmentCount = copied.length + (Array.isArray(files) ? files.length : 0);

    if (attachmentCount > maxMessageImages) throw requestError(400, `Insert up to ${maxMessageImages} images per message.`);

    const hasHtml = Object.hasOwn(input, 'html') || Boolean(attachmentCount);
    const markup = Object.hasOwn(input, 'html') ? htmlInput : plainMessageHtml(attachmentCount ? textField(plainText, 'Message', 24000, true) : '');
    const { html = '', text = '' } = hasHtml ? formatMessage(markup, attachmentCount) : { text: plainText };
    const body = textField(text, 'Message', 24000, true);
    const optimized = Object.hasOwn(input, 'image_proofs') ? await reviewedImages(config, id, files, proofs) : await optimizeImages(files, copied.length, formats);

    return { subject, html, hasHtml, body, attachments: [...copied, ...optimized] };
};

const verifyPriorMailing = async (client, { id = '', listId = '', message = {}, recipientIds = [] } = {}) => {
    const { subject = '', body = '', html = '', hasHtml = false, attachments = [] } = message;
    const { rows: [{ list_id: previousList = '', subject: previousSubject = '', body: previousBody = '', html: previousHtml = false } = {}] = [] }
        = await client.query(`SELECT m.list_id, m.subject, m.body, h.html FROM mailings m LEFT JOIN mailing_html h ON h.mailing_id = m.id
            WHERE m.id = ?1`, [id]);

    if (previousList !== listId || previousSubject !== subject || previousBody !== body || (hasHtml ? previousHtml !== html : previousHtml !== null)) {
        throw requestError(409, 'This mailing ID belongs to a different message. Check your list activity.');
    }

    const saved = await savedAttachments(client, id);

    if (saved.length !== attachments.length || !saved.every((file, index) => sameAttachment(file, attachments.at(index)))) {
        throw requestError(409, 'This mailing ID belongs to a different message. Check your list activity.');
    }

    if (!recipientIds.length) return;

    const { rows = [] } = await client.query('SELECT recipient_id FROM deliveries WHERE mailing_id = ?1', [id]);
    const savedIds = new Set(rows.map(({ recipient_id: recipientId = '' } = {}) => recipientId));

    if (savedIds.size !== recipientIds.length || !recipientIds.every(recipientId => savedIds.has(recipientId))) {
        throw requestError(409, 'This mailing already has a different recipient selection. Check Activity before sending again.');
    }
};

const addDeliveries = async (client, id, listId, recipientIds) => {
    const selection = recipientIds.length ? `AND r.id IN (${placeholders(recipientIds)})` : '';
    const { rowCount = 0 } = await client.query(`INSERT INTO deliveries (mailing_id, recipient_id)
        SELECT ?1, r.id FROM recipients r WHERE r.list_id = ?2 AND r.status = 'confirmed'
        AND (${recipientIsActive}) ${selection} ORDER BY r.created_at, r.rowid`, [id, listId, ...recipientIds]);

    if (recipientIds.length && rowCount !== recipientIds.length) {
        throw requestError(409, 'Some reviewed recipients are no longer eligible. Close this review and review the message again.');
    }

    if (!rowCount) throw requestError(409, 'Choose at least one active, confirmed recipient before sending.');

    if (rowCount > activeRecipientLimit) throw requestError(409, recipientOverageMessage(rowCount - activeRecipientLimit));
};

const storeContent = async (client, id, { html = '', hasHtml = false, attachments = [] } = {}) => {
    if (hasHtml) await client.query('INSERT INTO mailing_html (mailing_id, html) VALUES (?1, ?2)', [id, html]);

    if (!attachments.length) return;

    await client.batch(attachments.map(({ name = '', type = '', data = [] } = {}, position) => ({
        sql: `INSERT INTO mailing_attachments (id, mailing_id, position, name, type, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
        args: [randomUUID(), id, position, name, type, data]
    })));
};

export const createMailing = async (database, config, { input = {}, actor = {} } = {}) => {
    const { id: rawId = '', list_id: listId = '', recipient_ids: selection = [] } = input;
    const id = requireId(rawId);

    await accessibleList(database, listId, actor, config, true);

    const recipientIds = Object.hasOwn(input, 'recipient_ids') ? selectedIds(selection) : [];

    if (recipientIds.length > activeRecipientLimit) throw requestError(400, recipientOverageMessage(recipientIds.length - activeRecipientLimit));

    const message = await mailingMessage(database, config, { id, listId, input });
    const { subject = '', body = '' } = message;

    return database.transaction(async (client) => {
        const list = await accessibleList(client, listId, actor, config, true);
        const { name = '', sender_email: sender = '', reply_to: reply = '' } = list;

        requireConfiguredAddresses(config, list);

        const { rowCount = 0 } = await client.query(`INSERT INTO mailings (id, list_id, list_name, sender_email, reply_to, subject, body)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT (id) DO NOTHING`, [id, listId, name, sender, reply, subject, body]);

        if (!rowCount) {
            await verifyPriorMailing(client, { id, listId, message, recipientIds });

            return { id };
        }

        await addDeliveries(client, id, listId, recipientIds);
        await storeContent(client, id, message);

        return { id };
    });
};
