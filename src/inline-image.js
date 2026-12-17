import { Node } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { imageContentClasses, imageDefaults, imageDisplayWidth, imageSettings } from '../public/image-defaults.js';

export const InlineImage = Node.create({
  name: 'inlineImage',
  group: 'inline',
  inline: true,
  atom: true,
  draggable: true,

  addAttributes() {
    return {
      key: { default: null, parseHTML: element => element.dataset.image },
      alt: { default: '', parseHTML: element => element.getAttribute('alt') ?? '' },
      href: { default: '', parseHTML: element => element.dataset.href ?? '' },
      revision: { default: null, rendered: false },
      alignment: { default: imageDefaults.alignment, parseHTML: element => element.dataset.align },
      wrap: { default: imageDefaults.wrap, parseHTML: element => element.dataset.wrap === undefined ? undefined : element.dataset.wrap === 'true' },
      dimension: { default: imageDefaults.dimension, parseHTML: element => element.dataset.dimension },
      size: { default: imageDefaults.size, parseHTML: element => element.dataset.size }
    };
  },

  parseHTML() {
    return [{ tag: 'img[data-image]', getAttrs: element => this.options.findImage(element.dataset.image) ? null : false }];
  },

  renderHTML({ node }) {
    const { alignment, wrap, dimension, size } = imageSettings(node.attrs);
    return ['img', { 'data-image': node.attrs.key, 'data-align': alignment, 'data-wrap': String(wrap),
      'data-dimension': dimension, 'data-size': size ?? '', 'data-href': node.attrs.href, alt: node.attrs.alt }];
  },

  addKeyboardShortcuts() {
    const remove = backward => {
      const { selection } = this.editor.state;
      if (selection.node?.type === this.type) return this.editor.commands.deleteSelection();
      if (!selection.empty) return false;
      const { $from } = selection;
      const next = backward ? $from.nodeBefore : $from.nodeAfter;
      if (next?.type !== this.type) return false;
      const from = backward ? $from.pos - next.nodeSize : $from.pos;
      return this.editor.commands.deleteRange({ from, to: from + next.nodeSize });
    };
    return {
      Delete: () => remove(false),
      Backspace: () => remove(true),
      Enter: () => {
        const { selection } = this.editor.state;
        if (selection.node?.type !== this.type) return false;
        const anchor = this.editor.view.nodeDOM(selection.from);
        if (!(anchor instanceof HTMLElement)) return false;
        this.options.openSettings(selection.node.attrs.key, anchor, undefined, true);
        return true;
      }
    };
  },

  addProseMirrorPlugins() {
    const type = this.type;
    return [new Plugin({ appendTransaction(transactions, _previous, state) {
      if (!transactions.some(transaction => transaction.docChanged)) return null;
      const transaction = state.tr;
      const link = state.schema.marks.link;
      state.doc.descendants((node, position) => {
        if (node.type === type && link?.isInSet(node.marks)) transaction.removeMark(position, position + node.nodeSize, link);
      });
      return transaction.docChanged ? transaction : null;
    } })];
  },

  addNodeView() {
    return ({ node, getPos, editor }) => {
      const file = this.options.findImage(node.attrs.key);
      const format = file?.format;
      const reviewed = file?.prepared;
      const dom = document.createElement('button');
      dom.type = 'button';
      dom.id = `inline-image-${node.attrs.key}`;
      dom.setAttribute('aria-label', `Image settings for ${node.attrs.alt || file?.name || 'image'}`);
      dom.setAttribute('aria-haspopup', 'dialog');
      dom.setAttribute('aria-controls', 'message-image-menu');
      dom.className = `${imageSettings(node.attrs).classes} cursor-pointer`;
      dom.contentEditable = 'false';
      dom.addEventListener('click', event => {
        event.preventDefault();
        const position = getPos();
        if (typeof position !== 'number') return;
        editor.commands.setNodeSelection(position);
        editor.view.focus();
        const keyboard = event.detail === 0;
        this.options.openSettings(node.attrs.key, dom, keyboard ? undefined : event.clientY, keyboard);
      });
      const fallback = document.createElement('span');
      fallback.className = 'rounded-md bg-parchment px-2 py-1 text-sm wrap-anywhere text-slate';
      fallback.textContent = file?.name ?? 'Image';
      const preview = document.createElement('img');
      preview.className = `${imageContentClasses} rounded-md`;
      preview.alt = node.attrs.alt;
      preview.hidden = true;
      let settings = imageSettings(node.attrs);
      function updateWidth() {
        if (!preview.naturalWidth) return;
        const width = imageDisplayWidth(settings, { width: preview.naturalWidth, height: preview.naturalHeight });
        dom.style.setProperty('--inline-image-width', `${width}px`);
      }
      preview.addEventListener('load', () => {
        fallback.hidden = true;
        preview.hidden = false;
        updateWidth();
      });
      dom.append(fallback, preview);

      let url;
      let removed = false;
      if (file) Promise.resolve(this.options.loadImage(file)).then(blob => {
        if (removed) return;
        url = URL.createObjectURL(blob);
        preview.src = url;
      }).catch(() => { /* The filename stays visible if a preview is unavailable. */ });

      return {
        dom,
        update(next) {
          if (next.type !== node.type || next.attrs.key !== node.attrs.key || file?.format !== format || file?.prepared !== reviewed) return false;
          preview.alt = next.attrs.alt;
          dom.setAttribute('aria-label', `Image settings for ${next.attrs.alt || file?.name || 'image'}`);
          settings = imageSettings(next.attrs);
          dom.className = `${settings.classes} cursor-pointer`;
          updateWidth();
          return true;
        },
        ignoreMutation: mutation => mutation.type !== 'selection',
        destroy() {
          removed = true;
          if (url) URL.revokeObjectURL(url);
        }
      };
    };
  }
});

export function editorImages(editor) {
  const images = new Map();
  editor.state.doc.descendants(node => {
    if (node.type.name === InlineImage.name) {
      images.set(node.attrs.key, { alt: node.attrs.alt, href: node.attrs.href, ...imageSettings(node.attrs) });
    }
  });
  return images;
}

export function insertImages(editor, keys, position = editor.state.selection.to) {
  return editor.commands.insertContentAt(position, keys.map(key => ({ type: InlineImage.name, attrs: { key } })));
}

export function changeImage(editor, key, changes) {
  const { state, view } = editor;
  const update = state.tr;
  state.doc.descendants((node, position) => {
    if (node.type.name !== InlineImage.name || node.attrs.key !== key) return;
    if (changes === undefined) update.delete(update.mapping.map(position), update.mapping.map(position + node.nodeSize));
    else {
      const attrs = { ...node.attrs, ...changes };
      const { alignment, wrap, dimension, size } = imageSettings(attrs);
      update.setNodeMarkup(position, undefined, { ...attrs, alignment, wrap, dimension, size });
    }
  });
  if (update.docChanged) view.dispatch(update);
}
