# Seshet’s Lists API v1

All paths below are relative to the base URL of a Seshet’s Lists instance. Authenticated requests use `Authorization: Bearer <token>` with the token returned by sign-in. Browser writes must come from the instance’s configured origin. Access depends on the account’s role and list permissions.

Send JSON with `Content-Type: application/json` unless the route accepts a file upload. Error responses include a readable `error` message and can include a machine-readable `code` or a `field` that identifies the invalid input.

## Sessions and administrators

| Method and path | Result |
| --- | --- |
| `GET /api/v1/session` | Read the current session. Returns `signed_in: false` for a signed-out request. |
| `POST /api/v1/session` | Sign in with `email` and `password` and receive a bearer token. |
| `DELETE /api/v1/session` | Acknowledge sign-out. The client clears its stored token. |
| `GET /api/v1/admin-account` | Check an account invitation or reset link using the `token` query parameter. |
| `POST /api/v1/admin-account` | Redeem the link with `token` and `password`. |
| `POST /api/v1/admin-account/password-reset` | Request a password reset email using `email`. |
| `GET /api/v1/admins` and `POST /api/v1/admins` | Owners can list administrators or invite one with `name` and `email`. Pending accounts with an invitation job include `invitation` with the current status, retry time and available SMTP receipt details. Password reset jobs are excluded. |
| `DELETE /api/v1/admins/{admin_id}` | Remove an administrator. Only the primary owner can remove a co-owner. |
| `PUT /api/v1/admins/co-owner` | Assign the co-owner using `admin_id`, or pass an empty value to clear the assignment. Requires the primary owner. |

## Lists and memberships

| Method and path | Result |
| --- | --- |
| `GET /api/v1/lists` and `POST /api/v1/lists` | List available mailing lists or create a list. |
| `GET /api/v1/lists/{list_id}` | Read list details and the roster available to the caller. |
| `PUT /api/v1/lists/{list_id}` and `DELETE /api/v1/lists/{list_id}` | Update or delete a list. |
| `POST /api/v1/lists/bulk` and `POST /api/v1/lists/{list_id}/duplicate` | Apply bulk list changes or duplicate a list’s settings. |
| `GET /api/v1/lists/{list_id}/admins` and `PUT /api/v1/lists/{list_id}/admins` | Read or update list-admin assignments. Changes to the primary list admin require an app owner. |
| `GET /api/v1/lists/{list_id}/signup-qr` | Download a PNG QR code for a list’s public signup link. |
| `GET /api/v1/lists/{list_id}/memberships` and `POST /api/v1/lists/{list_id}/memberships` | Read the roster or invite a recipient using `email`. Owners can instead pass `email_id` from the recipient directory. Each list requires its own confirmation. |
| `POST /api/v1/lists/{list_id}/memberships/import` and `POST /api/v1/lists/{list_id}/memberships/bulk-remove` | Import memberships or remove several memberships. |
| `PATCH /api/v1/lists/{list_id}/memberships/{membership_id}` and `DELETE /api/v1/lists/{list_id}/memberships/{membership_id}` | Update a membership’s `active` flag or remove that membership. |
| `POST /api/v1/lists/{list_id}/memberships/{membership_id}/approve` | Confirm a pending membership as an app owner. |
| `POST /api/v1/lists/{list_id}/memberships/{membership_id}/admin-invitation` and `POST /api/v1/lists/{list_id}/memberships/{membership_id}/admin-invitation/resend` | Invite a recipient to help administer the list or resend the invitation. |
| `GET /api/v1/recipients` | Read the recipient directory as an app owner. Each address has one `id`, with `confirmed_lists` and `pending_lists` shown separately. |
| `GET /api/v1/registration-mail` | Owners and co-owners can read signup and invitation outcomes, newest first. Returns up to 100 `events`, `offset` and `more`. Pass `offset=100` for the second page. |
| `GET /api/v1/smtp-receipts?message_id={id}` | Owners and co-owners can look up the original email’s exact Message-ID across all mail types. |
| `GET /api/v1/bounces?offset=0` | Read mailbox status and up to 100 delivery notices as an owner or co-owner. This does not contact IMAP. |
| `POST /api/v1/bounces/check` | Run an owner-authorized check of all sending mailboxes and return counts and the first page of results. No parameters are needed. |
| `POST /api/v1/recipients/purge` and `POST /api/v1/recipients/{recipient_id}/admin-invitation` | Remove addresses across lists or invite a recipient as an administrator. Both require an app owner. |

Set `roster_private` to `true` on list creation or update to hide the roster from administrators who do not manage the list. List details return an empty `recipients` array to those callers, and the memberships endpoint returns `403`. Send `false` to restore access for other administrators. Omitting the field on update preserves the setting.

### Subscriptions

| Method and path | Result |
| --- | --- |
| `GET /api/v1/me/subscriptions` | Read subscriptions for the email address associated with the current session. |
| `POST /api/v1/me/subscriptions/{list_id}` | Request a subscription to a list that accepts public signups. The address comes from the session. |
| `DELETE /api/v1/me/subscriptions/{list_id}` | Remove the current account’s subscription to a list. |
| `GET /api/v1/subscribe` and `POST /api/v1/subscribe` | Read public signup details with the `list` query parameter or request a confirmation email using `list_id` and `email`. |
| `GET /api/v1/confirm` and `POST /api/v1/confirm` | Check or redeem a confirmation link. Pass `token` in the GET query or the POST body. |
| `GET /api/v1/unsubscribe` and `POST /api/v1/unsubscribe` | Check a link or unsubscribe. Pass `token` in the GET query or POST body. POST accepts `scope` set to `list` (the default) or `all`. |

Public signup and emailed links continue to use `/subscribe?list={list_id}`, `/confirm/{token}`, and `/unsubscribe?token={token}`. Administrator invitations and password reset emails open `/?action=admin-account&token={token}`.

A membership invitation returns HTTP 201 with `id`, `status: "pending"` and `delivery: "queued"`. The same directory `email_id` can have independent memberships in many lists. Each has its own link, cooldown and delivery state. Managers can read `invite_delivery` on the roster. A manual request within five minutes or during an active send for the same membership returns HTTP 429 with `invitation_cooldown`. A queue outage returns HTTP 503 for authenticated invitations. Public signup keeps its generic acknowledgement even during a queue outage to avoid exposing membership. Owners can see the failed request in the registration report. Import creates pending memberships without requesting delivery.

When the roster is full, `POST /api/v1/subscribe` returns HTTP 409 for every valid address. Managers and signed-in recipients can still request another invitation for an existing pending membership, subject to the usual cooldown.

The owner report sorts by `attempted_at` descending, breaking ties by log ID descending. It distinguishes `queued`, `sending`, `retry_scheduled`, `deferred`, `accepted`, `failed`, `cancelled`, `unknown`, `skipped` and `preview`. A scheduled retry includes `retry_at` in Unix seconds. When the retry starts it gets its own row with `retry: true`. The original row retains the first SMTP response. The `smtp_response` field contains reply codes and a recognized queue reference where available. A `message_id` can help trace a message. SMTP acceptance confirms handoff to the sending server. A removed membership loses its address in the report.

All outbound mail uses the same queue, rolling mailbox budget, SMTP classifier and worker. API handlers pass requests to the corresponding services. Each workflow checks eligibility and builds its message. Queue messages contain opaque identifiers and the job kind, never addresses, bodies or tokens. The worker rechecks a blocked sending slot once after 60 minutes. A quota wait before SMTP submission has no Message-ID and leaves the recipient’s SMTP retry available. A temporary SMTP refusal gets one retry after 60 minutes. Permanent and uncertain results require review. A new invitation, confirmation, removal or unsubscribe supersedes pending work only for the affected membership.

Administrator invitations also return `delivery: "queued"`. Password reset requests keep their generic response. Account links are generated at submission to the transport, so the one-hour reset and two-day invitation lifetimes start afresh on a definitive retry. Password recovery logging records the request and subsequent worker outcomes separately.

### SMTP receipt lookup

Use `GET /api/v1/smtp-receipts?message_id=%3Cid%40example.org%3E` to look up `<id@example.org>`. URL-encode the value, including any plus signs. The API also accepts a bare ID or a complete `Message-ID: <id@example.org>` header. Each SMTP attempt, including a retry, receives a distinct ID before submission. Use the ID from the original message returned with the bounce. A queue job ID or the bounce notification’s own Message-ID identifies something else.

The response contains up to 100 matching `events` newest first, `offset` (default 0) and `more`. Increase `offset` by 100 for the next page. A successful lookup with no matches returns an empty array. Each event identifies the `kind` (`registration`, `announcement`, `admin_invitation` or `password_reset`) and includes `attempted_at` in Unix seconds, `sender_email`, `email`, `retry`, `status`, `detail`, `smtp_response` and `message_id`. List details, registration source and resend flag, and announcement subject and mailing ID provide context where applicable. Removing a membership hides its address. The API omits message bodies, one-time links and raw server replies.

Responses use `Cache-Control: no-store`. Missing or malformed IDs and invalid offsets return `400`. Unauthenticated callers receive `401` and signed-in non-owners receive `403`.

### Incoming delivery notices

Both owner endpoints return `enabled`, `automatic`, `reason`, `mailboxes`, `events`, `offset` and `more`. Each mailbox includes `sender_email`, `last_checked_at` in Unix seconds, `busy`, `more` and a safe `error`. POST adds `checked`, `added`, `failed` and `busy` counts. Inspect individual mailboxes for partial failures. A disabled check returns `409`. Anonymous requests return `401`, and accounts without owner permissions receive `403`.

Checks read standard single-recipient delivery notifications from the configured IMAP folder. A unique original Message-ID in the same sending mailbox ties a notice to one registration, announcement, administrator invitation or password reset attempt. Malformed, duplicate or conflicting recipient fields prevent a match. The service uses live records for recipient details and retains unmatched notices for review. An exact replay of a notice is ignored. Each mailbox has its own lease and position. The service advances the position in the same transaction as the notice inserts.

The registration log, SMTP lookup and owner delivery attempts include an optional `bounce` object with `received_at`, `action` (`failed`, `delayed` or `delivered`), `status_code` and a safe `diagnostic`. A final result takes precedence over a delay. The original SMTP status, queued work and memberships stay unchanged. The Bounces report retains the timeline, including `matched`, the original `message_id` when available, sender and associated send details.

Vercel calls `GET /api/bounce-check` daily in Production using its `CRON_SECRET` bearer token. This endpoint invokes the same service as the owner action and returns counts only. Missing or invalid credentials return `401`. A partial mailbox failure returns `502`, and an unavailable check returns `503`.

## Mailings

| Method and path | Result |
| --- | --- |
| `POST /api/v1/lists/{list_id}/images/prepare` | Optimize one draft image. Returns JPEG or PNG bytes and the `X-Image-Name` and `X-Image-Proof` headers. |
| `POST /api/v1/lists/{list_id}/mailings/preview` | Validate and render the message for review. |
| `POST /api/v1/lists/{list_id}/mailings` | Save and queue a mailing with the requested audience. Returns `202` with the mailing `id` and `status_url`. |
| `POST /api/v1/lists/{list_id}/mailings/{mailing_id}/resume` | Requeue a saved mailing as a list manager. |
| `GET /api/v1/lists/{list_id}/mailings` | List archive summaries and delivery totals, newest first. Pass the returned `next_cursor` as `cursor` to fetch the next page. |
| `GET /api/v1/lists/{list_id}/mailings/{mailing_id}` | Read the saved message, assets, and delivery totals. Pass `rendered=1` for saved HTML and plain text or `summary=1` for status only. |
| `GET /api/v1/lists/{list_id}/mailings/{mailing_id}/deliveries` | Read recipient-level delivery details as a list manager. Owners and co-owners also receive an `attempts` array on deliveries with receipt history, newest first. |
| `GET /api/v1/lists/{list_id}/mailings/{mailing_id}/attachments/{attachment_id}` | Download an attachment from the specified mailing. |

### Content and images

Preview and Send accept a `subject` and a `content` object with `format: "portable-text"`, `schema_version: 1`, and a `blocks` array. Inline image objects refer to a message-local asset key through `asset._ref`. Each corresponding entry in `assets` uses that `key` and either a saved `attachment_id` from the same list or an `upload_index` and `proof`.

To prepare an image, send multipart form data with a `message` part containing JSON with the draft UUID in `id` and `format` set to `jpg` or `png`. Put the image in the `images` part. For Send with new uploads, put the full JSON request in `message` and the prepared files in repeated `images` parts. The zero-based `upload_index` identifies the matching part. A message can include up to four prepared images of up to 512 KiB each.

### Audience and retries

Send requires a caller-generated mailing UUID in `id` and an explicit `audience`. Use `{ "mode": "selected", "recipient_ids": [...] }` for selected recipients or `{ "mode": "active_confirmed" }` for all active, confirmed memberships on the list. A send with no eligible recipients is rejected.

Retry the same send with its original UUID and payload to reuse the saved mailing and audience. A change to the saved intent under that UUID returns `409`. If queue submission fails after the message is saved, the response includes the mailing ID and status URL. The status URL reports delivery progress.

Archived messages can include `source` metadata with `system`, `resource_type`, `resource_id`, `publication_id`, and an optional `url`. Filter the mailing collection by `source_system` and either `publication_id` or `resource_id` to find the corresponding messages.

## Backup and maintenance

| Method and path | Result |
| --- | --- |
| `GET /api/v1/backups/export` and `GET /api/v1/recovery-log/export` | Download JSON as an app owner. |
| `POST /api/v1/backups/restore` | Restore a small JSON backup into an empty database as an app owner. |
| `POST /api/v1/backup-restores` | Start a staged restore into an empty database. Supply the restore UUID in `id`, the backup’s `format` and `version`, and the record counts by table in `tables`. |
| `POST /api/v1/backup-restores/{restore_id}/batches` | Upload the next batch using `table`, the zero-based offset in `start`, and `records`. |
| `POST /api/v1/backup-restores/{restore_id}/finish` and `DELETE /api/v1/backup-restores/{restore_id}` | Apply the completed upload or cancel the restore. Only the initiating owner can act on it. |
| `POST /api/v1/database/purge` | Delete database records. Requires the primary owner and the current owner `password`. A mailing in progress blocks the request. |
