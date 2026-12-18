export const directoryInvitations = (recipients, selected, listId) => recipients
    .filter(({ id = '', confirmed_lists: confirmed = [] } = {}) => selected.has(id) && !confirmed.some(({ id: joined = '' }) => joined === listId))
    .map(({ id = '' }) => ({ email_id: id }));

export const sendInvitations = async (pending, destination, send) => {
    if (typeof send !== 'function') throw new TypeError('Bulk invitations require a sender.');

    let queued = 0;
    let cooldowns = 0;
    let firstFailure = '';
    let stopped = '';

    // eslint-disable-next-line resilient/prefer-prototype-methods -- Stop before the next request when the mailbox reaches its limit.
    for (const [index = 0, target = {}] of pending.entries()) {
        try {
            await send(target, index + 1);
            queued += 1;
        } catch (error) {
            const { status = 0, code = '', message = '' } = error;

            if (status === 401 || status === 403) throw error;

            if (status === 429 && code === 'invitation_cooldown') {
                cooldowns += 1;
                continue;
            }

            if (status === 429) {
                stopped = `${pending.length - index} not queued due to a sending limit. ${message}`.trim();
                break;
            }

            firstFailure ||= message;
        }
    }

    const total = `${queued} of ${pending.length} ${pending.length === 1 ? 'invitation' : 'invitations'} queued for ${destination}.`;
    const skipped = cooldowns ? `${cooldowns} skipped during the five-minute wait between invitations.` : '';

    return [total, skipped, firstFailure, stopped].filter(Boolean).join(' ');
};
