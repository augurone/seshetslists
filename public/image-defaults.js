export const imageDefaults = { alignment: 'left', wrap: true, dimension: 'auto', size: 0 };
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
const commonClasses = 'block w-[var(--inline-image-width,fit-content)]';

const imageLayout = ({ alignment = 'left', wrap = true } = {}) => {
    if (wrap) {
        const { [alignment]: { classes = '', style = '' } = {} } = wrapped;

        return {
            classes: `${commonClasses} max-w-[45%] ${classes}`,
            emailStyle: `max-width:45%;${style}`
        };
    }

    const { [alignment]: { classes = '', margin = '' } = {} } = onOwnLine;

    return {
        classes: `${commonClasses} max-w-full clear-both my-3 ${classes}`,
        emailStyle: `max-width:100%;clear:both;margin:${margin}`
    };
};

export const imageSettings = ({ alignment: side = 'left', wrap: wrapText = true, dimension: axis = 'auto', size: enteredPixels = 0 } = {}) => {
    const alignment = imageAlignments.includes(side) ? side : 'left';
    const wrap = alignment !== 'center' && (wrapText ?? true);
    const dimension = axis === 'width' || axis === 'height' ? axis : 'auto';
    const pixels = Number(enteredPixels);
    const size = dimension !== 'auto' && Number.isInteger(pixels) && pixels > 0 ? Math.min(pixels, imageSizeLimit) : 0;

    return { alignment, wrap, dimension, size, ...imageLayout({ alignment, wrap }) };
};

export const imageDisplayWidth = ({ size = 0, dimension = 'auto' } = {}, { width = 0, height = 0 } = {}) => {
    if (!size) return width;

    const requested = dimension === 'height' ? Math.round(width * size / height) : size;

    return Math.max(1, Math.min(imageSizeLimit, requested));
};
