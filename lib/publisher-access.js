import { createHash, timingSafeEqual } from 'node:crypto';

import { accessibleList } from './list-access.js';
import { requestError, uuidPattern } from './security.js';

const digest = value => createHash('sha256').update(value).digest();

const publisherGrant = ({ publisherList = '', publisherToken = '' } = {}) => {
    const valid = uuidPattern.test(publisherList) && /^[A-Za-z0-9_-]{32,}$/.test(publisherToken);

    return valid ? digest(publisherToken) : false;
};

export const eventSource = { system: 'events', resource_type: 'event' };

export const publisherScope = mailingId => `(? = '' OR EXISTS (
    SELECT 1 FROM mailing_sources s WHERE s.mailing_id = ${mailingId} AND s.system = ? AND s.resource_type = ?))`;

export const publisherSource = publisher => publisher ? [publisher, eventSource.system, eventSource.resource_type] : ['', '', ''];

export const publisherActor = ({ headers = new Headers() }, config) => {
    const grant = publisherGrant(config);
    const [, token = ''] = /^Bearer ([A-Za-z0-9_-]{32,})$/i.exec(headers.get('authorization') ?? '') ?? [];

    if (!grant || !token || !timingSafeEqual(grant, digest(token))) return false;

    return { publisher: grant.toString('hex') };
};

export const publisherAuthorized = (listId, publisher, config) => {
    const { publisherList = '' } = config;
    const grant = publisherGrant(config);

    return Boolean(grant && listId === publisherList && publisher === grant.toString('hex'));
};

export const mailingAccess = async (database, listId, actor, config) => {
    const { publisher = '' } = actor;

    if (!publisher) return accessibleList(database, listId, actor, config, true);

    if (!publisherAuthorized(listId, publisher, config)) throw requestError(403, 'This list is outside the event publisher grant.');

    const { rows: [list = false] = [] } = await database.query('SELECT * FROM lists WHERE id = ?', [listId]);

    if (!list) throw requestError(404, 'Mailing list not found.');

    return list;
};

export const requirePublisherSend = ({ audience = {}, source = {} } = {}) => {
    const { mode = '' } = audience ?? {};
    const { system = '', resource_type: type = '' } = source ?? {};

    if (mode !== 'active_confirmed' || system !== eventSource.system || type !== eventSource.resource_type) {
        throw requestError(403, 'The event publisher can only send an event publication to the active, confirmed audience.');
    }
};
