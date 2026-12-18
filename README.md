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
3. Set `MAIL_TRANSPORT=smtp`. In a local environment file, wrap the JSON values in single quotes. In Vercel, paste the raw JSON into the value field and mark `MAIL_SENDERS` as Sensitive. [Vercel sensitive variables](https://vercel.com/docs/environment-variables/sensitive-environment-variables)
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

- **Add recipient** sends an invitation that gives the recipient up to seven days to confirm. **Import emails** accepts comma- or newline-separated addresses and creates pending memberships. Select pending recipients and choose **Send invitations** to invite them.
- Use the **Approve membership** checkmark in the list’s **Recipients** tab when the recipient has already given you permission to add them. The primary owner and co-owner can approve pending imports, invitations, and public signups. Approval uses the same membership record and sends no email. Any existing confirmation link becomes a read-only **Subscription approved by admin** page. The invitation’s unsubscribe link continues to work.
- Public signups are off by default. To open a list, enable **Allow public signups** and use **Signup link & QR** to copy its form URL or download the QR as a PNG. Public signup sends a confirmation email. Unconfirmed public signups release their spot seven days after their latest invitation. Turning signups off closes the form, including for existing QR codes.
- A list has **93 active sending spots**. Additional recipients start with sending off and stay on the roster. Use the **Sending** checkbox to pause or reactivate them. Pausing also skips any waiting deliveries to that recipient. The roster flags when more than 93 are active, and **Review & send** blocks sends to more than 93 confirmed addresses.
- Each membership is confirmed separately. **Owner → Recipients** links to each list where the address is confirmed. **Remove** and **Remove selected** remove memberships from the current list. A personal unsubscribe link lets a recipient leave one list or delete their address and leave all lists. Mailing totals retain anonymous delivery records.

### Compose and check delivery

1. Write a message in **Compose**. Drafts are saved in the current browser per account and list. Sending clears the draft.
2. Insert up to four images with **Insert image**, by pasting, or by dropping a file inside the editor. Images start left-aligned with text wrapped. Click an image to set alignment, wrapping, size, alt text, or a link. **Save image** optimizes it to a JPG or PNG of 512 KiB or less. **Review & send** prepares any remaining images.
3. Use **Review & send** to see the formatted message with its inline images, sending address, and Reply-to address. Uncheck anyone you want to skip for this send. Each selected, confirmed recipient gets a separate HTML and plain-text copy. The visible From and To use the list mailbox. Replies go to the list’s Reply-to address. Once the mailing is queued, you can close the tab.
4. Open the subject in **Activity** to check delivery by recipient, view the original message, or download its images. **Resume sending** queues waiting deliveries if the worker stops. **Create new message from this** reuses the content as a draft. Check the report before resending after an uncertain delivery.

Seshet's Lists budgets up to 93 SMTP attempts per mailbox per rolling hour, including invitations. Your provider’s own quota applies across apps that share the mailbox. Check the sender inbox for bounce notices.

### Administrators and owners

| Role | Access |
| --- | --- |
| Administrator | View lists and their rosters. Duplicate a list into a private copy with an empty roster and history. |
| Primary list admin or co-admin | Manage that list, its recipients, and its co-admins. Send mail and promote a member. |
| App owner or co-owner | Manage all lists and admins, including direct membership approval. Access **System Settings**, backups, and the password recovery log. |
| Primary app owner | Assign one existing admin as co-owner and purge the database. |

An app has one primary owner and at most one co-owner. Keep a working email address for at least one owner. Set `OWNER_EMAIL` for the primary owner's address. A co-owner uses the email address they accepted their admin invitation with.

To promote a member, select one eligible recipient on a list you manage and choose **Promote to admin**. Enter their name to send an invitation to their existing address and assign them to the list as co-admin. They can sign in and manage it after accepting. To invite an admin without assigning a list, use **Owner → Administrators** or promote a recipient from **Owner → Recipients**.

Admins sign in with the email that received their invitation and the password they set. **Reset password** sends a one-time link. In mail preview mode, the invitation and reset links appear in the terminal. Owners can download a JSON record of reset requests from **Owner → Administrators → Download recovery log**.

### Privacy and access

Pages request that search engines keep them out of results. Public signup and privacy pages are accessible by URL. Anyone holding an active confirmation or admin invitation link can use it for the address associated with the link. The dashboard holds sign-in state in browser session storage. The app sets no cookies.

## Deploy to Vercel

1. Import the repository with the **Other** framework preset and the repository root as **Root Directory**. The project pins local Node.js to **22.13.0**. Vercel uses its managed **22.x** runtime for builds and functions. [Vercel build configuration](https://vercel.com/docs/builds/configure-a-build) · [Vercel Node.js versions](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions)
2. Add Turso Cloud and connect a separate named database to each environment. Give each build a database token that can apply schema updates. [Turso Cloud on Vercel](https://vercel.com/marketplace/tursocloud/database)
3. Set the applicable [environment variables](#environment-variables) for **Preview** and **Production**. Enable **System Environment Variables** for automatic app URLs. An explicit `APP_ORIGIN` overrides the generated origin. [Vercel system environment variables](https://vercel.com/docs/environment-variables/system-environment-variables)
4. Deploy and read the schema check in Build Logs. Open `/api/mail?action=session` while signed out. A working API returns `{"signed_in":false}`. Then sign in and [verify mail delivery](#mail-setup). Recipients need to be able to open signup, confirmation, and unsubscribe links. [Vercel Deployment Protection](https://vercel.com/docs/deployment-protection#standard-protection)

### Keep Preview data across builds

In Vercel, open **Storage → your Preview Turso database → Projects** and edit the project connection. Select **Preview** under **Environments** and clear **Preview** under **Create database branch for deployment**. After redeploying, check that `Checking Turso schema on …` shows the same hostname on successive Preview builds and a different hostname in Production. [Vercel deployment integration actions](https://vercel.com/docs/integrations/install-an-integration/product-integration#use-deployment-integration-actions)

If an older Preview deployment has data you want to keep, export a backup from that deployment before switching. Restore it into the empty persistent Preview database. Use `MAIL_TRANSPORT=preview` to test with logged email or set up a dedicated Preview mailbox for live tests with a separate quota.

### Schema checks

`npm run build:vercel` runs lint first in Preview and Production. After it passes, the build runs `npm run db:setup` and compiles the application. When the schema matches, setup only reads it and logs `Turso schema is up to date.` If objects are missing, setup rechecks under a write lock, adds the tables and indexes, and validates their definitions before committing. It retries brief write contention. A changed definition stops the build and names the objects that need an explicit migration.

With Vercel system variables enabled, setup rejects a Turso branch named for the current deployment. Local SQLite applies the schema at startup.

### Background mail delivery

Preview and Production use Vercel Queues to run delivery batches. Each delayed batch gets a fresh queue message. Turso tracks deliveries, and the worker checks that the administrator who queued the mailing still manages the list before sending. A quota pause or temporary SMTP deferral gets one automatic retry after 60 minutes. A repeated stall, an unknown delivery outcome, or a permanent SMTP policy refusal pauses the mailing for review in **Activity**. A current list manager can then resume the waiting deliveries. For local development, the running Node.js server processes the same batches after the tab closes. [Vercel Queues](https://vercel.com/docs/queues)

The first deployment with sender tracking pauses older jobs whose initiating administrator was never recorded. A list manager can resume their waiting deliveries from **Activity**.

### Deploy from GitHub

To use **Actions → Deploy Seshet's Lists to Vercel**, set `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`, and `VERCEL_TOKEN` in GitHub’s `production` environment. The workflow starts the build in Vercel, which supplies its own Turso credentials. [Vercel CLI authentication](https://vercel.com/docs/cli/global-options)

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

Store `ADMIN_PASSWORD`, `APP_SECRET`, `TURSO_AUTH_TOKEN`, and `MAIL_SENDERS` as Sensitive variables on Vercel. Use a distinct database URL and token for each environment. [Vercel sensitive variables](https://vercel.com/docs/environment-variables/sensitive-environment-variables)

## Backup and restore

- **Back up.** Open **Owner → Backup** to download a JSON snapshot of lists, recipients, admin password hashes, images, and delivery history. Keep it private. Environment settings, mailbox passwords, the owner password, and temporary account links stay outside the backup.
- **Restore.** Use **Owner → Backup** to restore a snapshot of up to 64 MiB into an empty database. The upload runs in batches and the restore commits in one transaction. Keep the original `APP_SECRET` if you need previously issued subscription links to keep working.
- **Purge.** The primary owner can use **Purge database** and confirm with the current owner password. This clears app records, including admins, the co-owner slot, and recovery logs, from the database connected to that deployment. The owner can sign back in with the configured password and restore a backup.

For larger backups, point `.env.production` at the empty hosted database and run the restore command. To restore to a new local SQLite file, configure `.env.local` and append `--local`.

```sh
npm run db:restore -- /path/to/seshets-lists-backup.json
```

## Development

`npm run dev`, `npm run demo`, and `npm run build` compile Tailwind and bundle the editor. While developing, run `npm run css -- --watch` or `npm run editor -- --watch` in a second terminal to rebuild the asset you’re editing. The theme lives in [`styles/tailwind.css`](styles/tailwind.css) and shared image defaults live in [`public/image-defaults.js`](public/image-defaults.js).

[`vercel.json`](vercel.json) sets `NODE_OPTIONS=--experimental-require-module` so the HTML sanitizer can load its parser in the Vercel function. [Vercel Node.js runtime options](https://vercel.com/docs/functions/runtimes/node-js/advanced-node-configuration)
