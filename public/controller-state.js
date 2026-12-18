import { prepareImagePath, requestFile, requestJson, requestPreparedImage } from './requests.js';
import { publicLocation } from './subscriber-views.js';

export const route = publicLocation(location);

const { action: publicAction = '' } = route;
const { origin = '' } = location;
const sessionKey = 'seshets-lists-admin';
const publicActions = new Set(['subscribe', 'unsubscribe', 'confirm', 'admin-account', 'reset-admin-password']);
let bearer = publicActions.has(publicAction) ? '' : sessionStorage.getItem(sessionKey) ?? '';

export let state = {
    overview: { lists: [], senders: [], forwarders: [] }, user: {}, list: {}, mailing: {},
    section: 'list', view: 'recipients', ownerPage: 'lists', ownerData: {}, busy: false
};

export const updateState = (changes = {}) => {
    state = { ...state, ...changes };
};

export const currentListId = () => {
    const { list = {} } = state;
    const { id = '' } = list;

    return id;
};

export const hasSession = () => Boolean(bearer);

export const setSession = (token) => {
    bearer = token;
    sessionStorage.setItem(sessionKey, token);
};

export const clearSession = () => {
    bearer = '';
    sessionStorage.removeItem(sessionKey);
};

export const apiGet = (path, params = {}) => requestJson({ path, params, origin, bearer });
export const apiPost = (path, data = {}) => requestJson({ path, origin, bearer, data });
export const apiWrite = (method, path, data = {}) => requestJson({ method, path, origin, bearer, ...(Object.keys(data).length ? { data } : {}) });
export const apiFile = (action, input = {}) => requestFile({ action, origin, bearer, ...input });
export const apiGetFile = path => requestFile({ path, origin, bearer });
export const prepareImageRequest = (listId, data) => requestPreparedImage({ path: prepareImagePath(listId), origin, bearer, data });
