import { DurableObject } from "cloudflare:workers";
import {
    attachmentValue,
    chooseWinningRevision,
    compileMetadataSelector,
    extractDocumentType,
    extractStoredBody,
    formatDocument,
    isJsonObject,
    leafRevisions,
    parseRevision,
    revisionAncestors,
    storedDocumentSize,
    type JsonObject,
} from "./protocol";

export interface CouchResponse<T = unknown> {
    readonly status: number;
    readonly body: T;
}

// Durable Object RPC's recursive Serializable<T> check cannot resolve the
// recursive JSON value type at arbitrary depth. Public RPC bodies therefore
// use this shallow JSON boundary type; validation happens before storage.
export type RpcJsonObject = { [key: string]: string | number | boolean | null | object };

export interface ApiErrorBody {
    readonly error: string;
    readonly reason: string;
}

export interface DatabaseInfo {
    readonly db_name: string;
    readonly doc_count: number;
    readonly doc_del_count: number;
    readonly update_seq: number;
    readonly purge_seq: number;
    readonly compact_running: boolean;
    readonly sizes: { readonly active: number; readonly external: number; readonly file: number };
    readonly disk_format_version: number;
    readonly committed_update_seq: number;
    readonly instance_start_time: string;
    readonly uuid: string;
}

export interface RevisionRef {
    readonly id: string;
    readonly rev?: string;
}

export interface HydrationOptions {
    readonly revs?: boolean;
    readonly revsInfo?: boolean;
    readonly conflicts?: boolean;
    readonly attachments?: boolean;
}

export interface GetDocumentOptions extends HydrationOptions {
    readonly rev?: string;
    readonly openRevs?: "all" | readonly string[];
}

export interface AllDocsOptions {
    readonly keys?: readonly string[];
    readonly key?: string;
    readonly startkey?: string;
    readonly endkey?: string;
    readonly descending?: boolean;
    readonly inclusiveEnd?: boolean;
    readonly limit?: number;
    readonly skip?: number;
    readonly updateSeq?: boolean;
}

export interface AllDocsRow {
    readonly id?: string;
    readonly key: string;
    readonly value?: { readonly rev: string; readonly deleted?: true };
    readonly error?: "not_found";
}

export interface AllDocsMetaResult {
    readonly total_rows: number;
    readonly offset: number;
    readonly rows: AllDocsRow[];
    readonly update_seq?: number;
}

export interface ChangesOptions {
    readonly since?: number | "now";
    readonly limit?: number;
    readonly style?: "all_docs" | "main_only";
    readonly docIds?: readonly string[];
    readonly selector?: JsonObject;
    readonly timeoutMs?: number;
}

export interface ChangeRow {
    readonly seq: number;
    readonly id: string;
    readonly changes: ReadonlyArray<{ readonly rev: string }>;
    readonly deleted?: true;
}

export interface ChangesResult {
    readonly results: ChangeRow[];
    readonly last_seq: number;
    readonly pending: number;
}

export interface FindMetadataOptions {
    readonly selector: JsonObject;
    readonly fields?: readonly string[];
    readonly limit?: number;
    readonly skip?: number;
    readonly sortDescending?: boolean;
}

export interface IndexDefinition {
    readonly ddoc: string;
    readonly name: string;
    readonly type: string;
    readonly def: JsonObject;
}

type JsonPrimitive = string | number | boolean | null;

interface StoredState {
    update_seq: number;
    storage_bytes: number;
    doc_count: number;
    doc_del_count: number;
    revs_limit: number;
}

interface DocumentRow {
    doc_id: string;
    winning_rev: string;
    deleted: number;
    seq: number;
    type: string | null;
    updated_at: number;
}

interface RevisionRow {
    doc_id: string;
    rev: string;
    generation: number;
    parent_rev: string | null;
    deleted: number;
    available: number;
    r2_key: string | null;
    r2_member: number | null;
    body_bytes: number;
    type: string | null;
}

interface PackEntry {
    readonly id: string;
    readonly rev: string;
    readonly body: JsonObject;
}

interface StoredPack {
    readonly version: 1;
    readonly entries: readonly PackEntry[];
}

interface LoadedDocument {
    readonly id: string;
    row: DocumentRow | undefined;
    readonly revisions: Map<string, RevisionRow>;
}

interface PendingPackEntry {
    readonly revision: RevisionRow;
    readonly body: JsonObject;
    readonly bytes: number;
}

export interface BulkResponseSuccess {
    readonly ok: true;
    readonly id: string;
    readonly rev: string;
}

export interface BulkResponseError {
    readonly id?: string;
    readonly error: string;
    readonly reason: string;
    readonly status: number;
}

export type BulkResponse = BulkResponseSuccess | BulkResponseError;

interface HydratedDocument {
    readonly ok?: JsonObject;
    readonly error?: string;
    readonly reason?: string;
    readonly status?: number;
}

export function isCouchSuccess<T>(response: CouchResponse<T>): response is CouchResponse<Exclude<T, ApiErrorBody>> {
    return response.status < 400;
}

const INITIAL_STATE: StoredState = {
    update_seq: 0,
    storage_bytes: 0,
    doc_count: 0,
    doc_del_count: 0,
    revs_limit: 1000,
};

const COMPACTION_BATCH_ROWS = 500;
const MAX_PENDING_DELETE_KEYS = 1000;
const MAX_PACK_BYTES = 25 * 1024 * 1024;

function ok<T>(body: T, status = 200): CouchResponse<T> {
    return { status, body };
}

function failure(status: number, error: string, reason: string): CouchResponse<ApiErrorBody> {
    return { status, body: { error, reason } };
}

function databaseNotFound(): CouchResponse<ApiErrorBody> {
    return failure(404, "not_found", "Database does not exist.");
}

function conflict(id?: string): BulkResponseError {
    return {
        ...(id === undefined ? {} : { id }),
        error: "conflict",
        reason: "Document update conflict.",
        status: 409,
    };
}

function badRequest(reason: string, id?: string): BulkResponseError {
    return {
        ...(id === undefined ? {} : { id }),
        error: "bad_request",
        reason,
        status: 400,
    };
}

function chunkArray<T>(values: readonly T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let index = 0; index < values.length; index += size) {
        chunks.push(values.slice(index, index + size));
    }
    return chunks;
}

function placeholders(count: number): string {
    return new Array(count).fill("?").join(", ");
}

function toSqlValue(value: JsonPrimitive): SqlStorageValue {
    return typeof value === "boolean" ? (value ? 1 : 0) : value;
}

async function sha256Hex(value: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function mapWithConcurrency<T, R>(
    values: readonly T[],
    concurrency: number,
    mapper: (value: T, index: number) => Promise<R>
): Promise<R[]> {
    const results = new Array<R>(values.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
        while (next < values.length) {
            const index = next++;
            results[index] = await mapper(values[index], index);
        }
    });
    await Promise.all(workers);
    return results;
}

function isLeafInMap(revisions: ReadonlyMap<string, RevisionRow>, rev: string): boolean {
    if (!revisions.has(rev)) return false;
    for (const candidate of revisions.values()) {
        if (candidate.parent_rev === rev) return false;
    }
    return true;
}

function winningRevisionInMap(
    revisions: ReadonlyMap<string, Pick<RevisionRow, "rev" | "deleted" | "parent_rev">>
): string | undefined {
    const parents = new Set<string>();
    for (const revision of revisions.values()) {
        if (revision.parent_rev) parents.add(revision.parent_rev);
    }
    const leaves = [...revisions.values()]
        .filter((revision) => !parents.has(revision.rev))
        .map((revision) => ({ rev: revision.rev, deleted: revision.deleted !== 0 }));
    return chooseWinningRevision(leaves)?.rev;
}

function compareRevisionIdsDescending(left: string, right: string): number {
    const leftRevision = parseRevision(left);
    const rightRevision = parseRevision(right);
    if (!leftRevision || !rightRevision) return right.localeCompare(left);
    if (leftRevision.generation !== rightRevision.generation) {
        return rightRevision.generation - leftRevision.generation;
    }
    return rightRevision.hash.localeCompare(leftRevision.hash);
}

function normaliseImportRevisions(
    rev: string,
    rawRevisions: unknown
): Array<{ rev: string; parentRev: string | null }> | undefined {
    const parsedRev = parseRevision(rev);
    if (!parsedRev) return undefined;
    if (rawRevisions === undefined) return [{ rev, parentRev: null }];
    if (!isJsonObject(rawRevisions)) return undefined;
    const start = rawRevisions.start;
    const rawIds = rawRevisions.ids;
    if (typeof start !== "number" || !Number.isSafeInteger(start) || !Array.isArray(rawIds)) return undefined;
    if (rawIds.length === 0 || rawIds.length > start || start !== parsedRev.generation) return undefined;
    if (!rawIds.every((id): id is string => typeof id === "string" && id.length > 0)) return undefined;
    const ids: string[] = rawIds;
    if (ids[0] !== parsedRev.hash) return undefined;
    return ids.map((id, index) => {
        const generation = start - index;
        const parentRev = index + 1 < ids.length ? `${generation - 1}-${ids[index + 1]}` : null;
        return { rev: `${generation}-${id}`, parentRev };
    });
}

export class VaultDatabase extends DurableObject<Env> {
    private readonly sql: SqlStorage;
    private readonly waiters = new Set<() => void>();
    private mutationTail: Promise<void> = Promise.resolve();

    constructor(ctx: DurableObjectState, env: Env) {
        super(ctx, env);
        this.sql = ctx.storage.sql;
        void ctx.blockConcurrencyWhile(async () => {
            this.sql.exec(`
                CREATE TABLE IF NOT EXISTS meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS documents (
                    doc_id TEXT PRIMARY KEY,
                    winning_rev TEXT NOT NULL,
                    deleted INTEGER NOT NULL DEFAULT 0,
                    seq INTEGER NOT NULL DEFAULT 0,
                    type TEXT,
                    updated_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_documents_seq ON documents(seq);
                CREATE INDEX IF NOT EXISTS idx_documents_type ON documents(type);
                CREATE TABLE IF NOT EXISTS revisions (
                    doc_id TEXT NOT NULL,
                    rev TEXT NOT NULL,
                    generation INTEGER NOT NULL,
                    parent_rev TEXT,
                    deleted INTEGER NOT NULL DEFAULT 0,
                    available INTEGER NOT NULL DEFAULT 0,
                    r2_key TEXT,
                    r2_member INTEGER,
                    body_bytes INTEGER NOT NULL DEFAULT 0,
                    type TEXT,
                    PRIMARY KEY (doc_id, rev)
                );
                CREATE INDEX IF NOT EXISTS idx_revisions_parent ON revisions(doc_id, parent_rev);
                CREATE TABLE IF NOT EXISTS local_documents (
                    doc_id TEXT PRIMARY KEY,
                    rev TEXT NOT NULL,
                    body TEXT NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS pack_refs (
                    r2_key TEXT PRIMARY KEY,
                    refs INTEGER NOT NULL,
                    bytes INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS pending_pack_deletes (
                    r2_key TEXT PRIMARY KEY
                );
                CREATE TABLE IF NOT EXISTS indexes (
                    name TEXT PRIMARY KEY,
                    ddoc TEXT NOT NULL,
                    type TEXT NOT NULL,
                    definition TEXT NOT NULL
                );
            `);
        });
    }

    private all<T>(query: string, ...bindings: SqlStorageValue[]): T[] {
        return this.sql.exec(query, ...bindings).toArray() as unknown as T[];
    }

    private one<T>(query: string, ...bindings: SqlStorageValue[]): T | undefined {
        return this.all<T>(query, ...bindings)[0];
    }

    private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
        let release!: () => void;
        const turn = new Promise<void>((resolve) => {
            release = resolve;
        });
        const previous = this.mutationTail;
        this.mutationTail = previous.then(
            () => turn,
            () => turn
        );
        await previous;
        try {
            return await operation();
        } finally {
            release();
        }
    }

    private signalChanges(): void {
        const waiters = [...this.waiters];
        this.waiters.clear();
        for (const wake of waiters) wake();
    }

    private waitForChange(timeoutMs: number): Promise<void> {
        if (timeoutMs <= 0) return Promise.resolve();
        return new Promise<void>((resolve) => {
            let settled = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                self.clearTimeout(timer);
                this.waiters.delete(wake);
                resolve();
            };
            const wake = () => finish();
            const timer = self.setTimeout(finish, timeoutMs);
            this.waiters.add(wake);
        });
    }

    private isCreated(): boolean {
        return this.one<{ value: string }>("SELECT value FROM meta WHERE key = ?", "created")?.value === "1";
    }

    private getMeta(key: string): string | undefined {
        return this.one<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)?.value;
    }

    private setMeta(key: string, value: string): void {
        this.sql.exec(
            "INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            key,
            value
        );
    }

    private deleteMeta(key: string): void {
        this.sql.exec("DELETE FROM meta WHERE key = ?", key);
    }

    private readState(): StoredState {
        const raw = this.getMeta("state");
        if (!raw) return { ...INITIAL_STATE };
        try {
            const parsed = JSON.parse(raw) as Partial<StoredState>;
            return {
                update_seq: typeof parsed.update_seq === "number" ? parsed.update_seq : 0,
                storage_bytes: typeof parsed.storage_bytes === "number" ? parsed.storage_bytes : 0,
                doc_count: typeof parsed.doc_count === "number" ? parsed.doc_count : 0,
                doc_del_count: typeof parsed.doc_del_count === "number" ? parsed.doc_del_count : 0,
                revs_limit: typeof parsed.revs_limit === "number" ? parsed.revs_limit : 1000,
            };
        } catch {
            return { ...INITIAL_STATE };
        }
    }

    private writeState(state: StoredState): void {
        this.setMeta("state", JSON.stringify(state));
    }

    async getInfo(): Promise<CouchResponse<DatabaseInfo | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        const state = this.readState();
        const dbName = this.ctx.id.name ?? "";
        return ok({
            db_name: dbName,
            doc_count: state.doc_count,
            doc_del_count: state.doc_del_count,
            update_seq: state.update_seq,
            purge_seq: 0,
            compact_running: this.getMeta("compact_requested") === "1",
            sizes: {
                active: state.storage_bytes,
                external: state.storage_bytes,
                file: state.storage_bytes,
            },
            disk_format_version: 8,
            committed_update_seq: state.update_seq,
            instance_start_time: "0",
            uuid: this.getMeta("uuid") ?? "",
        });
    }

    async createDatabase(): Promise<CouchResponse<{ ok: true } | ApiErrorBody>> {
        if (this.isCreated()) {
            return failure(412, "file_exists", "The database could not be created, the file already exists.");
        }
        this.ctx.storage.transactionSync(() => {
            this.sql.exec("DELETE FROM revisions");
            this.sql.exec("DELETE FROM documents");
            this.sql.exec("DELETE FROM local_documents");
            this.sql.exec("DELETE FROM pack_refs");
            this.sql.exec("DELETE FROM indexes");
            this.deleteMeta("compact_requested");
            this.setMeta("created", "1");
            this.setMeta("uuid", crypto.randomUUID());
            this.writeState({ ...INITIAL_STATE });
        });
        return ok({ ok: true }, 201);
    }

    async destroyDatabase(): Promise<CouchResponse<{ ok: true } | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        let pendingDeletes = 0;
        this.ctx.storage.transactionSync(() => {
            this.sql.exec("INSERT OR IGNORE INTO pending_pack_deletes(r2_key) SELECT r2_key FROM pack_refs");
            this.sql.exec("DELETE FROM revisions");
            this.sql.exec("DELETE FROM documents");
            this.sql.exec("DELETE FROM local_documents");
            this.sql.exec("DELETE FROM pack_refs");
            this.sql.exec("DELETE FROM indexes");
            this.sql.exec("DELETE FROM meta");
            pendingDeletes =
                this.one<{ count: number }>("SELECT COUNT(*) AS count FROM pending_pack_deletes")?.count ?? 0;
        });
        if (pendingDeletes > 0) {
            await this.ctx.storage.setAlarm(Date.now() + 100);
        }
        return ok({ ok: true });
    }

    private loadDocumentStates(ids: readonly string[]): Map<string, LoadedDocument> {
        const states = new Map<string, LoadedDocument>();
        const uniqueIds = [...new Set(ids)];
        for (const id of uniqueIds) states.set(id, { id, row: undefined, revisions: new Map() });
        for (const chunk of chunkArray(uniqueIds, 80)) {
            if (chunk.length === 0) continue;
            const inClause = placeholders(chunk.length);
            const documentRows = this.all<DocumentRow>(
                `SELECT doc_id, winning_rev, deleted, seq, type, updated_at FROM documents WHERE doc_id IN (${inClause})`,
                ...chunk
            );
            for (const row of documentRows) {
                const state = states.get(row.doc_id);
                if (state) state.row = row;
            }
            const revisionRows = this.all<RevisionRow>(
                `SELECT doc_id, rev, generation, parent_rev, deleted, available, r2_key, r2_member, body_bytes, type
                 FROM revisions WHERE doc_id IN (${inClause})`,
                ...chunk
            );
            for (const row of revisionRows) {
                states.get(row.doc_id)?.revisions.set(row.rev, { ...row });
            }
        }
        return states;
    }

    private newRevision(
        docId: string,
        rev: string,
        parentRev: string | null,
        deleted: boolean,
        type: string | null,
        available = false
    ): RevisionRow {
        const parsed = parseRevision(rev);
        if (!parsed) throw new Error("A malformed revision identifier reached storage.");
        return {
            doc_id: docId,
            rev,
            generation: parsed.generation,
            parent_rev: parentRev,
            deleted: deleted ? 1 : 0,
            available: available ? 1 : 0,
            r2_key: null,
            r2_member: null,
            body_bytes: 0,
            type,
        };
    }

    async bulkDocs(docs: JsonObject[], newEdits: boolean): Promise<CouchResponse<BulkResponse[] | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        if (!Array.isArray(docs)) return failure(400, "bad_request", "The request body must contain a docs array.");
        if (docs.length > 500)
            return failure(413, "too_many_documents", "A bulk_docs request may contain at most 500 documents.");
        return await this.exclusive(async () => {
            const ids = docs.map((doc) => (typeof doc._id === "string" ? doc._id : ""));
            const states = this.loadDocumentStates(ids);
            const pendingPackEntries: PendingPackEntry[] = [];
            const revisionsToInsert: RevisionRow[] = [];
            const newRevisionRows = new Set<RevisionRow>();
            const revisionsToUpdateBody: RevisionRow[] = [];
            const revisionParentsToUpdate: RevisionRow[] = [];
            const changedDocumentIds = new Set<string>();
            const responses: Array<BulkResponse | undefined> = Array.from({ length: docs.length });

            for (let index = 0; index < docs.length; index++) {
                const doc = docs[index];
                const id = typeof doc._id === "string" ? doc._id : "";
                if (!id) {
                    responses[index] = badRequest("Document must have a non-empty _id.");
                    continue;
                }
                if (id.startsWith("_") && !id.startsWith("_design/")) {
                    responses[index] = badRequest(
                        "Only design and local document identifiers may start with an underscore.",
                        id
                    );
                    continue;
                }
                let state = states.get(id);
                if (!state) {
                    state = { id, row: undefined, revisions: new Map() };
                    states.set(id, state);
                }
                const storedBody = extractStoredBody(doc);
                const deleted = doc._deleted === true;
                const type = extractDocumentType(storedBody);

                if (newEdits) {
                    const parentRev = typeof doc._rev === "string" ? doc._rev : null;
                    const parent = parentRev ? state.revisions.get(parentRev) : undefined;
                    if (parentRev) {
                        if (!parent) {
                            responses[index] = conflict(id);
                            continue;
                        }
                    } else if (state.row) {
                        responses[index] = conflict(id);
                        continue;
                    }
                    const generation = parent ? parent.generation + 1 : 1;
                    const revisionHash = (
                        await sha256Hex(JSON.stringify({ parent: parentRev, deleted, body: storedBody }))
                    ).slice(0, 32);
                    const newRev = `${generation}-${revisionHash}`;
                    const existingCandidate = state.revisions.get(newRev);
                    if (existingCandidate) {
                        if (existingCandidate.parent_rev === parentRev && existingCandidate.available === 1) {
                            responses[index] = { ok: true, id, rev: newRev };
                            continue;
                        }
                        responses[index] = conflict(id);
                        continue;
                    }
                    if (parentRev && parent && !isLeafInMap(state.revisions, parentRev)) {
                        responses[index] = conflict(id);
                        continue;
                    }
                    const revision = this.newRevision(id, newRev, parentRev, deleted, type, true);
                    state.revisions.set(newRev, revision);
                    revisionsToInsert.push(revision);
                    newRevisionRows.add(revision);
                    pendingPackEntries.push({
                        revision,
                        body: storedBody,
                        bytes: storedDocumentSize(storedBody),
                    });
                    changedDocumentIds.add(id);
                    responses[index] = { ok: true, id, rev: newRev };
                    continue;
                }

                const rev = typeof doc._rev === "string" ? doc._rev : "";
                const parsedRev = parseRevision(rev);
                if (!parsedRev) {
                    responses[index] = badRequest("A replicated document must include a valid _rev.", id);
                    continue;
                }
                const chain = normaliseImportRevisions(rev, doc._revisions);
                if (!chain) {
                    responses[index] = badRequest("The _revisions history is invalid for the supplied _rev.", id);
                    continue;
                }
                let chainChanged = false;
                for (let chainIndex = chain.length - 1; chainIndex >= 0; chainIndex--) {
                    const node = chain[chainIndex];
                    let row = state.revisions.get(node.rev);
                    if (!row) {
                        row = this.newRevision(id, node.rev, node.parentRev, false, null, false);
                        state.revisions.set(node.rev, row);
                        revisionsToInsert.push(row);
                        newRevisionRows.add(row);
                    } else if (row.parent_rev === null && node.parentRev !== null) {
                        row.parent_rev = node.parentRev;
                        revisionParentsToUpdate.push(row);
                        chainChanged = true;
                    }
                }
                const leaf = state.revisions.get(rev);
                if (!leaf) {
                    responses[index] = badRequest("The imported revision could not be stored.", id);
                    continue;
                }
                let addedLeafBody = false;
                if (leaf.available === 0) {
                    leaf.available = 1;
                    leaf.deleted = deleted ? 1 : 0;
                    leaf.type = type;
                    pendingPackEntries.push({
                        revision: leaf,
                        body: storedBody,
                        bytes: storedDocumentSize(storedBody),
                    });
                    if (!newRevisionRows.has(leaf)) revisionsToUpdateBody.push(leaf);
                    addedLeafBody = true;
                }
                if (addedLeafBody || chainChanged) {
                    if (isLeafInMap(state.revisions, rev)) changedDocumentIds.add(id);
                }
            }

            const docUpdates: Array<{
                id: string;
                previous: DocumentRow | undefined;
                next: DocumentRow;
            }> = [];
            for (const id of changedDocumentIds) {
                const state = states.get(id);
                if (!state) continue;
                const winningRev = winningRevisionInMap(state.revisions);
                if (!winningRev) continue;
                const winner = state.revisions.get(winningRev);
                if (!winner) continue;
                const next: DocumentRow = {
                    doc_id: id,
                    winning_rev: winningRev,
                    deleted: winner.deleted,
                    seq: state.row?.seq ?? 0,
                    type: winner.type,
                    updated_at: Date.now(),
                };
                docUpdates.push({ id, previous: state.row, next });
            }

            const state = this.readState();
            const packEntries: PackEntry[] = pendingPackEntries.map((entry) => ({
                id: entry.revision.doc_id,
                rev: entry.revision.rev,
                body: entry.body,
            }));
            let r2Key: string | null = null;
            let packBytes = 0;
            if (packEntries.length > 0) {
                const pack: StoredPack = { version: 1, entries: packEntries };
                const serialisedPack = JSON.stringify(pack);
                packBytes = new TextEncoder().encode(serialisedPack).byteLength;
                if (packBytes > MAX_PACK_BYTES) {
                    return failure(413, "request_too_large", "The document batch is too large for one storage pack.");
                }
                const dbName = this.ctx.id.name ?? "unnamed";
                const instanceId = this.getMeta("uuid") ?? "missing";
                const packHash = await sha256Hex(serialisedPack);
                r2Key = `dbs/${dbName}/${instanceId}/packs/${packHash}.json`;
                await this.env.NOTES.put(r2Key, serialisedPack, {
                    httpMetadata: { contentType: "application/json" },
                });
                for (let index = 0; index < pendingPackEntries.length; index++) {
                    const revision = pendingPackEntries[index].revision;
                    revision.r2_key = r2Key;
                    revision.r2_member = index;
                    revision.body_bytes = pendingPackEntries[index].bytes;
                }
            }

            let nextSequence = state.update_seq;
            let addedBytes = 0;
            for (const entry of pendingPackEntries) addedBytes += entry.bytes;
            for (const update of docUpdates) {
                const previousDeleted = update.previous?.deleted === 1;
                const nextDeleted = update.next.deleted === 1;
                if (!update.previous) {
                    if (nextDeleted) state.doc_del_count++;
                    else state.doc_count++;
                } else if (previousDeleted !== nextDeleted) {
                    if (nextDeleted) {
                        state.doc_count--;
                        state.doc_del_count++;
                    } else {
                        state.doc_del_count--;
                        state.doc_count++;
                    }
                }
                update.next.seq = ++nextSequence;
            }
            state.update_seq = nextSequence;
            state.storage_bytes += addedBytes;

            if (
                revisionsToInsert.length > 0 ||
                revisionsToUpdateBody.length > 0 ||
                revisionParentsToUpdate.length > 0 ||
                docUpdates.length > 0
            ) {
                this.ctx.storage.transactionSync(() => {
                    for (const revision of revisionsToInsert) {
                        this.sql.exec(
                            `INSERT OR IGNORE INTO revisions(
                                doc_id, rev, generation, parent_rev, deleted, available, r2_key, r2_member, body_bytes, type
                            ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                            revision.doc_id,
                            revision.rev,
                            revision.generation,
                            revision.parent_rev,
                            revision.deleted,
                            revision.available,
                            revision.r2_key,
                            revision.r2_member,
                            revision.body_bytes,
                            revision.type
                        );
                    }
                    const updated = new Set<string>();
                    for (const revision of revisionsToUpdateBody) {
                        const key = `${revision.doc_id}\u0000${revision.rev}`;
                        if (updated.has(key)) continue;
                        updated.add(key);
                        this.sql.exec(
                            `UPDATE revisions
                             SET deleted = ?, available = 1, r2_key = ?, r2_member = ?, body_bytes = ?, type = ?
                             WHERE doc_id = ? AND rev = ?`,
                            revision.deleted,
                            revision.r2_key,
                            revision.r2_member,
                            revision.body_bytes,
                            revision.type,
                            revision.doc_id,
                            revision.rev
                        );
                    }
                    for (const revision of revisionParentsToUpdate) {
                        this.sql.exec(
                            "UPDATE revisions SET parent_rev = ? WHERE doc_id = ? AND rev = ?",
                            revision.parent_rev,
                            revision.doc_id,
                            revision.rev
                        );
                    }
                    for (const update of docUpdates) {
                        this.sql.exec(
                            `INSERT INTO documents(doc_id, winning_rev, deleted, seq, type, updated_at)
                             VALUES(?, ?, ?, ?, ?, ?)
                             ON CONFLICT(doc_id) DO UPDATE SET
                                winning_rev = excluded.winning_rev,
                                deleted = excluded.deleted,
                                seq = excluded.seq,
                                type = excluded.type,
                                updated_at = excluded.updated_at`,
                            update.next.doc_id,
                            update.next.winning_rev,
                            update.next.deleted,
                            update.next.seq,
                            update.next.type,
                            update.next.updated_at
                        );
                    }
                    if (r2Key) {
                        this.sql.exec(
                            `INSERT INTO pack_refs(r2_key, refs, bytes) VALUES(?, ?, ?)
                             ON CONFLICT(r2_key) DO UPDATE SET
                                refs = refs + excluded.refs,
                                bytes = bytes + excluded.bytes`,
                            r2Key,
                            pendingPackEntries.length,
                            packBytes
                        );
                    }
                    this.writeState(state);
                });
                if (docUpdates.length > 0) this.signalChanges();
            }

            if (newEdits) {
                return ok(
                    responses.map(
                        (response, index) =>
                            response ?? conflict(typeof docs[index]._id === "string" ? docs[index]._id : undefined)
                    ),
                    201
                );
            }
            return ok(
                responses.filter(
                    (response): response is BulkResponseError => response !== undefined && "error" in response
                ),
                201
            );
        });
    }

    async putDocument(id: string, document: JsonObject): Promise<CouchResponse<BulkResponse | ApiErrorBody>> {
        const response = await this.bulkDocs([{ ...document, _id: id }], true);
        if (response.status >= 400) return { status: response.status, body: response.body as ApiErrorBody };
        const first = (response.body as BulkResponse[])[0];
        if (!first || !("ok" in first))
            return failure(500, "internal_server_error", "The document update did not return a result.");
        return ok(first, 201);
    }

    async deleteDocument(id: string, rev: string): Promise<CouchResponse<BulkResponse | ApiErrorBody>> {
        if (!rev) return failure(400, "bad_request", "A revision is required to delete a document.");
        return await this.putDocument(id, { _id: id, _rev: rev, _deleted: true });
    }

    async getLocalDocument(id: string): Promise<CouchResponse<RpcJsonObject | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        const row = this.one<{ rev: string; body: string }>(
            "SELECT rev, body FROM local_documents WHERE doc_id = ?",
            id
        );
        if (!row) return failure(404, "not_found", "missing");
        try {
            const body = JSON.parse(row.body) as JsonObject;
            return ok({ ...body, _id: id, _rev: row.rev });
        } catch {
            return failure(500, "internal_server_error", "The stored local document is invalid.");
        }
    }

    async putLocalDocument(document: JsonObject): Promise<CouchResponse<BulkResponse | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        const id = typeof document._id === "string" ? document._id : "";
        if (!id.startsWith("_local/"))
            return failure(400, "bad_request", "A local document identifier must start with _local/.");
        return await this.exclusive(async () => {
            const existing = this.one<{ rev: string }>("SELECT rev FROM local_documents WHERE doc_id = ?", id);
            const suppliedRev = typeof document._rev === "string" ? document._rev : undefined;
            if (existing) {
                if (suppliedRev !== existing.rev) return ok(conflict(id), 409);
            } else if (suppliedRev !== undefined) {
                return ok(conflict(id), 409);
            }
            const previousNumber = existing ? Number(existing.rev.split("-")[1] ?? 0) : 0;
            const nextRev = `0-${previousNumber + 1}`;
            const body: JsonObject = { ...document, _id: id, _rev: nextRev };
            this.sql.exec(
                `INSERT INTO local_documents(doc_id, rev, body, updated_at) VALUES(?, ?, ?, ?)
                 ON CONFLICT(doc_id) DO UPDATE SET rev = excluded.rev, body = excluded.body, updated_at = excluded.updated_at`,
                id,
                nextRev,
                JSON.stringify(body),
                Date.now()
            );
            return ok({ ok: true, id, rev: nextRev }, 201);
        });
    }

    async deleteLocalDocument(id: string, rev: string): Promise<CouchResponse<BulkResponse | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        return await this.exclusive(async () => {
            const existing = this.one<{ rev: string }>("SELECT rev FROM local_documents WHERE doc_id = ?", id);
            if (!existing || existing.rev !== rev) return ok(conflict(id), 409);
            this.sql.exec("DELETE FROM local_documents WHERE doc_id = ?", id);
            const nextNumber = Number(existing.rev.split("-")[1] ?? 0) + 1;
            return ok({ ok: true, id, rev: `0-${nextNumber}` });
        });
    }

    private async fetchPacks(keys: readonly string[]): Promise<Map<string, StoredPack | null>> {
        const results = await mapWithConcurrency(keys, 6, async (key) => {
            const object = await this.env.NOTES.get(key);
            if (!object) return [key, null] as const;
            try {
                const parsed: unknown = await object.json();
                if (!isJsonObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
                    return [key, null] as const;
                }
                const pack = parsed as unknown as StoredPack;
                return [key, pack] as const;
            } catch {
                return [key, null] as const;
            }
        });
        return new Map(results);
    }

    private findPackEntry(pack: StoredPack, revision: RevisionRow): JsonObject | undefined {
        if (revision.r2_member !== null) {
            const candidate = pack.entries[revision.r2_member];
            if (candidate && candidate.id === revision.doc_id && candidate.rev === revision.rev) {
                return candidate.body;
            }
        }
        return pack.entries.find((entry) => entry.id === revision.doc_id && entry.rev === revision.rev)?.body;
    }

    private async hydrateRefs(
        refs: readonly RevisionRef[],
        options: HydrationOptions & { readonly allowDeleted?: boolean } = {}
    ): Promise<HydratedDocument[]> {
        if (refs.length === 0) return [];
        const ids = [...new Set(refs.map((ref) => ref.id))];
        const states = this.loadDocumentStates(ids);
        const resolved: Array<{ ref: RevisionRef; revision: RevisionRow; state: LoadedDocument } | undefined> = [];
        const packKeys = new Set<string>();
        for (const ref of refs) {
            const state = states.get(ref.id);
            const targetRev = ref.rev ?? state?.row?.winning_rev;
            const revision = targetRev ? state?.revisions.get(targetRev) : undefined;
            if (!state || !revision || revision.available === 0 || !revision.r2_key) {
                resolved.push(undefined);
                continue;
            }
            packKeys.add(revision.r2_key);
            resolved.push({ ref, revision, state });
        }
        const packs = await this.fetchPacks([...packKeys]);
        return resolved.map((item) => {
            if (!item) return { error: "not_found", reason: "missing", status: 404 };
            const pack = packs.get(item.revision.r2_key ?? "");
            if (!pack) {
                console.error(
                    JSON.stringify({
                        message: "stored CouchDB revision body is missing from R2",
                        database: this.ctx.id.name,
                        document: item.ref.id,
                        revision: item.revision.rev,
                        objectKey: item.revision.r2_key,
                    })
                );
                return { error: "internal_server_error", reason: "missing stored body", status: 500 };
            }
            const body = this.findPackEntry(pack, item.revision);
            if (!body) return { error: "internal_server_error", reason: "missing stored body", status: 500 };
            const treeEntries = new Map(
                [...item.state.revisions.entries()].map(([rev, revision]) => [
                    rev,
                    {
                        rev,
                        parentRev: revision.parent_rev,
                        available: revision.available === 1,
                    },
                ])
            );
            const ancestors = revisionAncestors(item.revision.rev, treeEntries);
            const leaves = leafRevisions(treeEntries);
            const conflicts = leaves
                .filter((rev) => rev !== item.revision.rev && item.state.revisions.get(rev)?.deleted !== 1)
                .sort(compareRevisionIdsDescending);
            const document = formatDocument(
                item.ref.id,
                item.revision.rev,
                body,
                item.revision.deleted === 1,
                ancestors,
                {
                    includeRevisions: options.revs === true,
                    includeAttachments: options.attachments === true,
                    conflicts: options.conflicts === true ? conflicts : undefined,
                }
            );
            if (options.revsInfo === true) {
                const chain = [item.revision.rev, ...ancestors];
                document._revs_info = chain.map((rev) => ({
                    rev,
                    status: item.state.revisions.get(rev)?.available === 1 ? "available" : "missing",
                }));
            }
            return { ok: document };
        });
    }

    async hydrateDocuments(
        refs: readonly RevisionRef[],
        options: HydrationOptions = {}
    ): Promise<CouchResponse<RpcJsonObject | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        const results = await this.hydrateRefs(refs, options);
        const serverFailure = results.find((result) => (result.status ?? 0) >= 500);
        if (serverFailure) {
            return failure(
                serverFailure.status ?? 500,
                serverFailure.error ?? "internal_server_error",
                serverFailure.reason ?? ""
            );
        }
        return ok({ results });
    }

    async getDocument(
        id: string,
        options: GetDocumentOptions = {}
    ): Promise<CouchResponse<RpcJsonObject | RpcJsonObject[] | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        const state = this.loadDocumentStates([id]).get(id);
        if (!state) return failure(404, "not_found", "missing");
        if (options.openRevs !== undefined) {
            const requestedRevs =
                options.openRevs === "all"
                    ? leafRevisions(
                          new Map(
                              [...state.revisions.entries()].map(([rev, revision]) => [
                                  rev,
                                  {
                                      rev,
                                      parentRev: revision.parent_rev,
                                      available: revision.available === 1,
                                  },
                              ])
                          )
                      ).sort(compareRevisionIdsDescending)
                    : [...options.openRevs];
            const hydration = await this.hydrateRefs(
                requestedRevs.map((rev) => ({ id, rev })),
                {
                    revs: options.revs,
                    revsInfo: options.revsInfo,
                    conflicts: options.conflicts,
                    attachments: options.attachments,
                    allowDeleted: true,
                }
            );
            return ok(
                hydration.map((item, index) => {
                    if (item.ok) return { ok: item.ok };
                    if ((item.status ?? 0) >= 500) return item;
                    return { missing: requestedRevs[index] };
                }) as unknown as JsonObject[],
                200
            );
        }
        const requestedRev = options.rev ?? state.row?.winning_rev;
        if (!requestedRev || (!options.rev && state.row?.deleted === 1)) {
            return failure(404, "not_found", state.row?.deleted === 1 ? "deleted" : "missing");
        }
        const hydration = await this.hydrateRefs([{ id, rev: requestedRev }], {
            revs: options.revs,
            revsInfo: options.revsInfo,
            conflicts: options.conflicts,
            attachments: options.attachments,
        });
        const first = hydration[0];
        if (!first?.ok) {
            return failure(first?.status ?? 404, first?.error ?? "not_found", first?.reason ?? "missing");
        }
        return ok(first.ok);
    }

    async bulkGet(
        refs: readonly RevisionRef[],
        options: HydrationOptions = {}
    ): Promise<CouchResponse<RpcJsonObject | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        const hydration = await this.hydrateRefs(refs, { ...options, allowDeleted: true });
        const serverFailure = hydration.find((item) => (item.status ?? 0) >= 500);
        if (serverFailure) {
            return failure(
                serverFailure.status ?? 500,
                serverFailure.error ?? "internal_server_error",
                serverFailure.reason ?? "missing stored body"
            );
        }
        const results = refs.map((ref, index) => {
            const item = hydration[index];
            if (item?.ok) return { id: ref.id, docs: [{ ok: item.ok }] };
            return { id: ref.id, docs: [{ error: "not_found", reason: "missing" }] };
        });
        return ok({ results });
    }

    async revsDiff(
        diff: Record<string, string[]>
    ): Promise<CouchResponse<Record<string, { missing: string[] }> | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        if (!isJsonObject(diff)) return failure(400, "bad_request", "A revision map is required.");
        const result: Record<string, { missing: string[] }> = {};
        for (const [id, candidates] of Object.entries(diff)) {
            if (!Array.isArray(candidates)) continue;
            const rows = this.all<{ rev: string }>("SELECT rev FROM revisions WHERE doc_id = ?", id);
            const existing = new Set(rows.map((row) => row.rev));
            const missing = candidates.filter((rev): rev is string => typeof rev === "string" && !existing.has(rev));
            if (missing.length > 0) result[id] = { missing };
        }
        return ok(result);
    }

    async allDocsMeta(options: AllDocsOptions = {}): Promise<CouchResponse<AllDocsMetaResult | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        const state = this.readState();
        const richer: AllDocsMetaResult = {
            total_rows: state.doc_count + state.doc_del_count,
            offset: 0,
            rows: [],
            ...(options.updateSeq ? { update_seq: state.update_seq } : {}),
        };
        if (options.keys) {
            const rows: AllDocsRow[] = [];
            for (const key of options.keys) {
                const id = typeof key === "string" ? key : String(key);
                const row = this.one<DocumentRow>(
                    "SELECT doc_id, winning_rev, deleted, seq, type, updated_at FROM documents WHERE doc_id = ?",
                    id
                );
                if (!row) {
                    rows.push({ key: id, error: "not_found" });
                    continue;
                }
                rows.push({
                    id: row.doc_id,
                    key: row.doc_id,
                    value: row.deleted === 1 ? { rev: row.winning_rev, deleted: true } : { rev: row.winning_rev },
                });
            }
            return ok({ ...richer, rows });
        }
        const clauses: string[] = [];
        const params: SqlStorageValue[] = [];
        const descending = options.descending === true;
        const inclusiveEnd = options.inclusiveEnd !== false;
        if (options.key !== undefined) {
            clauses.push("doc_id = ?");
            params.push(options.key);
        } else if (!descending) {
            if (options.startkey !== undefined) {
                clauses.push("doc_id >= ?");
                params.push(options.startkey);
            }
            if (options.endkey !== undefined) {
                clauses.push(inclusiveEnd ? "doc_id <= ?" : "doc_id < ?");
                params.push(options.endkey);
            }
        } else {
            if (options.startkey !== undefined) {
                clauses.push("doc_id <= ?");
                params.push(options.startkey);
            }
            if (options.endkey !== undefined) {
                clauses.push(inclusiveEnd ? "doc_id >= ?" : "doc_id > ?");
                params.push(options.endkey);
            }
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const limit = options.limit !== undefined && options.limit >= 0 ? options.limit : -1;
        const skip = options.skip !== undefined && options.skip > 0 ? options.skip : 0;
        const rows = this.all<DocumentRow>(
            `SELECT doc_id, winning_rev, deleted, seq, type, updated_at
             FROM documents ${where}
             ORDER BY doc_id ${descending ? "DESC" : "ASC"}
             LIMIT ? OFFSET ?`,
            ...params,
            limit,
            skip
        ).map<AllDocsRow>((row) => ({
            id: row.doc_id,
            key: row.doc_id,
            value: row.deleted === 1 ? { rev: row.winning_rev, deleted: true } : { rev: row.winning_rev },
        }));
        return ok({ ...richer, offset: skip, rows });
    }

    private async queryChangesOnce(options: ChangesOptions): Promise<CouchResponse<ChangesResult | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        const state = this.readState();
        const since = options.since === "now" ? state.update_seq : (options.since ?? 0);
        if (!Number.isSafeInteger(since) || since < 0) {
            return failure(400, "bad_request", "The since value must be a non-negative integer.");
        }
        const clauses = ["d.seq > ?"];
        const params: SqlStorageValue[] = [since];
        if (options.docIds) {
            const docIds = [...new Set(options.docIds.filter((id): id is string => typeof id === "string"))];
            if (docIds.length === 0) {
                return ok({ results: [], last_seq: state.update_seq, pending: 0 });
            }
            if (docIds.length > 90) {
                return failure(400, "bad_request", "The _doc_ids filter accepts at most 90 document identifiers.");
            }
            clauses.push(`d.doc_id IN (${placeholders(docIds.length)})`);
            params.push(...docIds);
        }
        if (options.selector) {
            const compiled = compileMetadataSelector(options.selector);
            if (!compiled) {
                return failure(
                    400,
                    "bad_request",
                    "The _changes feed supports Mango selectors over _id and type only."
                );
            }
            clauses.push(compiled.sql);
            params.push(...compiled.params.map(toSqlValue));
        }
        const where = clauses.join(" AND ");
        const requestedLimit =
            options.limit !== undefined && options.limit >= 0 ? Math.min(options.limit, 10000) : 10000;
        const rows = this.all<DocumentRow>(
            `SELECT d.doc_id, d.winning_rev, d.deleted, d.seq, d.type, d.updated_at
             FROM documents d
             WHERE ${where}
             ORDER BY d.seq ASC
             LIMIT ?`,
            ...params,
            requestedLimit
        );
        const ids = rows.map((row) => row.doc_id);
        const leavesByDocument = new Map<string, string[]>();
        for (const chunk of chunkArray(ids, 80)) {
            if (chunk.length === 0) continue;
            const inClause = placeholders(chunk.length);
            const leafRows = this.all<{ doc_id: string; rev: string }>(
                `SELECT r.doc_id, r.rev
                 FROM revisions r
                 WHERE r.doc_id IN (${inClause})
                   AND NOT EXISTS (
                     SELECT 1 FROM revisions c WHERE c.doc_id = r.doc_id AND c.parent_rev = r.rev
                   )`,
                ...chunk
            );
            for (const leaf of leafRows) {
                const list = leavesByDocument.get(leaf.doc_id) ?? [];
                list.push(leaf.rev);
                leavesByDocument.set(leaf.doc_id, list);
            }
        }
        const results: ChangeRow[] = rows.map((row) => {
            const leaves =
                options.style === "main_only"
                    ? [row.winning_rev]
                    : (leavesByDocument.get(row.doc_id) ?? [row.winning_rev]).sort(compareRevisionIdsDescending);
            return {
                seq: row.seq,
                id: row.doc_id,
                changes: leaves.map((rev) => ({ rev })),
                ...(row.deleted === 1 ? { deleted: true as const } : {}),
            };
        });
        const lastReturnedSequence = rows.length > 0 ? rows[rows.length - 1].seq : since;
        const pending =
            this.one<{ count: number }>(
                `SELECT COUNT(*) AS count FROM documents d WHERE ${where} AND d.seq > ?`,
                ...params,
                lastReturnedSequence
            )?.count ?? 0;
        return ok({ results, last_seq: state.update_seq, pending });
    }

    async changesOnce(options: ChangesOptions = {}): Promise<CouchResponse<ChangesResult | ApiErrorBody>> {
        return await this.queryChangesOnce(options);
    }

    async waitForChanges(options: ChangesOptions = {}): Promise<CouchResponse<ChangesResult | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        const timeoutMs = Math.max(0, Math.min(options.timeoutMs ?? 20_000, 25_000));
        const deadline = Date.now() + timeoutMs;
        while (true) {
            const current = await this.queryChangesOnce(options);
            if (current.status !== 200 || !("results" in current.body)) return current;
            if (current.body.results.length > 0 || Date.now() >= deadline) return current;
            await this.waitForChange(Math.max(0, deadline - Date.now()));
        }
    }

    async findMetadata(
        options: FindMetadataOptions
    ): Promise<CouchResponse<{ rows: RevisionRef[]; total_rows: number } | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        if (!isJsonObject(options.selector)) return failure(400, "bad_request", "A selector is required.");
        const compiled = compileMetadataSelector(options.selector);
        if (!compiled) {
            return failure(400, "bad_request", "This backend supports _find selectors over _id and type only.");
        }
        const limit = options.limit !== undefined && options.limit >= 0 ? Math.min(options.limit, 1000) : 25;
        const skip = options.skip !== undefined && options.skip > 0 ? options.skip : 0;
        const order = options.sortDescending ? "DESC" : "ASC";
        const rows = this.all<{ doc_id: string; winning_rev: string }>(
            `SELECT d.doc_id, d.winning_rev
             FROM documents d
             WHERE d.deleted = 0 AND (${compiled.sql})
             ORDER BY d.doc_id ${order}
             LIMIT ? OFFSET ?`,
            ...compiled.params.map(toSqlValue),
            limit,
            skip
        );
        return ok({ rows: rows.map((row) => ({ id: row.doc_id, rev: row.winning_rev })), total_rows: rows.length });
    }

    async createIndex(definition: RpcJsonObject): Promise<CouchResponse<RpcJsonObject | ApiErrorBody>> {
        const ddoc = typeof definition.ddoc === "string" ? definition.ddoc : `idx-${crypto.randomUUID()}`;
        const name = typeof definition.name === "string" ? definition.name : `idx-${crypto.randomUUID()}`;
        const type = typeof definition.type === "string" ? definition.type : "json";
        const index = isJsonObject(definition.index) ? definition.index : ({} as JsonObject);
        this.sql.exec(
            `INSERT INTO indexes(name, ddoc, type, definition) VALUES(?, ?, ?, ?)
             ON CONFLICT(name) DO UPDATE SET ddoc = excluded.ddoc, type = excluded.type, definition = excluded.definition`,
            name,
            ddoc,
            type,
            JSON.stringify(index)
        );
        return ok({ result: "created", id: `_design/${ddoc}`, name }, 201);
    }

    async listIndexes(): Promise<CouchResponse<RpcJsonObject | ApiErrorBody>> {
        const rows = this.all<{ name: string; ddoc: string; type: string; definition: string }>(
            "SELECT name, ddoc, type, definition FROM indexes ORDER BY name"
        );
        return ok({
            total_rows: rows.length,
            indexes: rows.map((row) => {
                let def: JsonObject = {};
                try {
                    const parsed: unknown = JSON.parse(row.definition);
                    if (isJsonObject(parsed)) def = parsed;
                } catch {
                    // Keep an empty definition for corrupted index metadata.
                }
                return { ddoc: row.ddoc, name: row.name, type: row.type, def };
            }),
        });
    }

    async deleteIndex(name: string): Promise<CouchResponse<{ ok: true } | ApiErrorBody>> {
        this.sql.exec("DELETE FROM indexes WHERE name = ?", name);
        return ok({ ok: true });
    }

    async compact(): Promise<CouchResponse<{ ok: true } | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        this.setMeta("compact_requested", "1");
        await this.ctx.storage.setAlarm(Date.now() + 50);
        return ok({ ok: true }, 202);
    }

    async getRevsLimit(): Promise<CouchResponse<{ revs_limit: number } | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        return ok({ revs_limit: this.readState().revs_limit });
    }

    async setRevsLimit(limit: number): Promise<CouchResponse<{ ok: true } | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        if (!Number.isSafeInteger(limit) || limit < 1)
            return failure(400, "bad_request", "revs_limit must be a positive integer.");
        const state = this.readState();
        state.revs_limit = limit;
        this.writeState(state);
        return ok({ ok: true });
    }

    async getAttachment(
        docId: string,
        attachmentId: string,
        rev?: string
    ): Promise<CouchResponse<RpcJsonObject | ApiErrorBody>> {
        if (!this.isCreated()) return databaseNotFound();
        const hydration = await this.hydrateRefs([{ id: docId, ...(rev === undefined ? {} : { rev }) }], {
            attachments: true,
        });
        const doc = hydration[0]?.ok;
        if (!doc) return failure(404, "not_found", "missing");
        const attachment = attachmentValue(doc, attachmentId);
        if (!attachment || typeof attachment.data !== "string") return failure(404, "not_found", "missing");
        return ok({
            contentType:
                typeof attachment.content_type === "string"
                    ? attachment.content_type
                    : typeof attachment.contentType === "string"
                      ? attachment.contentType
                      : "application/octet-stream",
            data: attachment.data,
        });
    }

    private async processCompactionBatch(): Promise<boolean> {
        if (this.getMeta("compact_requested") !== "1") return false;
        const rows = this.all<{ doc_id: string; rev: string; r2_key: string; body_bytes: number }>(
            `SELECT r.doc_id, r.rev, r.r2_key, r.body_bytes
             FROM revisions r
             WHERE r.available = 1
               AND r.r2_key IS NOT NULL
               AND EXISTS (
                 SELECT 1 FROM revisions c WHERE c.doc_id = r.doc_id AND c.parent_rev = r.rev
               )
             LIMIT ?`,
            COMPACTION_BATCH_ROWS
        );
        if (rows.length === 0) {
            this.deleteMeta("compact_requested");
            return false;
        }
        const perPack = new Map<string, { count: number; bytes: number }>();
        let removedBytes = 0;
        for (const row of rows) {
            const existing = perPack.get(row.r2_key) ?? { count: 0, bytes: 0 };
            existing.count++;
            existing.bytes += row.body_bytes;
            perPack.set(row.r2_key, existing);
            removedBytes += row.body_bytes;
        }
        const state = this.readState();
        state.storage_bytes = Math.max(0, state.storage_bytes - removedBytes);
        this.ctx.storage.transactionSync(() => {
            for (const row of rows) {
                this.sql.exec(
                    "UPDATE revisions SET available = 0, r2_key = NULL, r2_member = NULL, body_bytes = 0 WHERE doc_id = ? AND rev = ?",
                    row.doc_id,
                    row.rev
                );
            }
            for (const [r2Key, removed] of perPack) {
                const refsRow = this.one<{ refs: number; bytes: number }>(
                    "SELECT refs, bytes FROM pack_refs WHERE r2_key = ?",
                    r2Key
                );
                if (!refsRow) continue;
                const remainingRefs = refsRow.refs - removed.count;
                if (remainingRefs <= 0) {
                    this.sql.exec("INSERT OR IGNORE INTO pending_pack_deletes(r2_key) VALUES(?)", r2Key);
                    this.sql.exec("DELETE FROM pack_refs WHERE r2_key = ?", r2Key);
                } else {
                    this.sql.exec(
                        "UPDATE pack_refs SET refs = ?, bytes = ? WHERE r2_key = ?",
                        remainingRefs,
                        Math.max(0, refsRow.bytes - removed.bytes),
                        r2Key
                    );
                }
            }
            this.writeState(state);
        });
        return true;
    }

    private async drainPendingDeletes(): Promise<boolean> {
        const rows = this.all<{ r2_key: string }>(
            "SELECT r2_key FROM pending_pack_deletes LIMIT ?",
            MAX_PENDING_DELETE_KEYS
        );
        if (rows.length === 0) return false;
        const keys = rows.map((row) => row.r2_key);
        await this.env.NOTES.delete(keys);
        for (const chunk of chunkArray(keys, 80)) {
            this.sql.exec(`DELETE FROM pending_pack_deletes WHERE r2_key IN (${placeholders(chunk.length)})`, ...chunk);
        }
        return true;
    }

    override async alarm(): Promise<void> {
        const drained = await this.drainPendingDeletes();
        const compacted = await this.processCompactionBatch();
        const pendingCount =
            this.one<{ count: number }>("SELECT COUNT(*) AS count FROM pending_pack_deletes")?.count ?? 0;
        const needsCompaction = this.getMeta("compact_requested") === "1";
        if (pendingCount > 0 || (compacted && needsCompaction) || drained) {
            await this.ctx.storage.setAlarm(Date.now() + 250);
        }
    }
}
