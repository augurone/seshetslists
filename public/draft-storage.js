let opened;
const editPrefix = 'seshets-lists-draft-edit:';
const editKey = (key = []) => editPrefix + key.join(':');

const storeEdit = (key, value = '') => {
    try {
        sessionStorage.setItem(editKey(key), value);

        return true;
    } catch {
        // IndexedDB can still save the draft if synchronous storage is unavailable.
        return false;
    }
};

// Keep the most recent text edit synchronously until the IndexedDB write commits.
export const writeDraftEdit = (key = [], draft = {}) => {
    const revision = crypto.randomUUID();

    storeEdit(key, JSON.stringify({ ...draft, revision }));

    return revision;
};

export const readDraftEdit = (key = []) => {
    try {
        const raw = sessionStorage.getItem(editKey(key));

        if (!raw) return {};

        const edit = JSON.parse(raw);

        if (!edit || typeof edit !== 'object') return {};

        const { subject, images = [] } = edit;

        return typeof subject === 'string' && Array.isArray(images) ? edit : {};
    } catch {
        return {};
    }
};

const matchesRevision = (edit, revision = '') => {
    if (!edit || typeof edit !== 'object') return false;

    const { revision: savedRevision = '' } = edit;

    return savedRevision === revision;
};

export const clearDraftEdit = (key = [], revision = '') => {
    try {
        if (revision && !matchesRevision(readDraftEdit(key), revision)) return false;

        sessionStorage.removeItem(editKey(key));

        return true;
    } catch {
        return false;
    }
};

export const clearDraftEdits = () => {
    try {
        const indices = Array.from({ length: sessionStorage.length }, (_, index) => index);
        const keys = indices.map(index => sessionStorage.key(index));
        const edits = keys.filter(key => key && key.startsWith(editPrefix));

        edits.forEach(key => sessionStorage.removeItem(key));

        return true;
    } catch {
        return false;
    }
};

const openDrafts = () => new Promise((resolve, reject) => {
    const request = indexedDB.open('seshets-lists-drafts', 1);

    request.addEventListener('upgradeneeded', () => request.result.createObjectStore('drafts'));
    request.addEventListener('success', () => {
        const { result = false } = request;

        resolve(result);
    });
    request.addEventListener('error', () => {
        const { error = new Error('Could not open draft storage.') } = request;

        reject(error);
    });
});

const draftRequest = async (mode = 'readonly', operation) => {
    if (typeof operation !== 'function') throw new TypeError('Draft storage requires an operation.');

    opened ??= openDrafts();
    const database = await opened;

    return new Promise((resolve, reject) => {
        const transaction = database.transaction('drafts', mode);
        const request = operation(transaction.objectStore('drafts'));

        transaction.addEventListener('complete', () => {
            const { result = false } = request;

            resolve(result);
        });
        transaction.addEventListener('abort', () => {
            const { error = new Error('Draft transaction aborted.') } = transaction;

            reject(error);
        });
    });
};

export const readStoredDraft = (key = []) => draftRequest('readonly', drafts => drafts.get(key));
export const writeStoredDraft = (key = [], draft = {}) => draftRequest('readwrite', drafts => drafts.put(draft, key));
const removeDraftRecord = (drafts, key) => {
    // eslint-disable-next-line resilient/prefer-safe-transformations -- The IndexedDB transaction owns the persistent deletion.
    return drafts.delete(key);
};

export const deleteStoredDraft = (key = [], matchingId = '') => draftRequest('readwrite', (drafts) => {
    if (!matchingId) return removeDraftRecord(drafts, key);

    // Check the ID in the same write transaction so another tab's draft survives.
    const request = drafts.get(key);

    request.addEventListener('success', () => {
        const { result: { id = '' } = {} } = request;

        if (id === matchingId) removeDraftRecord(drafts, key);
    });

    return request;
});

export const clearStoredDrafts = () => draftRequest('readwrite', (drafts) => {
    // eslint-disable-next-line resilient/prefer-safe-transformations -- The IndexedDB transaction owns the persistent deletion.
    return drafts.clear();
});
