# Cloudflare Sync for Obsidian

Cloudflare Sync is a small Obsidian plug-in for simple, automatic, encrypted vault synchronisation through a Cloudflare Worker.

It focuses on a short setup flow and one clear status panel instead of exposing database administration or synchronisation internals.

## Features

- One connection form for Worker URL, account credentials, Vault name, and encryption password.
- Automatic continuous synchronisation while Obsidian is open.
- One settings card showing connection state, last sync time, and errors.
- **Sync now**, **Pause sync**, and **Resume sync** controls.
- Status bar item and command palette actions.
- AES-256-GCM encryption on the device before upload.
- One encrypted document per Vault file.
- Conflict preservation through `(conflict YYYY-MM-DD HHmmss)` copies.
- Excludes the Obsidian configuration folder, `.trash`, `.git`, and files larger than 10 MB.

## Requirements

The plug-in connects to the Cloudflare Worker backend included in [`scripts/worker/`](scripts/worker/README.md). Deploy that Worker to your Cloudflare account and configure its HTTPS address in the plug-in.

You need the deployed Worker URL, its Basic authentication username and password, a lowercase Vault name, and an encryption password. Use the same Vault name and encryption password on each device.

## Deploy the Worker backend

The complete Worker, Durable Object, and R2 backend is included in this repository under [`scripts/worker/`](scripts/worker/README.md).

```sh
cd scripts/worker
npm install
npx wrangler login
npx wrangler r2 bucket create cloudflare-sync-notes
npx wrangler secret put SYNC_PASSWORD
npm run deploy
```

Wrangler prints the Worker URL. Use that URL, the username `sync`, the password stored in `SYNC_PASSWORD`, and a Vault name and encryption password in the plug-in connection form. See [`scripts/worker/README.md`](scripts/worker/README.md) for configuration details, local development, and the full deployment reference.

## Install

Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub release and place them in:

```text
<vault>/.obsidian/plugins/cloudflare-sync/
```

Restart Obsidian, open **Settings → Community plugins**, and enable **Cloudflare Sync**. The plug-in opens its connection settings automatically when no account is configured.

The same files are available in this repository root for manual installation.

## Development

```sh
npm install
npm run check
npm test
npm run build
```

`npm run build` produces `main.js` in the repository root. The standalone Worker has its own package and lockfile under `scripts/worker/`. Keeping it in `scripts/` tells Obsidian's automated review to scan only the plug-in source.

## Security and limitations

The Worker password and encryption password are stored in `.obsidian/plugins/cloudflare-sync/data.json`. Keep Vault configuration backups private.

File contents are encrypted with AES-256-GCM before upload. The Worker URL, account username, and sync timings remain visible to the Cloudflare service. The current version skips files larger than 10 MB and does not synchronise Obsidian configuration, plugins, themes, or snippets.

### Vault file enumeration

Cloudflare Sync lists every file path in the Vault with Obsidian's `Vault.getFiles()` API. This is required to discover new files, detect local changes, and notice deletions. The plug-in skips the Obsidian configuration folder, `.trash`, `.git`, and files larger than 10 MB. It reads file contents only for the remaining files, encrypts them on the device, and never sends encryption passwords or plaintext note contents to Cloudflare.

This plug-in is not affiliated with Obsidian or Cloudflare.
