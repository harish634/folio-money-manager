# Folio Money Manager

Folio is an installable personal spending journal for Android and iPhone. It runs from a static website and uses your Google Drive for archived transactions.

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
2. Configure Google Auth Platform branding and audience. If the project is external and in Testing, add your Google account under **Test users**.
3. Create an OAuth client with application type **Web application**. In **Authorized JavaScript origins**, add your GitHub Pages origin, for example `https://YOUR-USERNAME.github.io`. Origins exclude the repository path. For local previews, also add `http://localhost:8000`. Folio uses Google's popup token flow.
4. Open Folio **Settings**, paste the OAuth **client ID**, then select **Save Drive setup** and **Sync now**. Choose the Google account you intend to use for the journal. Use the same client ID and Google account on another device.

[Google OAuth token setup](https://developers.google.com/identity/oauth2/web/guides/use-token-model) · [Drive application-data folder](https://developers.google.com/workspace/drive/api/guides/appdata)

## How storage and weekly sync work

- New transactions, edits and deletions are saved in the browser immediately, including offline after the app has loaded once. Keep the same browser profile and site address to access pending changes.
- Folio checks whether a sync is due seven days after the last upload, or on the first authorized session with pending changes. An automatic upload requires the app to be open, online and authorized. Use **Sync now** for the first upload, for an early upload, or when Folio asks you to reconnect Google. Google access tokens are held in memory, so reopening Folio may require a click to authorize again. A closed app has no scheduled uploader.
- Folio writes changes to a private application-data folder in Google Drive. It reads back the uploaded batch before deleting the corresponding local entries. Archived transactions stay visible during the current session and are available again via **Open Drive history** after reopening. Offline after a restart, you can see the local changes that are still pending.
- When two devices edit the same transaction, Folio applies the version with the latest edit timestamp. Synced deletions disappear from the journal and exports. Older archive batches stay in Drive.
- Export transaction search results as CSV. In **Settings**, export all available real transactions across currencies as CSV or JSON. Load Drive history first for a complete export.

## Test automatic sync and set a privacy lock

1. Add a small test transaction and choose **Settings → Start automatic sync test**. Authorize Google Drive if asked.
2. Keep Folio open and online. In 20 seconds the automatic scheduler treats the sync as due and uploads your pending changes. The test uses the same archive and cleanup path as weekly sync.
3. Check the result and pending count in Settings. Reopen Folio and choose **Open Drive history** to confirm recovery.

You can select **System**, **Light**, **Dark** or **Ocean** in Settings. The reporting period defaults to the current calendar month, including February and leap years. Select an earlier month or **All time** when needed.

The optional **Privacy lock** requires a passphrase when reopening Folio and after five minutes without activity. It applies to the current browser or installed app. It hides the interface and does not encrypt browser storage or Drive archives. Remember your passphrase before enabling it. Clearing the site's browser storage also removes unsynced changes.
