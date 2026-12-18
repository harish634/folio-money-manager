# Folio Money Manager

Folio is an installable spending and income journal for phones and computers. People sign in with Google to keep their journal in their own account and use it on all their devices, or use it on one device without an account. It runs on free plans that need no credit card: Firebase (sign-in and database) and Cloudflare Pages (hosting). See the [privacy policy](privacy.html) and [terms](terms.html).

## How it works

- **App:** a web app with no build step. It installs to the home screen and works offline.
- **Sign-in:** Google sign-in through Firebase Authentication. Folio calls Firebase's web APIs directly, so it needs no Firebase SDK.
- **Data:** Cloud Firestore keeps each transaction as a document under `users/{user ID}/entries`. The rules in [firestore.rules](firestore.rules) let each person read and write only their own journal, and stop an older edit from replacing a newer one.
- **Offline:** changes are saved in the browser first and sync about eight seconds after the last edit. A copy of the journal stays on the device.
- **Privacy lock (optional):** encrypts a person's journal on their devices and in Firestore, so even you, as the operator, can't read it.

Firebase's web API key and project ID in [config.js](config.js) are public identifiers, not secrets. The rules protect the data.

## Set up accounts

Do this once, in the Firebase console, on the free **Spark** plan. Don't link a billing account: Spark then stays free, and Firebase pauses service at the daily limits instead of charging.

1. **Create the project.** In the [Firebase console](https://console.firebase.google.com/), select **Create a project** and choose your existing Google Cloud project, the one that has Folio's OAuth client. Keeping one project lets **Import from Google Drive** read journals synced by earlier versions. Google Analytics isn't needed.
2. **Turn on Google sign-in.** Open **Authentication → Sign-in method**, enable **Google** and save. Edit Google again and, under **Safelist client IDs from external projects**, add the client ID from `config.js`, so Firebase accepts sign-ins from Folio's own button. Under **Authentication → Settings → Authorized domains**, add your site's domain, for example `folio.pages.dev`.
3. **Create the database.** Open **Firestore Database → Create database**. Choose a location near your users, for example `asia-south1` (Mumbai), which can't be changed later, and start in production mode. On the **Rules** tab, paste the contents of `firestore.rules` and select **Publish**.
4. **Copy the web settings.** Open **Project settings → General → Your apps**, add a **Web** app (Firebase Hosting isn't needed) and copy `apiKey` and `projectId` into `config.js`.
5. **Allow your site to use Google sign-in.** In [Google Cloud Console → Credentials](https://console.cloud.google.com/apis/credentials), open the OAuth web client whose ID is in `config.js`. Under **Authorized JavaScript origins**, add your site, for example `https://folio.pages.dev`. For local testing, also add `http://localhost:8000` and `http://localhost`. The client must be in the same project as Firebase.
6. **Restrict the API key.** In the same Credentials page, open the **Browser key** Firebase created. Under **Application restrictions**, choose **Websites** and add your site, for example `https://folio.pages.dev/*`, and `http://localhost:8000/*`. Firebase already limits the key to its own services, which include the three Folio uses: **Identity Toolkit API**, **Token Service API** and **Cloud Firestore API**.
7. **Publish the sign-in screen.** In **Google Auth Platform → Branding**, set the app name, your site as the home page, and links to `privacy.html` and `terms.html` on your site. Then select **Publish app** under **Audience**. Sign-in uses only basic profile scopes. **Import from Google Drive** also asks for `drive.appdata`. Cloud Console shows whether Google needs to verify the app.

Until `config.js` has an API key and project ID, Folio runs on one device without accounts.

## Host on Cloudflare Pages

Cloudflare Pages serves static sites free, with no bandwidth limit. It also sends the security headers in [_headers](_headers): a strict Content-Security-Policy, framing protection, and an update check for `sw.js` on every visit. GitHub Pages can't send these headers.

1. Create a free Cloudflare account. The **Create application** button in **Workers & Pages** makes a Worker, so open the [Pages setup](https://dash.cloudflare.com/?to=/:account/workers-and-pages/create/pages) directly. Select **Import an existing Git repository** and connect GitHub. When GitHub asks, give Cloudflare access to **Only select repositories** and choose this one.
2. The project name becomes the address, `<name>.pages.dev`, and can't be changed later. Set the production branch to `main`, the framework preset to **None**, and leave the build command and output directory empty. The site is the repository root.
3. After the first deploy, open your `*.pages.dev` address and finish steps 2, 5 and 7 of **Set up accounts** with it. Each push to `main` then deploys automatically.

Browsers keep each site's storage separately, so a new address starts with an empty device copy. Before moving people from the GitHub Pages address, ask them to open Folio there once so it can sync. At the new address, they sign in and, if needed, use **Settings → Import from Google Drive**. Keep both addresses in **Authorized domains** and **JavaScript origins** during the move, then turn off GitHub Pages.

## Run a local preview

```powershell
python -m http.server 8000
```

Open [the local preview](http://localhost:8000). Without accounts set up, Folio opens straight into a journal on this device. The example dashboard is labeled **Sample data**: select **Exit sample mode** or save a transaction to start your own.

## Free plan limits

Spark gives each project 1 GiB of Firestore storage, 50,000 document reads and 20,000 writes a day. Google sign-in has no charge. As a rough guide:

- Saving or editing a transaction is one write.
- A new device's first sync reads one document per transaction. After that, each sync reads only what changed, at least one read each time. While Folio is open, it checks for changes every five minutes and when it comes back on screen.
- Turning the privacy lock on or off rewrites every entry once.

That's enough for a few hundred active people a day. When a limit is reached, syncing pauses until the daily reset and changes wait on each device. Check **Usage** in the Firebase console. The daily limits are shared by everyone, so someone could use them up on purpose. [Firebase App Check](https://firebase.google.com/docs/app-check) can help if that happens.

## How storage and sync work

- New transactions, edits and deletions are saved in the browser immediately, including offline. After the first save, Folio asks the browser to keep its storage when the device runs low on space.
- While Folio is open, online and signed in, it uploads changes about eight seconds after the last edit and checks for changes from other devices. People stay signed in until they sign out.
- When two devices edit the same transaction, the edit with the latest timestamp wins. Deletions sync too.
- **Sign out** removes the journal from that device; it stays in the account. **Delete account** deletes every entry and the sign-in account after a fresh Google sign-in.
- Without an account, the journal stays in the browser. Signing in later adds it to the account.
- Export search results as CSV, or the whole journal as CSV or JSON. **Import JSON** restores an export. **Import from Google Drive** brings in journals synced by earlier versions of Folio. Entries already in the journal are skipped. Exports aren't encrypted.
- Earlier versions kept a copy of Drive history on each device. On its first start, this version moves that copy into the journal, so it syncs to the account after sign-in.

## Privacy lock and encryption

The optional **Privacy lock** in Settings encrypts a person's journal. Folio then asks for the passphrase when it opens and after five minutes without activity.

- **Turning it on.** Choose a passphrase of at least 10 characters. Folio shows a 32-character recovery key once. If someone forgets the passphrase and loses the recovery key, nobody can open their entries.
- **What's encrypted.** Pending changes, the device copy and every entry in Firestore, with AES-256-GCM. The account's name and email, the number of entries and their edit times aren't encrypted. Neither are exports.
- **How the keys work.** A random encryption key protects the journal. Folio stores it only in wrapped form: once with a key derived from the passphrase (PBKDF2-SHA-256, 600,000 rounds) and once with the recovery key. The wrapped key is kept on the device and in `users/{user ID}/meta/keyring`.
- **Other devices** show **Your account's journal is encrypted** and ask for the same passphrase. A device that already has a lock with a different passphrase must turn its lock off first.
- **Forgot the passphrase:** on the lock screen, select **Forgot your passphrase? Use your recovery key**.
- **Changing the passphrase or recovery key** reaches other devices when they sync. It doesn't change the encryption key itself. If a passphrase or recovery key may have been seen, turn the lock off and on again to get a new key.
- **Turning it off** rewrites the account's journal unencrypted, and the other devices turn off their lock when they sync.

Locks set up in earlier versions of Folio only hide the screen. To encrypt, turn that lock off, then on again.

## Themes

You can select **System**, **Light**, **Dark** or **Ocean** in Settings. The reporting period defaults to the current calendar month. Select an earlier month or **All time** when needed.

## Updates and tests

Installed copies of Folio keep working offline from a cached copy. When a new version has downloaded, Folio shows **A new version of Folio is ready** with a **Reload** button.

The service worker's cache version is a hash of the app files. After changing any file listed in `sw.js`, run this before committing:

```powershell
node scripts/stamp-version.mjs
```

Run the tests with Node.js 22 or later. They use stand-ins for Firebase and Google, so they need no network:

```powershell
node --test "tests/*.test.mjs"
```

GitHub Actions runs both checks on every push and fails if the version is out of date.

## Before you invite others

- Finish **Set up accounts** and **Host on Cloudflare Pages**, then test sign-in, sync between two devices, sign-out and account deletion on your phone.
- Review [privacy.html](privacy.html) and [terms.html](terms.html). They're a starting point, not legal advice. If you're in India, check your duties under the Digital Personal Data Protection Act. Both pages send questions to GitHub issues: consider adding a contact email you're happy to publish.
- Keep the Firebase project on the Spark plan.
