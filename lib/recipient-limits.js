export const activeRecipientLimit = 93;
export const storedRecipientLimit = 333;

export const recipientIsActive = `NOT EXISTS (
  SELECT 1 FROM inactive_recipients i WHERE i.recipient_id = r.id
)`;

// Legacy databases and backups can have more active members than the current limit.
export const pauseOverflowRecipients = `INSERT INTO inactive_recipients (recipient_id)
  SELECT id FROM (
    SELECT r.id, row_number() OVER (PARTITION BY r.list_id ORDER BY r.created_at, r.rowid) AS position
    FROM recipients r WHERE ${recipientIsActive}
  ) WHERE position > ${activeRecipientLimit}
  ON CONFLICT (recipient_id) DO NOTHING`;
