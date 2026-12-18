import { alertLine, escape, field, formStack, help, input, primary, secondary, textLink } from './ui.js';

const publicRoutes = { '/subscribe': 'subscribe', '/privacy': 'unsubscribe', '/unsubscribe': 'unsubscribe' };

export const publicLocation = ({ pathname = '/', search = '' } = {}) => {
    const query = new URLSearchParams(search);
    const confirmationPath = /^\/confirm\/([^/]+)\/?$/.exec(pathname) ?? [];
    const { [pathname]: publicRoute = '' } = publicRoutes;
    const action = confirmationPath.length ? 'confirm' : publicRoute || query.get('action') || '';
    const [, token = query.get('token') ?? ''] = confirmationPath;

    return { action, token, signupListId: query.get('list') ?? '' };
};

export const confirmationCard = ({ status = '', name = '', description = '', invitation_valid: valid = false, privacy_url: privacy = '' } = {}) => {
    if (status === 'approved') return { title: 'Subscription approved by admin' };

    if (status === 'confirmed') {
        return { title: 'Subscription confirmed', content: `<p class="wrap-anywhere text-slate">You’ll receive new messages from ${escape(name)}.</p>` };
    }

    if (!valid) return { title: 'Invitation expired', content: '<p class="text-slate">Ask the list owner to send you a new invitation.</p>' };

    const content = `
    <p class="wrap-anywhere">Mailing list <strong>${escape(name)}</strong></p>
    <p class="wrap-break-word text-slate">${escape(description)}</p>
    <p class="${help}">Your email address will be used to send you messages from this list.
      <a class="${textLink}" href="${escape(privacy)}" rel="noreferrer">Privacy and unsubscribe</a>
    </p>
    <form class="grid justify-items-start gap-3" id="form-confirm">
      ${alertLine}<button class="${primary}" type="submit">Confirm subscription</button>
    </form>`;

    return { title: 'Confirm subscription', content };
};

export const privacyNotice = `<section aria-label="Privacy notice" class="space-y-3 border-s-2 border-goldenrod ps-4 text-slate">
  <p>We use your email address and subscription information only to confirm your signup, send messages from the lists you chose, and manage your subscription.</p>
  <p>We do not sell your data. Seshet’s Lists does not use cookies. The administrator dashboard uses browser session storage to keep administrators signed in.</p>
</section>`;

export const unsubscribeCard = (result = false) => {
    if (!result) return {
        title: 'Privacy and unsubscribe',
        content: `${privacyNotice}<p class="${help}">Your personal unsubscribe link from a list email opens the removal options on this page.</p>`
    };

    const { all_unsubscribed: all = false, status = '', name = 'this list' } = result;

    if (all) return { title: 'Unsubscribed from all lists', content: `<p>Your email address was removed from Seshet’s Lists.</p>${privacyNotice}` };

    const removed = status === 'unsubscribed';
    const list = escape(name ?? 'this list');
    const content = `
    <p class="wrap-anywhere">${removed ? 'You were removed from' : 'Mailing list'} <strong>${list}</strong>.</p>
    ${privacyNotice}
    <form class="${formStack} mt-2 justify-items-start" id="form-unsubscribe">
      ${alertLine}
      <footer class="flex flex-wrap gap-2">
        ${removed ? '' : `<button type="submit" class="${primary}" value="list">Unsubscribe from this list</button>`}
        <button type="submit" class="${secondary}" value="all" aria-describedby="all-lists-help">Unsubscribe from all lists</button>
      </footer>
      <p id="all-lists-help" class="${help}">Unsubscribing from all lists deletes your email address and every list membership.</p>
    </form>`;

    return { title: removed ? 'Unsubscribed' : 'Privacy and unsubscribe', content };
};

const signupForm = privacy => `<form class="${formStack} mt-2" id="form-subscribe">
      <label class="${field}">Email address<input class="${input}" type="email" name="email" autocomplete="email" aria-describedby="signup-help" required></label>
      <p id="signup-help" class="${help}">We’ll email you a link to confirm your subscription.
        <a class="${textLink}" href="${escape(privacy)}" rel="noreferrer">Privacy and unsubscribe</a>
      </p>
      ${alertLine}<button class="${primary} justify-self-start" type="submit">Subscribe</button>
    </form>`;

export const signupCard = ({ name = '', description = '', accepting_signups: accepting = false, list_full: full = false, privacy_url: privacy = '' } = {}) => {
    const message = full ? 'This list is full.' : 'Signups for this list are paused. Try again later.';
    const signup = accepting ? signupForm(privacy) : `<p class="text-slate">${message}</p>`;

    return { title: name, content: `<p class="wrap-break-word text-slate">${escape(description)}</p>${signup}` };
};
