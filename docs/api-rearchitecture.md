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
| `GET /api/v1/admins` and `POST /api/v1/admins` | List administrators or invite an administrator with `name` and `email`. |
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
| `GET /api/v1/lists/{list_id}/memberships` and `POST /api/v1/lists/{list_id}/memberships` | Read the roster or invite a recipient using `email`. |
| `POST /api/v1/lists/{list_id}/memberships/import` and `POST /api/v1/lists/{list_id}/memberships/bulk-remove` | Import memberships or remove several memberships. |
| `PATCH /api/v1/lists/{list_id}/memberships/{membership_id}` and `DELETE /api/v1/lists/{list_id}/memberships/{membership_id}` | Update a membership’s `active` flag or remove that membership. |
| `POST /api/v1/lists/{list_id}/memberships/{membership_id}/approve` | Confirm a pending membership as an app owner. |
| `POST /api/v1/lists/{list_id}/memberships/{membership_id}/admin-invitation` and `POST /api/v1/lists/{list_id}/memberships/{membership_id}/admin-invitation/resend` | Invite a recipient to help administer the list or resend the invitation. |
| `GET /api/v1/recipients` | Read the recipient directory as an app owner. |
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

Public signup and emailed links continue to use `/subscribe?list={list_id}`, `/confirm/{token}`, and `/unsubscribe?token={token}`. Invitation and password reset emails open `/?action=admin-account&token={token}`.

## Mailings

| Method and path | Result |
| --- | --- |
| `POST /api/v1/lists/{list_id}/images/prepare` | Optimize one draft image. Returns JPEG or PNG bytes and the `X-Image-Name` and `X-Image-Proof` headers. |
| `POST /api/v1/lists/{list_id}/mailings/preview` | Validate and render the message for review. |
| `POST /api/v1/lists/{list_id}/mailings` | Save and queue a mailing with the requested audience. Returns `202` with the mailing `id` and `status_url`. |
| `POST /api/v1/lists/{list_id}/mailings/{mailing_id}/resume` | Requeue a saved mailing as a list manager. |
| `GET /api/v1/lists/{list_id}/mailings` | List archive summaries and delivery totals, newest first. Pass the returned `next_cursor` as `cursor` to fetch the next page. |
| `GET /api/v1/lists/{list_id}/mailings/{mailing_id}` | Read the saved message, assets, and delivery totals. Pass `rendered=1` for saved HTML and plain text or `summary=1` for status only. |
| `GET /api/v1/lists/{list_id}/mailings/{mailing_id}/deliveries` | Read recipient-level delivery details as a list manager. |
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
