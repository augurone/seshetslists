import { requestError } from './security.js';

export const sourceIdentifier = (value, field) => {
    if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > 200 || /[\p{C}]/u.test(value)) {
        throw requestError(400, `Invalid source ${field}.`);
    }

    return value;
};

const sourceUrl = (value) => {
    if (typeof value !== 'string' || value.length > 2048) throw requestError(400, 'Invalid source URL.');

    const { protocol = '', username = '', password = '', href = '' } = URL.parse(value) ?? {};

    if (!['https:', 'http:'].includes(protocol) || username || password) throw requestError(400, 'Invalid source URL.');

    return href;
};

export const mailingSource = (source) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) throw requestError(400, 'Invalid mailing source.');

    const { system = '', resource_type: type = '', resource_id: resource = '', publication_id: publication = '', url = '' } = source;

    return {
        system: sourceIdentifier(system, 'system'),
        resource_type: sourceIdentifier(type, 'resource type'),
        resource_id: sourceIdentifier(resource, 'resource ID'),
        publication_id: sourceIdentifier(publication, 'publication ID'),
        url: url === '' ? url : sourceUrl(url)
    };
};
