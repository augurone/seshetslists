import { dispatchCommand } from './click-actions.js';
import { draftFor } from './compose-drafts.js';
import { bindControllerEvents } from './controller-events.js';
import { currentListId, state } from './controller-state.js';
import { accessForms, body, boot, changeControl, dialog, editSubject, listTeamDialog, navigateList, openView, run, saveImageSettings, shareDialog } from './dashboard.js';
import { dispatchForm } from './form-actions.js';

const listDialogCommand = (action, button) => {
    const { list = {}, busy = false } = state;

    if (busy) return;

    const { can_manage: manage = false, signup_url: url = '' } = list;

    if (!manage) return;

    if (action === 'list-team') {
        listTeamDialog(list, button);

        return;
    }

    if (url) shareDialog(list, button);
};

const editImage = (button) => {
    const { form = false } = button;

    if (!form) return;

    void run(() => saveImageSettings(button, draftFor(currentListId())), form, form.querySelector('#image-settings-error'));
};

const onClick = ({ kind = '', hash = '', view = '', action = '', id = '', button = false } = {}) => {
    if (kind === 'route') {
        void run(() => navigateList(hash));

        return;
    }

    if (kind === 'tab') {
        void run(() => openView(view));

        return;
    }

    if (action === 'list-team' || action === 'share-signup') {
        listDialogCommand(action, button);

        return;
    }

    if (action === 'save-image') {
        editImage(button);

        return;
    }

    void run(() => dispatchCommand(action, { id, button, action }));
};

const onSubmit = ({ action = '', data = {}, form = false, event = {} } = {}) => {
    const { [action]: accessForm = false } = accessForms;

    if (Object.hasOwn(accessForms, action) && typeof accessForm === 'function') {
        void run(() => accessForm({ data, form, event, action }), form);

        return;
    }

    void run(() => dispatchForm(action, { data, form, event, action }), form);
};

const isBusy = () => {
    const { busy = false } = state;

    return busy;
};

bindControllerEvents(body, dialog, { isBusy, onClick, onSubmit, onInput: editSubject, onChange: changeControl });
await boot();
