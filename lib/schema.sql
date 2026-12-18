CREATE TABLE IF NOT EXISTS senders (
  email TEXT PRIMARY KEY NOT NULL,
  paused_until INTEGER
);

CREATE TABLE IF NOT EXISTS lists (
  id TEXT PRIMARY KEY NOT NULL,
  name text NOT NULL,
  description text NOT NULL,
  sender_email text NOT NULL REFERENCES senders(email),
  reply_to text NOT NULL,
  public_signup INTEGER NOT NULL DEFAULT 0 CHECK (public_signup IN (0, 1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS admin_accounts (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT,
  session_version TEXT NOT NULL,
  link_hash TEXT UNIQUE,
  link_expires INTEGER,
  removed_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS list_administration (
  list_id TEXT PRIMARY KEY NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  created_by TEXT REFERENCES admin_accounts(id),
  admin_id TEXT REFERENCES admin_accounts(id)
);

CREATE TABLE IF NOT EXISTS list_coadmins (
  list_id TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  admin_id TEXT NOT NULL REFERENCES admin_accounts(id),
  PRIMARY KEY (list_id, admin_id)
);

CREATE TABLE IF NOT EXISTS private_list_rosters (
  list_id TEXT PRIMARY KEY NOT NULL REFERENCES lists(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS app_coowner (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  admin_id TEXT NOT NULL UNIQUE REFERENCES admin_accounts(id)
);

CREATE INDEX IF NOT EXISTS list_administration_by_admin ON list_administration (admin_id);
CREATE INDEX IF NOT EXISTS list_coadmins_by_admin ON list_coadmins (admin_id);

CREATE TABLE IF NOT EXISTS emails (
  id TEXT PRIMARY KEY NOT NULL,
  address TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS recipients (
  id TEXT PRIMARY KEY NOT NULL,
  list_id TEXT NOT NULL REFERENCES lists(id),
  email_id TEXT NOT NULL REFERENCES emails(id),
  nonce TEXT NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed')),
  invited_at INTEGER,
  invite_sent_at INTEGER,
  confirmed_at INTEGER,
  confirmed_ip TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (list_id, email_id)
);

CREATE INDEX IF NOT EXISTS recipients_by_email ON recipients (email_id);

CREATE TABLE IF NOT EXISTS public_signup_memberships (
  recipient_id TEXT PRIMARY KEY NOT NULL REFERENCES recipients(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS inactive_recipients (
  recipient_id TEXT PRIMARY KEY NOT NULL REFERENCES recipients(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS mailings (
  id TEXT PRIMARY KEY NOT NULL,
  list_id TEXT NOT NULL REFERENCES lists(id),
  list_name text NOT NULL,
  sender_email text NOT NULL REFERENCES senders(email),
  reply_to text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  lease_id TEXT,
  lease_until INTEGER,
  notice text
);

CREATE INDEX IF NOT EXISTS mailings_by_list ON mailings (list_id, created_at DESC);
CREATE INDEX IF NOT EXISTS mailings_archive_order ON mailings (list_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS mailing_jobs (
  mailing_id TEXT PRIMARY KEY NOT NULL REFERENCES mailings(id) ON DELETE CASCADE,
  id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mailing_job_initiators (
  mailing_id TEXT PRIMARY KEY NOT NULL REFERENCES mailing_jobs(mailing_id) ON DELETE CASCADE,
  admin_id TEXT REFERENCES admin_accounts(id),
  retry_at INTEGER,
  retried INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS mailing_job_publishers (
  mailing_id TEXT PRIMARY KEY NOT NULL REFERENCES mailing_job_initiators(mailing_id) ON DELETE CASCADE,
  grant_digest TEXT NOT NULL CHECK (length(grant_digest) = 64)
);

CREATE TABLE IF NOT EXISTS mailing_queue_acknowledgements (
  mailing_id TEXT PRIMARY KEY NOT NULL REFERENCES mailing_jobs(mailing_id) ON DELETE CASCADE,
  job_id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mailing_html (
  mailing_id TEXT PRIMARY KEY NOT NULL REFERENCES mailings(id) ON DELETE CASCADE,
  html TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mailing_portable_text (
  mailing_id TEXT PRIMARY KEY NOT NULL REFERENCES mailings(id) ON DELETE CASCADE,
  content TEXT NOT NULL CHECK (json_valid(content)),
  asset_keys TEXT NOT NULL CHECK (json_valid(asset_keys)),
  intent_digest TEXT NOT NULL CHECK (length(intent_digest) = 64)
);

CREATE TABLE IF NOT EXISTS mailing_sources (
  mailing_id TEXT PRIMARY KEY NOT NULL REFERENCES mailing_portable_text(mailing_id) ON DELETE CASCADE,
  system TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  publication_id TEXT NOT NULL,
  url TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS mailing_sources_by_publication ON mailing_sources (system, publication_id);
CREATE INDEX IF NOT EXISTS mailing_sources_by_resource ON mailing_sources (system, resource_id);

CREATE TABLE IF NOT EXISTS mailing_attachments (
  id TEXT PRIMARY KEY NOT NULL,
  mailing_id TEXT NOT NULL REFERENCES mailings(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('image/jpeg', 'image/png')),
  data BLOB NOT NULL,
  UNIQUE (mailing_id, position)
);

CREATE TABLE IF NOT EXISTS deliveries (
  id INTEGER PRIMARY KEY,
  mailing_id TEXT NOT NULL REFERENCES mailings(id),
  recipient_id TEXT REFERENCES recipients(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'accepted', 'failed', 'unknown', 'skipped')),
  UNIQUE (mailing_id, recipient_id)
);

CREATE INDEX IF NOT EXISTS deliveries_by_recipient ON deliveries (recipient_id);

-- One automatic retry per delivery. A zero deadline uses the mailing-wide
-- retry time. A positive deadline delays only this recipient.
CREATE TABLE IF NOT EXISTS delivery_retries (
  delivery_id INTEGER PRIMARY KEY REFERENCES deliveries(id) ON DELETE CASCADE,
  retry_at INTEGER NOT NULL
);

-- A pause, unsubscribe or removal can skip a waiting recipient between
-- batches. Retire the retry immediately, keeping the original SMTP receipt.
CREATE TRIGGER IF NOT EXISTS skip_delivery_retry
AFTER UPDATE OF status ON deliveries
WHEN OLD.status = 'pending' AND NEW.status = 'skipped'
BEGIN
  DELETE FROM delivery_retries WHERE delivery_id = NEW.id;
  UPDATE mailings SET notice = NULL WHERE id = NEW.mailing_id AND notice IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM deliveries WHERE mailing_id = NEW.mailing_id AND status IN ('pending', 'sending', 'unknown'));
END;

CREATE TABLE IF NOT EXISTS smtp_attempts (
  sender_email text NOT NULL REFERENCES senders(email),
  attempted_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS smtp_attempts_sender_time ON smtp_attempts (sender_email, attempted_at);

CREATE TABLE IF NOT EXISTS registration_mail_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attempted_at INTEGER NOT NULL DEFAULT (unixepoch()),
  list_id TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  recipient_id TEXT REFERENCES recipients(id) ON DELETE SET NULL,
  sender_email TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('signup', 'invitation')),
  resend INTEGER NOT NULL CHECK (resend IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('sending', 'accepted', 'preview', 'failed', 'deferred', 'unknown', 'skipped')),
  detail TEXT,
  smtp_response TEXT,
  message_id TEXT
);

CREATE INDEX IF NOT EXISTS registration_mail_by_recipient ON registration_mail_log (recipient_id);
CREATE INDEX IF NOT EXISTS registration_mail_by_list ON registration_mail_log (list_id);
CREATE INDEX IF NOT EXISTS registration_mail_by_message ON registration_mail_log (message_id) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS registration_mail_by_time ON registration_mail_log (attempted_at DESC, id DESC);

-- Registration mail already has one log row per attempt. These receipts
-- outlive the worker jobs for announcements and administrator account mail.
CREATE TABLE IF NOT EXISTS smtp_receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('announcement', 'admin_invitation', 'password_reset')),
  delivery_id INTEGER REFERENCES deliveries(id) ON DELETE CASCADE,
  admin_id TEXT REFERENCES admin_accounts(id) ON DELETE CASCADE,
  list_id TEXT REFERENCES lists(id) ON DELETE SET NULL,
  sender_email TEXT NOT NULL,
  attempted_at INTEGER NOT NULL DEFAULT (unixepoch()),
  retry INTEGER NOT NULL CHECK (retry IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'accepted', 'preview', 'failed', 'deferred', 'unknown')),
  detail TEXT,
  smtp_response TEXT,
  message_id TEXT,
  CHECK ((kind = 'announcement' AND delivery_id IS NOT NULL AND admin_id IS NULL)
      OR (kind <> 'announcement' AND admin_id IS NOT NULL AND delivery_id IS NULL))
);

CREATE INDEX IF NOT EXISTS smtp_receipts_by_message ON smtp_receipts (message_id) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS smtp_receipts_by_delivery ON smtp_receipts (delivery_id, id DESC);
CREATE INDEX IF NOT EXISTS smtp_receipts_by_admin ON smtp_receipts (admin_id) WHERE admin_id IS NOT NULL;

-- Overlapping polls share this token. A purge removes it along with the
-- mailbox leases so an old worker cannot claim another mailbox afterwards.
CREATE TABLE IF NOT EXISTS bounce_poll_generation (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  token TEXT NOT NULL
);

-- These cursors are independent of IMAP read flags and outbound queue jobs.
CREATE TABLE IF NOT EXISTS bounce_mailboxes (
  mailbox TEXT PRIMARY KEY NOT NULL,
  uid_validity TEXT,
  last_uid INTEGER NOT NULL DEFAULT 0,
  last_checked_at INTEGER,
  error TEXT,
  more INTEGER NOT NULL DEFAULT 0,
  lease_id TEXT,
  lease_until INTEGER
);

CREATE TABLE IF NOT EXISTS bounce_notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_email TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  message_id TEXT,
  registration_id INTEGER REFERENCES registration_mail_log(id) ON DELETE CASCADE,
  receipt_id INTEGER REFERENCES smtp_receipts(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('failed', 'delayed', 'delivered')),
  status_code TEXT,
  diagnostic TEXT,
  CHECK (registration_id IS NULL OR receipt_id IS NULL),
  UNIQUE (sender_email, fingerprint)
);

CREATE INDEX IF NOT EXISTS bounce_by_registration ON bounce_notices (registration_id) WHERE registration_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS bounce_by_receipt ON bounce_notices (receipt_id) WHERE receipt_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS bounce_by_time ON bounce_notices (received_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS registration_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  log_id INTEGER NOT NULL UNIQUE REFERENCES registration_mail_log(id) ON DELETE CASCADE,
  retry_log_id INTEGER UNIQUE REFERENCES registration_mail_log(id) ON DELETE CASCADE,
  admin_id TEXT,
  preview INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'sending', 'retry_scheduled', 'cancelled', 'finished')),
  attempted_at INTEGER,
  retried INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER,
  cancel_reason TEXT
);

CREATE INDEX IF NOT EXISTS registration_jobs_by_state ON registration_jobs (state);

CREATE TABLE IF NOT EXISTS account_mail_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  admin_id TEXT NOT NULL UNIQUE REFERENCES admin_accounts(id) ON DELETE CASCADE,
  reset INTEGER NOT NULL,
  recipient_id TEXT,
  initiator_id TEXT,
  requested_at INTEGER NOT NULL DEFAULT (unixepoch()),
  sender_email TEXT NOT NULL,
  reply_to TEXT NOT NULL,
  preview INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'sending', 'retry_scheduled', 'cancelled', 'finished')),
  attempted_at INTEGER,
  retried INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER,
  cancel_reason TEXT,
  status TEXT,
  detail TEXT,
  smtp_response TEXT,
  message_id TEXT
);

CREATE TABLE IF NOT EXISTS request_attempts (
  client TEXT PRIMARY KEY NOT NULL,
  window_started INTEGER NOT NULL DEFAULT (unixepoch()),
  attempts INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS password_recovery_log (
  id INTEGER PRIMARY KEY,
  requested_at INTEGER NOT NULL DEFAULT (unixepoch()),
  email TEXT,
  reason TEXT NOT NULL,
  link_generated INTEGER NOT NULL CHECK (link_generated IN (0, 1)),
  detail TEXT
);

CREATE TABLE IF NOT EXISTS backup_restore_job (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  id TEXT NOT NULL,
  owner TEXT NOT NULL,
  manifest TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1))
);

CREATE TABLE IF NOT EXISTS backup_restore_rows (
  table_name TEXT NOT NULL,
  position INTEGER NOT NULL,
  record TEXT NOT NULL,
  image BLOB,
  image_mailing_id TEXT,
  PRIMARY KEY (table_name, position)
);

CREATE INDEX IF NOT EXISTS backup_restore_images ON backup_restore_rows (image_mailing_id) WHERE image_mailing_id IS NOT NULL;
