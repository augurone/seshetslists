import { Editor, Extension, getHTMLFromFragment, getSchema } from '@tiptap/core';
import { AllSelection, Selection, TextSelection } from '@tiptap/pm/state';
import { canSplit } from '@tiptap/pm/transform';
import StarterKit from '@tiptap/starter-kit';

import { createElement, setControlValue } from '../public/dom.js';
import { maxImageRequestBytes, messageLink } from '../public/message-limits.js';
import { editorImages, InlineImage } from './inline-image.js';
import { portableTextToTiptap, tiptapToPortableText } from './portable-text.js';

export { changeImage, insertImages } from './inline-image.js';

const PortableTextKeys = Extension.create({
    name: 'portableTextKeys',
    addGlobalAttributes() {
        return [{
            types: ['paragraph', 'heading', 'blockquote', 'inlineImage', 'link'],
            attributes: { portableTextKey: { default: '', rendered: false, parseHTML: () => '', keepOnSplit: false } }
        }];
    }
});

export const messageEditorExtensions = ({ findImage = false, loadImage = false, openSettings = false } = {}) => [
    StarterKit.configure({
        heading: { levels: [2, 3] }, code: false, codeBlock: false, horizontalRule: false, dropcursor: false,
        link: { openOnClick: false, enableClickSelection: true, autolink: true, linkOnPaste: true, defaultProtocol: 'https',
            isAllowedUri: url => Boolean(messageLink(url)) }
    }),
    InlineImage.configure({ findImage, loadImage, openSettings }),
    PortableTextKeys
];

const withAvailableImages = (node, findImage) => {
    const { content = [] } = node;

    if (!content.length) return node;

    const available = content.filter(({ type = '', attrs: { key = '', assetKey = '' } = {} }) => {
        return type !== 'inlineImage' || Boolean(findImage(assetKey || key));
    });

    return { ...node, content: available.map(child => withAvailableImages(child, findImage)) };
};

const editorDocument = (content, findImage) => {
    const { type = '' } = content ?? {};

    if (type !== 'doc') return portableTextToTiptap(content);

    return typeof findImage === 'function' ? withAvailableImages(content, findImage) : content;
};

// eslint-disable-next-line resilient/signature-contract-return-consistency -- Tiptap accepts legacy HTML strings and document objects.
export const messageEditorContent = (content, { findImage = () => true } = {}) => typeof content === 'string' ? content : editorDocument(content, findImage);

export const readPortableText = editor => tiptapToPortableText(editor.getJSON());

export const readPortableDraft = (content, { assetKeys = [] } = {}) => {
    const schema = getSchema(messageEditorExtensions());
    const editorContent = portableTextToTiptap(content, { assetKeys });
    const doc = schema.nodeFromJSON(editorContent);
    const { content: fragment = {} } = doc;

    return { editorContent, html: getHTMLFromFragment(fragment, schema), inlineImages: editorImages({ state: { doc } }) };
};

const commands = new Map([
    ['bold', ['bold', 'toggleBold']],
    ['italic', ['italic', 'toggleItalic']],
    ['underline', ['underline', 'toggleUnderline']],
    ['heading', ['heading', 'toggleHeading', { level: 2 }]],
    ['bullets', ['bulletList', 'toggleBulletList']],
    ['numbers', ['orderedList', 'toggleOrderedList']],
    ['quote', ['blockquote', 'toggleBlockquote']]
]);

const getControl = (form, selector = '') => {
    const control = form.querySelector(selector);

    if (!control) throw new Error(`Missing message editor control ${selector}.`);

    return control;
};

const acceptFileDrag = ({ dom = false } = {}, event) => {
    const { dataTransfer = false } = event;

    if (!dataTransfer || !dom) return false;

    const { types = [] } = dataTransfer;

    if (!Array.from(types).includes('Files')) return false;

    event.preventDefault();

    // eslint-disable-next-line resilient/prefer-safe-transformations -- The browser reads dropEffect from the active native drag event.
    dataTransfer.dropEffect = 'copy';
    dom.setAttribute('data-file-drag', 'true');

    return true;
};

const selectionOf = ({ state: { selection = {} } = {} } = {}) => selection;

const editorFileHandlers = (onFiles) => {
    const handleFiles = (view, files = []) => {
        if (!files.length || typeof onFiles !== 'function') return false;

        const { to = 0 } = selectionOf(view);

        onFiles(files, to);

        return true;
    };

    const handlePaste = (view, { clipboardData = false } = {}) => {
        if (!clipboardData) return false;

        const { files = [] } = clipboardData;

        return handleFiles(view, Array.from(files));
    };

    return {
        handlePaste,
        handleDOMEvents: {
            dragenter: acceptFileDrag,
            dragover: acceptFileDrag,
            dragleave({ dom = false } = {}, { relatedTarget = false } = {}) {
                if (!dom) return false;

                if (!(relatedTarget instanceof Node) || !dom.contains(relatedTarget)) dom.removeAttribute('data-file-drag');

                return false;
            },
            drop(view, event) {
                const { dom = false } = view;
                const { dataTransfer = false } = event;

                if (dom) dom.removeAttribute('data-file-drag');

                if (!dataTransfer) return false;

                const { files = [] } = dataTransfer;

                if (!files.length || typeof onFiles !== 'function') return false;

                event.preventDefault();

                return handleFiles(view, Array.from(files));
            }
        }
    };
};

const imageSelected = (editor, onSelectImage) => {
    const { node = false } = selectionOf(editor);

    if (!node || typeof onSelectImage !== 'function') return;

    const { type: { name = '' } = {}, attrs: { key = '' } = {} } = node;
    const { name: imageName = 'inlineImage' } = InlineImage;

    if (name === imageName) onSelectImage(key);
};

const formatName = ({ value = '' } = {}) => value;

const trimBlockSelection = (tr) => {
    const { doc = false, selection: { $from = {}, $to = {}, anchor = 0, empty = false, from = 0, to = 0 } = {} } = tr;

    if (empty) return;

    const { nodeAfter = false } = $from;
    const { nodeBefore = false, parentOffset = 0 } = $to;
    const { type: { name: nextType = '' } = {} } = nodeAfter ?? {};
    const { type: { name: previousType = '' } = {} } = nodeBefore ?? {};
    const next = from === $from.end() ? Selection.findFrom(doc.resolve($from.after()), 1, true) ?? {} : {};
    const previous = parentOffset ? {} : Selection.findFrom(doc.resolve($to.before()), -1, true) ?? {};
    const { from: nextStart = from } = next;
    const { from: previousEnd = to } = previous;
    const start = nextType === 'hardBreak' ? from + 1 : nextStart;
    const end = Math.max(start, previousType === 'hardBreak' ? to - 1 : previousEnd);

    if (start === from && end === to) return;

    const reverse = anchor !== from;

    tr.setSelection(TextSelection.create(doc, reverse ? end : start, reverse ? start : end));
};

const splitFormatLines = (tr, list) => {
    const { selection = false } = tr;
    const text = selection instanceof TextSelection;

    if (!text && !(list && selection instanceof AllSelection)) return true;

    if (text) trimBlockSelection(tr);

    const { doc = false, selection: { $from = {}, $to = {}, from = 0, to = 0 } = {} } = tr;
    const breaks = [];

    doc.nodesBetween($from.start(), $to.end(), ({ type: { name = '' } = {} } = {}, position) => {
        // eslint-disable-next-line resilient/prefer-safe-transformations -- The document walk collects breaks in order.
        if (name === 'hardBreak') breaks.push(position);

        return name !== 'listItem';
    });

    const before = breaks.findLast(position => position < from);
    const after = breaks.find(position => position >= to);
    const selected = list ? breaks.filter(position => position >= from && position < to) : [];

    // Split from the end so each position still points to the original break.
    [before, ...selected, after].filter(Number.isInteger).toReversed().forEach((position) => {
        const { doc: current = false } = tr;

        // eslint-disable-next-line resilient/prefer-safe-transformations -- The toolbar command applies its edits in one editor transaction.
        if (canSplit(current, position + 1)) tr.split(position + 1).delete(position, position + 1);
    });

    return true;
};

const wireFormatControls = (editor, buttons = []) => {
    buttons.forEach((button) => {
        const [, method = '', ...options] = commands.get(formatName(button)) ?? [];

        if (!method) return;

        button.addEventListener('mousedown', event => event.preventDefault());
        button.addEventListener('click', () => {
            const edit = editor.chain().focus();
            const list = method === 'toggleBulletList' || method === 'toggleOrderedList';

            if (list || method === 'toggleHeading') edit.command(({ tr = {} } = {}) => splitFormatLines(tr, list));

            edit[method](...options).run();
        });
    });
};

const wireLinkControls = (editor, form, button) => {
    const fields = getControl(form, '#message-link-fields');
    const input = getControl(form, '#message-link-url');
    const error = getControl(form, '#message-link-error');
    const remove = getControl(form, '#remove-message-link');
    const open = getControl(form, '#open-message-link');
    const apply = getControl(form, '#apply-message-link');

    const closeFields = () => {
        button.setAttribute('aria-expanded', 'false');
        fields.setAttribute('hidden', '');
        editor.commands.focus();
    };

    const setLink = () => {
        const { value = '' } = input;
        const href = messageLink(value);

        if (!href) {
            input.setAttribute('aria-invalid', 'true');
            error.replaceChildren('Enter a full link beginning with https://, http://, or mailto:.');
            input.focus();

            return;
        }

        const edit = editor.chain().extendMarkRange('link');
        const { empty = false } = selectionOf(editor);
        const updated = empty && !editor.isActive('link')
            ? edit.insertContent({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }).unsetLink()
            : edit.setLink({ href });

        updated.run();
        closeFields();
    };

    button.addEventListener('click', () => {
        if (!fields.hasAttribute('hidden')) {
            closeFields();

            return;
        }

        const { href: previous = '' } = editor.getAttributes('link');
        const href = messageLink(previous);

        setControlValue(input, previous ?? '');
        open.toggleAttribute('hidden', !href);

        if (href) open.setAttribute('href', href);

        input.removeAttribute('aria-invalid');
        error.replaceChildren();
        remove.toggleAttribute('hidden', !editor.isActive('link'));
        fields.removeAttribute('hidden');
        button.setAttribute('aria-expanded', 'true');
        input.focus();
    });

    form.addEventListener('keydown', (event) => {
        const { isFocused = false } = editor;
        const { metaKey = false, ctrlKey = false, key = '' } = event;

        if (!isFocused || !(metaKey || ctrlKey) || key.toLowerCase() !== 'k') return;

        event.preventDefault();
        button.click();
    });

    apply.addEventListener('click', setLink);
    remove.addEventListener('click', () => {
        const edit = editor.chain().extendMarkRange('link');

        edit.unsetLink().run();
        closeFields();
    });
    fields.addEventListener('keydown', (event) => {
        const { key = '', target = false } = event;

        if (key === 'Escape') closeFields();

        if (target !== input || key !== 'Enter') return;

        event.preventDefault();
        setLink();
    });
};

export const mountMessageEditor = (form, {
    content = '', findImage = false, loadImage = false, openSettings = false, onSelectImage = false, onUpdate = false, onFiles = false
} = {}) => {
    const linkButton = getControl(form, 'button[aria-controls="message-link-fields"]');
    const message = getControl(form, '[role="textbox"][aria-labelledby="message-label"]');
    const formatButtons = Array.from(form.querySelectorAll('button[name="format"][aria-pressed]'));

    const updateControls = (editor) => {
        if (!editor) return;

        formatButtons.forEach((button) => {
            const [mark = '', , ...options] = commands.get(formatName(button)) ?? [];

            if (mark) button.setAttribute('aria-pressed', String(editor.isActive(mark, ...options)));
        });

        linkButton.setAttribute('aria-pressed', String(editor.isActive('link')));
    };

    const editor = new Editor({
        element: { mount: message },
        extensions: messageEditorExtensions({ findImage, loadImage, openSettings }),
        content: messageEditorContent(content, typeof findImage === 'function' ? { findImage } : {}),
        injectCSS: false,
        editorProps: {
            attributes: {
                class: [
                    'flow-root min-h-44 min-w-0 cursor-text whitespace-pre-wrap rounded-b-md px-3 py-3',
                    'focus-visible:outline-offset-[-2px] data-[file-drag=true]:bg-parchment/50 data-[file-drag=true]:outline-2',
                    'data-[file-drag=true]:outline-offset-[-2px] data-[file-drag=true]:outline-ruby sm:min-h-52 [&_a]:py-1'
                ].join(' ')
            },
            ...editorFileHandlers(onFiles)
        },
        onSelectionUpdate: ({ editor = false } = {}) => {
            if (editor) imageSelected(editor, onSelectImage);
        },
        onUpdate: ({ editor = false } = {}) => {
            if (editor && typeof onUpdate === 'function') onUpdate(editor.getHTML(), editorImages(editor), editor.getJSON());
        },
        onTransaction: ({ editor = false } = {}) => updateControls(editor)
    });

    wireFormatControls(editor, formatButtons);
    wireLinkControls(editor, form, linkButton);

    return editor;
};

const canvasBlob = (canvas, type) => new Promise(resolve => canvas.toBlob(resolve, type, 0.94));

const resizeUpload = async (bitmap, name, type, canvas, context, [max = 0, ...smaller] = []) => {
    if (!max) return false;

    const { width = 0, height = 0 } = bitmap;
    const ratio = Math.min(1, max / Math.max(width, height));
    const targetWidth = Math.max(1, Math.round(width * ratio));
    const targetHeight = Math.max(1, Math.round(height * ratio));

    canvas.setAttribute('width', String(targetWidth));
    canvas.setAttribute('height', String(targetHeight));

    if (type === 'image/jpeg') {
        // eslint-disable-next-line resilient/prefer-safe-transformations -- The canvas context applies its fillStyle during draw.
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, targetWidth, targetHeight);
    }

    context.drawImage(bitmap, 0, 0, targetWidth, targetHeight);

    const blob = await canvasBlob(canvas, type);
    const { size = 0 } = blob ?? {};

    if (size && size <= maxImageRequestBytes) return new File([blob], name, { type });

    return resizeUpload(bitmap, name, type, canvas, context, smaller);
};

const browserUpload = async (file, name, format) => {
    const bitmap = await createImageBitmap(file);

    try {
        const canvas = createElement('canvas');
        const context = canvas.getContext('2d', { alpha: format !== 'jpg' });

        if (!context) return false;

        const type = format === 'jpg' ? 'image/jpeg' : 'image/png';

        return await resizeUpload(bitmap, name, type, canvas, context, [1600, 1200, 900]);
    } finally {
        bitmap.close();
    }
};

export const prepareImageUpload = async (file, format) => {
    const { name = '', size = 0 } = file;
    const needsSmallerUpload = size > maxImageRequestBytes;

    // Some browsers can decode BMP, ICO, or HEIC even when the server cannot.
    if (!needsSmallerUpload && !/\.(bmp|dib|ico|heic|heif)$/i.test(name)) return file;

    const resized = await browserUpload(file, name, format).catch(() => false);

    if (resized) return resized;

    // Let Sharp try the original when the browser cannot decode it.
    if (needsSmallerUpload) throw new Error(`This browser could not prepare ${name} for upload. Try exporting it as JPG or PNG.`);

    return file;
};
