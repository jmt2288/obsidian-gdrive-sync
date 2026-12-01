# Simple Google Drive Sync

A minimal Obsidian plugin to sync your vault with Google Drive on Desktop and Mobile (iOS/Android) using your own Google Cloud OAuth credentials.

## Features

- **Restricted access (`drive.file`):** Only accesses files it creates (`ObsidianVault` by default), never the rest of your Drive.
- **Local-only secrets:** OAuth credentials and tokens stay in `.obsidian/plugins/simple-gdrive-sync/data.json` and are never synced.
- **Safe sync:** Deletions go to Trash; conflicting edits are preserved as `Note (conflict YYYY-MM-DD HH-mm-ss).md`.
- **Desktop & mobile:** Zero runtime dependencies and no Node.js APIs. Syncs notes and attachments (including files over 4 MB).

## Setup

### 1. Create Google OAuth credentials
1. Open [Google Cloud Console](https://console.cloud.google.com/), create a project, and enable the **Google Drive API**.
2. Go to **OAuth consent screen** (or **Google Auth Platform**), choose **External**, add the `.../auth/drive.file` scope, and click **Publish App** *(keeps sign-in from expiring every 7 days; no Google verification needed for personal use)*.
3. Go to **Credentials → Create Credentials → OAuth client ID**, choose **TVs and Limited Input devices**, and copy your **Client ID** and **Client Secret**.

### 2. Install in Obsidian (via BRAT)
1. Install and enable **Obsidian42 - BRAT** from Community plugins.
2. Run **`BRAT: Add a beta plugin for testing`** from the Command Palette and enter:
   `https://github.com/jmt2288/obsidian-gdrive-sync`
3. Enable **Simple Google Drive Sync** in **Settings → Community plugins**.

### 3. Connect & Sync
1. Open **Settings → Simple Google Drive Sync** on each device.
2. Paste your **Client ID** and **Client Secret**, and use the same **Remote Google Drive folder** name on all devices.
3. Click **Sign in with Google**, open `google.com/device`, enter the code, and approve *(if Google shows an unverified-app warning, choose **Advanced → Go to [Your App]**)*.
4. Click **Sync now** (or the ribbon icon).

## Development

```bash
npm install
npm test
npm run build
```

Pushing a version tag (e.g. `1.0.0`) automatically builds and publishes a GitHub Release via GitHub Actions.
