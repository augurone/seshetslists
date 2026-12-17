import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { maxImageRequestBytes, messageLink } from '../public/message-limits.js';
import { editorImages, InlineImage } from './inline-image.js';

export { changeImage, insertImages } from './inline-image.js';

function acceptFileDrag(view, event) {
  if (!Array.from(event.dataTransfer?.types ?? []).includes('Files')) return false;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  if (!view.dom.dataset.fileDrag) view.dom.dataset.fileDrag = 'true';
  return true;
}

export function mountMessageEditor(form, { content, findImage, loadImage, openSettings, onSelectImage, onUpdate, onFiles }) {
  const linkButton = form.querySelector('button[aria-controls="message-link-fields"]');
  const linkFields = form.querySelector('#message-link-fields');
  const linkInput = form.querySelector('#message-link-url');
  const linkError = form.querySelector('#message-link-error');
  const removeLink = form.querySelector('#remove-message-link');
  const openLink = form.querySelector('#open-message-link');
  const message = form.querySelector('[role="textbox"][aria-labelledby="message-label"]');
  const commands = {
    bold: ['bold', 'toggleBold'],
    italic: ['italic', 'toggleItalic'],
    underline: ['underline', 'toggleUnderline'],
    heading: ['heading', 'toggleHeading', { level: 2 }],
    bullets: ['bulletList', 'toggleBulletList'],
    numbers: ['orderedList', 'toggleOrderedList'],
    quote: ['blockquote', 'toggleBlockquote']
  };
  const formatButtons = [...form.querySelectorAll('button[name="format"][aria-pressed]')];

  function updateControls(editor) {
    for (const button of formatButtons) {
      const [mark, , options] = commands[button.value];
      button.setAttribute('aria-pressed', String(editor.isActive(mark, options)));
    }
    linkButton.setAttribute('aria-pressed', String(editor.isActive('link')));
  }

  const editor = new Editor({
    element: { mount: message },
    extensions: [StarterKit.configure({
      heading: { levels: [2, 3] }, code: false, codeBlock: false, horizontalRule: false, dropcursor: false,
      link: { openOnClick: false, enableClickSelection: true, autolink: true, linkOnPaste: true, defaultProtocol: 'https',
        isAllowedUri: url => Boolean(messageLink(url)) }
    }), InlineImage.configure({ findImage, loadImage, openSettings })],
    content,
    injectCSS: false,
    editorProps: {
      attributes: {
        class: 'flow-root min-h-44 min-w-0 cursor-text whitespace-pre-wrap rounded-b-md px-3 py-3 focus-visible:outline-offset-[-2px] data-[file-drag=true]:bg-parchment/50 data-[file-drag=true]:outline-2 data-[file-drag=true]:outline-offset-[-2px] data-[file-drag=true]:outline-ruby sm:min-h-52 [&_a]:py-1'
      },
      handlePaste(view, event) {
        const files = [...(event.clipboardData?.files ?? [])];
        if (!files.length) return false;
        onFiles(files, view.state.selection.to);
        return true;
      },
      handleDOMEvents: {
        dragenter: acceptFileDrag,
        dragover: acceptFileDrag,
        dragleave(view, event) {
          if (!(event.relatedTarget instanceof Node) || !view.dom.contains(event.relatedTarget)) delete view.dom.dataset.fileDrag;
          return false;
        },
        drop(view, event) {
          delete view.dom.dataset.fileDrag;
          const files = [...(event.dataTransfer?.files ?? [])];
          if (!files.length) return false;
          event.preventDefault();
          onFiles(files, view.state.selection.to);
          return true;
        }
      }
    },
    onSelectionUpdate: ({ editor }) => {
      const image = editor.state.selection.node;
      if (image?.type.name === InlineImage.name) onSelectImage(image.attrs.key);
    },
    onUpdate: ({ editor }) => onUpdate(editor.getHTML(), editorImages(editor)),
    onTransaction: ({ editor }) => updateControls(editor)
  });

  for (const button of formatButtons) {
    button.addEventListener('click', () => {
      const [, method, options] = commands[button.value];
      editor.chain().focus()[method](options).run();
    });
  }

  function closeLinkFields() {
    linkButton.setAttribute('aria-expanded', 'false');
    linkFields.hidden = true;
    editor.commands.focus();
  }

  function setLink() {
    const href = messageLink(linkInput.value);
    if (!href) {
      linkInput.setAttribute('aria-invalid', 'true');
      linkError.textContent = 'Enter a full link beginning with https://, http://, or mailto:.';
      linkInput.focus();
      return;
    }
    const edit = editor.chain().extendMarkRange('link');
    if (editor.state.selection.empty && !editor.isActive('link')) {
      edit.insertContent({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }).unsetLink().run();
    } else {
      edit.setLink({ href }).run();
    }
    closeLinkFields();
  }

  linkButton.addEventListener('click', () => {
    if (!linkFields.hidden) {
      closeLinkFields();
      return;
    }
    linkInput.value = editor.getAttributes('link').href ?? '';
    const href = messageLink(linkInput.value);
    openLink.hidden = !href;
    if (href) openLink.href = href;
    linkInput.removeAttribute('aria-invalid');
    linkError.textContent = '';
    removeLink.hidden = !editor.isActive('link');
    linkFields.hidden = false;
    linkButton.setAttribute('aria-expanded', 'true');
    linkInput.focus();
  });
  form.addEventListener('keydown', event => {
    if (editor.isFocused && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      linkButton.click();
    }
  });
  form.querySelector('#apply-message-link').addEventListener('click', setLink);
  removeLink.addEventListener('click', () => {
    editor.chain().extendMarkRange('link').unsetLink().run();
    closeLinkFields();
  });
  linkFields.addEventListener('keydown', event => {
    if (event.key === 'Escape') closeLinkFields();
    if (event.target === linkInput && event.key === 'Enter') {
      event.preventDefault();
      setLink();
    }
  });
  return editor;
}

export async function prepareImageUpload(file, format) {
  const needsSmallerUpload = file.size > maxImageRequestBytes;
  // Some browsers can decode BMP, ICO, or HEIC even when the server cannot.
  if (!needsSmallerUpload && !/\.(bmp|dib|ico|heic|heif)$/i.test(file.name)) return file;
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { alpha: format !== 'jpg' });
    for (const max of [1600, 1200, 900]) {
      const ratio = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
      canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
      if (format === 'jpg') {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const type = format === 'jpg' ? 'image/jpeg' : 'image/png';
      const blob = await new Promise(resolve => canvas.toBlob(resolve, type, 0.94));
      if (blob?.size && blob.size <= maxImageRequestBytes) return new File([blob], file.name, { type });
    }
  } catch {
    // Let Sharp try the original when the browser cannot decode it.
  } finally {
    bitmap?.close();
  }
  if (needsSmallerUpload) throw new Error(`This browser could not prepare ${file.name} for upload. Try exporting it as JPG or PNG.`);
  return file;
}
