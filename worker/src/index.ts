import {
    type AllDocsMetaResult,
    type AllDocsOptions,
    type ChangeRow,
    type ChangesOptions,
    type ChangesResult,
    type CouchResponse,
    type GetDocumentOptions,
    type HydrationOptions,
    type RevisionRef,
    isCouchSuccess,
} from "./database";
import { allowedCorsOrigin, isJsonObject, isValidDatabaseName, type JsonObject, type JsonValue } from "./protocol";

export { VaultDatabase } from "./database";

const COUCHDB_SERVER_HEADER = "CouchDB/3.4.1 (Cloudflare Sync)";
const SESSION_TIMEOUT_MS = 20_000;
const MAX_HYDRATED_ROWS = 1000;
const HYDRATION_BATCH_SIZE = 25;
const CONTINUOUS_CHANGES_PAGE_SIZE = 500;

function decodePathSegment(segment: string): string | undefined {
    try {
        return decodeURIComponent(segment);
    } catch {
        return undefined;
    }
}

function commonHeaders(request: Request, env: Env, extra: Record<string, string> = {}): Headers {
    const headers = new Headers(extra);
    const origin = request.headers.get("Origin");
    const allowedOrigin = allowedCorsOrigin(origin, env.ALLOWED_ORIGINS);
    if (allowedOrigin) {
        headers.set("Access-Control-Allow-Origin", allowedOrigin);
        headers.set("Access-Control-Allow-Credentials", "true");
        headers.append("Vary", "Origin");
    }
    headers.set("Access-Control-Allow-Methods", "GET, HEAD, POST, PUT, DELETE, OPTIONS");
    headers.set(
        "Access-Control-Allow-Headers",
        request.headers.get("Access-Control-Request-Headers") ??
            "Authorization, Content-Type, Accept, Origin, Cache-Control, Pragma"
    );
    headers.set("Access-Control-Expose-Headers", "ETag, Server, X-Couch-Request-ID");
    headers.set("Access-Control-Max-Age", "86400");
    headers.set("Cache-Control", "no-store");
    headers.set("Server", COUCHDB_SERVER_HEADER);
    return headers;
}

function jsonResponse(
    request: Request,
    env: Env,
    status: number,
    body: unknown,
    extraHeaders: Record<string, string> = {},
    includeBody = true
): Response {
    const headers = commonHeaders(request, env, {
        "Content-Type": "application/json; charset=utf-8",
        ...extraHeaders,
    });
    if (!includeBody || request.method === "HEAD") {
        return new Response(null, { status, headers });
    }
    return new Response(JSON.stringify(body), { status, headers });
}

function errorBody(error: string, reason: string): JsonObject {
    return { error, reason };
}

function apiFailure(request: Request, env: Env, status: number, error: string, reason: string): Response {
    return jsonResponse(request, env, status, errorBody(error, reason), {
        ...(status === 401 ? { "WWW-Authenticate": 'Basic realm="Cloudflare Sync"' } : {}),
    });
}

async function secureEquals(left: string, right: string): Promise<boolean> {
    const encoder = new TextEncoder();
    const [leftDigest, rightDigest] = await Promise.all([
        crypto.subtle.digest("SHA-256", encoder.encode(left)),
        crypto.subtle.digest("SHA-256", encoder.encode(right)),
    ]);
    const leftBytes = new Uint8Array(leftDigest);
    const rightBytes = new Uint8Array(rightDigest);
    let difference = 0;
    for (let index = 0; index < leftBytes.length; index++) difference |= leftBytes[index] ^ rightBytes[index];
    return difference === 0;
}

function parseBasicAuthorization(header: string): { username: string; password: string } | undefined {
    const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim());
    if (!match) return undefined;
    try {
        const binary = atob(match[1]);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
        const decoded = new TextDecoder().decode(bytes);
        const separator = decoded.indexOf(":");
        if (separator < 0) return undefined;
        return { username: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
    } catch {
        return undefined;
    }
}

async function authenticate(
    request: Request,
    env: Env
): Promise<{ ok: true; username: string } | { ok: false; response: Response }> {
    const configuredUsername = env.SYNC_USERNAME ?? "";
    const configuredPassword = env.SYNC_PASSWORD ?? "";
    if (!configuredUsername || !configuredPassword) {
        return {
            ok: false,
            response: apiFailure(
                request,
                env,
                503,
                "server_misconfigured",
                "Set SYNC_USERNAME and the SYNC_PASSWORD Worker secret before serving requests."
            ),
        };
    }
    const header = request.headers.get("Authorization");
    if (!header) {
        return { ok: false, response: apiFailure(request, env, 401, "unauthorized", "Authentication is required.") };
    }
    const credentials = parseBasicAuthorization(header);
    if (!credentials) {
        return { ok: false, response: apiFailure(request, env, 401, "unauthorized", "Invalid credentials.") };
    }
    const [usernameMatches, passwordMatches] = await Promise.all([
        secureEquals(credentials.username, configuredUsername),
        secureEquals(credentials.password, configuredPassword),
    ]);
    if (!usernameMatches || !passwordMatches) {
        return { ok: false, response: apiFailure(request, env, 401, "unauthorized", "Invalid credentials.") };
    }
    return { ok: true, username: configuredUsername };
}

function queryBoolean(url: URL, name: string): boolean {
    return url.searchParams.get(name) === "true";
}

function queryInteger(url: URL, name: string): number | undefined {
    const raw = url.searchParams.get(name);
    if (raw === null || raw === "") return undefined;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseJsonStringParameter(url: URL, name: string): string | undefined {
    const raw = url.searchParams.get(name);
    if (raw === null) return undefined;
    try {
        const parsed = JSON.parse(raw) as JsonValue;
        if (typeof parsed === "string") return parsed;
        if (typeof parsed === "number" || typeof parsed === "boolean") return String(parsed);
    } catch {
        return raw;
    }
    return raw;
}

function parseJsonArrayParameter(url: URL, name: string): string[] | undefined {
    const raw = url.searchParams.get(name);
    if (raw === null) return undefined;
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string")) return parsed;
    } catch {
        return undefined;
    }
    return undefined;
}

async function parseJsonObjectOrFail(
    request: Request,
    env: Env
): Promise<{ ok: true; body: JsonObject } | { ok: false; response: Response }> {
    const text = await request.text();
    if (text.trim() === "")
        return { ok: false, response: apiFailure(request, env, 400, "bad_request", "A JSON object is required.") };
    try {
        const parsed = JSON.parse(text) as unknown;
        if (!isJsonObject(parsed)) {
            return { ok: false, response: apiFailure(request, env, 400, "bad_request", "A JSON object is required.") };
        }
        return { ok: true, body: parsed };
    } catch {
        return {
            ok: false,
            response: apiFailure(request, env, 400, "bad_request", "The request body is not valid JSON."),
        };
    }
}

function directoryInfo(username: string): JsonObject {
    return {
        admins: { [username]: "configured-by-worker-secret" },
        chttpd: {
            require_valid_user: "true",
            enable_cors: "true",
            max_http_request_size: "4294967296",
        },
        chttpd_auth: { require_valid_user: "true" },
        couchdb: { max_document_size: "50000000" },
        cors: {
            credentials: "true",
            origins: "app://obsidian.md,capacitor://localhost,http://localhost",
        },
        httpd: { enable_cors: "true", "WWW-Authenticate": 'Basic realm="Cloudflare Sync"' },
    };
}

function databaseStub(env: Env, databaseName: string) {
    return env.VAULT.getByName(databaseName);
}

function responsesToJson(request: Request, env: Env, response: CouchResponse<unknown>): Response {
    if (response.status === 201 && isJsonObject(response.body) && typeof response.body.rev === "string") {
        return jsonResponse(request, env, response.status, response.body, { ETag: `"${response.body.rev}"` });
    }
    if (response.status === 200 && isJsonObject(response.body) && typeof response.body._rev === "string") {
        return jsonResponse(request, env, response.status, response.body, { ETag: `"${response.body._rev}"` });
    }
    return jsonResponse(request, env, response.status, response.body);
}

function decodeAttachmentBytes(base64: string): Uint8Array {
    const binary = atob(base64.replace(/\s+/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
}

function encodeAttachmentBytes(bytes: Uint8Array): string {
    let binary = "";
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return btoa(binary);
}

async function hydrateRefsInBatches(
    stub: ReturnType<typeof databaseStub>,
    refs: readonly RevisionRef[],
    options: HydrationOptions
): Promise<Array<{ ok?: JsonObject; error?: string; reason?: string; status?: number }> | CouchResponse<unknown>> {
    const results: Array<{ ok?: JsonObject; error?: string; reason?: string; status?: number }> = [];
    for (const chunk of chunks(refs, HYDRATION_BATCH_SIZE)) {
        const response = (await stub.hydrateDocuments(chunk, options)) as unknown as {
            status: number;
            body: unknown;
        };
        const body = response.body as {
            results?: Array<{ ok?: JsonObject; error?: string; reason?: string; status?: number }>;
        };
        if (response.status >= 400 || !Array.isArray(body.results)) {
            return response;
        }
        results.push(...body.results);
    }
    return results;
}

function chunks<T>(values: readonly T[], size: number): T[][] {
    const result: T[][] = [];
    for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
    return result;
}

async function handleAllDocs(
    request: Request,
    env: Env,
    stub: ReturnType<typeof databaseStub>,
    url: URL
): Promise<Response> {
    const body = request.method === "POST" ? await parseJsonObjectOrFail(request, env) : undefined;
    if (body && !body.ok) return body.response;
    const keysFromBody = body?.ok && Array.isArray(body.body.keys) ? body.body.keys : undefined;
    const keysFromQuery = parseJsonArrayParameter(url, "keys");
    const keys = keysFromBody ?? keysFromQuery;
    if (keys && !keys.every((key) => typeof key === "string")) {
        return apiFailure(request, env, 400, "bad_request", "All keys must be document identifier strings.");
    }
    const limit = queryInteger(url, "limit");
    const skip = queryInteger(url, "skip");
    const options: AllDocsOptions = {
        ...(keys ? { keys } : {}),
        ...(url.searchParams.has("key") ? { key: parseJsonStringParameter(url, "key") } : {}),
        ...(url.searchParams.has("startkey") ? { startkey: parseJsonStringParameter(url, "startkey") } : {}),
        ...(url.searchParams.has("endkey") ? { endkey: parseJsonStringParameter(url, "endkey") } : {}),
        ...(queryBoolean(url, "descending") ? { descending: true } : {}),
        ...(url.searchParams.has("inclusive_end") ? { inclusiveEnd: queryBoolean(url, "inclusive_end") } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(skip !== undefined ? { skip } : {}),
        ...(queryBoolean(url, "update_seq") ? { updateSeq: true } : {}),
    };
    const response = await stub.allDocsMeta(options);
    if (!isCouchSuccess(response) || !Array.isArray(response.body.rows)) {
        return responsesToJson(request, env, response);
    }
    const meta: AllDocsMetaResult = response.body;
    if (!queryBoolean(url, "include_docs")) return jsonResponse(request, env, 200, meta);
    const rows = meta.rows.map((row) => ({ ...row }));
    const hydratable: Array<{ index: number; ref: RevisionRef }> = [];
    rows.forEach((row, index) => {
        if (row.value && !row.value.deleted) hydratable.push({ index, ref: { id: row.key, rev: row.value.rev } });
    });
    if (hydratable.length > MAX_HYDRATED_ROWS) {
        return apiFailure(
            request,
            env,
            400,
            "bad_request",
            `include_docs supports at most ${MAX_HYDRATED_ROWS} document bodies per request.`
        );
    }
    const hydration = await hydrateRefsInBatches(
        stub,
        hydratable.map((item) => item.ref),
        {
            conflicts: queryBoolean(url, "conflicts"),
            attachments: queryBoolean(url, "attachments"),
        }
    );
    if (!Array.isArray(hydration)) return responsesToJson(request, env, hydration);
    hydratable.forEach((item, index) => {
        const hydrated = hydration[index];
        const row = rows[item.index];
        if (hydrated?.ok) {
            (row as { doc?: JsonObject | null }).doc = hydrated.ok;
        } else if (row) {
            (row as { error?: string }).error = hydrated?.error ?? "not_found";
        }
    });
    for (const row of rows) {
        if (row.value?.deleted) (row as { doc?: null }).doc = null;
    }
    return jsonResponse(request, env, 200, { ...meta, rows });
}

interface ParsedChangesQuery {
    readonly options: ChangesOptions;
    readonly feed: "normal" | "longpoll" | "continuous";
    readonly includeDocs: boolean;
    readonly conflicts: boolean;
    readonly attachments: boolean;
    readonly timeoutMs: number;
    readonly feedLimit?: number;
}

async function parseChangesRequest(
    request: Request,
    env: Env,
    url: URL
): Promise<{ ok: true; parsed: ParsedChangesQuery } | { ok: false; response: Response }> {
    const body = request.method === "POST" ? await parseJsonObjectOrFail(request, env) : undefined;
    if (body && !body.ok) return body;
    const jsonBody = body?.ok ? body.body : undefined;
    const rawSince = url.searchParams.get("since") ?? "0";
    let since: number | "now";
    if (rawSince === "now") since = "now";
    else {
        const parsed = Number(rawSince);
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
            return {
                ok: false,
                response: apiFailure(
                    request,
                    env,
                    400,
                    "bad_request",
                    "The since value must be a non-negative integer or now."
                ),
            };
        }
        since = parsed;
    }
    const feedParam = url.searchParams.get("feed") ?? "normal";
    if (feedParam !== "normal" && feedParam !== "longpoll" && feedParam !== "continuous") {
        return { ok: false, response: apiFailure(request, env, 400, "bad_request", "Unsupported changes feed type.") };
    }
    const style = url.searchParams.get("style") === "main_only" ? "main_only" : "all_docs";
    let docIds: string[] | undefined;
    let selector: JsonObject | undefined;
    const filter = url.searchParams.get("filter");
    if (filter === "_doc_ids") {
        const candidate =
            jsonBody?.doc_ids ??
            (url.searchParams.has("doc_ids") ? parseJsonArrayParameter(url, "doc_ids") : undefined);
        if (!Array.isArray(candidate) || !candidate.every((id) => typeof id === "string")) {
            return {
                ok: false,
                response: apiFailure(request, env, 400, "bad_request", "The _doc_ids filter requires a doc_ids array."),
            };
        }
        docIds = candidate;
    } else if (filter === "_selector") {
        const candidate =
            jsonBody?.selector ??
            (url.searchParams.has("selector") ? parseJsonStringParameter(url, "selector") : undefined);
        let parsed: unknown = candidate;
        if (typeof candidate === "string") {
            try {
                parsed = JSON.parse(candidate);
            } catch {
                parsed = undefined;
            }
        }
        if (!isJsonObject(parsed)) {
            return {
                ok: false,
                response: apiFailure(
                    request,
                    env,
                    400,
                    "bad_request",
                    "The _selector filter requires a selector object."
                ),
            };
        }
        selector = parsed;
    } else if (filter) {
        return {
            ok: false,
            response: apiFailure(
                request,
                env,
                400,
                "bad_request",
                "Only the _doc_ids and _selector changes filters are supported."
            ),
        };
    }
    const limit = queryInteger(url, "limit");
    const timeout = queryInteger(url, "timeout");
    const options: ChangesOptions = {
        since,
        ...(limit !== undefined ? { limit } : {}),
        style,
        ...(docIds ? { docIds } : {}),
        ...(selector ? { selector } : {}),
    };
    return {
        ok: true,
        parsed: {
            options,
            feed: feedParam,
            includeDocs: queryBoolean(url, "include_docs"),
            conflicts: queryBoolean(url, "conflicts"),
            attachments: queryBoolean(url, "attachments"),
            timeoutMs: timeout ?? SESSION_TIMEOUT_MS,
            ...(limit !== undefined ? { feedLimit: limit } : {}),
        },
    };
}

async function hydrateChangeRows(
    request: Request,
    env: Env,
    stub: ReturnType<typeof databaseStub>,
    result: ChangesResult,
    includeDocs: boolean,
    conflicts: boolean,
    attachments: boolean
): Promise<ChangesResult | Response> {
    if (!includeDocs || result.results.length === 0) return result;
    if (result.results.length > MAX_HYDRATED_ROWS) {
        return apiFailure(
            request,
            env,
            400,
            "bad_request",
            `include_docs supports at most ${MAX_HYDRATED_ROWS} changes per request.`
        );
    }
    const hydration = await hydrateRefsInBatches(
        stub,
        result.results.map((row) => ({ id: row.id })),
        { conflicts, attachments }
    );
    if (!Array.isArray(hydration)) return jsonResponse(request, env, hydration.status, hydration.body);
    const rows: Array<ChangeRow & { readonly doc?: JsonObject }> = result.results.map((row, index) => ({
        ...row,
        ...(hydration[index]?.ok ? { doc: hydration[index].ok } : {}),
    }));
    return { ...result, results: rows };
}

async function handleChanges(
    request: Request,
    env: Env,
    stub: ReturnType<typeof databaseStub>,
    url: URL
): Promise<Response> {
    const parsed = await parseChangesRequest(request, env, url);
    if (!parsed.ok) return parsed.response;
    const query = parsed.parsed;
    if (query.feed === "continuous") return await handleContinuousChanges(request, env, stub, query);
    const response =
        query.feed === "longpoll"
            ? await stub.waitForChanges({ ...query.options, timeoutMs: query.timeoutMs })
            : await stub.changesOnce(query.options);
    if (!isCouchSuccess(response) || !Array.isArray(response.body.results)) {
        return responsesToJson(request, env, response);
    }
    const hydrated = await hydrateChangeRows(
        request,
        env,
        stub,
        response.body,
        query.includeDocs,
        query.conflicts,
        query.attachments
    );
    if (hydrated instanceof Response) return hydrated;
    return jsonResponse(request, env, 200, hydrated);
}

async function handleContinuousChanges(
    request: Request,
    env: Env,
    stub: ReturnType<typeof databaseStub>,
    query: ParsedChangesQuery
): Promise<Response> {
    let cursor = typeof query.options.since === "number" ? query.options.since : 0;
    if (query.options.since === "now") {
        const target = await stub.changesOnce({ since: "now", limit: 0, style: query.options.style });
        if (!isCouchSuccess(target) || typeof target.body.last_seq !== "number") {
            return responsesToJson(request, env, target);
        }
        cursor = target.body.last_seq;
    }
    const totalLimit = query.feedLimit ?? Number.POSITIVE_INFINITY;
    let remaining = totalLimit;
    const fetchPage = async () => {
        const pageLimit = Math.min(CONTINUOUS_CHANGES_PAGE_SIZE, remaining);
        const pageResponse = await stub.changesOnce({
            ...query.options,
            since: cursor,
            limit: pageLimit,
        });
        return pageResponse;
    };
    let firstResponse: CouchResponse<unknown>;
    if (remaining <= 0) {
        firstResponse = { status: 200, body: { results: [], last_seq: cursor, pending: 0 } satisfies ChangesResult };
    } else {
        firstResponse = await fetchPage();
    }
    if (
        firstResponse.status !== 200 ||
        !isJsonObject(firstResponse.body) ||
        !Array.isArray(firstResponse.body.results) ||
        typeof firstResponse.body.last_seq !== "number"
    ) {
        return responsesToJson(request, env, firstResponse);
    }
    let currentPage = firstResponse.body as unknown as ChangesResult;
    let finished = false;
    const enqueuePage = (controller: ReadableStreamDefaultController<Uint8Array>, page: ChangesResult) => {
        const encoder = new TextEncoder();
        for (const row of page.results) {
            cursor = row.seq;
            controller.enqueue(encoder.encode(`${JSON.stringify(row)}\n`));
            if (Number.isFinite(remaining)) remaining--;
        }
        if (
            page.results.length === 0 ||
            page.results.length < Math.min(CONTINUOUS_CHANGES_PAGE_SIZE, remaining + page.results.length) ||
            remaining <= 0
        ) {
            finished = true;
        }
    };
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
            enqueuePage(controller, currentPage);
            if (finished) {
                controller.enqueue(encoder.encode(`${JSON.stringify({ last_seq: cursor })}\n`));
                controller.close();
            }
        },
        async pull(controller) {
            if (finished) return;
            const nextResponse = await fetchPage();
            const nextBody = nextResponse.body as unknown as Partial<ChangesResult>;
            if (nextResponse.status !== 200 || !Array.isArray(nextBody.results)) {
                controller.enqueue(
                    encoder.encode(
                        `${JSON.stringify({ error: "stream_failed", reason: "Could not read the next changes page." })}\n`
                    )
                );
                controller.close();
                finished = true;
                return;
            }
            currentPage = nextBody as ChangesResult;
            enqueuePage(controller, currentPage);
            if (finished) {
                controller.enqueue(encoder.encode(`${JSON.stringify({ last_seq: cursor })}\n`));
                controller.close();
            }
        },
    });
    const headers = commonHeaders(request, env, {
        "Content-Type": "application/json; charset=utf-8",
    });
    return new Response(stream, { status: 200, headers });
}

async function handleDocument(
    request: Request,
    env: Env,
    stub: ReturnType<typeof databaseStub>,
    url: URL,
    docId: string
): Promise<Response> {
    if (docId.startsWith("_local/")) {
        if (request.method === "GET" || request.method === "HEAD") {
            const response = await stub.getLocalDocument(docId);
            return responsesToJson(request, env, response);
        }
        if (request.method === "PUT") {
            const parsed = await parseJsonObjectOrFail(request, env);
            if (!parsed.ok) return parsed.response;
            const response = await stub.putLocalDocument({ ...parsed.body, _id: docId });
            return responsesToJson(request, env, response);
        }
        if (request.method === "DELETE") {
            const rev = url.searchParams.get("rev") ?? "";
            const response = await stub.deleteLocalDocument(docId, rev);
            return responsesToJson(request, env, response);
        }
        return apiFailure(request, env, 405, "method_not_allowed", "Unsupported method for a local document.");
    }

    if (request.method === "GET" || request.method === "HEAD") {
        const rawOpenRevs = url.searchParams.get("open_revs");
        let openRevs: GetDocumentOptions["openRevs"];
        if (rawOpenRevs === "all") openRevs = "all";
        else if (rawOpenRevs !== null) {
            const parsed = parseJsonArrayParameter(url, "open_revs");
            if (!parsed)
                return apiFailure(
                    request,
                    env,
                    400,
                    "bad_request",
                    "open_revs must be all or a JSON array of revisions."
                );
            openRevs = parsed;
        }
        const options: GetDocumentOptions = {
            ...(url.searchParams.has("rev") ? { rev: url.searchParams.get("rev") ?? undefined } : {}),
            ...(openRevs !== undefined ? { openRevs } : {}),
            revs: queryBoolean(url, "revs"),
            revsInfo: queryBoolean(url, "revs_info"),
            conflicts: queryBoolean(url, "conflicts"),
            attachments: queryBoolean(url, "attachments"),
        };
        const response = await stub.getDocument(docId, options);
        return responsesToJson(request, env, response);
    }
    if (request.method === "PUT") {
        const parsed = await parseJsonObjectOrFail(request, env);
        if (!parsed.ok) return parsed.response;
        const response = await stub.putDocument(docId, parsed.body);
        return responsesToJson(request, env, response);
    }
    if (request.method === "DELETE") {
        const rev = url.searchParams.get("rev") ?? "";
        const response = await stub.deleteDocument(docId, rev);
        return responsesToJson(request, env, response);
    }
    return apiFailure(request, env, 405, "method_not_allowed", "Unsupported method for a document.");
}

async function handleAttachment(
    request: Request,
    env: Env,
    stub: ReturnType<typeof databaseStub>,
    url: URL,
    docId: string,
    attachmentId: string
): Promise<Response> {
    if (request.method === "GET" || request.method === "HEAD") {
        const rev = url.searchParams.get("rev") ?? undefined;
        const response = await stub.getAttachment(docId, attachmentId, rev);
        const attachmentBody = response.body as { data?: unknown; contentType?: unknown };
        if (response.status >= 400 || typeof attachmentBody.data !== "string") {
            return responsesToJson(request, env, response);
        }
        const bytes = decodeAttachmentBytes(attachmentBody.data);
        const headers = commonHeaders(request, env, {
            "Content-Type":
                typeof attachmentBody.contentType === "string"
                    ? attachmentBody.contentType
                    : "application/octet-stream",
        });
        const buffer = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(buffer).set(bytes);
        return new Response(request.method === "HEAD" ? null : buffer, { status: 200, headers });
    }
    if (request.method === "PUT") {
        const rev = url.searchParams.get("rev") ?? undefined;
        const contentType = request.headers.get("Content-Type") ?? "application/octet-stream";
        const data = encodeAttachmentBytes(new Uint8Array(await request.arrayBuffer()));
        const existing = await stub.getDocument(docId, { attachments: true });
        const existingValue = existing.body as unknown;
        let document: JsonObject;
        if (existing.status < 400 && isJsonObject(existingValue)) {
            const existingDocument = existingValue;
            if (rev !== undefined && existingDocument._rev !== rev)
                return apiFailure(request, env, 409, "conflict", "Document update conflict.");
            document = { ...existingDocument };
        } else if (existing.status === 404 && rev === undefined) {
            document = { _id: docId };
        } else {
            return responsesToJson(request, env, existing);
        }
        const attachments = isJsonObject(document._attachments) ? { ...document._attachments } : {};
        attachments[attachmentId] = { content_type: contentType, data };
        document._attachments = attachments;
        const response = await stub.putDocument(docId, document);
        return responsesToJson(request, env, response);
    }
    if (request.method === "DELETE") {
        const rev = url.searchParams.get("rev") ?? undefined;
        const existing = await stub.getDocument(docId, { attachments: true });
        const existingValue = existing.body as unknown;
        if (existing.status >= 400 || !isJsonObject(existingValue)) return responsesToJson(request, env, existing);
        const existingDocument = existingValue;
        if (rev !== undefined && existingDocument._rev !== rev)
            return apiFailure(request, env, 409, "conflict", "Document update conflict.");
        const document = { ...existingDocument };
        if (isJsonObject(document._attachments)) {
            const attachments = { ...document._attachments };
            delete attachments[attachmentId];
            document._attachments = attachments;
        }
        const response = await stub.putDocument(docId, document);
        return responsesToJson(request, env, response);
    }
    return apiFailure(request, env, 405, "method_not_allowed", "Unsupported method for an attachment.");
}

async function handleDatabaseRequest(
    request: Request,
    env: Env,
    url: URL,
    databaseName: string,
    rest: string[]
): Promise<Response> {
    const stub = databaseStub(env, databaseName);
    if (rest.length === 0) {
        if (request.method === "GET" || request.method === "HEAD")
            return responsesToJson(request, env, await stub.getInfo());
        if (request.method === "PUT") return responsesToJson(request, env, await stub.createDatabase());
        if (request.method === "DELETE") return responsesToJson(request, env, await stub.destroyDatabase());
        if (request.method === "POST") {
            const parsed = await parseJsonObjectOrFail(request, env);
            if (!parsed.ok) return parsed.response;
            const id = crypto.randomUUID();
            const response = await stub.putDocument(id, parsed.body);
            return responsesToJson(request, env, response);
        }
        return apiFailure(request, env, 405, "method_not_allowed", "Unsupported method for a database.");
    }

    const first = rest[0];
    if (first === "_all_docs" && (request.method === "GET" || request.method === "POST")) {
        return await handleAllDocs(request, env, stub, url);
    }
    if (first === "_changes" && (request.method === "GET" || request.method === "POST")) {
        return await handleChanges(request, env, stub, url);
    }
    if (first === "_bulk_docs" && request.method === "POST") {
        const parsed = await parseJsonObjectOrFail(request, env);
        if (!parsed.ok) return parsed.response;
        if (!Array.isArray(parsed.body.docs) || !parsed.body.docs.every((doc) => isJsonObject(doc))) {
            return apiFailure(request, env, 400, "bad_request", "The request body must contain a docs array.");
        }
        const response = await stub.bulkDocs(parsed.body.docs, parsed.body.new_edits !== false);
        return responsesToJson(request, env, response);
    }
    if (first === "_bulk_get" && request.method === "POST") {
        const parsed = await parseJsonObjectOrFail(request, env);
        if (!parsed.ok) return parsed.response;
        if (!Array.isArray(parsed.body.docs)) {
            return apiFailure(request, env, 400, "bad_request", "The request body must contain a docs array.");
        }
        const refs: RevisionRef[] = [];
        for (const candidate of parsed.body.docs) {
            if (!isJsonObject(candidate) || typeof candidate.id !== "string") {
                return apiFailure(request, env, 400, "bad_request", "Each bulk_get entry requires a string id.");
            }
            if (candidate.rev !== undefined && typeof candidate.rev !== "string") {
                return apiFailure(request, env, 400, "bad_request", "Each bulk_get rev must be a string.");
            }
            refs.push({ id: candidate.id, ...(typeof candidate.rev === "string" ? { rev: candidate.rev } : {}) });
        }
        if (refs.length > 1000)
            return apiFailure(request, env, 400, "bad_request", "bulk_get accepts at most 1000 references.");
        const results: unknown[] = [];
        for (const chunk of chunks(refs, HYDRATION_BATCH_SIZE)) {
            const response = await stub.bulkGet(chunk, {
                revs: queryBoolean(url, "revs"),
                attachments: queryBoolean(url, "attachments"),
            });
            const responseBody = response.body as { results?: unknown[] };
            if (response.status >= 400 || !Array.isArray(responseBody.results)) {
                return responsesToJson(request, env, response);
            }
            results.push(...responseBody.results);
        }
        return jsonResponse(request, env, 200, { results });
    }
    if (first === "_revs_diff" && request.method === "POST") {
        const parsed = await parseJsonObjectOrFail(request, env);
        if (!parsed.ok) return parsed.response;
        const diff: Record<string, string[]> = {};
        for (const [id, value] of Object.entries(parsed.body)) {
            if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) diff[id] = value;
        }
        return responsesToJson(request, env, await stub.revsDiff(diff));
    }
    if (first === "_compact") {
        if (request.method !== "POST")
            return apiFailure(request, env, 405, "method_not_allowed", "Compaction requires POST.");
        return responsesToJson(request, env, await stub.compact());
    }
    if (first === "_revs_limit") {
        if (request.method === "GET" || request.method === "HEAD") {
            return responsesToJson(request, env, await stub.getRevsLimit());
        }
        if (request.method === "PUT") {
            const raw = await request.text();
            const limit = Number(raw.trim());
            return responsesToJson(request, env, await stub.setRevsLimit(limit));
        }
        return apiFailure(request, env, 405, "method_not_allowed", "Unsupported method for revs_limit.");
    }
    if (first === "_find" && request.method === "POST") {
        const parsed = await parseJsonObjectOrFail(request, env);
        if (!parsed.ok) return parsed.response;
        if (!isJsonObject(parsed.body.selector)) {
            return apiFailure(request, env, 400, "bad_request", "A selector object is required.");
        }
        const limit = typeof parsed.body.limit === "number" ? parsed.body.limit : 25;
        const skip = typeof parsed.body.skip === "number" ? parsed.body.skip : 0;
        const sortDescending =
            Array.isArray(parsed.body.sort) && isJsonObject(parsed.body.sort[0]) && parsed.body.sort[0]._id === "desc";
        const metadata = await stub.findMetadata({
            selector: parsed.body.selector,
            limit,
            skip,
            sortDescending,
        });
        if (!isCouchSuccess(metadata) || !Array.isArray(metadata.body.rows)) {
            return responsesToJson(request, env, metadata);
        }
        const refs = metadata.body.rows
            .filter(isJsonObject)
            .map((row) => ({ id: String(row.id), rev: String(row.rev) }));
        const hydration = await hydrateRefsInBatches(stub, refs, { conflicts: true });
        if (!Array.isArray(hydration)) return responsesToJson(request, env, hydration);
        let docs = hydration.filter((item) => item?.ok).map((item) => item.ok as JsonObject);
        if (Array.isArray(parsed.body.fields)) {
            const fields = parsed.body.fields.filter((field): field is string => typeof field === "string");
            docs = docs.map((doc) => {
                const projected: JsonObject = {};
                for (const field of fields) {
                    if (field in doc) projected[field] = doc[field];
                }
                return projected;
            });
        }
        return jsonResponse(request, env, 200, { docs });
    }
    if (first === "_explain" && request.method === "POST") {
        const parsed = await parseJsonObjectOrFail(request, env);
        if (!parsed.ok) return parsed.response;
        return jsonResponse(request, env, 200, {
            dbname: databaseName,
            index: { ddoc: null, name: "_all_docs", type: "special", def: { fields: [{ _id: "asc" }] } },
            selector: parsed.body.selector ?? {},
            opts: { limit: parsed.body.limit ?? 25, skip: parsed.body.skip ?? 0, bookmark: "nil" },
            limit: parsed.body.limit ?? 25,
            skip: parsed.body.skip ?? 0,
            fields: parsed.body.fields ?? "all_fields",
        });
    }
    if (first === "_index") {
        if (request.method === "GET" || request.method === "HEAD") {
            return responsesToJson(request, env, await stub.listIndexes());
        }
        if (request.method === "POST") {
            const parsed = await parseJsonObjectOrFail(request, env);
            if (!parsed.ok) return parsed.response;
            return responsesToJson(request, env, await stub.createIndex(parsed.body));
        }
        if (request.method === "DELETE" && rest.length >= 4) {
            return responsesToJson(request, env, await stub.deleteIndex(rest[3]));
        }
        return apiFailure(request, env, 405, "method_not_allowed", "Unsupported index operation.");
    }
    if (first === "_local") {
        if (rest.length < 2)
            return apiFailure(request, env, 400, "bad_request", "A local document identifier is required.");
        return await handleDocument(request, env, stub, url, `_local/${rest.slice(1).join("/")}`);
    }
    if (first === "_design") {
        if (rest.length < 2)
            return apiFailure(request, env, 400, "bad_request", "A design document identifier is required.");
        if (rest.length >= 3) {
            return await handleAttachment(request, env, stub, url, `_design/${rest[1]}`, rest.slice(2).join("/"));
        }
        return await handleDocument(request, env, stub, url, `_design/${rest[1]}`);
    }
    if (rest.length >= 2) {
        return await handleAttachment(request, env, stub, url, rest[0], rest.slice(1).join("/"));
    }
    return await handleDocument(request, env, stub, url, rest[0]);
}

async function handleRequest(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
        const origin = request.headers.get("Origin");
        if (origin && !allowedCorsOrigin(origin, env.ALLOWED_ORIGINS)) {
            return jsonResponse(request, env, 403, errorBody("forbidden", "Origin is not allowed."));
        }
        return new Response(null, { status: 204, headers: commonHeaders(request, env) });
    }
    if (url.pathname === "/healthz" && request.method === "GET") {
        return jsonResponse(request, env, 200, { ok: true });
    }
    const auth = await authenticate(request, env);
    if (!auth.ok) return auth.response;
    const rawSegments = url.pathname.split("/").filter(Boolean);
    const segments: string[] = [];
    for (const raw of rawSegments) {
        const decoded = decodePathSegment(raw);
        if (decoded === undefined)
            return apiFailure(request, env, 400, "bad_request", "The request path is not valid percent-encoding.");
        segments.push(decoded);
    }
    if (segments.length === 0) {
        return jsonResponse(request, env, 200, {
            couchdb: "Welcome",
            version: "3.4.1",
            vendor: { name: "Cloudflare Sync" },
        });
    }
    if (segments[0] === "_node") {
        if (segments[1] === "_local" && segments[2] === "_config") {
            if (request.method === "GET" || request.method === "HEAD") {
                return jsonResponse(request, env, 200, directoryInfo(auth.username));
            }
            if (request.method === "PUT") return jsonResponse(request, env, 200, "ok");
            return apiFailure(request, env, 405, "method_not_allowed", "Unsupported method for server configuration.");
        }
        return apiFailure(request, env, 404, "not_found", "missing");
    }
    if (segments[0] === "_session" && (request.method === "GET" || request.method === "HEAD")) {
        return jsonResponse(request, env, 200, {
            ok: true,
            userCtx: { name: auth.username, roles: ["_admin"] },
            info: { authentication_handlers: ["default"], authenticated: "default" },
        });
    }
    if (segments[0] === "_uuids" && request.method === "GET") {
        const requested = queryInteger(url, "count") ?? 1;
        const count = Math.max(1, Math.min(requested, 1000));
        return jsonResponse(request, env, 200, { uuids: Array.from({ length: count }, () => crypto.randomUUID()) });
    }
    if (segments[0].startsWith("_")) return apiFailure(request, env, 404, "not_found", "missing");
    const databaseName = segments[0];
    if (!isValidDatabaseName(databaseName)) {
        return apiFailure(
            request,
            env,
            400,
            "illegal_database_name",
            "Database names must be lowercase and contain only letters, digits, '.', '_' or '-'."
        );
    }
    return await handleDatabaseRequest(request, env, url, databaseName, segments.slice(1));
}

export default {
    async fetch(request: Request, env: Env): Promise<Response> {
        try {
            return await handleRequest(request, env);
        } catch (error) {
            console.error(
                JSON.stringify({
                    message: "unhandled Cloudflare Sync request failure",
                    method: request.method,
                    path: new URL(request.url).pathname,
                    error: error instanceof Error ? error.message : String(error),
                })
            );
            return apiFailure(request, env, 500, "internal_server_error", "The request could not be completed.");
        }
    },
} satisfies ExportedHandler<Env>;
