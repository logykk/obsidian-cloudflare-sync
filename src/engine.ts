import { App, TFile } from "obsidian";
import { CloudflareClient, CloudflareSyncError, type RemoteChange } from "./client";
import {
    FILE_DOCUMENT_TYPE,
    MAX_SYNC_FILE_BYTES,
    META_DOCUMENT_ID,
    META_DOCUMENT_TYPE,
    META_VERSION,
    arrayBufferToBase64,
    base64ToArrayBuffer,
    conflictCopyPath,
    createSalt,
    decryptJson,
    deriveEncryptionKey,
    documentIdForPath,
    encryptJson,
    isRecord,
    isSyncablePath,
    sha256Hex,
} from "./helpers";
import type { CloudflareSyncData, ConnectionSettings, StoredFilePayload, SyncStatusSnapshot } from "./types";

interface EngineHost {
    readonly app: App;
    readonly getData: () => CloudflareSyncData;
    readonly saveData: () => Promise<void>;
    readonly notify: (message: string) => void;
    readonly onStatus: (status: SyncStatusSnapshot) => void;
}

interface LocalSnapshot {
    readonly hash: string;
    readonly mtime: number;
    readonly size: number;
}

interface RemoteEntry {
    readonly docId: string;
    readonly path: string;
    readonly rev: string;
    readonly hash: string;
    readonly mtime: number;
    readonly size: number;
    readonly deleted: boolean;
    readonly content?: string;
}

interface PushItem {
    readonly path: string;
    readonly expectedRev?: string;
    readonly deleted: boolean;
}

interface EncodedFileDocument {
    readonly doc: Record<string, unknown>;
    readonly hash: string;
    readonly mtime: number;
    readonly size: number;
}

const EMPTY_STATUS: SyncStatusSnapshot = {
    phase: "unconfigured",
    message: "Not connected",
    lastSyncAt: 0,
};

function isAbortError(error: unknown): boolean {
    return error instanceof DOMException && error.name === "AbortError";
}

function delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}

export class SyncEngine {
    private client: CloudflareClient | null = null;
    private encryptionKey: CryptoKey | null = null;
    private running = false;
    private lifetimeAbort: AbortController | null = null;
    private listenerAbort: AbortController | null = null;
    private syncPromise: Promise<void> | null = null;
    private pendingSync = false;
    private debounceTimer: number | null = null;
    private currentStatus: SyncStatusSnapshot = EMPTY_STATUS;
    private warnedOversize = new Set<string>();

    constructor(private readonly host: EngineHost) {}

    getStatus(): SyncStatusSnapshot {
        return this.currentStatus;
    }

    private setStatus(update: Partial<SyncStatusSnapshot>): void {
        this.currentStatus = { ...this.currentStatus, ...update };
        this.host.onStatus(this.currentStatus);
    }

    private get connection(): ConnectionSettings | null {
        return this.host.getData().connection;
    }

    private get state() {
        return this.host.getData().syncState;
    }

    async connect(connection: ConnectionSettings): Promise<void> {
        await this.stop();
        this.setStatus({
            phase: "connecting",
            message: "Connecting…",
            error: undefined,
        });
        try {
            await this.initialiseClient(connection);
        } catch (error) {
            this.handleError(error);
            throw error;
        }
    }

    private async initialiseClient(connection: ConnectionSettings): Promise<void> {
        const client = new CloudflareClient(connection);
        await client.ensureDatabase();
        const key = await this.ensureEncryption(client, connection.passphrase);
        this.client = client;
        this.encryptionKey = key;
        this.running = true;
        this.lifetimeAbort = new AbortController();
        await this.syncNow();
        if (this.host.getData().options.autoSync) this.startListener();
        else this.setStatus({ phase: "paused", message: "Sync paused" });
    }

    private async ensureEncryption(client: CloudflareClient, passphrase: string): Promise<CryptoKey> {
        if (!passphrase) throw new CloudflareSyncError("Enter an encryption password for this vault.");
        let meta = await client.getDocument(META_DOCUMENT_ID);
        if (!meta) {
            const salt = await createSalt();
            const key = await deriveEncryptionKey(passphrase, salt);
            const check = await encryptJson("cloudflare-sync", key);
            const created = {
                _id: META_DOCUMENT_ID,
                type: META_DOCUMENT_TYPE,
                version: META_VERSION,
                encrypted: true,
                salt,
                check,
            };
            try {
                await client.putDocument(created);
                return key;
            } catch (error) {
                if (!(error instanceof CloudflareSyncError) || error.status !== 409) throw error;
                meta = await client.getDocument(META_DOCUMENT_ID);
            }
        }
        if (!meta || meta.type !== META_DOCUMENT_TYPE || Number(meta.version) !== META_VERSION) {
            throw new CloudflareSyncError("The remote vault has incompatible sync settings.");
        }
        if (meta.encrypted !== true || typeof meta.salt !== "string" || !isRecord(meta.check)) {
            throw new CloudflareSyncError("The remote vault encryption settings do not match this plug-in.");
        }
        const iv = meta.check.iv;
        const ciphertext = meta.check.ciphertext;
        if (typeof iv !== "string" || typeof ciphertext !== "string") {
            throw new CloudflareSyncError("The remote vault encryption settings are damaged.");
        }
        const key = await deriveEncryptionKey(passphrase, meta.salt);
        try {
            const check = await decryptJson<string>(iv, ciphertext, key);
            if (check !== "cloudflare-sync") throw new Error("Unexpected check value.");
            return key;
        } catch {
            throw new CloudflareSyncError("Incorrect encryption password for this remote vault.");
        }
    }

    async stop(): Promise<void> {
        this.running = false;
        this.pendingSync = false;
        if (this.debounceTimer !== null) {
            window.clearTimeout(this.debounceTimer);
            this.debounceTimer = null;
        }
        this.listenerAbort?.abort();
        this.listenerAbort = null;
        this.lifetimeAbort?.abort();
        this.lifetimeAbort = null;
        const ongoing = this.syncPromise;
        if (ongoing) await ongoing.catch(() => undefined);
        this.client = null;
        this.encryptionKey = null;
        this.setStatus({
            phase: "unconfigured",
            message: "Not connected",
            error: undefined,
        });
    }

    async disconnect(): Promise<void> {
        await this.stop();
    }

    async setAutoSync(enabled: boolean): Promise<void> {
        this.host.getData().options.autoSync = enabled;
        await this.host.saveData();
        if (!this.running || !this.client) return;
        if (enabled) {
            this.setStatus({
                phase: "syncing",
                message: "Checking for changes…",
                error: undefined,
            });
            await this.syncNow();
            this.startListener();
        } else {
            this.listenerAbort?.abort();
            this.listenerAbort = null;
            this.setStatus({ phase: "paused", message: "Sync paused" });
        }
    }

    scheduleSync(delayMs = 700): void {
        if (!this.running || !this.client || !this.host.getData().options.autoSync) return;
        if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
        this.debounceTimer = window.setTimeout(() => {
            this.debounceTimer = null;
            void this.syncNow();
        }, delayMs);
    }

    async syncNow(): Promise<void> {
        if (!this.client || !this.encryptionKey) return;
        if (this.syncPromise) {
            this.pendingSync = true;
            return this.syncPromise;
        }
        const operation = (async () => {
            do {
                this.pendingSync = false;
                try {
                    this.setStatus({
                        phase: "syncing",
                        message: "Syncing…",
                        error: undefined,
                    });
                    await this.performSync();
                    this.setStatus({
                        phase: this.host.getData().options.autoSync ? "synced" : "paused",
                        message: this.host.getData().options.autoSync ? "All notes synced" : "Sync paused",
                        lastSyncAt: Date.now(),
                        error: undefined,
                    });
                } catch (error) {
                    if (isAbortError(error)) return;
                    this.handleError(error);
                    return;
                }
            } while (this.pendingSync && this.running);
        })();
        this.syncPromise = operation.finally(() => {
            this.syncPromise = null;
        });
        await this.syncPromise;
    }

    private handleError(error: unknown): void {
        if (isAbortError(error)) return;
        const message = error instanceof Error ? error.message : String(error);
        const offline =
            error instanceof CloudflareSyncError &&
            error.code === "network" &&
            typeof navigator !== "undefined" &&
            navigator.onLine === false;
        this.setStatus({
            phase: offline ? "offline" : "error",
            message: offline ? "Offline" : "Sync needs attention",
            error: message,
        });
        if (this.currentStatus.error !== message) this.host.notify(message);
    }

    private startListener(): void {
        if (!this.running || !this.client || !this.host.getData().options.autoSync) return;
        this.listenerAbort?.abort();
        const controller = new AbortController();
        this.listenerAbort = controller;
        void this.listen(controller.signal);
    }

    private async listen(signal: AbortSignal): Promise<void> {
        while (this.running && !signal.aborted && this.host.getData().options.autoSync && this.client) {
            try {
                const response = await this.client.waitForChanges(this.state.since, signal);
                if (signal.aborted) return;
                if (response.results.length > 0) await this.syncNow();
            } catch (error) {
                if (signal.aborted || isAbortError(error)) return;
                this.handleError(error);
                await delay(5_000);
            }
        }
    }

    private async decodeRemoteEntry(change: RemoteChange): Promise<RemoteEntry | undefined> {
        const doc = change.doc;
        if (!doc || doc.type !== FILE_DOCUMENT_TYPE || Number(doc.version) !== 1 || doc.encrypted !== true) return;
        if (!this.encryptionKey) throw new CloudflareSyncError("Encryption is not ready.");
        const iv = doc.iv;
        const ciphertext = doc.ciphertext;
        const rev = doc._rev;
        const docId = doc._id;
        if (
            typeof iv !== "string" ||
            typeof ciphertext !== "string" ||
            typeof rev !== "string" ||
            typeof docId !== "string"
        ) {
            return;
        }
        let payload: unknown;
        try {
            payload = await decryptJson(iv, ciphertext, this.encryptionKey);
        } catch {
            throw new CloudflareSyncError("Could not decrypt a remote note. Check the encryption password.");
        }
        if (!isRecord(payload) || typeof payload.path !== "string") return;
        const deleted = payload.deleted === true;
        const path = payload.path;
        const hash = typeof payload.hash === "string" ? payload.hash : "";
        const mtime = typeof payload.mtime === "number" ? payload.mtime : 0;
        const size = typeof payload.size === "number" ? payload.size : 0;
        const content = typeof payload.content === "string" ? payload.content : undefined;
        if (!isSyncablePath(path, this.host.app.vault.configDir)) return;
        if (!deleted && !content) return;
        return { docId, path, rev, hash, mtime, size, deleted, content };
    }

    private async fetchRemoteChanges(): Promise<{
        entries: Map<string, RemoteEntry>;
        lastSequence: number;
    }> {
        if (!this.client) return { entries: new Map(), lastSequence: this.state.since };
        const entries = new Map<string, RemoteEntry>();
        let cursor = this.state.since;
        let lastSequence = cursor;
        while (this.running && this.client) {
            const page = await this.client.changes(cursor, { limit: 100 });
            if (page.results.length === 0) break;
            for (const change of page.results) {
                lastSequence = Math.max(lastSequence, change.seq);
                const entry = await this.decodeRemoteEntry(change);
                if (entry) entries.set(entry.path, entry);
            }
            const pageEnd = page.results[page.results.length - 1].seq;
            if (pageEnd <= cursor) break;
            cursor = pageEnd;
            if (page.results.length < 100) break;
        }
        return { entries, lastSequence };
    }

    private async scanLocal(): Promise<Map<string, LocalSnapshot>> {
        const result = new Map<string, LocalSnapshot>();
        for (const file of this.host.app.vault.getFiles()) {
            if (!isSyncablePath(file.path, this.host.app.vault.configDir)) continue;
            if (file.stat.size > MAX_SYNC_FILE_BYTES) {
                if (!this.warnedOversize.has(file.path)) {
                    this.warnedOversize.add(file.path);
                    this.host.notify(`${file.path} is larger than 10 MB and was not synced.`);
                }
                continue;
            }
            const baseline = this.state.files[file.path];
            if (
                baseline &&
                !baseline.deleted &&
                baseline.mtime === file.stat.mtime &&
                baseline.size === file.stat.size &&
                baseline.hash
            ) {
                result.set(file.path, {
                    hash: baseline.hash,
                    mtime: baseline.mtime,
                    size: baseline.size,
                });
                continue;
            }
            const data = await this.host.app.vault.readBinary(file);
            result.set(file.path, {
                hash: await sha256Hex(data),
                mtime: file.stat.mtime,
                size: file.stat.size,
            });
        }
        return result;
    }

    private getLocalFile(path: string): TFile | null {
        const item = this.host.app.vault.getAbstractFileByPath(path);
        return item instanceof TFile ? item : null;
    }

    private async ensureParentFolder(path: string): Promise<void> {
        const parts = path.split("/");
        parts.pop();
        let current = "";
        for (const part of parts) {
            current = current ? `${current}/${part}` : part;
            const existing = this.host.app.vault.getAbstractFileByPath(current);
            if (!existing) await this.host.app.vault.createFolder(current);
        }
    }

    private async writeLocalFile(path: string, contentBase64: string): Promise<{ mtime: number; size: number }> {
        const data = base64ToArrayBuffer(contentBase64);
        const existing = this.getLocalFile(path);
        if (existing) {
            await this.host.app.vault.modifyBinary(existing, data);
        } else {
            await this.ensureParentFolder(path);
            await this.host.app.vault.createBinary(path, data);
        }
        const stat = await this.host.app.vault.adapter.stat(path);
        return {
            mtime: stat?.mtime ?? Date.now(),
            size: stat?.size ?? data.byteLength,
        };
    }

    private async deleteLocalFile(path: string): Promise<void> {
        const file = this.getLocalFile(path);
        if (file) await this.host.app.fileManager.trashFile(file);
    }

    private conflictPath(path: string): string {
        const exists = (candidate: string) =>
            Boolean(this.host.app.vault.getAbstractFileByPath(candidate)) || Boolean(this.state.files[candidate]);
        return conflictCopyPath(path, new Date(), exists);
    }

    private async performSync(): Promise<void> {
        if (!this.client || !this.encryptionKey || !this.connection) return;
        const { entries: remoteEntries, lastSequence } = await this.fetchRemoteChanges();
        const local = await this.scanLocal();
        const pushItems: PushItem[] = [];
        const conflicts: string[] = [];
        const allPaths = new Set<string>([...local.keys(), ...Object.keys(this.state.files), ...remoteEntries.keys()]);

        for (const path of [...allPaths].sort()) {
            const base = this.state.files[path];
            const localEntry = local.get(path);
            const hasLocal = Boolean(localEntry);
            const basePresent = Boolean(base && !base.deleted);
            const localChanged =
                hasLocal !== basePresent || (hasLocal && Boolean(base && localEntry?.hash !== base.hash));
            const remoteEntry = remoteEntries.get(path);
            if (!remoteEntry) {
                if (!localChanged) continue;
                if (hasLocal) {
                    pushItems.push({ path, expectedRev: base?.rev, deleted: false });
                } else if (base?.rev && !base.deleted) {
                    pushItems.push({ path, expectedRev: base.rev, deleted: true });
                }
                continue;
            }

            if (!localChanged) {
                if (remoteEntry.deleted) {
                    if (hasLocal) await this.deleteLocalFile(path);
                    this.state.files[path] = {
                        hash: "",
                        rev: remoteEntry.rev,
                        mtime: 0,
                        size: 0,
                        deleted: true,
                    };
                } else {
                    const content = remoteEntry.content;
                    if (!content) continue;
                    if (hasLocal && localEntry?.hash === remoteEntry.hash) {
                        this.state.files[path] = {
                            hash: remoteEntry.hash,
                            rev: remoteEntry.rev,
                            mtime: localEntry.mtime,
                            size: localEntry.size,
                        };
                    } else {
                        const stat = await this.writeLocalFile(path, content);
                        this.state.files[path] = {
                            hash: remoteEntry.hash,
                            rev: remoteEntry.rev,
                            mtime: stat.mtime,
                            size: stat.size,
                        };
                    }
                }
                continue;
            }

            if (!hasLocal && remoteEntry.deleted) {
                this.state.files[path] = {
                    hash: "",
                    rev: remoteEntry.rev,
                    mtime: 0,
                    size: 0,
                    deleted: true,
                };
                continue;
            }
            if (hasLocal && !remoteEntry.deleted && localEntry?.hash === remoteEntry.hash) {
                this.state.files[path] = {
                    hash: localEntry.hash,
                    rev: remoteEntry.rev,
                    mtime: localEntry.mtime,
                    size: localEntry.size,
                };
                continue;
            }
            if (hasLocal && remoteEntry.deleted) {
                pushItems.push({ path, expectedRev: remoteEntry.rev, deleted: false });
                continue;
            }
            if (!hasLocal && !remoteEntry.deleted) {
                const content = remoteEntry.content;
                if (!content) continue;
                const stat = await this.writeLocalFile(path, content);
                this.state.files[path] = {
                    hash: remoteEntry.hash,
                    rev: remoteEntry.rev,
                    mtime: stat.mtime,
                    size: stat.size,
                };
                continue;
            }

            // Both sides changed the same file. Preserve the remote version as a conflict copy,
            // keep the local editing file in place, and upload both versions.
            const conflictPath = this.conflictPath(path);
            const content = remoteEntry.content;
            if (!content) continue;
            const stat = await this.writeLocalFile(conflictPath, content);
            this.state.files[conflictPath] = {
                hash: remoteEntry.hash,
                rev: "",
                mtime: stat.mtime,
                size: stat.size,
            };
            conflicts.push(conflictPath);
            pushItems.push({ path: conflictPath, deleted: false });
            pushItems.push({ path, expectedRev: remoteEntry.rev, deleted: false });
        }

        this.state.since = Math.max(this.state.since, lastSequence);
        await this.host.saveData();
        await this.pushItems(pushItems);
        if (conflicts.length === 1) this.host.notify(`Saved a conflicting version as ${conflicts[0]}`);
        else if (conflicts.length > 1)
            this.host.notify(`Saved ${conflicts.length} conflicting versions as separate copies.`);
    }

    private async encodeFileDocument(
        path: string,
        deleted: boolean,
        expectedRev: string | undefined
    ): Promise<EncodedFileDocument | null> {
        if (!this.encryptionKey || !this.connection) return null;
        const docId = await documentIdForPath(path);
        if (deleted) {
            const payload: StoredFilePayload = {
                path,
                hash: "",
                mtime: Date.now(),
                size: 0,
                deleted: true,
                deviceId: this.state.deviceId,
            };
            const encrypted = await encryptJson(payload, this.encryptionKey);
            return {
                doc: {
                    _id: docId,
                    ...(expectedRev ? { _rev: expectedRev } : {}),
                    type: FILE_DOCUMENT_TYPE,
                    version: 1,
                    encrypted: true,
                    ...encrypted,
                },
                hash: "",
                mtime: 0,
                size: 0,
            };
        }

        const file = this.getLocalFile(path);
        if (!file) return null;
        const data = await this.host.app.vault.readBinary(file);
        const hash = await sha256Hex(data);
        const payload: StoredFilePayload = {
            path,
            hash,
            mtime: file.stat.mtime,
            size: data.byteLength,
            deleted: false,
            content: arrayBufferToBase64(data),
            deviceId: this.state.deviceId,
        };
        const encrypted = await encryptJson(payload, this.encryptionKey);
        return {
            doc: {
                _id: docId,
                ...(expectedRev ? { _rev: expectedRev } : {}),
                type: FILE_DOCUMENT_TYPE,
                version: 1,
                encrypted: true,
                ...encrypted,
            },
            hash,
            mtime: file.stat.mtime,
            size: data.byteLength,
        };
    }

    private async pushItems(items: PushItem[]): Promise<void> {
        if (!this.client || items.length === 0) return;
        const batch: Array<{
            item: PushItem;
            encoded: EncodedFileDocument;
            bytes: number;
        }> = [];
        const batches: Array<typeof batch> = [];
        let currentBytes = 0;
        for (const item of items) {
            const encoded = await this.encodeFileDocument(item.path, item.deleted, item.expectedRev);
            if (!encoded) continue;
            const bytes = new TextEncoder().encode(JSON.stringify(encoded.doc)).byteLength;
            if (batch.length > 0 && (batch.length >= 50 || currentBytes + bytes > 3 * 1024 * 1024)) {
                batches.push(batch.splice(0, batch.length));
                currentBytes = 0;
            }
            batch.push({ item, encoded, bytes });
            currentBytes += bytes;
        }
        if (batch.length > 0) batches.push(batch);

        for (const chunk of batches) {
            const responses = await this.client.bulkDocs(chunk.map((entry) => entry.encoded.doc));
            for (let index = 0; index < chunk.length; index++) {
                const entry = chunk[index];
                const response = responses[index];
                if (!response) throw new CloudflareSyncError("Cloudflare omitted a save result.");
                if (response.error) {
                    if (response.status === 409 || response.error === "conflict") {
                        this.pendingSync = true;
                        continue;
                    }
                    throw new CloudflareSyncError(response.reason ?? response.error);
                }
                if (!response.rev) throw new CloudflareSyncError("Cloudflare did not return a revision.");
                this.state.files[entry.item.path] = entry.item.deleted
                    ? { hash: "", rev: response.rev, mtime: 0, size: 0, deleted: true }
                    : {
                          hash: entry.encoded.hash,
                          rev: response.rev,
                          mtime: entry.encoded.mtime,
                          size: entry.encoded.size,
                      };
            }
            await this.host.saveData();
        }
    }
}
