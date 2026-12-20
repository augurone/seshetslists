# Seshet's Lists

An ode to bad mail list management.

[Quick start](#quick-start) · [Mail setup](#mail-setup) · [Using the app](#using-the-app) · [Deploy to Vercel](#deploy-to-vercel) · [Backup and restore](#backup-and-restore)

```text
                       .-^-.
                    .-'     '-.
  .----.           /    \ | /  \
.'      \          |  -- \*/ -- |
         |               /|\
         |                |
         |                |
         |           .----'---.
         |      _.-'/==========\
         |  _.-'   /  <o>  /|::|
         |-'      /_       \|::|
         | /\       '._     |::\
         |(  )         |    |:::\
         | \/       .-'o\   |::::|
         | ||     .'o . o\__|::::|
         | ||    /==/o . o /==/__|
         | ||   /  / . o _/  /
         |  \__/  /   _.-'  /
         |   \___/_.-'    .'
       .-+---..--'    _.-'
       '-----=||__..-'===|
         |            /o .\
         |           / .|o \
         |          /|o | .|
         |         / | .|o |
         |        /_/|o | .|
         |           | .|o |
         |           |o | .|
         |           | .|o |
         |           |o | .|
         |          /| .|o |\
         |          /|o | .|\
         |         / | .|o | \
         |        /  |==+==|  \
         |       /   |=====|   \
        /\      /_   |=====|   _\
       /  \          |_____|
      ( () )      _.-'     |
       '--'    __/_________/
```

Create mailing lists, invite people, and send rich-text announcements with inline images. Each recipient gets an individual email and a personal unsubscribe link.

## Quick start

Use Node.js **22.13.0**. From the repository root, copy the local configuration template.

```sh
cp -i .env.example .env.local
openssl rand -hex 32
```

Set `ADMIN_PASSWORD` in `.env.local` and paste the generated value into `APP_SECRET`. The template includes a local SQLite database, sample sender addresses, and mail preview, which prints outgoing email to the terminal.

```sh
npm ci
npm run dev
```

1. Open the local dashboard and sign in with your `ADMIN_PASSWORD`. [http://localhost:3000](http://localhost:3000)
2. Choose **New list**, then select the sample From mailbox and Reply-to forwarder.
3. Choose **Add recipient** and enter `test@example.test`. Open the confirmation link printed in the terminal and confirm the subscription.
4. Open **Compose**, write a message, and choose **Review & send**. Check **Activity** for the delivery status and the terminal for the message and its unsubscribe link.

For a fresh roster on each restart, set `TURSO_DATABASE_URL=file::memory:`. Use `npm run demo` for a preview-only run. For local SMTP testing, use `npm run dev` with real mailbox settings and an inbox you control.

## Development

Seshet's Lists follows the Resilient JavaScript dialect. The compliance audit covered 56 files and found zero active errors or warnings, with 29 documented inline exceptions. [Resilient project](https://github.com/augurone/artikulates-resilient)

Use Node.js **22.13.0** with `npm ci`. Run `npm run lint` to check Resilient dialect, agreement, and safety rules, and `node --test` to exercise the service. `npm run build` runs lint before compiling the application. Resilient errors and exception-audit failures block the build. Run `npm run lint:report -- --report resilient-fluency.json` to capture the rule findings and exception inventory.

[DOM identity, accessibility, and analytics](docs/dom-and-analytics.md) describes the separate experiment using the recipient roster.

## Mail setup

1. Create a sending mailbox with your mail provider. Add its email address and SMTP password to `MAIL_SENDERS`, a JSON object. The From address doubles as the SMTP username.
2. Create a forwarding address with your provider and point it at the inbox that handles replies. Add the address to `MAIL_REPLY_FORWARDERS`, a JSON array.
3. Set `MAIL_TRANSPORT=smtp`. In a local environment file, wrap the JSON values in single quotes. In Vercel, paste the raw JSON into the value field and choose the **Secret** type for `MAIL_SENDERS`. [Vercel variable types](https://vercel.com/changelog/environment-variables-now-use-config-and-secret-types)
4. Restart the local server or redeploy the Vercel environment. As an app owner, open **System Settings → Mail transport** to check the delivery mode, host, port, and encryption. Invite an inbox you control, confirm, send a test message, and reply to check forwarding.

```dotenv
MAIL_TRANSPORT=smtp
MAIL_SENDERS='{"no-reply@example.com":"replace-with-mailbox-password"}'
MAIL_REPLY_FORWARDERS='["replies@example.com"]'
```

### Use another SMTP server

Live delivery defaults to `smtp.dreamhost.com:587` with required STARTTLS. Leave the three `SMTP_*` variables blank to use that default. To use another provider, enter its hostname, port, and encryption. Use `starttls` for an explicit upgrade or `tls` for implicit TLS. If you leave encryption blank, port 465 selects implicit TLS and other ports select STARTTLS.

```dotenv
SMTP_HOST=smtp.example.net
SMTP_PORT=465
SMTP_SECURITY=tls
```

DreamHost users can create both addresses under **Mail → Manage Email**. [Create a mailbox](https://help.dreamhost.com/hc/en-us/articles/217139407-Add-or-delete-an-email-address) · [Create a forwarder](https://help.dreamhost.com/hc/en-us/articles/215724207-Add-a-forward-only-email-address)

If you already have `DREAMHOST_SENDERS` and `DREAMHOST_REPLY_FORWARDERS`, copy their values to `MAIL_SENDERS` and `MAIL_REPLY_FORWARDERS` in each environment. The new names take precedence. Check **System Settings** after restarting or redeploying, then remove the old variables.

## Using the app

### Invite recipients and manage sending

- **Add recipient** queues an invitation that gives the recipient up to seven days to confirm. **Import emails** accepts comma- or newline-separated addresses and creates pending memberships. Select pending recipients and choose **Send invitations** to invite them.
- Use the **Approve membership** checkmark in the list’s **Recipients** tab when the recipient has already given you permission to add them. The primary owner and co-owner can approve pending imports, invitations, and public signups. Approval uses the same membership record and sends no email. Any existing confirmation link becomes a read-only **Subscription approved by admin** page. The invitation’s unsubscribe link continues to work.
- Public signups are off by default. To open a list, enable **Allow public signups** and use **Signup link & QR** to copy its form URL or download the QR as a PNG. Public signup queues a confirmation email. Unconfirmed public signups release their spot seven days after their latest invitation. Turning signups off closes the form, including for existing QR codes.
- Turn on **Hide recipient roster** in List settings to restrict recipient details to the list admin, co-admins, and instance owners. Other administrators can still see the list and its aggregate count. Existing lists keep their roster visibility until this setting is enabled.
- A list has **93 active sending spots**. Additional recipients start with sending off and stay on the roster. Use the **Sending** checkbox to pause or reactivate them. Pausing also skips any waiting deliveries to that recipient. The roster flags when more than 93 are active, and **Review & send** blocks sends to more than 93 confirmed addresses.
- **Owner → Recipients** shows one row per address with separate confirmed and pending lists. Select an address, choose **Add to a list**, then **Send invitations**. The recipient gets a link for the chosen list, even if they just confirmed another one. Confirming the new membership leaves the others unchanged.
- **Remove** and **Remove selected** remove memberships from the current list. A personal unsubscribe link lets a recipient leave one list or delete their address and leave all lists. Mailing totals retain anonymous delivery records.

### Compose and check delivery

1. Write a message in **Compose**. Drafts are saved in the current browser per account and list. Sending clears the draft.
2. Insert up to four images with **Insert image**, by pasting, or by dropping a file inside the editor. Images start left-aligned with text wrapped. Click an image to set alignment, wrapping, size, alt text, or a link. **Save image** optimizes it to a JPG or PNG of 512 KiB or less. **Review & send** prepares any remaining images.
3. Use **Review & send** to see the formatted message with its inline images, sending address, and Reply-to address. Uncheck anyone you want to skip for this send. Each selected, confirmed recipient gets a separate HTML and plain-text copy. The visible From and To use the list mailbox. Replies go to the list’s Reply-to address. Once the mailing is queued, you can close the tab.
4. Open the subject in **Activity** to check delivery by recipient, view the original message, or download its images. **Resume sending** queues waiting deliveries if the worker stops. **Create new message from this** reuses the content as a draft. Check the report before resending after an uncertain delivery.

If the SMTP server rejects an invalid address, **Activity** marks that recipient’s delivery as failed and the mailing continues to the other recipients. If the server accepts a message and later returns a bounce, the notice appears alongside the original SMTP result.

When the relay reports a temporary recipient problem, such as a full mailbox or an unavailable address, the mailing continues to other addresses and retries that recipient once after 60 minutes. A second recipient refusal marks that delivery as failed. A sending mailbox quota limit still pauses all mail from that mailbox. Progress on other addresses never grants an extra automatic retry.

Seshet's Lists budgets up to 93 SMTP attempts per mailbox per rolling hour, across announcements, registrations and administrator emails. Your provider’s own quota applies across apps that share the mailbox.

### Troubleshoot missing confirmation emails

Open **Owner → Registration mail** to check signups, invitations, and resends by time, recipient, list, and sender. **Accepted by SMTP** means the sending server accepted the message. Use the reply code, queue reference, and Message-ID when available to trace a bounce or ask the provider about delivery. The app cannot verify inbox placement.

**Queued** means the request is waiting for a worker. **Retry scheduled** shows the next attempt after a temporary SMTP failure or a mailbox limit. If the sender has reached its hourly limit, the worker checks again in 60 minutes. A wait before SMTP submission has no Message-ID. If the first submission gets a temporary SMTP refusal, the worker retries it once after 60 minutes. Each SMTP attempt has its own row and Message-ID. A permanent refusal or **Unknown** result gets no automatic retry. Check the sender inbox before resending when the result is uncertain.

**Skipped** explains why a request did not create an email. Manual invitations to the same list and address must be at least five minutes apart. A resend also waits for any SMTP attempt in progress. Resending after a link expires creates a new link and leaves the old one expired. Public signups also wait an hour after SMTP acceptance and show the same acknowledgement for already confirmed addresses. Confirmation, removal, unsubscribe or a newer invitation cancels outstanding work for that membership. Invitations to other lists keep their own confirmation links and retry schedules.

The log starts when this version is installed. It omits message bodies, links and raw server replies. Removing a membership hides its address in the log. Deleting the list clears its log. Like the recovery log, registration mail history stays out of backup exports.

### Check for bounces

Open **Owner → Bounces** to see the last successful check for each sending mailbox and any errors. **Check mailboxes** runs the same check on demand. The owner and co-owner can also see delivery notices next to the corresponding attempt in **Registration mail**, **Activity** and **Message-ID search**. A later failure leaves the original SMTP acceptance visible. A missing notice does not confirm delivery.

For automatic checks, set a distinct random `CRON_SECRET` of at least 16 characters in Vercel Production and redeploy. The included [Vercel Cron job](https://vercel.com/docs/cron-jobs/manage-cron-jobs) runs daily during the 15:00 UTC hour. Without the secret, live SMTP installations support manual checks only. Mail preview mode and Vercel Preview deployments never open a mailbox.

The service opens every `MAIL_SENDERS` mailbox read-only over IMAP using its existing password. [DreamHost](https://help.dreamhost.com/hc/en-us/articles/214918038-Email-client-configuration-overview) needs no additional server setting. Keep standard delivery notices intact in **INBOX**. If your filters move them, set `BOUNCE_IMAP_FOLDER` to the same folder on all mailboxes. Messages deleted or converted to plain text before the check may be impossible to match.

The first check starts with the oldest available message. Checks resume from a saved position and handle up to 120 messages per mailbox per run, subject to the time limit. If **More messages to check** appears, run the check again or let the next daily check continue. Messages stay in place with their read flags unchanged.

The app checks the Content-Type header first. It fetches up to 256 KiB of a delivery report and skips ordinary message bodies. It matches the original Message-ID of a single-recipient report to one attempt from that mailbox, including retries. Missing or ambiguous IDs stay unmatched. The check never sends email, changes membership or updates the sending queue. It stores only the notice details and matching references. Raw messages, links and passwords stay out of the report. Bounce history and mailbox positions stay out of backup exports.

### Trace a bounce by Message-ID

1. Find the **original email’s** `Message-ID` in the returned headers. The bounce notice has its own ID. If the notice omits the original headers, check the sender mailbox for a copy of the original message.
2. Open **Owner → Message-ID search** or choose **Search by Message-ID** in **Registration mail** or an announcement’s **Activity** report. Paste the full `Message-ID: <id@example.org>` header, the bracketed ID or the bare ID.
3. Check the matching recipient, list, time and SMTP response. Search covers registrations, announcements, administrator invitations and password resets. Select **Announcement** to see that recipient’s attempts for the mailing, newest first.

Each SMTP submission gets its own Message-ID, including a retry. The owner and co-owner can look up previously recorded registration IDs. Earlier announcements have no saved ID to search. Previews and requests that never reached the sending step have no SMTP confirmation. Receipt history stays out of backup exports.

### Administrators and owners

| Role | Access |
| --- | --- |
| Administrator | View lists and their rosters. Duplicate a list into a private copy with an empty roster and history. |
| Primary list admin or co-admin | Manage that list, its recipients, and its co-admins. Send mail and promote a member. |
| App owner or co-owner | Manage all lists and admins, including direct membership approval. Access **System Settings**, registration mail, Message-ID search, SMTP attempt history, bounce checks, backups, and the password recovery log. |
| Primary app owner | Assign one existing admin as co-owner and purge the database. |

An app has one primary owner and at most one co-owner. Keep a working email address for at least one owner. Set `OWNER_EMAIL` for the primary owner's address. A co-owner uses the email address they accepted their admin invitation with.

To promote a member, select one eligible recipient on a list you manage and choose **Promote to admin**. Enter their name to send an invitation to their existing address and assign them to the list as co-admin. They can sign in and manage it after accepting. To invite an admin without assigning a list, use **Owner → Administrators** or promote a recipient from **Owner → Recipients**.

Admins sign in with the email that received their invitation and the password they set. **Reset password** queues a one-time link. The worker generates the link at send time so it remains valid for an hour, including after a retry. If the worker is offline, it discards reset requests an hour after the scheduled attempt and administrator invitations after two days. In mail preview mode, the invitation and reset links appear in the terminal. Owners can download a JSON record of reset requests and delivery outcomes from **Owner → Administrators → Download recovery log**.

### Privacy and access

Pages request that search engines keep them out of results. Public signup and privacy pages are accessible by URL. Anyone holding an active confirmation or admin invitation link can use it for the address associated with the link. The dashboard holds sign-in state in browser session storage. The app sets no cookies.

## Deploy to Vercel

### GitHub setup

1. Push the project to a GitHub repository with `main` as the default branch.
2. The [included GitHub Action](.github/workflows/seshets-lists-vercel.yml) is optional. For manual Production deploys, add `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`, and `VERCEL_TOKEN` as secrets in **Settings → Environments → production** after creating the Vercel project. Then run **Actions → Deploy Seshet's Lists to Vercel → Run workflow** on `main`.

### Vercel setup

1. **Import the GitHub repo.** Choose **Add New → Project**. Use **Other**, the repository root, and Node.js **22.x**. Set `main` as the Production branch. Pushes to other branches deploy to Preview. [Vercel for GitHub](https://vercel.com/docs/git/vercel-for-github)
2. **Connect Turso Cloud.** Attach one persistent database to **Production** and a separate one to **Preview**. Turn off **Create database branch for deployment** on the Preview connection. Turso supplies `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` in each environment. [Turso Cloud on Vercel](https://vercel.com/marketplace/tursocloud)
3. **Set environment variables.** Enable **System Environment Variables** and add separate `ADMIN_PASSWORD` and `APP_SECRET` values for Production and Preview. Set `MAIL_TRANSPORT=preview` in Preview and follow [Mail setup](#mail-setup) for live mail. See [Environment variables](#environment-variables) for value requirements.
4. **Redeploy both environments.** Confirm the build logs show different Turso hostnames and open the app in each environment.

## Environment variables

Use [`.env.example`](.env.example) as the template. `npm run dev` and `vercel dev` read `.env.local`. Manual hosted database setup, restore, and local runs with `NODE_ENV=production` read `.env.production`. The matching file takes precedence over process variables. Hosted Vercel reads the variables scoped to the deployment’s environment. [Vercel environment scopes](https://vercel.com/docs/environment-variables#environments)

| Variable | What to set |
| --- | --- |
| `APP_ORIGIN` | `http://localhost:3000` locally. On Vercel it is automatic with system variables enabled. To override, enter the public HTTPS origin without a trailing slash. |
| `PORT` | Optional local listen port. Defaults to the port in `APP_ORIGIN` or 3000. |
| `ADMIN_PASSWORD` | Owner sign-in password. Use at least 16 characters on Vercel. |
| `APP_SECRET` | A separate secret of at least 32 characters. Generate it with `openssl rand -hex 32`. Keep it stable within each environment so issued links continue to work. |
| `OWNER_NAME`, `OWNER_EMAIL` | Optional owner identity. The owner can sign in with the password alone or with their configured email and password. |
| `TURSO_DATABASE_URL` | `file:seshets-lists.sqlite` locally or the named Turso database URL on Vercel. |
| `TURSO_AUTH_TOKEN` | A token for that Turso database. Leave blank with local SQLite. |
| `MAIL_TRANSPORT` | `preview` to print outgoing mail, `smtp` for live delivery. The local template uses `preview`. If unset, the app defaults to `smtp`. |
| `MAIL_SENDERS`, `MAIL_REPLY_FORWARDERS` | JSON object of sender passwords and JSON array of reply addresses. See [Mail setup](#mail-setup). |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURITY` | Optional overrides for [SMTP settings](#use-another-smtp-server). |
| `CRON_SECRET` | Secret for the daily production bounce check. Generate it separately with `openssl rand -hex 32` and keep it in Vercel Production. |
| `BOUNCE_IMAP_HOST`, `BOUNCE_IMAP_FOLDER` | Secure incoming server on port 993 and folder, defaulting to `imap.dreamhost.com` for DreamHost SMTP and `INBOX`. Set an explicit IMAP host for other providers. |

Use the **Secret** type for `ADMIN_PASSWORD`, `APP_SECRET`, and `MAIL_SENDERS` on Vercel. If you supply a Turso token manually, use **Secret** for `TURSO_AUTH_TOKEN` as well. Use a distinct database URL and token for each environment. [Vercel variable types](https://vercel.com/changelog/environment-variables-now-use-config-and-secret-types)

## Backup and restore

- **Back up.** Open **Owner → Backup** to download a JSON snapshot of lists, recipients, admin password hashes, images, and delivery history. Keep it private. Environment settings, mailbox passwords, the owner password, and temporary account links stay outside the backup.
- **Restore.** Use **Owner → Backup** to restore a snapshot of up to 64 MiB into an empty database. The upload runs in batches and the restore commits in one transaction. Keep the original `APP_SECRET` if you need previously issued subscription links to keep working.
- **Purge.** The primary owner can use **Purge database** and confirm with the current owner password. This clears app records, including admins, the co-owner slot, and recovery logs, from the database connected to that deployment. The owner can sign back in with the configured password and restore a backup.

If an older Preview deployment has data you want to keep, export a backup from that deployment before switching databases. Restore it into the empty persistent Preview database.

For larger backups, point `.env.production` at the empty hosted database and run the restore command. To restore to a new local SQLite file, configure `.env.local` and append `--local`.

```sh
npm run db:restore -- /path/to/seshets-lists-backup.json
```

## Development

`npm run dev`, `npm run demo`, and `npm run build` compile Tailwind and bundle the editor. While developing, run `npm run css -- --watch` or `npm run editor -- --watch` in a second terminal to rebuild the asset you’re editing. The theme lives in [`styles/tailwind.css`](styles/tailwind.css) and shared image defaults live in [`public/image-defaults.js`](public/image-defaults.js).

[`vercel.json`](vercel.json) sets `NODE_OPTIONS=--experimental-require-module` so the HTML sanitizer can load its parser in the Vercel function. [Vercel Node.js runtime options](https://vercel.com/docs/functions/runtimes/node-js/advanced-node-configuration)

### Schema checks

`npm run build:vercel` runs lint first in Preview and Production. After it passes, the build runs `npm run db:setup` and compiles the application. When the schema matches, setup only reads it and logs `Turso schema is up to date.` If objects are missing, setup rechecks under a write lock, adds the tables and indexes, and validates their definitions before committing. It retries brief write contention. A changed definition stops the build and names the objects that need an explicit migration.

With Vercel system variables enabled, setup rejects a Turso branch named for the current deployment. Local SQLite applies the schema at startup.

### Background mail delivery

Preview and Production use one Vercel queue for announcements, recipient registration, administrator invitations and password resets. Each delayed attempt gets a fresh queue message. Turso tracks deliveries, and the worker checks that the administrator who queued the mailing still manages the list before sending. Waiting for a sending slot preserves each recipient’s one automatic retry after a temporary SMTP deferral. A repeated stall, an unknown delivery outcome, or a permanent SMTP policy refusal pauses the mailing for review in **Activity**. A current list manager can then resume the waiting deliveries. For local development, the Node.js server continues processing after the tab closes. When restarted with a local database file, it recovers waiting registrations and account emails. A switch between preview and SMTP cancels those pending emails. [Vercel Queues](https://vercel.com/docs/queues)

After restarting the local server, use **Activity → Resume sending** for unfinished announcements. The server keeps the retry deadlines and leaves completed deliveries alone.

The dashboard links to the latest mailing needing attention on each list you manage. It flags paused mailings and mailings saved more than five minutes ago that are still waiting to be queued. **Resume sending** works through the waiting deliveries. An unknown outcome calls for checking the sending mailbox before deciding whether to send that copy again.

The first deployment with sender tracking pauses older jobs whose initiating administrator was never recorded. A list manager can resume their waiting deliveries from **Activity**.
