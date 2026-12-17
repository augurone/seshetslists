export const imageDefaults = { alignment: 'left', wrap: true, dimension: 'auto', size: null };
export const imageAlignments = ['left', 'center', 'right'];
export const imageSizeLimit = 1600;
export const imageContentClasses = 'block w-full h-auto';

const wrapped = {
  left: { classes: 'float-left clear-left mr-4 mb-3', style: 'float:left;clear:left;margin:0 16px 12px 0' },
  right: { classes: 'float-right clear-right ml-4 mb-3', style: 'float:right;clear:right;margin:0 0 12px 16px' }
};
const onOwnLine = {
  left: { classes: 'mr-auto', margin: '12px auto 12px 0' },
  center: { classes: 'mx-auto', margin: '12px auto' },
  right: { classes: 'ml-auto', margin: '12px 0 12px auto' }
};

export function imageSettings({ alignment, wrap, dimension, size } = imageDefaults) {
  if (!imageAlignments.includes(alignment)) alignment = imageDefaults.alignment;
  wrap = alignment !== 'center' && (wrap ?? imageDefaults.wrap);
  if (dimension !== 'width' && dimension !== 'height') dimension = 'auto';
  const pixels = Number(size);
  size = dimension !== 'auto' && Number.isInteger(pixels) && pixels > 0 ? Math.min(pixels, imageSizeLimit) : null;

  const common = 'block w-[var(--inline-image-width,fit-content)]';
  const classes = wrap ? `${common} max-w-[45%] ${wrapped[alignment].classes}`
    : `${common} max-w-full clear-both my-3 ${onOwnLine[alignment].classes}`;
  const emailStyle = wrap ? `max-width:45%;${wrapped[alignment].style}`
    : `max-width:100%;clear:both;margin:${onOwnLine[alignment].margin}`;
  return { alignment, wrap, dimension, size, classes, emailStyle };
}

export function imageDisplayWidth(settings, { width, height }) {
  if (!settings.size) return width;
  const requested = settings.dimension === 'height' ? Math.round(width * settings.size / height) : settings.size;
  return Math.max(1, Math.min(imageSizeLimit, requested));
}
