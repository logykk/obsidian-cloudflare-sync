import assert from "node:assert/strict";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const PouchDB = require("pouchdb-core");
PouchDB.plugin(require("pouchdb-adapter-memory"))
    .plugin(require("pouchdb-adapter-http"))
    .plugin(require("pouchdb-replication"))
    .plugin(require("pouchdb-find"));

const appDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wranglerBinary = path.resolve(appDirectory, "node_modules/.bin/wrangler");
const username = "sync";
const password = "integration-test-password";
const basicAuthorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

interface StartedWorker {
    readonly child: ChildProcessByStdio<null, Readable, Readable>;
    readonly baseUrl: string;
    readonly output: () => string;
}

async function freePort(): Promise<number> {
    return await new Promise<number>((resolve, reject) => {
        const server = net.createServer();
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            const port = typeof address === "object" && address ? address.port : 0;
            server.close(() => resolve(port));
        });
    });
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, description: string): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            if (await check()) return;
        } catch {
            // Retry until the bounded deadline.
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out while waiting for ${description}.`);
}

async function stopWorker(worker: StartedWorker): Promise<void> {
    if (worker.child.exitCode !== null) return;
    worker.child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
            worker.child.kill("SIGKILL");
            resolve();
        }, 5000);
        worker.child.once("exit", () => {
            clearTimeout(timer);
            resolve();
        });
    });
}

async function startWorker(persistDirectory: string, tempRoot: string, port?: number): Promise<StartedWorker> {
    const selectedPort = port ?? (await freePort());
    const child = spawn(
        wranglerBinary,
        [
            "dev",
            "--port",
            String(selectedPort),
            "--ip",
            "127.0.0.1",
            "--persist-to",
            persistDirectory,
            "--show-interactive-dev-session=false",
        ],
        {
            cwd: appDirectory,
            env: {
                ...process.env,
                HOME: path.join(tempRoot, "home"),
                XDG_CONFIG_HOME: path.join(tempRoot, "config"),
                WRANGLER_LOG_PATH: path.join(tempRoot, `wrangler-${Date.now()}.log`),
                WRANGLER_SEND_METRICS: "false",
                WRANGLER_HIDE_BANNER: "true",
                SYNC_PASSWORD: password,
            },
            stdio: ["ignore", "pipe", "pipe"],
        }
    );
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
        output += chunk.toString();
    });
    const baseUrl = `http://127.0.0.1:${selectedPort}`;
    await waitFor(
        async () => {
            if (child.exitCode !== null) {
                throw new Error(`Wrangler exited early with code ${child.exitCode}.\n${output}`);
            }
            const response = await fetch(`${baseUrl}/healthz`);
            return response.status === 200;
        },
        45_000,
        "the local Workers runtime"
    );
    return { child, baseUrl, output: () => output };
}

function remoteUrl(baseUrl: string, databaseName: string): string {
    return `http://${username}:${password}@${baseUrl.slice("http://".length)}/${databaseName}`;
}

function paused(replication: NodeJS.EventEmitter): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for replication to pause.")), 10_000);
        replication.once("paused", () => {
            clearTimeout(timer);
            resolve();
        });
        replication.once("error", (error: unknown) => {
            clearTimeout(timer);
            reject(error instanceof Error ? error : new Error(String(error)));
        });
    });
}

async function waitForDocument(
    database: { get(id: string): Promise<{ _id: string; [key: string]: unknown }> },
    id: string,
    predicate: (document: { _id: string; [key: string]: unknown }) => boolean
): Promise<{ _id: string; [key: string]: unknown }> {
    let found: { _id: string; [key: string]: unknown } | undefined;
    await waitFor(
        async () => {
            try {
                const document = await database.get(id);
                if (!predicate(document)) return false;
                found = document;
                return true;
            } catch (error) {
                if ((error as { status?: number }).status === 404) return false;
                throw error;
            }
        },
        10_000,
        `document ${id}`
    );
    assert.ok(found);
    return found;
}

async function verifyHttpContract(baseUrl: string): Promise<void> {
    console.log("Checking authentication, CORS, and CouchDB directory endpoints");
    const unauthorized = await fetch(`${baseUrl}/`);
    assert.equal(unauthorized.status, 401);
    assert.deepEqual(await unauthorized.json(), {
        error: "unauthorized",
        reason: "Authentication is required.",
    });

    const badPassword = await fetch(`${baseUrl}/`, {
        headers: { Authorization: `Basic ${Buffer.from(`${username}:wrong`).toString("base64")}` },
    });
    assert.equal(badPassword.status, 401);

    const preflight = await fetch(`${baseUrl}/contract`, {
        method: "OPTIONS",
        headers: {
            Origin: "capacitor://localhost",
            "Access-Control-Request-Headers": "authorization,content-type",
        },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "capacitor://localhost");
    assert.equal(preflight.headers.get("access-control-allow-credentials"), "true");

    const root = await fetch(`${baseUrl}/`, { headers: { Authorization: basicAuthorization } });
    assert.equal(root.status, 200);
    assert.equal(((await root.json()) as { couchdb?: string }).couchdb, "Welcome");

    const config = await fetch(`${baseUrl}/_node/_local/_config`, {
        headers: { Authorization: basicAuthorization, Origin: "app://obsidian.md" },
    });
    assert.equal(config.status, 200);
    assert.equal(config.headers.get("access-control-allow-origin"), "app://obsidian.md");
    assert.equal(config.headers.get("access-control-allow-credentials"), "true");
    assert.match(config.headers.get("server") ?? "", /^CouchDB\/3\.4\.1/);
    const configBody = (await config.json()) as { admins: Record<string, string>; chttpd: Record<string, string> };
    assert.ok(configBody.admins[username]);
    assert.equal(configBody.chttpd.require_valid_user, "true");
}

async function verifyLiveReplication(baseUrl: string, stamp: string): Promise<void> {
    console.log("Checking live PouchDB replication in both directions");
    const databaseName = `live-${stamp}`;
    const remote = new PouchDB(remoteUrl(baseUrl, databaseName));
    const localA = new PouchDB(`test-a-${databaseName}`, { adapter: "memory" });
    const localB = new PouchDB(`test-b-${databaseName}`, { adapter: "memory" });
    const syncA = localA.sync(remote, { live: true, retry: true, heartbeat: 30_000 });
    const syncB = localB.sync(remote, { live: true, retry: true, heartbeat: 30_000 });
    try {
        await Promise.all([paused(syncA), paused(syncB)]);
        await localA.put({ _id: "note-1", type: "plain", body: "from A" });
        await waitForDocument(localB, "note-1", (document) => document.body === "from A");

        const fromB = (await localB.get("note-1")) as { _id: string; _rev: string; type: string; body: string };
        await localB.put({ ...fromB, body: "from B" });
        await waitForDocument(localA, "note-1", (document) => document.body === "from B");

        const info = await remote.info();
        assert.equal(info.doc_count, 1);
        assert.ok((info.sizes?.file ?? 0) > 0);

        const current = (await remote.get("note-1")) as { _id: string; _rev: string };
        await remote.remove(current);
        await waitFor(
            async () => {
                try {
                    await localB.get("note-1");
                    return false;
                } catch (error) {
                    return (error as { status?: number }).status === 404;
                }
            },
            10_000,
            "the deletion to replicate"
        );
    } finally {
        syncA.cancel();
        syncB.cancel();
        await Promise.all([localA.close(), localB.close(), remote.close()]);
    }
}

async function verifyFindAndCompaction(baseUrl: string, stamp: string): Promise<void> {
    console.log("Checking Mango selectors, filtered changes, and compaction");
    const databaseName = `query-${stamp}`;
    const database = new PouchDB(remoteUrl(baseUrl, databaseName));
    try {
        await database.bulkDocs([
            { _id: "a", type: "leaf" },
            { _id: "h:a", type: "leaf" },
            { _id: "manifest", type: "plain" },
            { _id: "h;x", type: "leaf" },
        ]);
        const lessThan = await database.find({ selector: { _id: { $lt: "h:" }, type: "leaf" } });
        const greaterThan = await database.find({ selector: { _id: { $gt: "h;" }, type: "leaf" } });
        assert.deepEqual(
            lessThan.docs.map((document: { _id: string }) => document._id),
            ["a"]
        );
        assert.deepEqual(
            greaterThan.docs.map((document: { _id: string }) => document._id),
            ["h;x"]
        );

        const filtered = await database.changes({
            since: 0,
            filter: "_selector",
            selector: { type: { $ne: "leaf" } },
            include_docs: true,
        });
        assert.equal(filtered.results.length, 1);
        assert.equal((filtered.results[0] as { id?: string; doc?: { type?: string } }).id, "manifest");

        let current = await database.put({ _id: "versioned", type: "plain", value: 1 });
        const firstRevision = current.rev;
        for (let value = 2; value <= 4; value++) {
            const existing = (await database.get("versioned")) as { _id: string; _rev: string };
            current = await database.put({ ...existing, value });
        }
        const before = await database.info();
        await database.compact({ interval: 50 });
        const after = await database.info();
        assert.ok((after.sizes?.file ?? 0) < (before.sizes?.file ?? 0));
        await assert.rejects(database.get("versioned", { rev: firstRevision }), (error: { status?: number }) => {
            return error.status === 404;
        });
        assert.equal((await database.get("versioned")).value, 4);
    } finally {
        await database.close();
    }
}

async function verifyRestartPersistence(
    firstWorker: StartedWorker,
    startWorkerOnPersistedState: () => Promise<StartedWorker>,
    stamp: string
): Promise<StartedWorker> {
    console.log("Checking persistence across a full Worker restart");
    const databaseName = `persist-${stamp}`;
    let remote = new PouchDB(remoteUrl(firstWorker.baseUrl, databaseName));
    const put = await remote.put({ _id: "persisted-note", type: "plain", value: "survives restart" });
    await remote.close();
    await stopWorker(firstWorker);
    const restarted = await startWorkerOnPersistedState();
    remote = new PouchDB(remoteUrl(restarted.baseUrl, databaseName));
    try {
        const document = await remote.get("persisted-note");
        assert.equal(document.value, "survives restart");
        assert.equal(document._rev, put.rev);
    } finally {
        await remote.close();
    }
    return restarted;
}

async function main(): Promise<void> {
    const stamp = `${Date.now()}-${process.pid}`;
    const tempRoot = path.join(appDirectory, "test", ".tmp", `integration-${stamp}`);
    const persistDirectory = path.join(tempRoot, "state");
    await mkdir(tempRoot, { recursive: true });
    let worker = await startWorker(persistDirectory, tempRoot);
    let succeeded = false;
    try {
        await verifyHttpContract(worker.baseUrl);
        await verifyLiveReplication(worker.baseUrl, stamp);
        await verifyFindAndCompaction(worker.baseUrl, stamp);
        worker = await verifyRestartPersistence(worker, () => startWorker(persistDirectory, tempRoot), stamp);
        succeeded = true;
        console.log("Cloudflare Worker integration checks passed.");
    } finally {
        await stopWorker(worker);
        if (succeeded) {
            await rm(tempRoot, { recursive: true, force: true });
        } else {
            console.error(`Integration state kept for inspection at ${tempRoot}`);
        }
    }
}

await main();
