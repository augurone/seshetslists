import sharp from 'sharp';

import { maxMessageImages } from '../public/message-limits.js';
import { requestError, reviewedImageMatches, reviewedImageProof, uuidPattern } from './security.js';

const maxOutputBytes = 512 * 1024;
const maxInputPixels = 32_000_000;
const optimizationSteps = [[1600, 84], [1600, 72], [1200, 80], [900, 76], [640, 72], [480, 70], [320, 70]];

export const emailImageDimensions = async (data) => {
    const image = sharp(data);
    const { width = 0, height = 0 } = await image.metadata();

    return { width, height };
};

const resize = (image, size = 0) => {
    const draft = image.clone();
    const timed = draft.timeout({ seconds: 5 });
    const oriented = timed.autoOrient();

    return oriented.resize(size, size, { fit: 'inside', withoutEnlargement: true });
};

const encode = (image, { png = false, quality = 84 } = {}) => {
    if (png) return image.png({ compressionLevel: 9, palette: quality < 84, quality, effort: 5 });

    const flattened = image.flatten({ background: '#ffffff' });

    return flattened.jpeg({ quality, mozjpeg: true });
};

const fitImage = async (image, { png = false } = {}, [step = [], ...remaining] = []) => {
    if (!step.length) return Buffer.alloc(0);

    const [size = 0, quality = 84] = step;
    const resized = resize(image, size);
    const encoded = encode(resized, { png, quality });
    const data = await encoded.toBuffer();
    const { byteLength = 0 } = data;

    if (byteLength <= maxOutputBytes) return data;

    return fitImage(image, { png }, remaining);
};

const optimizeImage = async (file, format = 'auto') => {
    const { name = '' } = file;
    const path = name.split(/[\\/]/);
    const filename = path.at(-1) ?? '';
    const readable = filename.toWellFormed();
    const printable = readable.replace(/[\p{Cc}\p{Cf}]/gu, '');
    const original = printable.trim();
    const withoutExtension = original.replace(/\.[^.]+$/, '');
    const clean = withoutExtension.replace(/^[. ]+/, '');
    const characters = Array.from(clean);
    const limited = characters.slice(0, 100);
    const basename = limited.join('') || 'image';
    const bytes = Buffer.from(await file.arrayBuffer());
    const attachment = original || 'the attachment';

    const result = async () => {
        try {
            const image = sharp(bytes, { limitInputPixels: maxInputPixels, failOn: 'warning' });
            const { width = 0, height = 0, pageHeight = height, format: inputFormat = '', hasAlpha = false } = await image.metadata();

            if (!width || !height || width * (pageHeight ?? height) > maxInputPixels) {
                throw new Error('Unsupported image format or dimensions');
            }

            const png = format === 'png' || (format === 'auto' && (inputFormat === 'png' || hasAlpha));
            const data = await fitImage(image, { png }, optimizationSteps);

            return { name: `${basename}.${png ? 'png' : 'jpg'}`, type: png ? 'image/png' : 'image/jpeg', data };
        } catch {
            throw requestError(422, `Could not read ${attachment}. Try exporting it as JPG or PNG under 32 megapixels.`);
        }
    };
    const optimized = await result();
    const { data = Buffer.alloc(0) } = optimized;

    if (!data.length) throw requestError(422, `Could not optimize ${attachment} to 512 KiB. Choose a smaller image.`);

    return optimized;
};

const isNonemptyFile = (file) => {
    if (!(file instanceof File)) return false;

    const { size = 0 } = file;

    return Boolean(size);
};

export const optimizeImages = async (files = [], existingCount = 0, formats) => {
    if (!Array.isArray(files) || files.length + existingCount > maxMessageImages) {
        throw requestError(400, `Attach up to ${maxMessageImages} images per message.`);
    }

    if (!files.every(isNonemptyFile)) throw requestError(400, 'Choose a nonempty image file.');

    const requested = formats ?? files.map(() => 'auto');

    if (!Array.isArray(requested) || requested.length !== files.length || requested.some(format => !['auto', 'jpg', 'png'].includes(format))) {
        throw requestError(400, 'Choose Auto, JPG, or PNG for each new attachment.');
    }

    // Decode one file at a time to bound live Sharp image memory.
    return files.reduce(async (previous, file, index) => {
        const images = await previous;
        const { [index]: format = 'auto' } = requested;
        const image = await optimizeImage(file, format);

        return [...images, image];
    }, Promise.resolve([]));
};

export const prepareImage = async (config, upload, { id = '', files = [], format = '' } = {}) => {
    if (!upload || typeof id !== 'string' || !uuidPattern.test(id) || files.length !== 1 ||
        !['jpg', 'png'].includes(format)) throw requestError(400, 'Choose one image and a preferred format.');

    const [image = {}] = await optimizeImages(files, 0, [format]);
    const { data = Buffer.alloc(0), type = '', name = '' } = image;

    return new Response(data, { headers: {
        'Content-Type': type,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Image-Name': encodeURIComponent(name),
        'X-Image-Proof': reviewedImageProof(config, id, image)
    } });
};

const readReviewedImage = async (file) => {
    if (!(file instanceof File)) throw requestError(400, 'Review the images before sending.');

    const { size = 0, type = '', name = '' } = file;

    if (size < 1 || size > maxOutputBytes || !['image/jpeg', 'image/png'].includes(type)) {
        throw requestError(400, 'Review the images before sending.');
    }

    return { name, type, data: Buffer.from(await file.arrayBuffer()) };
};

export const reviewedImages = async (config, draftId = '', files = [], proofs = []) => {
    if (!Array.isArray(files) || !Array.isArray(proofs) || proofs.length !== files.length) {
        throw requestError(400, 'Review the images before sending.');
    }

    return files.reduce(async (previous, file, index) => {
        const images = await previous;
        const image = await readReviewedImage(file);
        const { [index]: proof = '' } = proofs;

        if (!reviewedImageMatches(config, draftId, image, proof)) throw requestError(409, 'An image changed after review. Review the message again.');

        return [...images, image];
    }, Promise.resolve([]));
};
