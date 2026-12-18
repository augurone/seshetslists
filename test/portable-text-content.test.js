import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { prepareBackupRecord } from '../lib/backup.js';
import { previewAnnouncementHtml } from '../lib/mail.js';
import { embedImages, formatMessage } from '../lib/message-content.js';
import { normalizePortableText } from '../lib/portable-text-content.js';
import { isRequestError } from '../lib/security.js';
import { maxMessageHtmlBytes } from '../public/message-limits.js';

const announcement = JSON.parse(await readFile(new URL('./fixtures/portable-text-announcement.json', import.meta.url), 'utf8'));
const envelope = (...blocks) => ({ format: 'portable-text', schema_version: 1, blocks });
const span = (text, marks = []) => ({ _type: 'span', text, marks });
const paragraph = (...children) => ({ _type: 'block', children });
const item = (text, fields = {}) => ({ ...paragraph(span(text)), listItem: 'number', level: 1, ...fields });
const image = (assetKey, fields = {}) => ({ _type: 'image', asset: { _type: 'reference', _ref: assetKey }, ...fields });

const requestRejection = (code, field) => (error) => {
    const { status = 0, code: actualCode = '', field: actualField = '' } = error;

    assert.equal(isRequestError(error), true);
    assert.deepEqual([status, actualCode, actualField], [400, code, field]);

    return true;
};

test('renders nested lists and adjacent numbering restarts in HTML and plain text', () => {
    const { html = '', text = '' } = normalizePortableText(announcement, { assetKeys: ['poster-asset-a8'] });

    assert.match(html, /<ul><li><p>For the workshop<\/p><ol start="4"><li><p>Sign in at the desk<\/p><\/li><li><p>Pick up a name tag<\/p><\/li><\/ol><ol><li><p>Choose an activity/);
    assert.match(html, /<ol start="3"><li><p>Help set up the chairs<\/p><\/li><\/ol><ol><li><p>Help tidy up/);
    assert.deepEqual(text.split('\n').map(line => line.trim()).filter(line => /^\d+\./.test(line)), [
        '4. Sign in at the desk', '5. Pick up a name tag', '1. Choose an activity', '3. Help set up the chairs', '1. Help tidy up'
    ]);
    assert.match(text, /Doors open at seven\.\nRead the\nagenda \[https:\/\/events\.example\.test\/agenda\]/);
});

test('keeps signed starts, zero, and five-digit starts through sanitizing and text conversion', () => {
    const { html = '', text = '' } = normalizePortableText(envelope(
        item('Below zero', { listStart: { number: -1 } }),
        item('Zero'),
        item('Start at zero', { listStart: { number: 0 } }),
        item('High start', { listStart: { number: 10000 } })
    ));

    assert.match(html, /<ol start="-1">.*<ol start="0">.*<ol start="10000">/);
    assert.deepEqual(text.split('\n').map(line => line.trim().replace(/ +/g, ' ')).filter(Boolean), [
        '-1. Below zero', '0. Zero', '0. Start at zero', '10000. High start'
    ]);
    const { html: legacy = '' } = formatMessage('<ol start="-1"><li>Legacy</li></ol>');

    assert.equal(legacy, '<ol><li>Legacy</li></ol>');
});

test('validates numbering and list levels before rendering', () => {
    [1.5, '4', 2147483648].forEach((number) => {
        assert.throws(() => normalizePortableText(envelope(item('Bad start', { listStart: { number } }))),
            requestRejection('invalid_content', 'content.blocks[0].listStart.number'));
    });

    assert.throws(() => normalizePortableText(envelope(item('First'), item('Missing parent', { level: 3 }))),
        requestRejection('invalid_content', 'content.blocks[1].level'));
    assert.throws(() => normalizePortableText(envelope(item('Bullet', { listItem: 'bullet', listStart: { number: 4 } }))),
        requestRejection('invalid_content', 'content.blocks[0].listStart.number'));
});

test('uses the same image position, settings and link for preview and CID delivery', () => {
    const { html = '', text = '' } = normalizePortableText(announcement, { assetKeys: ['unused', 'poster-asset-a8'] });
    const preview = previewAnnouncementHtml(html, 'Test list');
    const { html: delivery = '', positions = new Set() } = embedImages(html, new Map([
        ['1', { cid: 'poster@example.test', width: 600, height: 400 }]
    ]));

    assert.match(preview, /before arriving\.<br \/><br \/><img data-image="1"[^>]+alt="Meeting poster" \/><em>/);
    assert.match(preview, /data-align="right" data-wrap="true" data-dimension="width" data-size="224" data-href="https:\/\/events\.example\.test\/poster"/);
    assert.doesNotMatch(preview, /data-image="0"/);
    assert.match(delivery, /before arriving\.<br><br><a href="https:\/\/events\.example\.test\/poster"/);
    assert.match(delivery, /width:224px;max-width:45%;float:right[^>]*><img src="cid:poster@example.test" alt="Meeting poster"/);
    assert.match(text, /\[Image: Meeting poster\] https:\/\/events\.example\.test\/poster Bring a notebook\./);
    assert.deepEqual([...positions], ['1']);
});

test('uses manifest order for image slots and safely escapes text and alt text', () => {
    const { html = '', text = '' } = normalizePortableText(envelope(paragraph(
        span('<script>alert(1)</script> '),
        image('first', { alt: 'Sketch "A" & B', marks: Array.from({ length: 12000 }, () => 'strong') }),
        image('second', { alignment: 'center' }),
        image('first')
    )), { assetKeys: ['second', 'first'] });

    assert.deepEqual([...html.matchAll(/data-image="(\d+)"/g)].map(([, slot = '']) => slot), ['1', '0', '1']);
    assert.match(html, /data-image="0" data-align="center" data-wrap="false"/);
    assert.match(html, /<strong><img [^>]+\/><\/strong>/);
    assert.match(html, /alt="Sketch &quot;A&quot; &amp; B"/);
    assert.match(text, /\[Image: Sketch "A" & B\]/);
    assert.doesNotMatch(html, /<script>/);
});

test('rejects invalid or missing image assets and unsafe image links', () => {
    const content = envelope(paragraph(image('poster')));

    assert.throws(() => normalizePortableText(content),
        requestRejection('invalid_assets', 'content.blocks[0].children[0].asset._ref'));
    assert.throws(() => normalizePortableText(content, { assetKeys: ['poster', 'poster'] }),
        requestRejection('invalid_assets', 'assets[1]'));
    assert.throws(() => normalizePortableText(content, { assetKeys: ['poster', 'b', 'c', 'd', 'e'] }),
        requestRejection('invalid_assets', 'assets'));
    assert.throws(() => normalizePortableText(envelope(paragraph(image('poster', { href: 'javascript:alert(1)' }))), { assetKeys: ['poster'] }),
        requestRejection('invalid_content', 'content.blocks[0].children[0].href'));
    assert.throws(() => normalizePortableText(envelope(paragraph(image('poster', { alignment: 'center', wrap: true }))), { assetKeys: ['poster'] }),
        requestRejection('invalid_content', 'content.blocks[0].children[0].wrap'));
});

test('accepts restorable formatted HTML at the byte limit and rejects one more byte', () => {
    const href = 'https://events.example.test/agenda?a=1&b=2';
    const markDefs = [{ _type: 'link', _key: 'agenda', href }];
    const anchor = '<a href="https://events.example.test/agenda?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">';
    const overhead = Buffer.byteLength(`<p>${anchor}<em>café&lt;<br /></em> agenda</a> ${anchor}notes</a></p><p></p>`);
    const fill = maxMessageHtmlBytes - overhead;
    const text = '&'.repeat(Math.floor(fill / 5)) + 'a'.repeat(fill % 5);
    const linked = {
        ...paragraph(span('café<\r\n', ['agenda', 'em']), span(' agenda', ['agenda']), span(' '), span('notes', ['agenda'])),
        markDefs
    };

    const { html = '' } = normalizePortableText(envelope(linked, paragraph(span(text))));
    const record = { mailing_id: 'boundary-message', html };

    assert.equal([...html.matchAll(/<a href=/g)].length, 2);
    assert.equal(Buffer.byteLength(html), maxMessageHtmlBytes);
    assert.deepEqual(prepareBackupRecord('mailing_html', record), record);
    assert.throws(() => normalizePortableText(envelope(linked, paragraph(span(`${text}a`)))),
        requestRejection('invalid_content', 'content.blocks'));
});

test('reports content version and depth errors as validation failures', () => {
    assert.throws(() => normalizePortableText({ ...envelope(paragraph(span('Body'))), schema_version: 2 }),
        requestRejection('unsupported_content', 'content.schema_version'));

    const deep = Array.from({ length: 65 }).reduce(block => ({ _type: 'quote', blocks: [block] }), paragraph(span('Body')));

    assert.throws(() => normalizePortableText(envelope(deep)), /nested too deeply/);
});
