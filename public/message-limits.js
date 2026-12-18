export const maxMessageImages = 4;
export const maxImageRequestBytes = 4_300_000;
export const maxMessageHtmlBytes = 96_000;

export const recipientOverageMessage = (excess = 0) => `Turn off ${excess} ${excess === 1 ? 'address' : 'addresses'} before sending.`;

export const messageLink = (value = '') => {
    try {
        const { protocol = '', href = '' } = new URL(value.trim());

        return ['http:', 'https:', 'mailto:'].includes(protocol) ? href : '';
    } catch {
        return '';
    }
};
