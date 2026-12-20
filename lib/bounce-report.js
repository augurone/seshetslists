// A late delay notification must not hide an already final outcome.
const latest = reference => `(SELECT json_object('received_at', n.received_at, 'action', n.action,
    'status_code', n.status_code, 'diagnostic', n.diagnostic) FROM bounce_notices n WHERE ${reference}
    ORDER BY (n.action = 'delayed'), n.received_at DESC, n.id DESC LIMIT 1) AS bounce_json`;

export const registrationBounce = latest('n.registration_id = m.id');
export const receiptBounce = latest('n.receipt_id = s.id');
export const withBounce = ({ bounce_json: value = '', ...row } = {}) => value ? { ...row, bounce: JSON.parse(value) } : row;

// Resolve display addresses through live records so a removed membership
// stays anonymous in the bounce report as well as the original receipt.
export const bounceHistory = async (database, offset) => {
    const { rows = [] } = await database.query(`SELECT n.id, n.received_at, n.sender_email, n.message_id, n.action, n.status_code, n.diagnostic,
        CASE WHEN m.id IS NOT NULL THEN 'registration' ELSE s.kind END AS kind,
        coalesce(e.address, a.email) AS email, coalesce(b.list_name, l.name) AS list_name, coalesce(b.list_id, l.id) AS list_id,
        b.id AS mailing_id, b.subject, m.source, coalesce(s.retry, j.retry_log_id IS NOT NULL) AS retry
        FROM bounce_notices n
        LEFT JOIN registration_mail_log m ON m.id = n.registration_id
        LEFT JOIN registration_jobs j ON j.retry_log_id = m.id
        LEFT JOIN smtp_receipts s ON s.id = n.receipt_id
        LEFT JOIN deliveries d ON d.id = s.delivery_id LEFT JOIN mailings b ON b.id = d.mailing_id
        LEFT JOIN lists l ON l.id = coalesce(m.list_id, s.list_id)
        LEFT JOIN recipients r ON r.id = coalesce(m.recipient_id, d.recipient_id) LEFT JOIN emails e ON e.id = r.email_id
        LEFT JOIN admin_accounts a ON a.id = s.admin_id AND a.removed_at IS NULL
        ORDER BY n.received_at DESC, n.id DESC LIMIT 101 OFFSET ?`, [offset]);
    const events = rows.slice(0, 100).map(({ kind = '', retry = 0, ...row } = {}) => ({
        ...row, kind, retry: Boolean(retry), matched: Boolean(kind)
    }));

    return { events, offset, more: rows.length > 100 };
};
