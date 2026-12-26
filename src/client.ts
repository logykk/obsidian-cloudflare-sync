import { isRecord, utf8ToBase64 } from "./helpers";

export interface DatabaseInfo {
    db_name: string;
    doc_count: number;
    update_seq: number;
}

export interface RemoteChange {
    seq: number;
    id: string;
    deleted?: boolean;
    doc?: Record<string, unknown>;
}

export interface ChangesResponse {
    results: RemoteChange[];
    last_seq: number;
    pending?: number;
}

export interface BulkResponseItem {
    ok?: boolean;
    id: string;
    rev?: string;
    error?: string;
    reason?: string;
    status?: number;
}

export class CloudflareSyncError extends Error {
    constructor(
        message: string,
        readonly status?: number,
        readonly code?: string
    ) {
        super(message);
        this.name = "CloudflareSyncError";
    }
}

export class CloudflareClient {
    private readonly serverUrl: string;
    private readonly databaseUrl: string;
    private readonly authorization: string;

    constructor(connection: { serverUrl: string; username: string; password: string; databaseName: string }) {
        this.serverUrl = connection.serverUrl.replace(/\/+$/, "");
        this.databaseUrl = `${this.serverUrl}/${encodeURIComponent(connection.databaseName)}`;
        this.authorization = `Basic ${utf8ToBase64(`${connection.username}:${connection.password}`)}`;
    }

    private headers(extra: Record<string, string> = {}): Record<string, string> {
        return {
            Authorization: this.authorization,
            Accept: "application/json",
            ...extra,
        };
    }

    private async parseError(response: Response): Promise<CloudflareSyncError> {
        let error = "request_failed";
        let reason = `Cloudflare returned HTTP ${response.status}.`;
        try {
            const body = await response.json();
            if (isRecord(body)) {
                if (typeof body.error === "string") error = body.error;
                if (typeof body.reason === "string") reason = body.reason;
            }
        } catch {
            // Keep the generic message when the response is not JSON.
        }
        if (response.status === 401) reason = "Incorrect username or password.";
        if (response.status === 404) reason = "The remote vault does not exist.";
        return new CloudflareSyncError(reason, response.status, error);
    }

    private async request(url: string, init: RequestInit = {}): Promise<Response> {
        let response: Response;
        try {
            response = await fetch(url, {
                ...init,
                headers: this.headers(init.body ? { "Content-Type": "application/json" } : {}),
                cache: "no-store",
            });
        } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") throw error;
            throw new CloudflareSyncError(
                "Could not reach Cloudflare Sync. Check your connection.",
                undefined,
                "network"
            );
        }
        if (!response.ok) throw await this.parseError(response);
        return response;
    }

    async ensureDatabase(): Promise<DatabaseInfo> {
        await this.request(`${this.serverUrl}/`);
        let exists = true;
        try {
            await this.request(this.databaseUrl);
        } catch (error) {
            if (!(error instanceof CloudflareSyncError) || error.status !== 404) throw error;
            exists = false;
        }
        if (!exists) {
            try {
                await this.request(this.databaseUrl, { method: "PUT" });
            } catch (error) {
                if (!(error instanceof CloudflareSyncError) || error.status !== 412) throw error;
            }
        }
        return await this.getInfo();
    }

    async getInfo(): Promise<DatabaseInfo> {
        const response = await this.request(this.databaseUrl);
        const body = await response.json();
        if (!isRecord(body)) throw new CloudflareSyncError("Cloudflare returned invalid vault information.");
        return {
            db_name: typeof body.db_name === "string" ? body.db_name : "",
            doc_count: Number(body.doc_count ?? 0),
            update_seq: Number(body.update_seq ?? 0),
        };
    }

    async getDocument(id: string): Promise<Record<string, unknown> | null> {
        try {
            const response = await this.request(`${this.databaseUrl}/${encodeURIComponent(id)}`);
            const body = await response.json();
            return isRecord(body) ? body : null;
        } catch (error) {
            if (error instanceof CloudflareSyncError && error.status === 404) return null;
            throw error;
        }
    }

    async putDocument(document: Record<string, unknown>): Promise<BulkResponseItem> {
        const id = typeof document._id === "string" ? document._id : "";
        if (!id) throw new CloudflareSyncError("Document has no identifier.");
        const response = await this.request(`${this.databaseUrl}/${encodeURIComponent(id)}`, {
            method: "PUT",
            body: JSON.stringify(document),
        });
        const body = await response.json();
        if (!isRecord(body) || typeof body.rev !== "string") {
            throw new CloudflareSyncError("Cloudflare did not return a revision.");
        }
        return { ok: true, id, rev: body.rev };
    }

    async bulkDocs(documents: Array<Record<string, unknown>>): Promise<BulkResponseItem[]> {
        const response = await this.request(`${this.databaseUrl}/_bulk_docs`, {
            method: "POST",
            body: JSON.stringify({ docs: documents, new_edits: true }),
        });
        const body = await response.json();
        if (!Array.isArray(body)) throw new CloudflareSyncError("Cloudflare returned an invalid save response.");
        return body.map((entry) => {
            if (!isRecord(entry))
                return {
                    id: "",
                    error: "invalid_response",
                    reason: "Invalid save response.",
                };
            return {
                ok: entry.ok === true,
                id: typeof entry.id === "string" ? entry.id : "",
                ...(typeof entry.rev === "string" ? { rev: entry.rev } : {}),
                ...(typeof entry.error === "string" ? { error: entry.error } : {}),
                ...(typeof entry.reason === "string" ? { reason: entry.reason } : {}),
                ...(typeof entry.status === "number" ? { status: entry.status } : {}),
            };
        });
    }

    async changes(
        since: number,
        options: {
            limit?: number;
            longPoll?: boolean;
            timeoutMs?: number;
            signal?: AbortSignal;
        } = {}
    ): Promise<ChangesResponse> {
        const parameters = new URLSearchParams({
            since: String(since),
            include_docs: "true",
            style: "all_docs",
            limit: String(options.limit ?? 100),
        });
        if (options.longPoll) {
            parameters.set("feed", "longpoll");
            parameters.set("timeout", String(options.timeoutMs ?? 20_000));
        }
        const response = await this.request(`${this.databaseUrl}/_changes?${parameters.toString()}`, {
            signal: options.signal,
        });
        const body = await response.json();
        if (!isRecord(body) || !Array.isArray(body.results)) {
            throw new CloudflareSyncError("Cloudflare returned an invalid changes response.");
        }
        const results: RemoteChange[] = [];
        for (const entry of body.results) {
            if (!isRecord(entry) || typeof entry.seq !== "number" || typeof entry.id !== "string") continue;
            results.push({
                seq: entry.seq,
                id: entry.id,
                ...(entry.deleted === true ? { deleted: true } : {}),
                ...(isRecord(entry.doc) ? { doc: entry.doc } : {}),
            });
        }
        return {
            results,
            last_seq: typeof body.last_seq === "number" ? body.last_seq : since,
            ...(typeof body.pending === "number" ? { pending: body.pending } : {}),
        };
    }

    async waitForChanges(since: number, signal: AbortSignal): Promise<ChangesResponse> {
        return await this.changes(since, {
            longPoll: true,
            timeoutMs: 20_000,
            limit: 100,
            signal,
        });
    }
}
