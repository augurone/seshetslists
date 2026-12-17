import { Element } from 'domhandler';
import { convert } from 'html-to-text';
import { DomUtils, parseDocument } from 'htmlparser2';
import sanitizeHtml from 'sanitize-html';
import { imageDisplayWidth, imageSettings } from '../public/image-defaults.js';
import { maxMessageHtmlBytes, messageLink } from '../public/message-limits.js';
import { RequestError } from './security.js';

const emailMarkup = {
  allowedTags: ['p', 'br', 'strong', 'em', 'u', 's', 'h2', 'h3', 'ul', 'ol', 'li', 'blockquote', 'a'],
  allowedAttributes: { a: ['href', 'target', 'rel'], ol: ['start'] },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowProtocolRelative: false,
  transformTags: {
    b: 'strong', i: 'em', strike: 's',
    a: (_tag, attributes) => {
      const href = messageLink(attributes.href ?? '');
      return href ? { tagName: 'a', attribs: { href, target: '_blank', rel: 'noopener noreferrer' } }
        : { tagName: 'span', attribs: {} };
    },
    ol: (_tag, attributes) => ({ tagName: 'ol', attribs: /^\d{1,4}$/.test(attributes.start) ? { start: attributes.start } : {} })
  }
};

function readImageSettings(attributes) {
  return imageSettings({
    alignment: attributes['data-align'],
    wrap: attributes['data-wrap'] === undefined ? undefined : attributes['data-wrap'] === 'true',
    dimension: attributes['data-dimension'], size: attributes['data-size']
  });
}

function separateImageFromTextLink(image) {
  let link = image.parent;
  while (link && link.name !== 'a') link = link.parent;
  if (!link) return false;
  // Split each enclosing inline element so the runs of text keep their original link.
  while (image.parent) {
    const parent = image.parent;
    const rest = new Element(parent.name, { ...parent.attribs });
    while (image.next) DomUtils.appendChild(rest, image.next);
    DomUtils.append(parent, image);
    if (rest.children.length) DomUtils.append(image, rest);
    if (!parent.children.length) DomUtils.removeElement(parent);
    if (parent === link) break;
  }
  return true;
}

function separateTextLinks(markup) {
  if (!markup.includes('<a ') || !markup.includes('<img ')) return markup;
  const document = parseDocument(markup);
  let changed = false;
  for (const image of DomUtils.findAll(element => element.name === 'img', document.children)) {
    if (separateImageFromTextLink(image)) changed = true;
  }
  return changed ? DomUtils.getOuterHTML(document, { encodeEntities: 'utf8', selfClosingTags: true }) : markup;
}

export function formatMessage(value, attachmentCount = 0, { appendImages = true } = {}) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > maxMessageHtmlBytes) {
    throw new RequestError(400, 'The formatted message is too large. Paste text without formatting or shorten the message.');
  }
  let missingImage = false;
  let invalidImageLink = false;
  const included = new Set();
  const markup = sanitizeHtml(value, {
    ...emailMarkup,
    allowedTags: [...emailMarkup.allowedTags, 'img'],
    allowedAttributes: { ...emailMarkup.allowedAttributes, img: ['data-image', 'data-align', 'data-wrap', 'data-dimension', 'data-size', 'data-href', 'alt'] },
    transformTags: {
      ...emailMarkup.transformTags,
      img: (_tag, attributes) => {
        const index = attributes['data-image'];
        if (/^(0|[1-9]\d*)$/.test(index ?? '') && Number(index) < attachmentCount) {
          included.add(Number(index));
          const { alignment, wrap, dimension, size } = readImageSettings(attributes);
          const href = messageLink(attributes['data-href'] ?? '');
          if (attributes['data-href']?.trim() && !href) invalidImageLink = true;
          return { tagName: 'img', attribs: {
            'data-image': index, 'data-align': alignment, 'data-wrap': String(wrap),
            'data-dimension': dimension, ...(size === null ? {} : { 'data-size': String(size) }),
            ...(href ? { 'data-href': href } : {}), alt: (attributes.alt ?? '').slice(0, 240)
          } };
        }
        if (index !== undefined) missingImage = true;
        return { tagName: 'span', attribs: {} };
      }
    }
  });
  if (missingImage) throw new RequestError(400, 'An inline image is missing. Remove it or insert the image again.');
  if (invalidImageLink) throw new RequestError(400, 'Enter a full image link beginning with https://, http://, or mailto:.');
  const appended = appendImages ? Array.from({ length: attachmentCount }, (_, index) =>
    included.has(index) ? '' : `<p><img data-image="${index}" alt="" /></p>`).join('') : '';
  const html = separateTextLinks(markup + appended);
  const text = convert(html, {
    wordwrap: false,
    formatters: {
      inlineImage: (image, _walk, builder) => {
        builder.addInline(image.attribs.alt ? ` [Image: ${image.attribs.alt}] ` : ' [Image] ');
        if (image.attribs['data-href']) builder.addInline(` ${image.attribs['data-href']} `);
      }
    },
    selectors: [
      { selector: 'a', options: { hideLinkHrefIfSameAsText: true, noAnchorUrl: true } },
      { selector: 'h2', options: { uppercase: false } },
      { selector: 'h3', options: { uppercase: false } },
      { selector: 'img', format: 'inlineImage' }
    ]
  });
  return { html, text };
}

export function plainMessageHtml(text) {
  const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return escaped.split(/\r?\n\r?\n/).map(paragraph => `<p>${paragraph.replace(/\r?\n/g, '<br>')}</p>`).join('');
}

export function embedImages(markup, images) {
  const positions = new Set();
  const document = parseDocument(markup);
  const elements = DomUtils.findAll(element => element.name === 'img', document.children);
  for (const element of elements) {
    const attributes = element.attribs;
    const position = attributes['data-image'];
    const image = images.get(position);
    if (!image) throw new RequestError(409, 'A saved inline image is missing.');
    positions.add(position);
    const settings = readImageSettings(attributes);
    const width = imageDisplayWidth(settings, image);
    const href = messageLink(attributes['data-href'] ?? '');
    separateImageFromTextLink(element);
    const frame = new Element(href ? 'a' : 'span', {
      ...(href ? { href, target: '_blank', rel: 'noopener noreferrer' } : {}),
      style: `display:block;width:${width}px;${settings.emailStyle}`
    });
    const alt = attributes.alt || (href ? new URL(href).hostname || href : '');
    DomUtils.appendChild(frame, new Element('img', {
      src: `cid:${image.cid}`, alt, style: 'display:block;width:100%;height:auto;border:0'
    }));
    DomUtils.replaceElement(element, frame);
  }
  return { html: DomUtils.getOuterHTML(document, { encodeEntities: 'utf8' }), positions };
}
