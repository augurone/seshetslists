let opened;
const editPrefix = 'seshets-lists-draft-edit:';
const editKey = key => editPrefix + key.join(':');

// Keep the most recent text edit synchronously until the IndexedDB write commits.
export function writeDraftEdit(key, draft) {
  const revision = crypto.randomUUID();
  try {
    sessionStorage.setItem(editKey(key), JSON.stringify({ ...draft, revision }));
  } catch { /* IndexedDB can still save the draft. */ }
  return revision;
}

export function readDraftEdit(key) {
  try {
    const edit = JSON.parse(sessionStorage.getItem(editKey(key)));
    return typeof edit?.subject === 'string' && Array.isArray(edit.images) ? edit : null;
  } catch {
    return null;
  }
}

export function clearDraftEdit(key, revision) {
  try {
    if (!revision || readDraftEdit(key)?.revision === revision) sessionStorage.removeItem(editKey(key));
  } catch { /* Browser storage is unavailable. */ }
}

export function clearDraftEdits() {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(editPrefix)) sessionStorage.removeItem(key);
    }
  } catch { /* Browser storage is unavailable. */ }
}

function draftRequest(mode, operation) {
  opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('seshets-lists-drafts', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('drafts');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  return opened.then(database => new Promise((resolve, reject) => {
    const transaction = database.transaction('drafts', mode);
    const request = operation(transaction.objectStore('drafts'));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error);
  }));
}

export const readStoredDraft = key => draftRequest('readonly', drafts => drafts.get(key));
export const writeStoredDraft = (key, draft) => draftRequest('readwrite', drafts => drafts.put(draft, key));
export const deleteStoredDraft = key => draftRequest('readwrite', drafts => drafts.delete(key));
export const clearStoredDrafts = () => draftRequest('readwrite', drafts => drafts.clear());
