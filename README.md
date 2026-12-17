# Seshet's Lists

```text
                                 .-^-.
                            _..-'     '-.._
       .----.             .'       |       '.
     .'      '-.         /      \  |  /      \
                \        |     --\ * /--     |
                |               .' | '.
                |                  |
                |                  |
                |              .---+---.
                |       _.-' .'========='-.
                |   _.-'     /  <(o)>  /\::\
                |.-'        /_        /  \::\
                | /\         '=,     |\  |:::|
                |(  )          '.__  ||  |:::|
                | \/               | ||  |:::|
                | ||          _.---' ||  |:::|
                | ||        .'o*o\\\ || /o*o|
                |  \       / o o \V/ ||/o o/|
                |   \     /==//\  |  /==/ /_|
                |    \___/__/  \  | /  / /
              _.-\__     _/     \_.'/ / /
             (___)==\---'         /  / /
                |    '-----------'__/-/
                |                /== /|
                |               /o \/o|
                |              /= o| o \
                |             / /o |/o  |
                |             |/o \|  o |
                |             / o  |/ o |
                |             |  o\| o  |
                |             | o  |/ o |
                |            / o  \| o  |
                |            | o   |/ o \
                |           /     \|     \
                |          /       |      \
               /\         /     |==+=|     \
              /  \      _/      |====|      \_
             ( () )           __|____|
              '--'        _.-'        \
              _||_       (_____________/
```

Seshet's Lists is a password-protected mailing-list dashboard for Vercel. Create lists, choose a configured DreamHost no-reply mailbox and reply forwarder for each list, invite recipients, and send rich-text announcements with inline images. Each recipient gets an individual email and a personal link to `/unsubscribe`.

## Run locally

From the `seshets-lists` directory, copy `.env.example` to `.env.local`. It defaults to local SQLite and mail preview at `http://localhost:3000`. Set a local `ADMIN_PASSWORD` and generate a separate signing secret for `APP_SECRET` with `openssl rand -hex 32`, then start the app with Node.js 22.13.0.

```sh
npm ci
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) and sign in with your configured `ADMIN_PASSWORD`. Set `APP_ORIGIN` in `.env.local` to use another local port.

`npm run dev`, `npm run demo`, and `npm run build` compile Tailwind and bundle the rich-text editor. Run `npm run css -- --watch` or `npm run editor -- --watch` in another terminal to rebuild the asset you’re editing. The palette is defined in `styles/tailwind.css` and follows the warm theme on the [College & Temple of Thelema website](https://thelema.org/).

### What to configure

`.env.local` is the complete local configuration. Start with `.env.example`, which lists every application setting. The app reads the matching file over the process environment. Restart the server after edits.

| Runtime | Configuration |
| --- | --- |
| `npm run dev` or `vercel dev` | `.env.local` |
| Hosted Vercel | The project’s **Production** or **Preview** environment variables |
| Manual Turso setup, restore, or local `NODE_ENV=production` | `.env.production` when running those commands locally |

Copy the same template if you need a local `.env.production` for manual setup or restore. [Vercel environment variables](https://vercel.com/docs/environment-variables)

| Variable | Local dev | Hosted Vercel |
| --- | --- | --- |
| `APP_ORIGIN` | `http://localhost:3000` | Optional override for the app’s public HTTPS origin, with no trailing slash |
| `PORT` | Optional. Leave blank to use the port in `APP_ORIGIN`. | Vercel handles the listen port |
| `TURSO_DATABASE_URL` | `file:seshets-lists.sqlite` | The hosted Turso database URL |
| `TURSO_AUTH_TOKEN` | Leave unset with SQLite | A token for that Turso database |
| `ADMIN_PASSWORD` | Set the app owner’s local password | Set an owner password of at least 16 characters |
| `APP_SECRET` | Generate a separate secret with `openssl rand -hex 32` | Generate a production secret and keep it stable for existing links |
| `OWNER_NAME` | Optional name shown in admin invitations | Optional name shown in admin invitations |
| `OWNER_EMAIL` | Optional email the app owner can sign in with | Optional email the app owner can sign in with |
| `MAIL_TRANSPORT` | `preview` to log email in the dev terminal | `smtp` for live DreamHost delivery |
| `DREAMHOST_SENDERS` | JSON object mapping From addresses to passwords. Preview accepts fake passwords. | Actual DreamHost no-reply mailbox addresses and passwords |
| `DREAMHOST_REPLY_FORWARDERS` | JSON array of Reply-to addresses | Actual DreamHost forward-only addresses |

The From and Reply-to settings are needed to create lists and send mail.

List one mailbox per line in the single-quoted `DREAMHOST_SENDERS` JSON object in `.env.local`. In Vercel, enter the JSON object as the value of a sensitive `DREAMHOST_SENDERS` variable. Create the mailbox in DreamHost first, then update the variable and redeploy. [Vercel sensitive variables](https://vercel.com/docs/environment-variables/sensitive-environment-variables)

With Vercel system variables enabled, the app uses `VERCEL_PROJECT_PRODUCTION_URL` in production and `VERCEL_URL` in previews for email links and signup QR codes. Preview forms also work at the branch address (`VERCEL_BRANCH_URL`). An explicit `APP_ORIGIN` takes precedence for links and forms. [Vercel system environment variables](https://vercel.com/docs/environment-variables/system-environment-variables)

The public `/privacy` route and personalized `/unsubscribe` links open the same screen. A personalized link includes the token needed to unsubscribe directly on that screen.

### Test email locally

Set `MAIL_TRANSPORT=preview` in `.env.local` to see outgoing messages in the terminal. Your From and Reply-to choices still come from configuration. You can use these sample values for a local test.

```dotenv
MAIL_TRANSPORT=preview
TURSO_DATABASE_URL=file::memory:
DREAMHOST_SENDERS='{
  "no-reply@example.test": "preview-only"
}'
DREAMHOST_REPLY_FORWARDERS='["replies@example.test"]'
```

Use `npm run dev` with these settings. `npm run demo` reads the same files and defaults to preview mail when `MAIL_TRANSPORT` is unset. If your configuration explicitly selects SMTP, set `MAIL_TRANSPORT=preview` to run the demo.

1. Click **New list**, enter a name and description, and use the provided From mailbox and Reply-to forwarder. Enable **Allow public signups** if you want to test the signup form and QR code.
2. Click **Add recipient** and enter `test@example.test`. Copy the confirmation URL from the terminal, open it, and click **Confirm subscription**. Refresh the dashboard to see the recipient marked **Confirmed**.
3. To test public signup, open **Signup link & QR**, download the QR, and use **Open form** to subscribe with a second test address. Confirm from the URL printed in the terminal. The local QR targets the computer running the demo.
4. In **Compose**, choose **Insert image**, paste an image, or drop a file inside the editable message area. All three insert at the current text cursor. Click an image to open its settings and choose **Save image** to optimize it. Select an image and press **Enter** for its settings or **Delete** to remove it. Choose **Review & send** to check the full message and prepare any remaining images. Open the subject in **Activity** to see the message and each recipient’s status.
5. Open the unsubscribe link and select **Unsubscribe from this list**. Refresh the dashboard to see the recipient removed. To test the other option, join a second list with the same address and use the original link to select **Unsubscribe from all lists**.

To test live DreamHost delivery locally, use `MAIL_TRANSPORT=smtp` and your actual DreamHost addresses and mailbox passwords. Invite an inbox you control, open its links on the computer running the app, and reply to a test announcement to verify forwarding.

### Test password reset locally

1. With `MAIL_TRANSPORT=preview`, sign in as the app owner and invite a test admin from **Owner → Administrators**.
2. Open the invitation link printed in the terminal and set a password. Sign out, choose **Reset password**, and enter that admin’s email address.
3. Open the reset link from the new email preview in the terminal, set a new password, and sign in with it. The reset link works once.

For the app owner’s local password, update `ADMIN_PASSWORD` in `.env.local` and restart `npm run dev`.

## Set up DreamHost

1. In **Mail → Manage Email**, create or choose a fully hosted no-reply mailbox, such as `no-reply@example.com`. Its email and mailbox password are the SMTP login. Seshet's Lists connects to `smtp.dreamhost.com` on port 587 using STARTTLS. [DreamHost mailbox setup](https://help.dreamhost.com/hc/en-us/articles/217139407-Add-or-delete-an-email-address), [DreamHost SMTP settings](https://help.dreamhost.com/hc/en-us/articles/214918038-Email-client-configuration-overview)
2. Create a **Forward-only** address such as `updates-replies@example.com` and assign it a destination in DreamHost. Recipients’ email clients address replies to that forwarder. DreamHost then delivers the replies to your chosen inbox. [DreamHost forward-only setup](https://help.dreamhost.com/hc/en-us/articles/215724207-Add-a-forward-only-email-address)

## Deploy to Vercel with Turso

[`package.json`](package.json) pins the project to Node.js 22.13.0. Vercel selects the `22.x` series for Preview and Production builds and functions and manages minor and patch updates within that series. [Vercel Node.js versions](https://vercel.com/docs/functions/runtimes/node-js/node-js-versions)

[`vercel.json`](vercel.json) sets `NODE_OPTIONS=--experimental-require-module` so the HTML sanitizer can load its parser on Vercel. After deploying, open `/api/mail?action=session` while signed out. A working API returns `{"signed_in":false}`. [Vercel Node.js runtime options](https://vercel.com/docs/functions/runtimes/node-js/advanced-node-configuration)

1. Import the Seshet's Lists repository into Vercel. Use the repository root as **Root Directory** and the **Other** framework preset. The app uses a Node.js function for the API and sends through DreamHost on port 587. [Vercel project configuration](https://vercel.com/docs/builds/configure-a-build#root-directory) · [Vercel SMTP support](https://vercel.com/kb/guide/serverless-functions-and-smtp)
2. Add the Turso Cloud Marketplace integration to the project and create a database. It supplies `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` in Vercel. The Production token must allow schema changes. [Turso Cloud on Vercel](https://vercel.com/marketplace/tursocloud/database)
3. Set the variables in the [Hosted Vercel column](#what-to-configure) for your **Production** and **Preview** environments.
4. Enable **System Environment Variables** for automatic app URLs. Deploy the latest commit in Vercel. Both **Production** and **Preview** builds check Turso using the credentials configured for their environment. [Vercel system environment variables](https://vercel.com/docs/environment-variables/system-environment-variables)
5. Create a list and choose its **From mailbox** and **Reply-to forwarder**. The dashboard offers only configured addresses and the server requires both addresses to be in their respective configuration when saving a list or sending mail. Update the environment variables and redeploy to change the address choices.

6. Invite an address you control, click **Confirm subscription**, send a test message from **Compose**, and reply to it to check DreamHost’s forwarding.

Each Vercel build checks the schema before compiling the app. A matching schema requires only a read. Setup creates missing tables and indexes in one transaction. If an existing definition differs, the build stops so that object can be explicitly migrated. Production and Preview can use separate databases by configuring their Turso variables separately. Local SQLite applies the schema when the app starts.

Open the production domain Vercel assigns or the public URL you set in `APP_ORIGIN`. Recipients need public access to signup, confirmation and unsubscribe links. Vercel’s Standard Protection leaves the production domain accessible while Seshet's Lists handles admin sign-in. [Vercel Deployment Protection](https://vercel.com/docs/deployment-protection#standard-protection)

### Give Preview its own data

Keep the existing Turso database in the environment whose data you want to keep. If it contains test data, keep it in **Preview** and give **Production** a fresh database before launch. Create the second database with a token that permits schema changes. Set a distinct `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` for each environment in the same Vercel project, then deploy so the build can create any missing tables. You can start empty or restore a JSON backup from **Owner → Backup**. A purge clears the database configured for the deployment you open. [Turso database creation](https://docs.turso.tech/cli/db/create) · [Vercel environment scopes](https://vercel.com/docs/environment-variables#environments)

Use one persistent database for Preview and turn off any deployment action that creates a Turso branch for each deploy. The build logs the database hostname and rejects a Turso branch named for the current Vercel deployment. If earlier Preview data is in a deployment-specific database, open that deployment and download a JSON backup before changing the integration settings. Restore it into the persistent Preview database. [Vercel deployment integration actions](https://vercel.com/docs/integrations/install-an-integration/product-integration#enable-deployment-integration-actions)

Use `MAIL_TRANSPORT=preview` in Preview for tests that only need the mail log. For a live SMTP test, use an inbox you control and consider a dedicated sending mailbox so both deployments have separate DreamHost sending budgets.

### Optional GitHub deployment button

To start a production deployment from **Actions → Deploy Seshet's Lists to Vercel**, set `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`, and `VERCEL_TOKEN` in GitHub’s `production` environment. That workflow starts the build in Vercel, where the Turso credentials are configured. [Vercel CLI authentication](https://vercel.com/docs/cli/global-options)

## People and permissions

- **Recipients** use signup, confirmation, and unsubscribe links. These public pages are excluded from indexing and require no dashboard account.
- **Administrators** sign in with the email address their invitation was sent to and a password they set. The invite shows the recipient’s name and read-only email address. **Reset password** sends a one-time link to an established admin account.
- The **primary list admin** and assigned **co-admins** have equal list permissions. They can edit or delete the list, manage co-admins, manage recipients, and send mail. All signed-in admins can read every recipient roster and view or duplicate list settings. A duplicate starts private under the admin who made it, with an empty roster and history.
- On a list you manage, select one member and choose **Promote to admin**. Enter their name to send the invitation to their list email and assign them as a co-admin of that list. They get dashboard access and can manage the list once they accept. To invite an app administrator without assigning a list, owners can use **Owner → Recipients**. An app owner can re-invite a former administrator.
- **App owners** can invite or remove admins, transfer lists, and bulk-edit the Lists and Recipients tables. The app owner can assign one existing administrator to the **Co-owner** slot. Both owners can access **Email addresses** and backups. Only the primary owner controls the co-owner slot.
- In a managed list, **Import emails** accepts comma- or newline-separated addresses. Imports create pending memberships. Use **Send invitations** on selected pending recipients to request confirmation, or **Remove selected** to remove memberships from just that list.

Both owners can use **Owner → Administrators → Download recovery log** to get a JSON history of administrator password reset requests. It lists the timestamp, email when valid, outcome, and whether a link was generated. Logs begin when the schema is upgraded and are separate from the backup file. Reset screens show the same confirmation regardless of account eligibility.

## Security controls

| Control | Coverage |
| --- | --- |
| Search visibility | **Noindex set.** Pages send `noindex, nofollow` in the markup and Vercel response headers. Anyone with the URL can still open public pages. |
| Invitations | **Enforced.** Lists are invitation-only by default. Private-list confirmations and admin invitations use links issued to a specific address. Only lists with public signup enabled have a public QR signup form, and joining still requires email confirmation. |
| Address binding | **Enforced for the address.** Accepting or confirming a link updates the address already attached to it. The form can’t change that address. Anyone holding a forwarded, unused link can act on that same address until the link expires. |
| Hosted credentials | **Deployment setting.** The server reads `APP_SECRET`, `TURSO_AUTH_TOKEN`, `ADMIN_PASSWORD`, and DreamHost mailbox credentials from server configuration. In Vercel, store these as Sensitive environment variables in the appropriate environments. |
| Hosted database | **Deployment setting.** Vercel Functions connect to Turso over HTTPS using the configured database token. Separate Preview and Production databases isolate their records and backups. |

[Vercel Sensitive Environment Variables](https://vercel.com/docs/environment-variables/sensitive-environment-variables) · [Turso Cloud on Vercel](https://vercel.com/marketplace/tursocloud/database)

## Backup and restore

Open **Owner → Backup** to download a versioned JSON snapshot. It contains recipient data, admin password hashes, list settings, images, and delivery history. Keep it private. Environment configuration, mailbox passwords, the owner’s password, and temporary account links stay outside the snapshot.

The primary app owner can select **Purge database** on that page and confirm with their current password. This empties the connected database of app records, including administrator accounts, the co-owner slot, and recovery logs. The owner can sign in again with the configured password and restore a saved backup. If Preview and Production use the same Turso database, the purge affects both.

Restore into an empty database from **Owner → Backup**. The dashboard accepts JSON backups up to 64 MiB and uploads them in batches. The app applies the data in a single transaction after it receives the whole backup. The production deployment workflow creates the tables used by the restore controls.

For larger files, point `.env.production` at the empty Turso database and use the command below. To restore locally, point `.env.local` at a new SQLite file and add `--local`.

```sh
npm run db:restore -- /path/to/seshets-lists-backup.json
```

Keep the original `APP_SECRET` when restoring an existing deployment so its previously issued subscription links stay valid.

## Send and manage a list

- The database stores each unique email address once. Each membership has its own confirmation, so an address can join several lists independently.
- Enable **Allow public signups** in List settings for any list you want to share. Then select **Signup link & QR** to copy its public `/subscribe` link or download a PNG. Scanning the QR opens that list’s form, and the recipient joins after confirming by email. New public signups release their roster spot seven days after their latest invitation if they haven’t confirmed. Public signup is off by default. Turning it off closes the form to new requests, including visits from an existing QR code.
- **Add recipient** sends a confirmation invitation to someone who asked to join. The email links to `/confirm/<token>`, where the recipient confirms their subscription. Invitations are valid for seven days. Seshet's Lists records the confirmation time and IP address. Announcements go to the active, confirmed recipients selected for the send. [DreamHost’s mailing-list policy](https://www.dreamhost.com/legal/anti-spam-policy/)
- **Compose** supports headings, emphasis, lists, quotes, and links. In **Review & send**, uncheck any recipient you want to skip for that message. The service sends each selected person a separate HTML and plain-text copy. The visible **From** and **To** use the list mailbox, and replies use the configured **Reply-To** address. Keep the dashboard open while it sends.
- Compose saves drafts per account and list in the current browser. Reloading the page restores the draft and images you’ve saved or reviewed. Send the message to clear its draft.
- Insert up to four images. Choose JPG or PNG as the output format for each image. Sharp accepts the formats its installed decoders can read, uses the first frame of animated images, and optimizes each output to 512 KiB or less. Review checks the whole message and reuses images prepared by **Save image**. Files become part of the mailing only when you send it. For a large source file, the browser tries to prepare it for the server’s per-request upload limit before sending it to Sharp.
- Images start left-aligned with text wrapped, at their optimized size within the space available. Click an image to change alignment, unwrap text, set a width or height with the aspect ratio preserved, add alt text, or enter an optional link URL. A linked image fills its link wrapper, which carries the layout settings. The shared defaults and Tailwind utilities live in `public/image-defaults.js`.
- In **Activity**, open a message subject to see the original content with inline images, download the optimized files, and check the per-recipient delivery report. Resume pending deliveries from that report or choose **Create new message from this** to start a fresh draft with the same text and image placement. If SMTP delivery is uncertain, check the report before sending another copy.
- The first **93** addresses start active. Additional recipients start with sending turned off. Use the roster’s **Sending** checkbox to turn a membership off or on. Turning it off also skips that recipient’s waiting deliveries. When more than 93 confirmed addresses are selected, **Review & send** shows an error with the number to turn off and blocks sending until the selection fits. Pending recipients can still be invited to confirm. The app budgets up to 93 SMTP attempts per sending mailbox per rolling hour, including invitations. Apps that authenticate through the same DreamHost mailbox share its hourly budget. [DreamHost SMTP quotas](https://help.dreamhost.com/hc/en-us/articles/215730437-SMTP-quota-limits)
- `/privacy` contains the privacy notice. A personalized `/unsubscribe` link in an invitation or announcement opens the same screen and shows **Unsubscribe from this list** and **Unsubscribe from all lists**. Each option takes effect directly on that page. The first removes one membership. The second deletes the address and every membership. Mailing totals survive either removal with anonymous delivery records. You can also use **Remove** in the dashboard to remove a single membership. Monitor the sending mailbox for bounce notifications and remove undeliverable addresses. [DreamHost’s mailing practices](https://www.dreamhost.com/legal/anti-spam-policy/#mailing-practices)
- The administrator dashboard uses browser session storage for sign-in. Subscriber pages require no sign-in and the app sets no cookies.
