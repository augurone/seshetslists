import { mailingAttachmentPath } from '../public/requests.js';
import { requireId } from './list-access.js';
import { mailingState } from './mailing-queue.js';
import { sourceIdentifier } from './mailing-source.js';
import { deliveryRows, mailingSummary } from './mailings.js';
import { eventSource, mailingAccess, publisherScope, publisherSource } from './publisher-access.js';
import { requestError } from './security.js';

const summary = mailingSummary(`,
    ${mailingState} AS state,
    (SELECT json_object('system', s.system, 'resource_type', s.resource_type, 'resource_id', s.resource_id,
                        'publication_id', s.publication_id, 'url', s.url)
     FROM mailing_sources s WHERE s.mailing_id = m.id) AS source_json`);

const summaryWithSource = ({ source_json: source = '', ...mailing }) => source ? { ...mailing, source: JSON.parse(source) } : mailing;

const pageSize = (limit) => {
    const size = Number(limit);

    if (!/^\d{1,2}$/.test(limit) || size < 1 || size > 50) throw requestError(400, 'Choose an archive page size from 1 to 50.');

    return size;
};

const pageCursor = (cursor) => {
    if (!cursor) return [0, ''];

    const match = /^(\d{1,12})\.([\da-f-]{36})$/i.exec(cursor);

    if (!match) throw requestError(400, 'Invalid archive cursor.');

    const [, timestamp = '', id = ''] = match;

    return [Number(timestamp), requireId(id)];
};

const readPage = async (database, { listId = '', limit = '50', cursor = '', system = '', publication = '', resource = '', publisher = '' }) => {
    const size = pageSize(limit);
    const [timestamp = 0, after = ''] = pageCursor(cursor);
    const { system: eventSystem = '', resource_type: eventType = '' } = eventSource;

    if ((publication || resource) && !system && !publisher) throw requestError(400, 'Choose a source system for the archive lookup.');

    if (publisher && system && system !== eventSystem) throw requestError(403, 'This source is outside the event publisher grant.');

    const sourceSystem = publisher ? eventSystem : system && sourceIdentifier(system, 'system');
    const publicationId = publication && sourceIdentifier(publication, 'publication ID');
    const resourceId = resource && sourceIdentifier(resource, 'resource ID');
    const { rows = [] } = await database.query(`${summary}
        WHERE m.list_id = ?1 AND (?3 = '' OR (m.created_at, m.id) < (?2, ?3))
        AND (?5 = '' OR m.id IN (SELECT mailing_id FROM mailing_sources WHERE system = ?5
            AND (?6 = '' OR publication_id = ?6) AND (?7 = '' OR resource_id = ?7) AND (?8 = '' OR resource_type = ?8)))
        GROUP BY m.id ORDER BY m.created_at DESC, m.id DESC LIMIT ?4`,
    [listId, timestamp, after, size + 1, sourceSystem, publicationId, resourceId, publisher ? eventType : '']);
    const mailings = rows.slice(0, size).map(summaryWithSource);
    const { created_at: created = 0, id = '' } = mailings.at(-1) ?? {};

    return { mailings, next_cursor: rows.length > size ? `${created}.${id}` : '' };
};

const requireMailing = async (database, id, listId) => {
    const { rows = [] } = await database.query('SELECT id FROM mailings WHERE id = ? AND list_id = ?', [requireId(id), listId]);

    if (!rows.length) throw requestError(404, 'Mailing not found.');
};

const readDetail = async (database, { id = '', listId = '', rendered = false, summaryOnly = false, publisher = '' }) => {
    const { rows: [row = false] = [] } = await database.query(`${summary} WHERE m.id = ?1 AND m.list_id = ?2 AND ${publisherScope('m.id')}
        GROUP BY m.id`, [requireId(id), listId, ...publisherSource(publisher)]);

    if (!row) throw requestError(404, 'Mailing not found.');

    const mailing = summaryWithSource(row);

    if (summaryOnly) return mailing;

    const [{ rows: [body = {}] = [] } = {}, { rows: attachments = [] } = {}] = await Promise.all([
        database.query(`SELECT m.body, h.html, p.content, p.asset_keys FROM mailings m
            LEFT JOIN mailing_html h ON h.mailing_id = m.id
            LEFT JOIN mailing_portable_text p ON p.mailing_id = m.id WHERE m.id = ?1`, [id]),
        database.query(`SELECT id, position, name, type, length(data) AS size FROM mailing_attachments
            WHERE mailing_id = ?1 ORDER BY position`, [id])
    ]);
    const { content = '', asset_keys: serializedKeys = '', body: text = '', html = '' } = body;
    const keys = serializedKeys ? JSON.parse(serializedKeys) : [];
    const assets = attachments.map(({ id: attachmentId = '', position = 0, ...file }) => ({
        ...file, key: keys.at(position) ?? attachmentId, id: attachmentId, position, url: mailingAttachmentPath(listId, id, attachmentId)
    }));

    return { ...mailing, ...(content ? { content: JSON.parse(content) } : {}), assets, ...(rendered ? { rendered: { html, text } } : {}) };
};

const readAttachment = async (database, { id = '', listId = '', attachmentId = '', publisher = '' }) => {
    const { rows: [file = false] = [] } = await database.query(`SELECT a.type, a.data FROM mailing_attachments a
        JOIN mailings m ON m.id = a.mailing_id WHERE m.id = ?1 AND m.list_id = ?2 AND ${publisherScope('m.id')} AND a.id = ?6`,
    [requireId(id), listId, ...publisherSource(publisher), requireId(attachmentId)]);

    if (!file) throw requestError(404, 'Attachment not found.');

    return file;
};

export const archiveReader = (database, config) => {
    const authorized = operation => async ({ listId = '', ...options }, actor) => {
        const { publisher = '' } = actor;

        await mailingAccess(database, listId, actor, config);

        return operation(database, { listId, ...options, publisher }, actor);
    };

    return {
        page: authorized(readPage),
        detail: authorized(readDetail),
        attachment: authorized(readAttachment),
        deliveries: authorized(async (database, { id = '', listId = '', publisher = '' }, actor) => {
            if (publisher) throw requestError(403, 'The event publisher cannot read individual deliveries.');

            await requireMailing(database, id, listId);

            return { deliveries: await deliveryRows(database, id, actor) };
        })
    };
};
