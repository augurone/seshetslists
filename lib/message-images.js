import sharp from 'sharp';
import { maxMessageImages } from '../public/message-limits.js';
import { RequestError, reviewedImageMatches } from './security.js';

const maxOutputBytes = 512 * 1024;
const maxInputPixels = 32_000_000;
const optimizationSteps = [[1600, 84], [1600, 72], [1200, 80], [900, 76], [640, 72], [480, 70], [320, 70]];

export async function emailImageDimensions(data) {
  const { width, height } = await sharp(data).metadata();
  return { width, height };
}

async function optimizeImage(file, format) {
  const original = file.name.split(/[\\/]/).pop().toWellFormed().replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  const basename = [...original.replace(/\.[^.]+$/, '').replace(/^[. ]+/, '')].slice(0, 100).join('') || 'image';
  const bytes = Buffer.from(await file.arrayBuffer());
  try {
    const image = sharp(bytes, { limitInputPixels: maxInputPixels, failOn: 'warning' });
    const metadata = await image.metadata();
    if (!metadata.width || !metadata.height || metadata.width * (metadata.pageHeight ?? metadata.height) > maxInputPixels) {
      throw new Error('Unsupported image format or dimensions');
    }

    const png = format === 'png' || (format === 'auto' && (metadata.format === 'png' || metadata.hasAlpha));
    for (const [size, quality] of optimizationSteps) {
      const resized = image.clone().timeout({ seconds: 5 }).autoOrient().resize(size, size, { fit: 'inside', withoutEnlargement: true });
      const output = png ? resized.png({ compressionLevel: 9, palette: quality < 84, quality, effort: 5 })
        : resized.flatten({ background: '#ffffff' }).jpeg({ quality, mozjpeg: true });
      const data = await output.toBuffer();
      if (data.byteLength <= maxOutputBytes) {
        return { name: `${basename}.${png ? 'png' : 'jpg'}`, type: png ? 'image/png' : 'image/jpeg', data };
      }
    }
  } catch {
    throw new RequestError(422, `Could not read ${original || 'the attachment'}. Try exporting it as JPG or PNG under 32 megapixels.`);
  }
  throw new RequestError(422, `Could not optimize ${original || 'the attachment'} to 512 KiB. Choose a smaller image.`);
}

export async function optimizeImages(files, existingCount, formats) {
  if (!Array.isArray(files) || files.length + existingCount > maxMessageImages) {
    throw new RequestError(400, `Attach up to ${maxMessageImages} images per message.`);
  }
  if (files.some(file => !(file instanceof File) || !file.size)) throw new RequestError(400, 'Choose a nonempty image file.');
  formats ??= files.map(() => 'auto');
  if (!Array.isArray(formats) || formats.length !== files.length || formats.some(format => !['auto', 'jpg', 'png'].includes(format))) {
    throw new RequestError(400, 'Choose Auto, JPG, or PNG for each new attachment.');
  }
  const optimized = [];
  for (const [index, file] of files.entries()) optimized.push(await optimizeImage(file, formats[index]));
  return optimized;
}

export async function reviewedImages(config, draftId, files, proofs) {
  if (!Array.isArray(files) || !Array.isArray(proofs) || proofs.length !== files.length) {
    throw new RequestError(400, 'Review the images before sending.');
  }
  const images = [];
  for (const [index, file] of files.entries()) {
    if (!(file instanceof File) || file.size < 1 || file.size > maxOutputBytes || !['image/jpeg', 'image/png'].includes(file.type)) {
      throw new RequestError(400, 'Review the images before sending.');
    }
    const image = { name: file.name, type: file.type, data: Buffer.from(await file.arrayBuffer()) };
    if (!reviewedImageMatches(config, draftId, image, proofs[index])) throw new RequestError(409, 'An image changed after review. Review the message again.');
    images.push(image);
  }
  return images;
}
