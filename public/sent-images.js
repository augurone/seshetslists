import { preferredFormat } from './compose-drafts.js';
import { createElement, parseMarkup } from './dom.js';
import { imageContentClasses, imageDisplayWidth, imageSettings } from './image-defaults.js';
import { messageLink } from './message-limits.js';
import { legacyMarkup } from './ui.js';

let previewUrls = [];

export const releaseSentImages = () => {
    const released = previewUrls;

    previewUrls = [];
    released.forEach(url => URL.revokeObjectURL(url));
};

const readImageSettings = ({ dataset: { align = '', dimension = '', size = 0, wrap = 'true', href = '' } = {} } = {}) => ({
    ...imageSettings({ alignment: align, dimension, size, wrap: wrap === 'true' }), href: messageLink(href)
});

const unlinkImage = (image, href) => {
    const parent = image.closest('a');

    if (parent) {
        const { childNodes = [] } = parent;

        parent.replaceWith(...childNodes);
    }

    const { alt = '' } = image;

    if (alt) return;

    const { hostname = '' } = new URL(href);

    image.setAttribute('alt', hostname || href);
};

const wrapSentImage = (image, url) => {
    const settings = readImageSettings(image);
    const { href = '', classes = '' } = settings;
    const link = href ? { href, target: '_blank', rel: 'noopener noreferrer' } : {};
    const frame = createElement(href ? 'a' : 'span', { class: classes, ...link });
    image.setAttribute('class', imageContentClasses);

    if (href) unlinkImage(image, href);

    image.replaceWith(frame);
    frame.append(image);
    image.addEventListener('load', () => {
        const { naturalWidth: width = 0, naturalHeight: height = 0 } = image;
        const { style = false } = frame;
        const displayWidth = imageDisplayWidth(settings, { width, height });

        if (style) style.setProperty('--inline-image-width', `${displayWidth}px`);
    }, { once: true });
    image.setAttribute('src', url);
};

const hasConnection = ({ isConnected = false } = {}) => isConnected;

const displayAttachment = async (load, nodes, { name = '', ...file } = {}) => {
    if (typeof load !== 'function' || !nodes.length) return;

    try {
        const blob = await load({ name, ...file });
        const connected = nodes.filter(hasConnection);

        if (!connected.length) return;

        const url = URL.createObjectURL(blob);

        previewUrls = [...previewUrls, url];
        connected.forEach(image => wrapSentImage(image, url));
    } catch {
        nodes.forEach((image) => {
            const { alt = '' } = image;

            image.replaceWith(alt || name);
        });
    }
};

export const loadSentImages = async (root, files = [], load) => {
    const images = Array.from(root.querySelectorAll('#sent-message img[data-image]'));
    const byPosition = Map.groupBy(images, ({ dataset: { image = '' } = {} } = {}) => image);

    await Promise.all(files.map((file) => {
        const { position = -1 } = file;
        const nodes = byPosition.get(String(position)) ?? [];

        return displayAttachment(load, nodes, file);
    }));
};

const unplacedImage = (images, { id = '' } = {}) => {
    if (images.has(id)) return [];

    const image = createElement('img', { 'data-image': id, alt: '' });
    const block = createElement('p', {}, [image]);

    return [[id, { alt: '', href: '', ...imageSettings() }, block]];
};

export const copyMessageDraft = ({ subject = '', body = '', html, attachments: saved = [] } = {}) => {
    const template = parseMarkup(html ?? legacyMarkup(body));
    const { content = false, innerHTML: originalMarkup = '' } = template;
    const attachments = saved.map(({ type = '', name = '', ...file } = {}) => ({ ...file, type, name, format: preferredFormat(type, name) }));
    const positions = new Map(attachments.map((file) => {
        const { position = -1 } = file;

        return [String(position), file];
    }));

    if (!content) return { subject, html: originalMarkup, attachments, inlineImages: new Map(), selectedImage: '' };

    const nodes = Array.from(content.querySelectorAll('img[data-image]'));
    const placed = nodes.flatMap((image) => {
        const { dataset: { image: position = '' } = {}, alt = '' } = image;
        const file = positions.get(position);

        if (!file) {
            image.remove();

            return [];
        }

        const { id = '' } = file;

        image.setAttribute('data-image', id);

        return [[id, { alt, ...readImageSettings(image) }]];
    });
    const inlineImages = new Map(placed);
    const appended = attachments.flatMap(file => unplacedImage(inlineImages, file));

    appended.forEach(([, , block = false] = []) => {
        if (block) content.append(block);
    });

    const settings = new Map([...placed, ...appended.map(([id = '', value = {}] = []) => [id, value])]);
    const [selectedImage = ''] = settings.keys();
    const { innerHTML: markup = originalMarkup } = template;

    return { subject, html: markup, attachments, inlineImages: settings, selectedImage };
};
