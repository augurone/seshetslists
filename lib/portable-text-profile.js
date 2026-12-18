import { imageAlignments, imageSizeLimit } from '../public/image-defaults.js';
import { messageLink } from '../public/message-limits.js';

export const portableTextFormat = 'portable-text';
export const portableTextVersion = 1;
export const maxInlineImageAltLength = 240;
const decorators = ['strong', 'em', 'underline', 'strike-through'];

// The HTML ordered-list start attribute is reflected as a signed 32-bit integer.
export const isListStart = value => Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;

const errorBrand = Symbol('portable-text-error');

export const portableTextError = (field, reason, code = 'invalid_content') => {
    // eslint-disable-next-line resilient/prefer-safe-transformations -- A fresh native error owns its stack and structured validation details.
    return Object.assign(new TypeError(`Invalid message content at ${field}: ${reason}.`), { field, code, [errorBrand]: true });
};

export const isPortableTextError = error => Boolean(error && Object.hasOwn(error, errorBrand));

const invalid = (field, reason, code = 'invalid_content') => {
    throw portableTextError(field, reason, code);
};

const array = (value, field) => Array.isArray(value) ? value : invalid(field, 'expected an array');
const record = (value, field) => value && typeof value === 'object' && !Array.isArray(value) ? value : invalid(field, 'expected an object');
const key = (value, field) => typeof value === 'string' && value.trim() ? value : invalid(field, 'expected a non-empty key');
const optionalKey = (value, field) => value === '' ? '' : key(value, field);
const link = (href, field) => typeof href === 'string' && messageLink(href) ? href : invalid(field, 'expected an HTTP, HTTPS, or mailto link');

const readImage = ({
    _key = '', asset = false, alt = '', href = '', alignment = 'left', wrap = alignment !== 'center', dimension = 'auto', size = 0
}, field) => {
    const assetField = `${field}.asset._ref`;
    const { _type = '', _ref = '' } = record(asset, `${field}.asset`);

    if (_type !== 'reference') invalid(`${field}.asset._type`, 'expected a message asset reference');

    if (typeof alt !== 'string' || alt.length > maxInlineImageAltLength) {
        invalid(`${field}.alt`, `expected up to ${maxInlineImageAltLength} characters of text`);
    }

    if (!imageAlignments.includes(alignment)) invalid(`${field}.alignment`, 'unsupported image alignment');

    if (typeof wrap !== 'boolean' || (wrap && alignment === 'center')) invalid(`${field}.wrap`, 'only left and right aligned images can wrap');

    if (!['auto', 'width', 'height'].includes(dimension)) invalid(`${field}.dimension`, 'unsupported image dimension');

    if (!Number.isInteger(size) || size < 0 || size > imageSizeLimit || (size && dimension === 'auto')) {
        invalid(`${field}.size`, 'expected a supported size in pixels');
    }

    return {
        type: 'image', key: optionalKey(_key, `${field}._key`), assetKey: key(_ref, assetField), assetField,
        alt, href: href === '' ? '' : link(href, `${field}.href`), alignment, wrap, dimension, size
    };
};

const readMarkDefs = (definitions, field) => {
    const links = new Map();

    array(definitions, field).forEach((value, index) => {
        const path = `${field}[${index}]`;
        const { _type = '', _key = '', href = '' } = record(value, path);
        const id = key(_key, `${path}._key`);

        if (_type !== 'link') invalid(`${path}._type`, 'unsupported annotation', 'unsupported_content');

        if (decorators.includes(id) || links.has(id)) invalid(`${path}._key`, 'ambiguous annotation key');

        // eslint-disable-next-line resilient/prefer-safe-transformations -- The block-local index detects duplicate definitions as they are read.
        links.set(id, { type: 'link', href: link(href, `${path}.href`), key: id });
    });

    return links;
};

const readInline = (value, index, field, links) => {
    const path = `${field}.children[${index}]`;
    const { _type = '', text = false, marks: names = [] } = record(value, path);

    if (!['image', 'span'].includes(_type)) invalid(`${path}._type`, 'unsupported inline object', 'unsupported_content');

    const identifiers = array(names, `${path}.marks`);
    const marks = [...new Set(identifiers)].map((name) => {
        if (decorators.includes(name)) return { type: name };

        return links.get(name) ?? invalid(`${path}.marks[${identifiers.indexOf(name)}]`, 'unsupported mark or missing annotation', 'unsupported_content');
    });

    const { length: linksInRange = 0 } = marks.filter(({ type = '' }) => type === 'link');

    if (_type === 'image' && linksInRange) invalid(`${path}.marks`, 'image links belong on the image');

    if (_type === 'image') return { ...readImage(value, path), marks };

    if (typeof text !== 'string') invalid(`${path}.text`, 'expected text');

    if (linksInRange > 1) invalid(`${path}.marks`, 'a span can have only one link');

    return { type: 'text', text, marks };
};

const readTextBlock = ({ _key = '', children = false, markDefs = [], style = 'normal' }, field) => {
    if (!['normal', 'h2', 'h3', 'blockquote'].includes(style)) invalid(`${field}.style`, 'unsupported block style', 'unsupported_content');

    const links = readMarkDefs(markDefs, `${field}.markDefs`);
    const content = array(children, `${field}.children`).map((value, index) => readInline(value, index, field, links));

    return { type: 'block', style, key: optionalKey(_key, `${field}._key`), content };
};

const listLevel = ({ block: { level = 1 } = {}, field = '' }) => Number.isSafeInteger(level) && level > 0
    ? level : invalid(`${field}.level`, 'expected a positive list level');

const checkDepth = (depth, field) => {
    if (depth > 64) invalid(field, 'the message is nested too deeply');
};

const readBlocks = (blocks, field, depth = 1) => {
    checkDepth(depth, field);

    const entries = array(blocks, field).map((value, index) => {
        const path = `${field}[${index}]`;

        return { block: record(value, path), field: path };
    });
    let index = 0;
    const current = () => entries.at(index) ?? {};

    const readBlock = ({ block = {}, field: path = '' }) => {
        const { _type = '', _key = '', blocks: quoted = false } = block;

        if (['level', 'listStart', 'listTail'].some(name => Object.hasOwn(block, name))) invalid(path, 'list fields require a list item');

        if (_type === 'block') return readTextBlock(block, path);

        if (_type !== 'quote') invalid(`${path}._type`, 'unsupported block', 'unsupported_content');

        const content = readBlocks(quoted, `${path}.blocks`, depth + 1);

        if (!content.length) invalid(`${path}.blocks`, 'a quote must contain at least one block');

        return { type: 'quote', key: optionalKey(_key, `${path}._key`), content };
    };

    const nextLevel = () => {
        const entry = current();
        const { block = {} } = entry;

        return Object.hasOwn(block, 'listItem') ? listLevel(entry) : 0;
    };

    // listStart marks the first item of a separate list at this level. listStart.number sets its first ordinal.
    const continuesList = (level, name) => {
        const { block = {} } = current();
        const { listItem = '' } = block;

        return listItem === name && !Object.hasOwn(block, 'listStart') && nextLevel() === level;
    };

    const readList = (level) => {
        const { block: { listItem = '', listStart = {} } = {}, field: path = '' } = current();

        checkDepth(depth + level - 1, path);

        if (!['bullet', 'number'].includes(listItem)) invalid(`${path}.listItem`, 'unsupported list type', 'unsupported_content');

        const { number: start = 1 } = record(listStart, `${path}.listStart`);

        if (!isListStart(start) || (listItem === 'bullet' && Object.hasOwn(listStart, 'number'))) {
            invalid(`${path}.listStart.number`, 'expected a signed 32-bit starting integer on a numbered list');
        }

        const items = [];
        // eslint-disable-next-line resilient/prefer-prototype-methods -- The cursor advances by a variable number of blocks per item.
        do {
            const { block = {}, field: itemPath = '' } = current();
            const { _type = '', style = 'normal' } = block;

            if (_type !== 'block' || style !== 'normal') invalid(itemPath, 'a list item must start with a normal text block');

            // Extra item blocks use their own list levels inside listTail.
            const { listTail = [] } = block;
            const tail = Object.hasOwn(block, 'listTail') ? readBlocks(listTail, `${itemPath}.listTail`, depth + level) : [];
            const content = [readTextBlock(block, itemPath), ...tail];
            index += 1;

            // eslint-disable-next-line resilient/prefer-prototype-methods -- Each recursive read consumes an entire child list.
            while (nextLevel() > level) {
                const { field: nestedPath = '' } = current();

                if (nextLevel() !== level + 1) invalid(`${nestedPath}.level`, 'list nesting must increase by one');

                // eslint-disable-next-line resilient/prefer-safe-transformations -- The cursor consumes child lists in document order.
                content.push(readList(level + 1));
            }

            // eslint-disable-next-line resilient/prefer-safe-transformations -- The cursor consumes list items in document order.
            items.push(content);
        } while (continuesList(level, listItem));

        return { type: 'list', listItem, start, items };
    };

    const content = [];
    // eslint-disable-next-line resilient/prefer-prototype-methods -- A list can consume several Portable Text blocks at once.
    while (index < entries.length) {
        const entry = current();
        const { field: path = '' } = entry;
        const level = nextLevel();

        if (level > 1) invalid(`${path}.level`, 'a list must begin at level one');

        // eslint-disable-next-line resilient/prefer-safe-transformations -- Reading a list can advance the shared cursor.
        content.push(level ? readList(level) : readBlock(entry));

        if (!level) index += 1;
    }

    return content;
};

export const parsePortableText = (envelope) => {
    const { format: type = '', schema_version: version = 0, blocks = false } = record(envelope, 'content');

    if (type !== portableTextFormat) invalid('content.format', 'expected portable-text', 'unsupported_content');

    if (version !== portableTextVersion) invalid('content.schema_version', 'unsupported Portable Text version', 'unsupported_content');

    return readBlocks(blocks, 'content.blocks');
};
