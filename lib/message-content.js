import { Element } from 'domhandler';
import { convert } from 'html-to-text';
import { DomUtils, parseDocument } from 'htmlparser2';
import sanitizeHtml from 'sanitize-html';

import { imageDisplayWidth, imageSettings } from '../public/image-defaults.js';
import { maxMessageHtmlBytes, messageLink } from '../public/message-limits.js';
import { isListStart, maxInlineImageAltLength } from './portable-text-profile.js';
import { requestError } from './security.js';

const linkAttributes = { target: '_blank', rel: 'noopener noreferrer' };
const emptySpan = { tagName: 'span', attribs: {} };
const emailMarkup = {
    allowedTags: ['p', 'br', 'strong', 'em', 'u', 's', 'h2', 'h3', 'ul', 'ol', 'li', 'blockquote', 'a'],
    allowedAttributes: { a: ['href', 'target', 'rel'], ol: ['start'] },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowProtocolRelative: false,
    transformTags: {
        b: 'strong', i: 'em', strike: 's',
        a: (_tag, { href: link = '' } = {}) => {
            const href = messageLink(link);

            return href ? { tagName: 'a', attribs: { href, ...linkAttributes } } : emptySpan;
        }
    }
};

const readImageSettings = ({
    'data-align': alignment = '', 'data-wrap': wrap = 'true', 'data-dimension': dimension = '', 'data-size': size = 0
} = {}) => imageSettings({ alignment, wrap: wrap === 'true', dimension, size });

const imageNodes = ({ children = [] } = {}) => DomUtils.findAll(({ name = '' } = {}) => name === 'img', children);

const linkAncestor = ({ parent = false } = {}) => {
    if (!parent) return false;

    const { name = '' } = parent;

    return name === 'a' ? parent : linkAncestor(parent);
};

const nextSibling = ({ next = false } = {}) => next;
const parentNode = ({ parent = false } = {}) => parent;

const splitAtImage = (image, parent = {}) => {
    const { name = 'span', attribs = {} } = parent;
    const rest = new Element(name, { ...attribs });

    // eslint-disable-next-line resilient/prefer-prototype-methods -- Moving the next sibling updates the HTML parser's linked tree before the next read.
    while (nextSibling(image)) {
        const next = nextSibling(image);

        DomUtils.appendChild(rest, next);
    }
    DomUtils.append(parent, image);

    const { children: trailing = [] } = rest;
    const { children: remaining = [] } = parent;

    if (trailing.length) DomUtils.append(image, rest);

    if (!remaining.length) DomUtils.removeElement(parent);

    return parent;
};

const separateImageFromTextLink = (image) => {
    const link = linkAncestor(image);

    if (!link) return false;

    // eslint-disable-next-line resilient/prefer-prototype-methods -- Each split changes the current parent. Stop at the original link ancestor.
    while (parentNode(image)) {
        if (splitAtImage(image, parentNode(image)) === link) return true;
    }

    return true;
};

const separateTextLinks = (markup = '') => {
    if (!markup.includes('<a ') || !markup.includes('<img ')) return markup;

    const document = parseDocument(markup);
    const separated = imageNodes(document).map(separateImageFromTextLink);

    return separated.some(Boolean) ? DomUtils.getOuterHTML(document, { encodeEntities: 'utf8', selfClosingTags: true }) : markup;
};

const renderedImage = ({ attributes = {}, index = '', href = '' } = {}) => {
    const { alignment = 'left', wrap = true, dimension = 'auto', size = 0 } = readImageSettings(attributes);
    const { alt = '' } = attributes;

    return {
        tagName: 'img',
        attribs: {
            'data-image': index, 'data-align': alignment, 'data-wrap': String(wrap), 'data-dimension': dimension,
            ...(size ? { 'data-size': String(size) } : {}), ...(href ? { 'data-href': href } : {}), alt: (alt ?? '').slice(0, maxInlineImageAltLength)
        }
    };
};

const sanitizeMessage = (value = '', attachmentCount = 0, { appendImages = true, preserveListStart = false } = {}) => {
    let missingImage = false;
    let invalidImageLink = false;
    let included = new Set();
    const { allowedTags = [], allowedAttributes = {}, transformTags = {} } = emailMarkup;

    const markup = sanitizeHtml(value, {
        ...emailMarkup,
        allowedTags: [...allowedTags, 'img'],
        allowedAttributes: { ...allowedAttributes, img: ['data-image', 'data-align', 'data-wrap', 'data-dimension', 'data-size', 'data-href', 'alt'] },
        transformTags: {
            ...transformTags,
            ol: (_tag, { start = '' } = {}) => {
                const valid = preserveListStart ? /^-?\d+$/.test(start) && isListStart(Number(start)) : /^\d{1,4}$/.test(start);

                return { tagName: 'ol', attribs: valid ? { start } : {} };
            },
            img: (_tag, attributes = {}) => {
                const { 'data-image': index = '', 'data-href': link = '' } = attributes;
                const position = Number(index);
                const valid = /^(0|[1-9]\d*)$/.test(index) && position < attachmentCount;

                if (!valid) {
                    missingImage = missingImage || Object.hasOwn(attributes, 'data-image');

                    return emptySpan;
                }

                if (appendImages && !included.has(position)) included = new Set([...included, position]);

                const href = messageLink(link);

                invalidImageLink = invalidImageLink || Boolean((link ?? '').trim() && !href);

                return renderedImage({ attributes, index, href });
            }
        }
    });

    if (missingImage) throw requestError(400, 'An inline image is missing. Remove it or insert the image again.');

    if (invalidImageLink) throw requestError(400, 'Enter a full image link beginning with http://, https://, or mailto:.');

    return { markup, included };
};

const inlineImageText = ({ attribs: { alt = '', 'data-href': href = '' } = {} } = {}, _walk, builder) => {
    builder.addInline(alt ? ` [Image: ${alt}] ` : ' [Image] ');

    if (href) builder.addInline(` ${href} `);
};

export const formattedMessageTooLarge = () => requestError(400, 'The formatted message is too large. Paste text without formatting or shorten the message.');

export const formatMessage = (value = '', attachmentCount = 0, { appendImages = true, preserveListStart = false } = {}) => {
    if (typeof value !== 'string' || Buffer.byteLength(value) > maxMessageHtmlBytes) {
        throw formattedMessageTooLarge();
    }

    const { markup = '', included = new Set() } = sanitizeMessage(value, attachmentCount, { appendImages, preserveListStart });
    const appended = appendImages ? Array.from({ length: attachmentCount }, (_, index) => included.has(index) ? '' : `<p><img data-image="${index}" alt="" /></p>`) : [];
    const html = separateTextLinks(markup + appended.join(''));

    // Backups feed the stored HTML through the same input limit on restore.
    if (Buffer.byteLength(html) > maxMessageHtmlBytes) throw formattedMessageTooLarge();

    const text = convert(html, {
        wordwrap: false,
        formatters: { inlineImage: inlineImageText },
        selectors: [
            { selector: 'a', options: { hideLinkHrefIfSameAsText: true, noAnchorUrl: true } },
            { selector: 'h2', options: { uppercase: false } },
            { selector: 'h3', options: { uppercase: false } },
            { selector: 'img', format: 'inlineImage' }
        ]
    });

    return { html, text };
};

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

export const plainMessageHtml = (text = '') => {
    const escaped = text.replace(/[&<>]/g, (character) => {
        const { [character]: entity = character } = entities;

        return entity;
    });
    const paragraphs = escaped.split(/\r?\n\r?\n/);
    const markup = paragraphs.map(paragraph => `<p>${paragraph.replace(/\r?\n/g, '<br>')}</p>`);

    return markup.join('');
};

const altText = ({ alt = '', href = '' } = {}) => {
    if (alt || !href) return alt;

    const { hostname = '' } = new URL(href);

    return hostname || href;
};

const embedImage = (element, images) => {
    const { attribs: attributes = {} } = element;
    const { 'data-image': position = '', 'data-href': link = '', alt = '' } = attributes;
    const image = images.get(position);

    if (!image) throw requestError(409, 'A saved inline image is missing.');

    const { cid = '' } = image;
    const settings = readImageSettings(attributes);
    const { emailStyle = '' } = settings;
    const width = imageDisplayWidth(settings, image);
    const href = messageLink(link);

    separateImageFromTextLink(element);
    const frame = new Element(href ? 'a' : 'span', {
        ...(href ? { href, ...linkAttributes } : {}),
        style: `display:block;width:${width}px;${emailStyle}`
    });

    DomUtils.appendChild(frame, new Element('img', {
        src: `cid:${cid}`, alt: altText({ alt, href }), style: 'display:block;width:100%;height:auto;border:0'
    }));
    DomUtils.replaceElement(element, frame);

    return position;
};

export const embedImages = (markup = '', images = new Map()) => {
    const document = parseDocument(markup);
    const elements = imageNodes(document);
    const positions = new Set(elements.map(element => embedImage(element, images)));

    return { html: DomUtils.getOuterHTML(document, { encodeEntities: 'utf8' }), positions };
};
