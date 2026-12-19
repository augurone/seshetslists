import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { Editor } from '@tiptap/core';

import { activeImages, draftImage, reviewAttachments } from '../public/compose-drafts.js';
import { copyMessageDraft } from '../public/sent-images.js';
import { changeImage, messageEditorContent, messageEditorExtensions, readPortableText } from '../src/editor.js';
import { editorImages } from '../src/inline-image.js';
import { portableTextToTiptap, tiptapToPortableText } from '../src/portable-text.js';

const readFixture = async name => JSON.parse(await readFile(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
const announcement = await readFixture('portable-text-announcement');
const composed = await readFixture('tiptap-announcement');

const openEditor = (t, content) => {
    const editor = new Editor({ extensions: messageEditorExtensions(), content, enableContentCheck: true });

    t.after(() => editor.destroy());
    editor.state.doc.check();

    return editor;
};

const withoutKey = (data, field, onlySpans = false) => {
    if (Array.isArray(data)) return data.map(value => withoutKey(value, field, onlySpans));

    if (!data || typeof data !== 'object') return data;

    const { _type = '' } = data;
    const keep = ([name = '']) => name !== field || (onlySpans && _type !== 'span');

    return Object.fromEntries(Object.entries(data).filter(keep).map(([name = '', value = false]) => [name, withoutKey(value, field, onlySpans)]));
};

test('opens and exports the Portable Text announcement in the composer schema', (t) => {
    const editor = openEditor(t, messageEditorContent(announcement));
    const expected = openEditor(t, composed);

    assert.deepEqual(withoutKey(editor.getJSON(), 'portableTextKey'), withoutKey(expected.getJSON(), 'portableTextKey'));
    assert.deepEqual(withoutKey(readPortableText(editor), '_key', true), announcement);
});

test('exports and reopens a document authored in the composer', (t) => {
    const editor = openEditor(t, composed);
    const content = readPortableText(editor);
    const reopened = openEditor(t, messageEditorContent(content));

    assert.deepEqual(withoutKey(reopened.getJSON(), 'portableTextKey'), withoutKey(editor.getJSON(), 'portableTextKey'));
    assert.deepEqual(readPortableText(reopened), content);
});

test('keeps multiple blocks and adjacent bullet lists inside a list item in order', (t) => {
    const paragraph = text => ({ type: 'paragraph', content: [{ type: 'text', text }] });
    const item = (...content) => ({ type: 'listItem', content });
    const bullets = (...content) => ({ type: 'bulletList', content });
    const editor = openEditor(t, {
        type: 'doc',
        content: [bullets(item(paragraph('Parent'), bullets(item(paragraph('First group'))),
            paragraph('More detail'), bullets(item(paragraph('Second group'))), bullets(item(paragraph('Third group')))))]
    });
    const content = readPortableText(editor);
    const reopened = openEditor(t, messageEditorContent(content));

    assert.deepEqual(withoutKey(reopened.getJSON(), 'portableTextKey'), withoutKey(editor.getJSON(), 'portableTextKey'));
    assert.deepEqual(readPortableText(reopened), content);
});

test('keeps existing keys when new blocks and links precede them', () => {
    const editorLink = (href, portableTextKey = '') => ({ type: 'link', attrs: { href, portableTextKey } });
    const text = (value, mark) => ({ type: 'text', text: value, marks: [mark] });
    const { blocks: [{ _key: first = '' } = {}, { _key: second = '', markDefs = [] } = {}] = [] } = tiptapToPortableText({
        type: 'doc',
        content: [
            { type: 'paragraph' },
            { type: 'paragraph', attrs: { portableTextKey: 'block-1' }, content: [
                text('New', editorLink('https://example.test/new')),
                text('Existing', editorLink('https://example.test/existing', 'link-1'))
            ] }
        ]
    });

    assert.notEqual(first, 'block-1');
    assert.equal(second, 'block-1');
    assert.deepEqual(markDefs.map(({ _key = '' }) => _key), ['link-2', 'link-1']);
});

test('passes legacy HTML to the composer unchanged', () => {
    const draft = '<p>Doors open at seven.<br>Bring a notebook.</p><p></p><p><img data-image="poster-asset-a8" alt="Meeting poster"></p>';

    assert.equal(messageEditorContent(draft), draft);
});

test('a JSON draft remount preserves reviewed block and annotation keys through edits', (t) => {
    const composer = openEditor(t, messageEditorContent(announcement));
    const { state: { tr = {} } = {}, view: { dispatch = () => {} } = {} } = composer;
    dispatch(tr.insertText('Updated: ', 1));
    const reviewed = readPortableText(composer);
    const stored = JSON.parse(JSON.stringify({ editorContent: composer.getJSON() }));
    const { editorContent = {} } = stored;
    const reopened = openEditor(t, messageEditorContent(editorContent, { findImage: key => key === 'poster-asset-a8' }));

    assert.deepEqual(readPortableText(reopened), reviewed);
    assert.ok(reviewed.blocks.some(({ markDefs = [] } = {}) => markDefs.some(({ _key = '' } = {}) => _key === 'agenda')));
    const withoutImage = openEditor(t, messageEditorContent(editorContent, { findImage: () => false }));
    assert.equal(editorImages(withoutImage).size, 0);
});

test('shared image assets have independently editable placements and one upload manifest entry', (t) => {
    const asset = { _type: 'reference', _ref: 'shared-poster' };
    const image = (_key, alt, alignment) => ({ _type: 'image', _key, asset, alt, alignment, wrap: true });
    const content = {
        format: 'portable-text', schema_version: 1,
        blocks: [
            { _type: 'block', children: [image('first', 'First caption', 'left')] },
            { _type: 'block', children: [image('second', 'Second caption', 'right')] }
        ]
    };
    const composer = openEditor(t, messageEditorContent(content));
    const placements = editorImages(composer);
    const [first = '', second = ''] = placements.keys();
    const { state = {}, view = {} } = composer;
    changeImage({ state, view }, second, { alt: 'Edited caption' });
    const updated = editorImages(composer);

    assert.notEqual(first, second);
    assert.deepEqual([updated.get(first), updated.get(second)].map(({ assetKey = '' } = {}) => assetKey), ['shared-poster', 'shared-poster']);
    assert.deepEqual([updated.get(first), updated.get(second)].map(({ alt = '' } = {}) => alt), ['First caption', 'Edited caption']);
    const { blocks = [] } = readPortableText(composer);
    assert.deepEqual(blocks.flatMap(({ children = [] } = {}) => children.map(({ asset: { _ref = '' } = {} }) => _ref)), ['shared-poster', 'shared-poster']);
    const file = { key: 'shared-poster', id: 'archived-poster', type: 'image/png', format: 'png' };
    const draft = { attachments: [file], inlineImages: updated };
    assert.deepEqual(activeImages(draft), [file]);
    assert.deepEqual(draftImage(draft, second), file);
    assert.deepEqual(reviewAttachments(draft).assets, [{ key: 'shared-poster', attachment_id: 'archived-poster' }]);
});

test('copying a Portable Text mailing appends its unreferenced attachments in archive order', (t) => {
    const asset = { _type: 'reference', _ref: 'poster' };
    const image = (_key, alt) => ({ _type: 'image', _key, asset, alt, alignment: 'right' });
    const content = {
        format: 'portable-text', schema_version: 1,
        blocks: [{ _type: 'block', _key: 'announcement', children: [image('first', 'First'), image('second', 'Second')] }]
    };
    const attachment = (key, id) => ({ key, id, name: `${key}.png`, type: 'image/png' });
    const saved = [attachment('poster', 'a'), attachment('placement-1', 'b'), attachment('flyer', 'c')];
    const draft = copyMessageDraft({ content, attachments: saved }, (body, options) => {
        const editorContent = portableTextToTiptap(body, options);
        const composer = openEditor(t, editorContent);

        return { editorContent, inlineImages: editorImages(composer) };
    });
    const { editorContent = {}, inlineImages = new Map() } = draft;
    const { blocks: copied = [] } = tiptapToPortableText(editorContent);
    const references = copied.map(({ children = [] }) => children.map(({ asset: { _ref = '' } = {} }) => _ref));

    assert.deepEqual(references, [['poster', 'poster'], ['placement-1'], ['flyer']]);
    assert.equal(inlineImages.size, 4);
    assert.equal(copied.at(0)._key, 'announcement');
    assert.deepEqual(reviewAttachments(draft).assets, saved.map(({ key = '', id = '' }) => ({ key, attachment_id: id })));
});

test('reports unsupported versions, nodes, marks and invalid media or list references', () => {
    const blocks = (...values) => ({ format: 'portable-text', schema_version: 1, blocks: values });
    const paragraph = (...children) => ({ _type: 'block', children });

    assert.throws(() => portableTextToTiptap({ ...announcement, schema_version: 2 }), /content\.schema_version.*unsupported Portable Text version/);
    assert.throws(() => portableTextToTiptap(blocks({ _type: 'table' })), /blocks\[0\]\._type.*unsupported block/);
    assert.throws(() => portableTextToTiptap(blocks(paragraph({ _type: 'span', text: 'Bad link', marks: ['missing'] }))), /children\[0\]\.marks\[0\].*missing annotation/);
    assert.throws(() => portableTextToTiptap(blocks(paragraph({ _type: 'image', asset: { _type: 'reference' } }))), /asset\._ref.*non-empty key/);
    assert.throws(() => portableTextToTiptap(blocks({ ...paragraph(), listItem: 'number', level: 2 })), /blocks\[0\]\.level.*level one/);
    assert.throws(() => tiptapToPortableText({ type: 'doc', content: [{ type: 'codeBlock' }] }), /doc\.content\[0\]\.type.*unsupported editor block/);
    assert.throws(() => tiptapToPortableText({ type: 'doc', content: [{ type: 'paragraph', content: [
        { type: 'text', text: 'Code', marks: [{ type: 'code' }] }
    ] }] }), /marks\[0\]\.type.*unsupported editor mark/);
});
