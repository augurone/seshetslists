const unavailable = "Seshet's Lists could not complete the request.";
export const subscribePath = '/api/v1/subscribe';
export const confirmPath = '/api/v1/confirm';
export const unsubscribePath = '/api/v1/unsubscribe';
export const sessionPath = '/api/v1/session';
export const adminAccountPath = '/api/v1/admin-account';
export const passwordResetPath = `${adminAccountPath}/password-reset`;
export const adminsPath = '/api/v1/admins';
export const adminPath = id => `${adminsPath}/${encodeURIComponent(id)}`;
export const backupExportPath = '/api/v1/backups/export';
export const backupRestoresPath = '/api/v1/backup-restores';
export const backupRestorePath = id => `${backupRestoresPath}/${encodeURIComponent(id)}`;
export const databasePurgePath = '/api/v1/database/purge';
export const recoveryLogExportPath = '/api/v1/recovery-log/export';
export const listsPath = '/api/v1/lists';
export const recipientsPath = '/api/v1/recipients';
export const registrationMailPath = '/api/v1/registration-mail';
export const smtpReceiptsPath = '/api/v1/smtp-receipts';
export const bouncesPath = '/api/v1/bounces';
export const bounceCheckPath = `${bouncesPath}/check`;
export const listPath = listId => `${listsPath}/${encodeURIComponent(listId)}`;
export const membershipsPath = listId => `${listPath(listId)}/memberships`;
export const membershipPath = (listId, id) => `${membershipsPath(listId)}/${encodeURIComponent(id)}`;
export const mailingsPath = listId => `${listPath(listId)}/mailings`;
export const mailingPath = (listId, id) => `${mailingsPath(listId)}/${encodeURIComponent(id)}`;
export const mailingAttachmentPath = (listId, id, attachmentId) => `${mailingPath(listId, id)}/attachments/${encodeURIComponent(attachmentId)}`;
export const prepareImagePath = listId => `${listPath(listId)}/images/prepare`;

const apiError = (message, status, { code = '', id = '' } = {}) => {
    // eslint-disable-next-line resilient/prefer-safe-transformations -- The HTTP status travels with the native Error and its stack.
    return Object.assign(new Error(message), { status, code, id });
};

const readJson = async (response) => {
    try {
        const data = await response.json();

        return data && typeof data === 'object' ? data : {};
    } catch {
        return {};
    }
};

const request = async ({ action = '', path = '', origin = '', bearer = '', params = {}, method = '', ...payload } = {}) => {
    const query = new URLSearchParams(path ? params : { action, ...params });
    const endpoint = path || '/api/mail';
    const url = new URL(endpoint, origin);
    // eslint-disable-next-line resilient/prefer-safe-transformations -- Set query parameters on the request's own URL.
    url.search = query.toString();
    const { data = false } = payload;
    const post = Object.hasOwn(payload, 'data');
    const multipart = data instanceof FormData;
    const headers = {
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        ...(post && !multipart ? { 'Content-Type': 'application/json' } : {})
    };
    const body = post ? { body: multipart ? data : JSON.stringify(data) } : {};
    const response = await fetch(url, { method: method || (post ? 'POST' : 'GET'), headers, ...body });
    const { ok = false, status = 500 } = response;

    if (ok) return response;

    const { error = '', code = '', id = '' } = await readJson(response);

    throw apiError(error || unavailable, status, { code, id });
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
    const response = await request(input);
    const { headers = new Headers() } = response;
    const name = decodeURIComponent(headers.get('X-Image-Name') ?? '');
    const proof = headers.get('X-Image-Proof');

    if (!name || !proof) throw new Error('The image could not be prepared. Try saving it again.');

    const blob = await response.blob();
    const { type = '' } = blob;

    return { file: new File([blob], name, { type }), proof };
};
