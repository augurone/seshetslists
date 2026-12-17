export const createElement = (tag, attributes = {}, children = []) => {
    const element = document.createElement(tag);

    Object.entries(attributes).forEach(([name = '', value = ''] = []) => element.setAttribute(name, value));
    element.append(...children);

    return element;
};

export const parseMarkup = (markup = '') => {
    const template = createElement('template');

    // eslint-disable-next-line resilient/prefer-safe-transformations -- The detached template parses app markup without mounting it.
    template.innerHTML = markup;

    return template;
};

export const replaceMarkup = (element, markup) => {
    const { content = false } = parseMarkup(markup);

    if (content) element.replaceChildren(content);
};

export const replaceNode = (element, markup) => {
    const { content = false } = parseMarkup(markup);

    if (content) element.replaceWith(content);
};

export const replaceBetween = (first, last, markup) => {
    const range = document.createRange();
    const { content = false } = parseMarkup(markup);

    if (!content) return;

    range.setStartAfter(first);
    range.setEndBefore(last);
    range.deleteContents();
    first.after(content);
};

export const setChecked = (control, checked) => {
    // eslint-disable-next-line resilient/prefer-safe-transformations -- The live checkbox state is distinct from its default checked attribute.
    control.checked = checked;
};

export const setControlValue = (control, value) => {
    // eslint-disable-next-line resilient/prefer-safe-transformations -- The live form value changes without changing the reset default.
    control.value = value;
};

export const missingHandler = (name) => {
    throw new TypeError(`The browser workflow needs a ${name} handler.`);
};
