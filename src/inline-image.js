import { Node } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';

import { createElement } from '../public/dom.js';
import { imageContentClasses, imageDefaults, imageDisplayWidth, imageSettings } from '../public/image-defaults.js';

const imageNodeName = 'inlineImage';
const { alignment: defaultSide, wrap: defaultWrap, dimension: defaultDimension, size: defaultSize } = imageDefaults;

const imageKey = element => element.getAttribute('data-image');
const assetKeyAttribute = element => element.getAttribute('data-asset') ?? '';
const imageAlt = element => element.getAttribute('alt') ?? '';
const imageHref = element => element.getAttribute('data-href') ?? '';

const imageWrap = (element) => {
    const wrap = element.getAttribute('data-wrap');

    return wrap === null ? defaultWrap : wrap === 'true';
};

const selectedImage = ({ selection = {} } = {}, type) => {
    const { node = false } = selection;
    const { type: selectedType = false } = node;

    return selectedType === type ? node : false;
};

const removeImage = ({ state = {}, commands = {} } = {}, type, backward) => {
    if (selectedImage(state, type)) return commands.deleteSelection();

    const { selection: { empty = false, $from = {} } = {} } = state;

    if (!empty) return false;

    const { nodeBefore = false, nodeAfter = false, pos = 0 } = $from;
    const next = (backward ? nodeBefore : nodeAfter) ?? false;

    if (!next) return false;

    const { type: nextType = false, nodeSize = 0 } = next;

    if (nextType !== type) return false;

    const from = backward ? pos - nodeSize : pos;

    return commands.deleteRange({ from, to: from + nodeSize });
};

const openSelectedImage = ({ state = {}, view = false } = {}, type, openSettings) => {
    const node = selectedImage(state, type);

    if (!node || !view || typeof openSettings !== 'function') return false;

    const { selection: { from = 0 } = {} } = state;
    const anchor = view.nodeDOM(from);

    if (!(anchor instanceof HTMLElement)) return false;

    const { attrs: { key = '' } = {} } = node;

    openSettings(key, anchor, null, true);

    return true;
};

const normalizeImages = ({ state = {}, type = false } = {}) => {
    const { tr = false, schema: { marks: { link = false } = {} } = {}, doc = false } = state;

    if (!link || !tr || !doc) return tr;

    const placements = new Set();

    doc.descendants(({ type: nodeType = false, marks = [], nodeSize = 0, attrs = {} } = {}, position) => {
        if (nodeType !== type) return;

        if (link.isInSet(marks)) tr.removeMark(position, position + nodeSize, link);

        const { key = '', assetKey = '' } = attrs;

        if (placements.has(key)) {
            // Pasting an existing inline image creates a new placement of the same asset.
            tr.setNodeMarkup(position, undefined, { ...attrs, key: crypto.randomUUID(), assetKey: assetKey || key, portableTextKey: '' });
        }

        // eslint-disable-next-line resilient/prefer-safe-transformations -- Track placements already visited in the editor document.
        placements.add(key);
    });

    return tr;
};

const imageLabel = (alt, name) => `Image settings for ${alt || name || 'image'}`;

const imageView = ({ node = {}, editor = false, getPos = false, findImage = false, loadImage = false, openSettings = false } = {}) => {
    const { attrs = {}, type = false } = node;
    const { key = '', assetKey = '', alt = '' } = attrs;
    const file = typeof findImage === 'function' ? findImage(assetKey || key) : false;
    const { format = '', prepared = false, name = '' } = file ? file : {};
    const fallback = createElement('span', { class: 'rounded-md bg-parchment px-2 py-1 text-sm wrap-anywhere text-slate' }, [name || 'Image']);
    const preview = createElement('img', { class: `${imageContentClasses} rounded-md`, hidden: '' });
    const dom = createElement('button', {
        type: 'button',
        id: `inline-image-${key}`,
        'aria-haspopup': 'dialog',
        'aria-controls': 'message-image-menu',
        contenteditable: 'false'
    }, [fallback, preview]);
    let settings = imageSettings(attrs);
    let url = '';
    let removed = false;

    const updateAppearance = ({ classes = '' } = {}, alternativeText = '') => {
        dom.setAttribute('class', `${classes} cursor-pointer`);
        dom.setAttribute('aria-label', imageLabel(alternativeText, name));
        preview.setAttribute('alt', alternativeText);
    };

    const updateWidth = () => {
        const { naturalWidth: width = 0, naturalHeight: height = 0 } = preview;

        if (!width) return;

        const { style = false } = dom;

        if (!style) return;

        const displayWidth = imageDisplayWidth(settings, { width, height });

        style.setProperty('--inline-image-width', `${displayWidth}px`);
    };

    const loadPreview = async () => {
        if (!file || typeof loadImage !== 'function') return;

        const blob = await loadImage(file);

        if (removed) return;

        url = URL.createObjectURL(blob);
        preview.setAttribute('src', url);
    };

    updateAppearance(settings, alt);
    preview.addEventListener('load', () => {
        fallback.setAttribute('hidden', '');
        preview.removeAttribute('hidden');
        updateWidth();
    });

    dom.addEventListener('click', (event) => {
        event.preventDefault();

        if (!editor || typeof getPos !== 'function' || typeof openSettings !== 'function') return;

        const position = getPos();

        if (typeof position !== 'number') return;

        editor.commands.setNodeSelection(position);
        editor.view.focus();

        const { detail = 0, clientY = 0 } = event;

        openSettings(key, dom, detail === 0 ? null : clientY, detail === 0);
    });

    // The filename stays visible when IndexedDB cannot supply a preview.
    void loadPreview().catch(() => false);

    return {
        dom,
        update({ type: nextType = false, attrs: nextAttrs = {} } = {}) {
            const { key: nextKey = '', assetKey: nextAsset = '', alt: nextAlt = '' } = nextAttrs;
            const { format: nextFormat = '', prepared: nextPrepared = false } = file ? file : {};

            if (nextType !== type || nextKey !== key || nextAsset !== assetKey || nextFormat !== format || nextPrepared !== prepared) return false;

            settings = imageSettings(nextAttrs);
            updateAppearance(settings, nextAlt);
            updateWidth();

            return true;
        },
        ignoreMutation: ({ type: mutationType = '' } = {}) => mutationType !== 'selection',
        destroy() {
            removed = true;

            if (url) URL.revokeObjectURL(url);
        }
    };
};

export const InlineImage = Node.create({
    name: imageNodeName,
    group: 'inline',
    inline: true,
    atom: true,
    draggable: true,

    addAttributes() {
        return {
            key: { default: '', parseHTML: imageKey },
            assetKey: { default: '', parseHTML: assetKeyAttribute },
            alt: { default: '', parseHTML: imageAlt },
            href: { default: '', parseHTML: imageHref },
            revision: { default: '', rendered: false },
            alignment: { default: defaultSide, parseHTML: element => element.getAttribute('data-align') },
            wrap: { default: defaultWrap, parseHTML: imageWrap },
            dimension: { default: defaultDimension, parseHTML: element => element.getAttribute('data-dimension') },
            size: { default: defaultSize, parseHTML: element => element.getAttribute('data-size') }
        };
    },

    parseHTML() {
        const { options: { findImage = false } = {} } = this;

        return [{ tag: 'img[data-image]', getAttrs: (element) => {
            // eslint-disable-next-line resilient/signature-contract-return-consistency -- The native parse rule uses false to reject an image.
            if (typeof findImage !== 'function' || !findImage(assetKeyAttribute(element) || imageKey(element))) return false;

            // eslint-disable-next-line resilient/prefer-falsey-returns, resilient/signature-contract-return-consistency -- ProseMirror uses null to accept the image with attributes handled by addAttributes.
            return null;
        } }];
    },

    renderHTML({ node: { attrs = {} } = {} } = {}) {
        const { key = '', assetKey = '', href = '', alt = '' } = attrs;
        const { alignment = defaultSide, wrap = defaultWrap, dimension = defaultDimension, size = defaultSize } = imageSettings(attrs);

        return ['img', { 'data-image': key, ...(assetKey ? { 'data-asset': assetKey } : {}), 'data-align': alignment, 'data-wrap': String(wrap),
            'data-dimension': dimension, 'data-size': size || '', 'data-href': href, alt }];
    },

    addKeyboardShortcuts() {
        const { editor = {}, type = false, options: { openSettings = false } = {} } = this;

        return {
            Delete: () => removeImage(editor, type, false),
            Backspace: () => removeImage(editor, type, true),
            Enter: () => openSelectedImage(editor, type, openSettings)
        };
    },

    addProseMirrorPlugins() {
        const { type = false } = this;

        return [new Plugin({ appendTransaction(transactions, _previous, state) {
            // eslint-disable-next-line resilient/prefer-falsey-returns -- ProseMirror uses null to mean no appended transaction.
            if (!transactions.some(({ docChanged = false } = {}) => docChanged)) return null;

            const transaction = normalizeImages({ state, type });
            const { docChanged = false } = transaction ? transaction : {};

            // eslint-disable-next-line resilient/prefer-falsey-returns -- ProseMirror uses null to mean no appended transaction.
            return docChanged ? transaction : null;
        } })];
    },

    addNodeView() {
        const { options: { findImage = false, loadImage = false, openSettings = false } = {} } = this;

        return ({ node = {}, getPos = false, editor = false } = {}) => imageView({ node, getPos, editor, findImage, loadImage, openSettings });
    }
});

const imageEntries = (node) => {
    const { type: { name = '' } = {}, attrs = {}, childCount = 0 } = node;

    if (name === imageNodeName) {
        const { key = '', assetKey = '', alt = '', href = '' } = attrs;

        return [[key, { assetKey: assetKey || key, alt, href, ...imageSettings(attrs) }]];
    }

    if (!childCount) return [];

    const children = Array.from({ length: childCount }, (_, index) => node.child(index));

    return children.flatMap(imageEntries);
};

export const editorImages = ({ state: { doc = false } = {} } = {}) => new Map(doc ? imageEntries(doc) : []);

export const insertImages = ({ state: { selection: { to = 0 } = {} } = {}, commands = false } = {}, keys = [], position = to) => {
    const nodes = keys.map(key => ({ type: imageNodeName, attrs: { key } }));

    return commands ? commands.insertContentAt(position, nodes) : false;
};

const editImage = (update, attrs, position, nodeSize, changes) => {
    if (!changes) {
        const { mapping = {} } = update;
        const from = mapping.map(position);
        const to = mapping.map(position + nodeSize);

        // eslint-disable-next-line resilient/prefer-safe-transformations -- ProseMirror records the deletion on its transaction.
        update.delete(from, to);

        return;
    }

    const changed = { ...attrs, ...changes };
    const { alignment = defaultSide, wrap = defaultWrap, dimension = defaultDimension, size = defaultSize } = imageSettings(changed);

    // ProseMirror retains the node type when the optional replacement type is null.
    update.setNodeMarkup(position, null, { ...changed, alignment, wrap, dimension, size });
};

export const changeImage = ({ state: { doc = false, tr: update = false } = {}, view: { dispatch = false } = {} } = {}, key, changes) => {
    if (!doc || !update || typeof dispatch !== 'function') return;

    doc.descendants(({ type: { name = '' } = {}, attrs = {}, nodeSize = 0 } = {}, position) => {
        const { key: image = '' } = attrs;
        const { docChanged: edited = false } = update;

        if (!edited && name === imageNodeName && image === key) editImage(update, attrs, position, nodeSize, changes);
    });

    const { docChanged = false } = update;

    if (docChanged) dispatch(update);
};
