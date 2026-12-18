import { missingHandler } from './dom.js';
const listTab = element => element.closest('button[role="tab"][aria-controls="list-panel"]');

const tabKey = (event) => {
    const { target = false, key = '' } = event;

    if (!(target instanceof Element)) return;

    const tab = listTab(target);

    if (!tab) return;

    const { parentElement: group = false } = tab;

    if (!group) return;

    const tabs = Array.from(group.querySelectorAll('[role="tab"]'));
    const index = tabs.indexOf(tab);
    const keys = {
        ArrowLeft: tabs.at(index - 1),
        ArrowRight: tabs.at(index + 1) ?? tabs.at(0),
        Home: tabs.at(0),
        End: tabs.at(-1)
    };

    if (!Object.hasOwn(keys, key)) return;

    const { [key]: choice = false } = keys;

    if (!choice) return;

    event.preventDefault();
    choice.click();
};

const clickIntent = (event) => {
    const { target = false, metaKey = false, ctrlKey = false, shiftKey = false, altKey = false } = event;

    if (!(target instanceof Element)) return {};

    const link = target.closest('a[href^="/#"]');

    if (link && (metaKey || ctrlKey || shiftKey || altKey)) return {};

    if (link) {
        event.preventDefault();

        const { hash = '' } = link;

        return { kind: 'route', hash };
    }

    const tab = listTab(target);

    if (tab) {
        const { id = '' } = tab;

        return { kind: 'tab', view: id.slice('tab-'.length) };
    }

    const button = target.closest('button[type="button"][id^="command-"]');

    if (!button) return {};

    const { id: buttonId = '' } = button;
    const [action = '', id = ''] = buttonId.slice('command-'.length).split('--');

    return { kind: 'command', action, id, button };
};

const submission = (event, busy) => {
    const { target: form = false } = event;

    if (!(form instanceof HTMLFormElement)) return {};

    const { method = '' } = form;
    const id = form.getAttribute('id') ?? '';

    if (method === 'dialog' && busy) event.preventDefault();

    if (method === 'dialog' || !id.startsWith('form-')) return {};

    event.preventDefault();

    const action = id.slice('form-'.length);
    const data = Object.fromEntries(new FormData(form));

    return { action, data, form, event };
};

export const bindControllerEvents = (root, dialog, {
    isBusy = missingHandler('isBusy'), onClick = missingHandler('onClick'), onSubmit = missingHandler('onSubmit'), onInput = missingHandler('onInput'), onChange = missingHandler('onChange')
} = {}) => {
    if (typeof isBusy !== 'function' || typeof onClick !== 'function' || typeof onSubmit !== 'function' ||
        typeof onInput !== 'function' || typeof onChange !== 'function') {
        throw new TypeError('The browser controller needs event handlers.');
    }

    root.addEventListener('keydown', tabKey);
    root.addEventListener('input', onInput);
    root.addEventListener('change', onChange);
    root.addEventListener('click', (event) => {
        const intent = clickIntent(event);

        if (Object.hasOwn(intent, 'kind')) onClick(intent);
    });
    root.addEventListener('submit', (event) => {
        const intent = submission(event, isBusy());

        if (Object.hasOwn(intent, 'action')) onSubmit(intent);
    });
    dialog.addEventListener('cancel', (event) => {
        if (isBusy()) event.preventDefault();
    });
};
