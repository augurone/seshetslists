import { isListStart, maxInlineImageAltLength, parsePortableText, portableTextFormat, portableTextVersion } from '../lib/portable-text-profile.js';
import { imageSettings } from '../public/image-defaults.js';
import { messageLink } from '../public/message-limits.js';

const decorators = new Map([['strong', 'bold'], ['em', 'italic'], ['underline', 'underline'], ['strike-through', 'strike']]);
const editorMarks = new Map([...decorators].map(([name = '', type = '']) => [type, name]));
const listTypes = new Map([['bullet', 'bulletList'], ['number', 'orderedList']]);
const editorLists = new Map([...listTypes].map(([name = '', type = '']) => [type, name]));

const invalid = (field, reason) => {
    throw new TypeError(`Invalid message content at ${field}: ${reason}.`);
};

const array = (value, field) => Array.isArray(value) ? value : invalid(field, 'expected an array');
const record = (value, field) => value && typeof value === 'object' && !Array.isArray(value) ? value : invalid(field, 'expected an object');
const key = (value, field) => typeof value === 'string' && value.trim() ? value : invalid(field, 'expected a non-empty key');
const link = (href, field) => typeof href === 'string' && messageLink(href) ? href : invalid(field, 'expected an HTTP, HTTPS, or mailto link');

const editorNode = (type, content = [], attrs = {}) => ({
    type, ...(Object.keys(attrs).length ? { attrs } : {}), ...(content.length ? { content } : {})
});
const keyedAttrs = keyValue => keyValue ? { portableTextKey: keyValue } : {};

const decodeInline = ({ type = '', key: keyValue = '', marks: names = [], text = '', assetKey = '', ...image }, placementKey) => {
    const marks = names.map(({ type: name = '', href = '', key: annotation = '' }) => name === 'link'
        ? { type: 'link', attrs: { href, portableTextKey: annotation } } : { type: decorators.get(name) });
    const withMarks = marks.length ? { marks } : {};

    if (type === 'image') {
        const { alt = '', href = '', alignment = 'left', wrap = true, dimension = 'auto', size = 0 } = image;
        const key = placementKey(assetKey);

        return [{ ...editorNode('inlineImage', [], {
            ...keyedAttrs(keyValue), key, ...(key === assetKey ? {} : { assetKey }), alt, href, alignment, wrap, dimension, size
        }), ...withMarks }];
    }

    return text.split(/\r\n?|\n/).flatMap((line, lineIndex) => [
        ...(lineIndex ? [{ type: 'hardBreak', ...withMarks }] : []),
        ...(line ? [{ type: 'text', text: line, ...withMarks }] : [])
    ]);
};

const decodeBlock = ({ type = '', style = '', key: keyValue = '', listItem = '', start = 1, items = [], content = [] }, placementKey) => {
    const attrs = keyedAttrs(keyValue);

    if (type === 'list') {
        const children = items.map(item => editorNode('listItem', item.map(node => decodeBlock(node, placementKey))));

        return editorNode(listTypes.get(listItem), children, listItem === 'number' ? { start } : {});
    }

    if (type === 'quote') return editorNode('blockquote', content.map(node => decodeBlock(node, placementKey)), attrs);

    const children = content.flatMap(node => decodeInline(node, placementKey));

    if (style === 'normal') return editorNode('paragraph', children, attrs);

    if (style === 'blockquote') return editorNode('blockquote', [editorNode('paragraph', children, attrs)]);

    return editorNode('heading', children, { ...attrs, level: Number(style.slice(1)) });
};

const uniqueKeys = (prefix, reserved = []) => {
    const used = new Set();
    const existing = new Set(reserved);
    let sequence = 0;

    return (preferred = '') => {
        let id = preferred;

        if (!id || used.has(id)) {
            // eslint-disable-next-line resilient/prefer-prototype-methods -- The next free key depends on previous generated and imported keys.
            do {
                sequence += 1;
                id = `${prefix}-${sequence}`;
            } while (used.has(id) || existing.has(id));
        }

        // eslint-disable-next-line resilient/prefer-safe-transformations -- Keys are unique within this conversion.
        used.add(id);

        return id;
    };
};

const imageAssetKeys = nodes => nodes.flatMap(({ assetKey = '', items = [], content = [] }) => {
    if (assetKey) return [assetKey];

    return items.length ? items.flatMap(imageAssetKeys) : imageAssetKeys(content);
});

export const portableTextToTiptap = (envelope, { assetKeys = [] } = {}) => {
    const blocks = parsePortableText(envelope);
    const referenced = new Set(imageAssetKeys(blocks));
    const unplaced = [...new Set(assetKeys)].filter(assetKey => !referenced.has(assetKey));
    const placementKey = uniqueKeys('placement', [...referenced, ...unplaced]);
    const content = [
        ...blocks.map(node => decodeBlock(node, placementKey)),
        ...unplaced.map(assetKey => editorNode('paragraph', decodeInline({ type: 'image', assetKey }, placementKey)))
    ];

    return editorNode('doc', content.length ? content : [editorNode('paragraph')]);
};

const encodeImage = ({ key: id = '', assetKey = '', portableTextKey = '', alt = '', href = '', ...attrs }, field, childKey) => {
    const { alignment = 'left', wrap = true, dimension = 'auto', size = 0 } = imageSettings(attrs);

    if (typeof alt !== 'string' || alt.length > maxInlineImageAltLength) {
        invalid(`${field}.attrs.alt`, `expected up to ${maxInlineImageAltLength} characters of text`);
    }

    return {
        _type: 'image', _key: childKey(portableTextKey),
        asset: { _type: 'reference', _ref: key(assetKey || id, `${field}.attrs.assetKey`) },
        alt, ...(href === '' ? {} : { href: link(href, `${field}.attrs.href`) }), alignment, wrap, dimension, size
    };
};

const editorKey = (node) => {
    const { attrs: { portableTextKey = '' } = {} } = node ?? {};

    return portableTextKey;
};

const encodeInline = (content, field) => {
    const markDefs = [];
    const children = [];
    const childKey = uniqueKeys('inline', content.map(editorKey));
    const annotationKey = uniqueKeys('link', content.flatMap((node) => {
        const { marks = [] } = node ?? {};

        return Array.isArray(marks) ? marks.map(editorKey) : [];
    }));
    const linksByIdentity = new Map();

    const encodeMark = (value, path) => {
        const { type = '', attrs: { href = '', portableTextKey = '' } = {} } = record(value, path);

        if (editorMarks.has(type)) return editorMarks.get(type);

        if (type !== 'link') invalid(`${path}.type`, `unsupported editor mark "${type}"`);

        const url = link(href, `${path}.attrs.href`);
        const identity = JSON.stringify([portableTextKey ?? '', url]);
        const existing = linksByIdentity.get(identity);

        if (existing) return existing;

        const id = annotationKey(portableTextKey);

        // eslint-disable-next-line resilient/prefer-safe-transformations -- The block-local index reuses annotations across matching spans.
        linksByIdentity.set(identity, id);
        // eslint-disable-next-line resilient/prefer-safe-transformations -- Annotation keys are assigned in the order of their first use.
        markDefs.push({ _type: 'link', _key: id, href: url });

        return id;
    };

    content.forEach((value, index) => {
        const path = `${field}[${index}]`;
        const { type = '', text = '', attrs = {}, marks: editor = [] } = record(value, path);
        const names = array(editor, `${path}.marks`).map((mark, markIndex) => encodeMark(mark, `${path}.marks[${markIndex}]`));
        const annotations = names.filter(name => !decorators.has(name));
        const marks = [...[...decorators.keys()].filter(name => names.includes(name)), ...annotations];

        if (type === 'inlineImage' && annotations.length) invalid(`${path}.marks`, 'image links belong on the image');

        if (type === 'inlineImage') {
            // eslint-disable-next-line resilient/prefer-safe-transformations -- Inline images are collected in document order.
            children.push({ ...encodeImage(attrs, path, childKey), ...(marks.length ? { marks } : {}) });

            return;
        }

        if (type !== 'text' && type !== 'hardBreak') invalid(`${path}.type`, `unsupported inline editor node "${type}"`);

        if (type === 'text' && (typeof text !== 'string' || !text)) invalid(`${path}.text`, 'expected non-empty text');

        if (annotations.length > 1) invalid(`${path}.marks`, 'a span can have only one link');

        const valueText = type === 'hardBreak' ? '\n' : text;
        const { _type: lastType = '', marks: lastMarks = [] } = children.at(-1) ?? {};

        if (lastType === 'span' && marks.length === lastMarks.length && marks.every((mark, position) => lastMarks.at(position) === mark)) {
            const previous = children.at(-1);
            // eslint-disable-next-line resilient/prefer-safe-transformations -- Adjacent text and breaks with the same marks share a span.
            previous.text += valueText;

            return;
        }

        // eslint-disable-next-line resilient/prefer-safe-transformations -- Spans are collected in document order.
        children.push({ _type: 'span', _key: childKey(), text: valueText, marks });
    });

    return { markDefs, children: children.length ? children : [{ _type: 'span', _key: childKey(), text: '', marks: [] }] };
};

const encodeTextBlock = ({ content = [], attrs: { portableTextKey = '' } = {} }, field, blockKey, style) => ({
    _type: 'block', _key: blockKey(portableTextKey), style,
    ...encodeInline(array(content, `${field}.content`), `${field}.content`)
});

// listStart opens a separate list, with an optional number. listTail holds extra
// item blocks when their order cannot be represented with flat list levels.
const encodeBlocks = (nodes, field, blockKey, level = 1) => {
    const content = array(nodes, field);

    const encodeQuote = (children, path, preferred) => {
        const quoted = array(children, `${path}.content`);
        const [only = {}] = quoted;
        const { type = '' } = only ?? {};

        if (!quoted.length) invalid(`${path}.content`, 'a quote must contain at least one block');

        if (quoted.length === 1 && type === 'paragraph' && !preferred) {
            return encodeTextBlock(only, `${path}.content[0]`, blockKey, 'blockquote');
        }

        return { _type: 'quote', _key: blockKey(preferred), blocks: encodeBlocks(quoted, `${path}.content`, blockKey) };
    };

    return content.flatMap((value, index) => {
        const path = `${field}[${index}]`;
        const { type = '', content: children = [], attrs: { level: headingLevel = 0, portableTextKey = '', start = 1, type: numbering = '' } = {} }
            = record(value, path);

        if (type === 'paragraph') return [encodeTextBlock(value, path, blockKey, 'normal')];

        if (type === 'heading' && [2, 3].includes(headingLevel)) return [encodeTextBlock(value, path, blockKey, `h${headingLevel}`)];

        if (type === 'blockquote') return [encodeQuote(children, path, portableTextKey)];

        const listItem = editorLists.get(type);

        if (!listItem) invalid(`${path}.type`, `unsupported editor block "${type}" or heading level`);

        const items = array(children, `${path}.content`);
        const { type: previousType = '' } = (index ? content.at(index - 1) : {}) ?? {};
        const boundary = previousType === type;

        if (!items.length) invalid(`${path}.content`, 'a list must contain at least one item');

        if (type === 'orderedList' && (!isListStart(start) || !['', '1'].includes(numbering ?? ''))) {
            invalid(`${path}.attrs`, 'expected decimal numbering and a signed 32-bit start');
        }

        return items.flatMap((item, itemIndex) => {
            const itemPath = `${path}.content[${itemIndex}]`;
            const { type: itemType = '', content: blocks = false } = record(item, itemPath);
            const [first = {}, ...rest] = array(blocks, `${itemPath}.content`);
            const { type: firstType = '' } = first ?? {};

            if (itemType !== 'listItem' || firstType !== 'paragraph') invalid(itemPath, 'a list item must start with a paragraph');

            const head = encodeTextBlock(first, `${itemPath}.content[0]`, blockKey, 'normal');
            const listStart = itemIndex === 0 && (boundary || start !== 1)
                ? { listStart: start === 1 ? {} : { number: start } } : {};
            const tailPath = `${itemPath}.content (after the first paragraph)`;

            if (rest.every(({ type: childType = '' } = {}) => editorLists.has(childType))) {
                return [{ ...head, listItem, level, ...listStart }, ...encodeBlocks(rest, tailPath, blockKey, level + 1)];
            }

            return [{ ...head, listItem, level, ...listStart, listTail: encodeBlocks(rest, tailPath, blockKey) }];
        });
    });
};

const existingBlockKeys = nodes => Array.isArray(nodes) ? nodes.flatMap((node) => {
    const { content = [] } = node ?? {};

    return [editorKey(node), ...existingBlockKeys(content)];
}) : [];

export const tiptapToPortableText = (document) => {
    const { type = '', content = false } = record(document, 'doc');

    if (type !== 'doc') invalid('doc.type', 'expected a Tiptap document');

    const blockKey = uniqueKeys('block', existingBlockKeys(content));

    return { format: portableTextFormat, schema_version: portableTextVersion, blocks: encodeBlocks(content, 'doc.content', blockKey) };
};
