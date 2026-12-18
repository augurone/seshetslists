import { missingHandler } from './dom.js';
import { confirmationCard, privacyNotice, signupCard, unsubscribeCard } from './subscriber-views.js';
import { escape, textLink } from './ui.js';

const unavailableMarkup = (message, account) => `<p class="text-slate">${escape(message)}</p>
    ${account ? `<p><a class="${textLink}" href="/">Back to sign in</a></p>` : ''}`;

export const createAccessActions = ({
    api = missingHandler('api'), publicCard = missingHandler('publicCard'), showLogin = missingHandler('showLogin'), showAdminAccount = missingHandler('showAdminAccount'),
    showPasswordReset = missingHandler('showPasswordReset'), ownerPasswordHelp = missingHandler('ownerPasswordHelp'), refreshDashboard = missingHandler('refreshDashboard'),
    focusHeading = missingHandler('focusHeading'),
    setSession = missingHandler('setSession'), action: route = '', token = '', signupListId = ''
} = {}) => {
    if (typeof api !== 'function' || typeof publicCard !== 'function' || typeof showLogin !== 'function' ||
        typeof showAdminAccount !== 'function' || typeof showPasswordReset !== 'function' || typeof ownerPasswordHelp !== 'function' ||
        typeof refreshDashboard !== 'function' || typeof focusHeading !== 'function' || typeof setSession !== 'function') {
        throw new TypeError('The access workflow needs request, session, and view handlers.');
    }

    const showCard = ({ title = '', content = '' } = {}, moveFocus = false) => publicCard(title, content, moveFocus);
    const loadConfirmation = () => api('confirm', { params: { token } });

    const loadRoute = async () => {
        if (route === 'subscribe') {
            showCard(signupCard(await api('subscribe', { params: { list: signupListId } })));

            return;
        }

        if (route === 'confirm') {
            showCard(confirmationCard(await loadConfirmation()));

            return;
        }

        if (route === 'unsubscribe') {
            const subscription = token ? await api('unsubscribe', { params: { token } }) : false;

            showCard(unsubscribeCard(subscription));

            return;
        }

        if (route === 'admin-account') {
            showAdminAccount(await api('admin-account', { params: { token } }));

            return;
        }

        if (route === 'reset-admin-password') {
            showPasswordReset();

            return;
        }

        const { signed_in: signedIn = false } = await api('session');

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
        await acceptSession(await api('login', { data }));
    };

    const adminAccount = async ({ data: { password = '' } = {} } = {}) => {
        await acceptSession(await api('admin-account', { data: { token, password } }), true);
    };

    const resetPassword = async ({ data = {} } = {}) => {
        const { preview_mail: preview = false } = await api('reset-admin-password', { data });
        const instructions = preview
            ? 'If an invited admin has already set a password for this email, open the reset link from the mail preview in the server log.'
            : 'If an invited admin has already set a password for this email, they’ll receive a password reset link by email.';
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

        const outcome = await api('confirm', { data: { token } });

        showCard(confirmationCard({ ...info, ...outcome }), true);
    };

    const unsubscribe = async ({ event: { submitter = false } = {} } = {}) => {
        const control = submitter || {};
        const { value: scope = 'list' } = control;
        const result = await api('unsubscribe', { data: { token, scope } });

        showCard(unsubscribeCard(result), true);
    };

    const subscribe = async ({ data: { email = '' } = {} } = {}) => {
        await api('subscribe', { data: { list_id: signupListId, email } });
        publicCard('Check your inbox',
            '<p class="text-slate">If the address is eligible, you’ll receive an email with a link to confirm your subscription.</p>', true);
    };

    return { boot, forms: {
        login, 'admin-account': adminAccount, 'reset-admin-password': resetPassword, confirm, unsubscribe, subscribe
    } };
};
