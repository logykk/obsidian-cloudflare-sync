# Cloudflare Sync Worker backend

This directory contains the complete Cloudflare backend for the **Cloudflare Sync** Obsidian plug-in. It consists of one Worker, one SQLite-backed Durable Object per Vault database, and an R2 bucket for encrypted document bodies.

## What it provides

- Basic authentication for the Obsidian plug-in and other compatible clients.
- CORS for Obsidian desktop and mobile origins.
- Encrypted document storage with automatic database creation.
- A CouchDB-compatible HTTP surface for PouchDB clients, including changes feeds, bulk operations, revision conflict detection, compaction, and selectors.
- Real-time long-poll notifications through Durable Objects.
- R2 storage for document bodies, keeping Durable Object SQLite focused on revision and coordination metadata.

## Requirements

- A Cloudflare account with Workers and R2 enabled.
- Node.js 22 or later.
- A Cloudflare login for Wrangler, configured with `npx wrangler login`.
- A strong password for the Worker's Basic authentication.

R2 has a usage-based subscription. The Standard storage free allowance is normally sufficient for a personal Vault. Check the current Cloudflare pricing and limits before deploying.

## Deploy

Run the following commands from this `scripts/worker/` directory.

1. Install the Worker dependencies.

    ```sh
    npm install
    ```

2. Authenticate Wrangler.

    ```sh
    npx wrangler login
    ```

3. Create the R2 bucket named in `wrangler.jsonc`.

    ```sh
    npx wrangler r2 bucket create cloudflare-sync-notes
    ```

    If another bucket name is required, update `r2_buckets[0].bucket_name` in `wrangler.jsonc` before deploying.

4. Set the Worker password as a secret. Wrangler prompts for the value without writing it into the repository.

    ```sh
    npx wrangler secret put SYNC_PASSWORD
    ```

5. Review the non-secret variables in `wrangler.jsonc`.

    | Variable          | Default                                         | Purpose                                                                                        |
    | ----------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------- |
    | `SYNC_USERNAME`   | `sync`                                          | Username used by the plug-in.                                                                  |
    | `ALLOWED_ORIGINS` | Obsidian desktop, mobile, and localhost origins | Browser origins allowed to make cross-origin requests. Localhost on any port is also accepted. |

    The default Worker name is `cloudflare-sync-worker`. Change `name` in `wrangler.jsonc` if you prefer another `workers.dev` address.

6. Deploy.

    ```sh
    npm run deploy
    ```

    Wrangler prints the public HTTPS address, such as `https://cloudflare-sync-worker.<subdomain>.workers.dev`.

7. Verify the deployment.

    ```sh
    curl https://cloudflare-sync-worker.<subdomain>.workers.dev/healthz
    ```

    The health endpoint returns `{"ok":true}` without exposing Vault data.

## Connect the Obsidian plug-in

Open **Settings → Cloudflare Sync** in Obsidian and enter:

| Field               | Value                                                                   |
| ------------------- | ----------------------------------------------------------------------- |
| Worker URL          | The HTTPS address printed by Wrangler.                                  |
| Username            | `sync`, or the value of `SYNC_USERNAME`.                                |
| Worker password     | The value stored in `SYNC_PASSWORD`.                                    |
| Vault name          | A lowercase name such as `my-vault`. Use the same name on every device. |
| Encryption password | A separate long password. Use the same password on every device.        |

The Worker creates the Vault database automatically when the plug-in first connects. The plug-in encrypts file contents before sending them to the Worker.

## Local development

Create a `scripts/worker/.dev.vars` file for local development. It is ignored by Git.

```dotenv
SYNC_PASSWORD=local-development-password
```

Start the local Workers runtime and simulated R2 bucket.

```sh
npm run dev
```

The local address defaults to `http://127.0.0.1:8787`.

Run the checks.

```sh
npm run check
npm test
npm run test:integration
```

The integration test starts Wrangler locally and checks authentication, CORS, live PouchDB replication, selectors, compaction, and persistence across a Worker restart.

## Configuration reference

`wrangler.jsonc` declares:

- `VAULT`: the `VaultDatabase` Durable Object class using SQLite storage.
- `NOTES`: the R2 bucket binding used for document bodies.
- `SYNC_USERNAME` and `ALLOWED_ORIGINS`: non-secret environment variables.
- `SYNC_PASSWORD`: a required secret supplied with `wrangler secret put`.
- Workers Logs and sampled traces for troubleshooting.

After changing bindings or variables, regenerate the binding types.

```sh
npm run types
```

Do not commit `.dev.vars` or Cloudflare API credentials.

## How it works

Each Vault database name is mapped to one `VaultDatabase` Durable Object. The object stores document identifiers, revision metadata, change ordering, and checkpoints in SQLite. Document bodies are written to immutable R2 packs. This separates small strongly consistent coordination state from larger note and attachment payloads.

Changing a database name creates an independent sync database. Damaging or deleting a database affects only that Vault.
