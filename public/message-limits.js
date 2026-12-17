export const maxMessageImages = 4;
export const maxImageRequestBytes = 4_300_000;
export const maxMessageHtmlBytes = 96_000;

export function recipientOverageMessage(excess) {
  return `Turn off ${excess} ${excess === 1 ? 'address' : 'addresses'} before sending.`;
}

export function messageLink(value) {
  try {
    const url = new URL(value.trim());
    if (['http:', 'https:', 'mailto:'].includes(url.protocol)) return url.href;
  } catch {
    // A message link must include its scheme and destination.
  }
  return '';
}
