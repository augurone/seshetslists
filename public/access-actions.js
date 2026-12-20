import { missingHandler } from './dom.js';
import { adminAccountPath, confirmPath, passwordResetPath, sessionPath, subscribePath, unsubscribePath } from './requests.js';
import { confirmationCard, privacyNotice, signupCard, unsubscribeCard } from './subscriber-views.js';
import { escape, textLink } from './ui.js';

const unavailableMarkup = (message, account) => `<p class="text-slate">${escape(message)}</p>
    ${account ? `<p><a class="${textLink}" href="/">Back to sign in</a></p>` : ''}`;

export const createAccessActions = ({
    apiGet = missingHandler('apiGet'), apiPost = missingHandler('apiPost'),
    publicCard = missingHandler('publicCard'), showLogin = missingHandler('showLogin'), showAdminAccount = missingHandler('showAdminAccount'),
    showPasswordReset = missingHandler('showPasswordReset'), ownerPasswordHelp = missingHandler('ownerPasswordHelp'), refreshDashboard = missingHandler('refreshDashboard'),
    focusHeading = missingHandler('focusHeading'),
    setSession = missingHandler('setSession'), action: route = '', token = '', signupListId = ''
} = {}) => {
    if (typeof apiGet !== 'function' || typeof apiPost !== 'function' ||
        typeof publicCard !== 'function' || typeof showLogin !== 'function' ||
        typeof showAdminAccount !== 'function' || typeof showPasswordReset !== 'function' || typeof ownerPasswordHelp !== 'function' ||
        typeof refreshDashboard !== 'function' || typeof focusHeading !== 'function' || typeof setSession !== 'function') {
        throw new TypeError('The access workflow needs request, session, and view handlers.');
    }

    const showCard = ({ title = '', content = '' } = {}, moveFocus = false) => publicCard(title, content, moveFocus);
    const loadConfirmation = () => apiGet(confirmPath, { token });

    const loadRoute = async () => {
        if (route === 'subscribe') {
            showCard(signupCard(await apiGet(subscribePath, { list: signupListId })));

            return;
        }

        if (route === 'confirm') {
            showCard(confirmationCard(await loadConfirmation()));

            return;
        }

        if (route === 'unsubscribe') {
            const subscription = token ? await apiGet(unsubscribePath, { token }) : false;

            showCard(unsubscribeCard(subscription));

            return;
        }

        if (route === 'admin-account') {
            showAdminAccount(await apiGet(adminAccountPath, { token }));

            return;
        }

        if (route === 'reset-admin-password') {
            showPasswordReset();

            return;
        }

        const { signed_in: signedIn = false } = await apiGet(sessionPath);

        if (!signedIn) {
            showLogin();

            return;
        }

        await refreshDashboard();
    };

    const boot = async () => {
        try {
            await loadRoute();
        } catch (error) {
            const { message = '' } = error;

            if (route === 'unsubscribe') {
                publicCard('Privacy and unsubscribe', `${privacyNotice}<p class="text-oxblood">${escape(message)}</p>`);

                return;
            }

            if (['subscribe', 'confirm', 'admin-account'].includes(route)) {
                publicCard('Link unavailable', unavailableMarkup(message, route === 'admin-account'));

                return;
            }

            showLogin(message);
        }
    };

    const acceptSession = async ({ token: bearer = '' } = {}, resetRoute = false) => {
        setSession(bearer);

        if (resetRoute) history.replaceState(null, '', '/');

        await refreshDashboard();
        focusHeading();
    };

    const login = async ({ data = {} } = {}) => {
        await acceptSession(await apiPost(sessionPath, data));
    };

    const adminAccount = async ({ data: { password = '' } = {} } = {}) => {
        await acceptSession(await apiPost(adminAccountPath, { token, password }), true);
    };

    const resetPassword = async ({ data = {} } = {}) => {
        const { preview_mail: preview = false } = await apiPost(passwordResetPath, data);
        const instructions = preview
            ? 'If this address belongs to an admin who has set a password, we’ll queue a reset email for preview. Look for the link in the server log.'
            : 'If this address belongs to an admin who has set a password, we’ll queue a reset email. Check your inbox and junk folder for the link.';
        const content = `<p class="text-slate">${instructions}</p>${ownerPasswordHelp()}<p><a class="${textLink}" href="/">Back to sign in</a></p>`;

        publicCard(preview ? 'Check the mail preview' : 'Check your inbox', content, true);
    };

    const confirm = async () => {
        const info = await loadConfirmation();
        const { status = '' } = info;

        if (status === 'approved') {
            showCard(confirmationCard(info), true);

            return;
        }

        const outcome = await apiPost(confirmPath, { token });

        showCard(confirmationCard({ ...info, ...outcome }), true);
    };

    const unsubscribe = async ({ event: { submitter = {} } = {} } = {}) => {
        const { value: scope = 'list' } = submitter ?? {};
        const result = await apiPost(unsubscribePath, { token, scope });

        showCard(unsubscribeCard(result), true);
    };

    const subscribe = async ({ data: { email = '' } = {} } = {}) => {
        await apiPost(subscribePath, { list_id: signupListId, email });
        publicCard('Check your inbox',
            '<p class="text-slate">If your address is eligible, we’ll queue a confirmation email for this list. '
            + 'Check your inbox and junk folder. If the email is delayed, wait at least an hour before requesting another link.</p>', true);
    };

    return { boot, forms: {
        login, 'admin-account': adminAccount, 'reset-admin-password': resetPassword, confirm, unsubscribe, subscribe
    } };
};
