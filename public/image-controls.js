import { activeImages, imageKey } from './compose-drafts.js';
import { replaceMarkup } from './dom.js';
import { imageAlignments, imageSizeLimit } from './image-defaults.js';
import { danger, escape, field, help, input, primary } from './ui.js';

export const imageSize = (bytes) => {
    return bytes < 1024 ? `${bytes} B` : `${Math.ceil(bytes / 1024)} KiB`;
};

const alignments = imageAlignments.map((value) => {
    const [first = ''] = value;

    return [value, first.toUpperCase() + value.slice(1)];
});
const dimensions = [['auto', 'Optimized size'], ['width', 'Set width'], ['height', 'Set height']];
const optionMarkup = (options, selected) => options.map(([value = '', label = ''] = []) => `
    <option value="${value}"${value === selected ? ' selected' : ''}>${label}</option>`).join('');

export const imageControlFields = (draft) => {
    const { selectedImage = '', inlineImages = new Map() } = draft;
    const files = activeImages(draft);
    const file = files.find(file => imageKey(file) === selectedImage);

    if (!file) return '';

    const { name = '', format = '' } = file;
    const { alignment = '', wrap = false, dimension = '', size = 0, alt = '', href = '' } = inlineImages.get(selectedImage) ?? {};

    return `<legend class="sr-only">Image properties</legend><p class="text-sm font-semibold wrap-anywhere">${escape(name)}</p>
    <fieldset class="flex flex-wrap items-center gap-3 text-sm">
      <legend class="mb-1 font-semibold">Preferred format</legend>
      ${[['jpg', 'JPG'], ['png', 'PNG']].map(([value = '', label = ''] = []) => `<label class="flex min-h-8 items-center gap-2">
        <input type="radio" name="imageFormat" value="${value}" class="size-4 accent-ruby"${value === format ? ' checked' : ''}> ${label}
      </label>`).join('')}
    </fieldset>
    <div class="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-3">
      <label class="${field}">Alignment
        <select name="imageAlignment" class="${input}">${optionMarkup(alignments, alignment)}</select>
      </label>
      <label class="flex min-h-11 items-center gap-2 text-sm font-semibold">
        <input name="imageWrap" type="checkbox" class="size-4 accent-ruby" aria-describedby="image-wrap-help"${wrap ? ' checked' : ''}${alignment === 'center' ? ' disabled' : ''}> Wrap text
      </label>
    </div>
    <p id="image-wrap-help" class="${help} -mt-2"${alignment === 'center' ? '' : ' hidden'}>Centered images sit on their own line.</p>
    <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,7rem)] gap-2">
      <label class="${field}">Size
        <select name="imageDimension" class="${input}" aria-describedby="image-size-help">
          ${optionMarkup(dimensions, dimension)}
        </select>
      </label>
      <label class="${field}"${dimension === 'auto' ? ' hidden' : ''}>Pixels
        <input name="imageSize" class="${input}" type="number" min="1" max="${imageSizeLimit}" step="1" value="${size || ''}" aria-describedby="image-size-help">
      </label>
    </div>
    <p id="image-size-help" class="${help} -mt-2">Width or height scales proportionally within the available space.</p>
    <label class="${field}">Alt text<input class="${input}" type="text" name="imageAlt" maxlength="240" value="${escape(alt)}"></label>
    <label class="${field}">Link URL <span class="sr-only">(optional)</span>
      <input class="${input}" type="text" name="imageHref" inputmode="url" autocomplete="off" value="${escape(href)}">
    </label>
    <footer class="flex flex-wrap justify-between gap-2">
      <button type="button" class="${danger}" id="command-detach-image" aria-label="Remove image ${escape(name)}">Remove image</button>
      <button type="button" class="${primary}" id="command-save-image">Save image</button>
    </footer>`;
};

const fitImageMenu = ({ offsetWidth = 0, offsetHeight = 0, style = false } = {}, x, y) => {
    if (!style) return;

    const left = Math.max(8, Math.min(x, innerWidth - offsetWidth - 8));
    const top = Math.max(8, Math.min(y, innerHeight - offsetHeight - 8));

    style.setProperty('--image-menu-left', `${left}px`);
    style.setProperty('--image-menu-top', `${top}px`);
};

export const positionImageMenu = (menu, anchor, y) => {
    const { left = 0, bottom = 0 } = anchor.getBoundingClientRect();

    fitImageMenu(menu, left, (y ?? bottom) + 8);
};

export const repositionImageMenu = (menu) => {
    if (!menu) return;

    const { left = 0, top = 0 } = menu.getBoundingClientRect();

    fitImageMenu(menu, left, top);
};

export const renderImageControls = (form, draft) => {
    const fields = form.querySelector('#image-settings-fields');
    const menu = form.querySelector('#message-image-menu:popover-open');

    replaceMarkup(fields, imageControlFields(draft));
    repositionImageMenu(menu);
};
