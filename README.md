# Folio Money Manager

Folio is an installable personal spending journal for Android and iPhone. It runs from a static website and uses your Google Drive for archived transactions. See the [privacy policy](privacy.html).

## Run a local preview

Open a terminal in the extracted Folio folder and run:

```powershell
python -m http.server 8000
```

Open [the local preview](http://localhost:8000). The example dashboard is labeled **Sample data**. Select **Exit sample mode** or save your first transaction to start your own journal. Folio starts in INR. Change the currency in **Settings** before entering transactions if needed. Each transaction keeps its original currency.

## Host on GitHub Pages

1. Create a GitHub repository and upload the contents of the extracted Folio folder to the root of its `main` branch. Keep `index.html` and the other app files together.
2. Open **Settings → Pages** and select **Deploy from a branch**, then **main → / (root)**.
3. Open the resulting HTTPS site on your phone. In iPhone Safari, use **Share → Add to Home Screen**. In Android Chrome, use **Install app** or **Add to Home screen** in the browser menu.

The repository contains application code. Your journal entries stay in the browser and your Google Drive. See [GitHub Pages publishing options](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site).

## Connect Google Drive

1. Create or select a project in [Google Cloud Console](https://console.cloud.google.com/) and enable the Google Drive API.
2. Configure Google Auth Platform branding and audience. If the project is external and in Testing, add your Google account under **Test users**. To let anyone sign in, add the home page (your Folio address) and privacy policy (`privacy.html` on the same site) under **Branding**, then select **Publish app** under **Audience**. Folio asks only for `drive.appdata`. Cloud Console shows each scope's category and whether Google needs to verify the app.
3. Create an OAuth client with application type **Web application**. In **Authorized JavaScript origins**, add your GitHub Pages origin, for example `https://YOUR-USERNAME.github.io`. Origins exclude the repository path. For local previews, also add `http://localhost:8000`. Folio uses Google's popup token flow.
4. Open Folio **Settings**, paste the OAuth **client ID**, then select **Save Drive setup** and **Sync now**. Choose the Google account you intend to use for the journal. Use the same client ID and Google account on another device.

[Google OAuth token setup](https://developers.google.com/identity/oauth2/web/guides/use-token-model) · [Drive application-data folder](https://developers.google.com/workspace/drive/api/guides/appdata)

## How storage and sync work

- New transactions, edits and deletions are saved in the browser immediately, including offline after the app has loaded once. Keep the same browser profile and site address to access pending changes. After your first save, Folio asks the browser to keep its storage when the device runs low on space.
- While Folio is open, online and connected to Google, it uploads changes about eight seconds after your last edit. Google access tokens last about an hour and are held in memory, so after that, or after reopening Folio, select **Sync now** to reconnect. If a change waits more than a day, Folio shows a reminder. A closed app has no scheduled uploader.
- Folio writes changes to a private application-data folder in Google Drive. It reads back each uploaded file before removing the matching pending entries. Synced history is also kept on the device in IndexedDB, so it shows after reopening Folio and offline. On a new device, select **Refresh from Drive** once.
- Each upload adds a file to Drive. Once there are more than 30, the next sync writes their merged contents to one file, reads it back, then deletes the files it replaces.
- When two devices edit the same transaction, Folio applies the version with the latest edit timestamp. Synced deletions disappear from the journal and exports.
- Export transaction search results as CSV. In **Settings**, export all available real transactions across currencies as CSV or JSON.

## Updates

Installed copies of Folio keep working offline from a cached copy. When a new version has downloaded, Folio shows **A new version of Folio is ready** with a **Reload** button.

The service worker's cache version is a hash of the app files. After changing any file listed in `sw.js`, run this before committing:

```powershell
node scripts/stamp-version.mjs
```

Run the tests with Node.js 22 or later:

```powershell
node --test "tests/*.test.mjs"
```

GitHub Actions runs both checks on every push and fails if the version is out of date.

## Themes and privacy lock

You can select **System**, **Light**, **Dark** or **Ocean** in Settings. The reporting period defaults to the current calendar month, including February and leap years. Select an earlier month or **All time** when needed.

The optional **Privacy lock** requires a passphrase when reopening Folio and after five minutes without activity. It applies to the current browser or installed app. It hides the interface and does not encrypt browser storage or Drive archives. Remember your passphrase before enabling it. Clearing the site's browser storage also removes unsynced changes.
