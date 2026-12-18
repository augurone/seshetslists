import { Element, Text } from 'domhandler';
import { DomUtils } from 'htmlparser2';

import { maxMessageHtmlBytes, maxMessageImages } from '../public/message-limits.js';
import { formatMessage, formattedMessageTooLarge } from './message-content.js';
import { isPortableTextError, parsePortableText, portableTextError } from './portable-text-profile.js';
import { isRequestError, requestError, textField } from './security.js';

const tags = new Map([['strong', 'strong'], ['em', 'em'], ['underline', 'u'], ['strike-through', 's']]);
const voidTags = new Set(['br', 'img']);
// Extra UTF-8 bytes added by the serializer's HTML escaping and the renderer's line breaks.
const textExpansion = new Map([['&', 4], ['<', 3], ['>', 3], ['\u00a0', 4], ['\r\n', 2], ['\r', 3], ['\n', 3]]);
const attributeExpansion = new Map([['"', 5], ['&', 4], ['\u00a0', 4]]);

const boundedRenderer = () => {
    let remaining = maxMessageHtmlBytes;
    const reserve = (bytes) => {
        remaining -= bytes;

        if (remaining < 0) throw formattedMessageTooLarge();
    };
    const reserveEscaped = (value, pattern, expansion) => {
        reserve(Buffer.byteLength(value));

        // eslint-disable-next-line resilient/prefer-prototype-methods -- Stop at the byte limit without allocating the escaped string or all its matches.
        for (const [match = ''] of value.matchAll(pattern)) reserve(expansion.get(match) ?? 0);
    };

    return {
        text(value = '') {
            reserveEscaped(value, /\r\n?|\n|[&<>\u00a0]/g, textExpansion);

            return value.split(/\r\n?|\n/).flatMap((line, index) => [
                ...(index ? [new Element('br', {})] : []),
                ...(line ? [new Text(line)] : [])
            ]);
        },
        element(name, attributes = {}, children = []) {
            reserve(name.length + 2);

            if (!voidTags.has(name)) reserve(name.length + 3);

            Object.entries(attributes).forEach(([key = '', value = ''] = []) => {
                reserve(key.length + 1);

                // In HTML mode the serializer emits empty attributes without ="".
                if (!value) return;

                reserve(3);
                reserveEscaped(value, /["&\u00a0]/g, attributeExpansion);
            });

            return new Element(name, attributes, children);
        }
    };
};

const assetPositions = (keys) => {
    if (!Array.isArray(keys) || keys.length > maxMessageImages) {
        throw portableTextError('assets', `expected an array of up to ${maxMessageImages} image asset keys`, 'invalid_assets');
    }

    const positions = new Map();

    Array.from(keys).forEach((key, index) => {
        if (typeof key !== 'string' || !key.trim() || positions.has(key)) {
            throw portableTextError(`assets[${index}]`, 'expected a unique non-empty image asset key', 'invalid_assets');
        }

        // eslint-disable-next-line resilient/prefer-safe-transformations -- Attachment slots follow the order supplied by the caller.
        positions.set(key, String(index));
    });

    return positions;
};

const renderImage = ({
    assetKey = '', assetField = '', alt = '', href = '', alignment = 'left', wrap = true, dimension = 'auto', size = 0
}, positions, renderer) => {
    const position = positions.get(assetKey);

    if (!position) throw portableTextError(assetField, 'image asset was not supplied', 'invalid_assets');

    return renderer.element('img', {
        'data-image': position, 'data-align': alignment, 'data-wrap': String(wrap), 'data-dimension': dimension,
        ...(size ? { 'data-size': String(size) } : {}), ...(href ? { 'data-href': href } : {}), alt
    });
};

const renderInline = (content, positions, renderer) => {
    const children = [];
    let anchor = false;
    let annotation = '';

    content.forEach((inline) => {
        const { type = '', text = '', marks = [] } = inline;
        const { key = '', href = '' } = marks.find(({ type: mark = '' }) => mark === 'link') ?? {};
        const raw = type === 'image' ? [renderImage(inline, positions, renderer)] : renderer.text(text);

        if (!raw.length) return;

        const decorated = marks.reduceRight((nodes, { type: mark = '' }) => {
            const tag = tags.get(mark);

            return tag ? [renderer.element(tag, {}, nodes)] : nodes;
        }, raw);

        if (!key) {
            anchor = false;
            annotation = '';
            // eslint-disable-next-line resilient/prefer-safe-transformations -- Collect inline nodes without spreading an unbounded run into arguments.
            decorated.forEach(node => children.push(node));

            return;
        }

        if (!anchor || annotation !== key) {
            anchor = renderer.element('a', { href });
            annotation = key;
            // eslint-disable-next-line resilient/prefer-safe-transformations -- One anchor encloses all adjacent spans with this annotation.
            children.push(anchor);
        }

        decorated.forEach(node => DomUtils.appendChild(anchor, node));
    });

    return children;
};

const renderBlocks = (blocks, positions, renderer) => blocks.map(({ type = '', style = '', listItem = '', start = 1, items = [], content = [] }) => {
    if (type === 'list') {
        const ordered = listItem === 'number';
        const attrs = ordered && start !== 1 ? { start: String(start) } : {};
        const children = items.map(item => renderer.element('li', {}, renderBlocks(item, positions, renderer)));

        return renderer.element(ordered ? 'ol' : 'ul', attrs, children);
    }

    if (type === 'quote') return renderer.element('blockquote', {}, renderBlocks(content, positions, renderer));

    const children = renderInline(content, positions, renderer);

    if (style === 'blockquote') return renderer.element('blockquote', {}, [renderer.element('p', {}, children)]);

    return renderer.element(style === 'normal' ? 'p' : style, {}, children);
});

const contentRequestError = (error, { field = 'content.blocks', code = 'invalid_content' } = {}) => {
    // eslint-disable-next-line resilient/prefer-safe-transformations -- Add API error details to this request's error instance.
    return Object.assign(error, { code, field });
};

// Preview and Send supply asset keys in the order of their resolved attachment slots.
export const normalizePortableText = (content, { assetKeys = [] } = {}) => {
    try {
        const positions = assetPositions(assetKeys);
        const blocks = parsePortableText(content);
        const nodes = renderBlocks(blocks, positions, boundedRenderer());
        const markup = DomUtils.getOuterHTML(nodes, { encodeEntities: 'utf8' });
        const { html = '', text = '' } = formatMessage(markup, assetKeys.length, { appendImages: false, preserveListStart: true });

        return { html, text: textField(text, 'Message', 24000, true) };
    } catch (error) {
        const { message = '' } = error;

        if (isPortableTextError(error)) throw contentRequestError(requestError(400, message), error);

        if (isRequestError(error)) throw contentRequestError(error);

        throw error;
    }
};
