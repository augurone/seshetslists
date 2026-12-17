const unavailable = "Seshet's Lists could not complete the request.";
const subscriptionRoutes = new Set(['subscribe', 'unsubscribe']);

const apiError = (message, status) => {
    // eslint-disable-next-line resilient/prefer-safe-transformations -- The HTTP status travels with the native Error and its stack.
    return Object.assign(new Error(message), { status });
};

const readJson = async (response) => {
    try {
        const data = await response.json();

        return data && typeof data === 'object' ? data : {};
    } catch {
        return {};
    }
};

const request = async ({ action = '', origin = '', bearer = '', params = {}, ...payload } = {}) => {
    const subscription = subscriptionRoutes.has(action);
    const query = new URLSearchParams(subscription ? params : { action, ...params });
    const endpoint = subscription ? `/api/${action}` : '/api/mail';
    const url = new URL(`${endpoint}?${query}`, origin);
    const { data = false } = payload;
    const post = Object.hasOwn(payload, 'data');
    const multipart = data instanceof FormData;
    const headers = {
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        ...(post && !multipart ? { 'Content-Type': 'application/json' } : {})
    };
    const body = post ? { body: multipart ? data : JSON.stringify(data) } : {};
    const response = await fetch(url, { method: post ? 'POST' : 'GET', headers, ...body });
    const { ok = false, status = 500 } = response;

    if (ok) return response;

    const { error = '' } = await readJson(response);

    throw apiError(error || unavailable, status);
};

export const requestJson = async (input) => {
    const response = await request(input);

    return readJson(response);
};

export const requestFile = async (input) => {
    const response = await request(input);

    return response.blob();
};

export const requestPreparedImage = async (input) => {
    const response = await request({ ...input, action: 'prepare-image' });
    const { headers = new Headers() } = response;
    const name = decodeURIComponent(headers.get('X-Image-Name') ?? '');
    const proof = headers.get('X-Image-Proof');

    if (!name || !proof) throw new Error('The image could not be prepared. Try saving it again.');

    const blob = await response.blob();
    const { type = '' } = blob;

    return { file: new File([blob], name, { type }), proof };
};
