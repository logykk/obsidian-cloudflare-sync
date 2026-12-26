export type JsonPrimitive = string | number | boolean | null;

export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

export interface ParsedRevision {
    readonly generation: number;
    readonly hash: string;
}

export interface RevisionOrdering {
    readonly rev: string;
    readonly deleted: boolean;
}

export interface RevisionTreeEntry {
    readonly rev: string;
    readonly parentRev: string | null;
    readonly available: boolean;
}

export interface FormatDocumentOptions {
    readonly includeRevisions?: boolean;
    readonly includeRevsInfo?: boolean;
    readonly includeAttachments?: boolean;
    readonly conflicts?: readonly string[];
}

const REVISION_PATTERN = /^([1-9]\d*)-(.+)$/;
const DATABASE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const MANGO_OPERATORS = new Set(["$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin", "$exists"]);

export function isJsonObject(value: unknown): value is JsonObject {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseRevision(rev: string): ParsedRevision | undefined {
    const match = REVISION_PATTERN.exec(rev);
    if (!match) return undefined;
    const generation = Number(match[1]);
    if (!Number.isSafeInteger(generation) || generation < 1) return undefined;
    return { generation, hash: match[2] };
}

export function chooseWinningRevision<T extends RevisionOrdering>(leaves: readonly T[]): T | undefined {
    let winner: T | undefined;
    for (const candidate of leaves) {
        if (!winner) {
            winner = candidate;
            continue;
        }
        const winnerRevision = parseRevision(winner.rev);
        const candidateRevision = parseRevision(candidate.rev);
        if (!winnerRevision || !candidateRevision) {
            throw new Error("Cannot compare a malformed revision identifier.");
        }
        if (winner.deleted !== candidate.deleted) {
            if (winner.deleted) winner = candidate;
            continue;
        }
        if (winnerRevision.generation !== candidateRevision.generation) {
            if (winnerRevision.generation < candidateRevision.generation) winner = candidate;
            continue;
        }
        if (winnerRevision.hash < candidateRevision.hash) winner = candidate;
    }
    return winner;
}

export function extractStoredBody(document: JsonObject): JsonObject {
    const body: JsonObject = {};
    for (const [key, value] of Object.entries(document)) {
        if (key === "_id" || key === "_rev" || key === "_revisions" || key === "_revs_info" || key === "_conflicts") {
            continue;
        }
        if (key === "_deleted") continue;
        body[key] = value;
    }
    return body;
}

export function extractDocumentType(body: JsonObject): string | null {
    return typeof body.type === "string" ? body.type : null;
}

export function storedDocumentSize(body: JsonObject): number {
    return new TextEncoder().encode(JSON.stringify(body)).byteLength;
}

export function formatDocument(
    id: string,
    rev: string,
    body: JsonObject,
    deleted: boolean,
    ancestors: readonly string[],
    options: FormatDocumentOptions = {}
): JsonObject {
    const document: JsonObject = { ...body, _id: id, _rev: rev };
    if (deleted) document._deleted = true;
    const parsed = parseRevision(rev);
    if (options.includeRevisions && parsed) {
        const ids = [parsed.hash, ...ancestors.map((ancestor) => parseRevision(ancestor)?.hash ?? ancestor)];
        const start = parsed.generation;
        document._revisions = { start, ids: ids.slice(0, start) };
    }
    if (options.includeRevsInfo && parsed) {
        const revisions = [rev, ...ancestors];
        document._revs_info = revisions.map((candidate) => ({ rev: candidate, status: "available" }));
    }
    if (options.conflicts && options.conflicts.length > 0) {
        document._conflicts = [...options.conflicts];
    }
    if (isJsonObject(document._attachments)) {
        const attachments: JsonObject = {};
        for (const [name, rawAttachment] of Object.entries(document._attachments)) {
            if (!isJsonObject(rawAttachment)) {
                attachments[name] = rawAttachment;
                continue;
            }
            const attachment: JsonObject = { ...rawAttachment };
            if (options.includeAttachments) {
                delete attachment.stub;
            } else if (typeof attachment.data === "string") {
                attachment.length = decodedBase64Length(attachment.data);
                attachment.revpos = parsed?.generation ?? 1;
                attachment.stub = true;
                delete attachment.data;
            }
            attachments[name] = attachment;
        }
        document._attachments = attachments;
    }
    return document;
}

export function withRevsInfo(
    document: JsonObject,
    rev: string,
    ancestors: readonly string[],
    availability: ReadonlyMap<string, boolean>
): JsonObject {
    const parsed = parseRevision(rev);
    if (!parsed) return document;
    const revisions = [rev, ...ancestors];
    document._revisions = {
        start: parsed.generation,
        ids: revisions.map((candidate) => parseRevision(candidate)?.hash ?? candidate),
    };
    document._revs_info = revisions.map((candidate) => ({
        rev: candidate,
        status: availability.get(candidate) === false ? "missing" : "available",
    }));
    return document;
}

export function revisionAncestors(rev: string, entries: ReadonlyMap<string, RevisionTreeEntry>): string[] {
    const ancestors: string[] = [];
    const seen = new Set<string>([rev]);
    let current = entries.get(rev);
    while (current?.parentRev) {
        if (seen.has(current.parentRev)) break;
        seen.add(current.parentRev);
        ancestors.push(current.parentRev);
        current = entries.get(current.parentRev);
    }
    return ancestors;
}

export function isLeafRevision(
    rev: string,
    entries: ReadonlyMap<string, Pick<RevisionTreeEntry, "parentRev">>
): boolean {
    for (const entry of entries.values()) {
        if (entry.parentRev === rev) return false;
    }
    return entries.has(rev);
}

export function leafRevisions(entries: ReadonlyMap<string, RevisionTreeEntry>): string[] {
    const parents = new Set<string>();
    for (const entry of entries.values()) {
        if (entry.parentRev) parents.add(entry.parentRev);
    }
    return [...entries.keys()].filter((rev) => !parents.has(rev));
}

export function attachmentValue(body: JsonObject, name: string): JsonObject | undefined {
    if (!isJsonObject(body._attachments)) return undefined;
    const attachment = body._attachments[name];
    return isJsonObject(attachment) ? attachment : undefined;
}

export function decodedBase64Length(data: string): number {
    const normalized = data.replace(/\s+/g, "");
    if (normalized.length === 0) return 0;
    const padding = normalized.endsWith("==") ? 2 : normalized.endsWith("=") ? 1 : 0;
    return Math.max(0, Math.floor((normalized.length * 3) / 4) - padding);
}

export function isValidDatabaseName(name: string): boolean {
    return DATABASE_NAME_PATTERN.test(name);
}

export function allowedCorsOrigin(origin: string | null, configuredOrigins: string): string | null {
    if (!origin) return null;
    const configured = configuredOrigins
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
    if (configured.includes("*") || configured.includes(origin)) return origin;
    try {
        const parsed = new URL(origin);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
        if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]") {
            return origin;
        }
    } catch {
        return null;
    }
    return null;
}

export interface CompiledSelector {
    readonly sql: string;
    readonly params: JsonPrimitive[];
}

export function compileMetadataSelector(selector: JsonObject): CompiledSelector | undefined {
    const compiled = compileSelectorExpression(selector);
    if (!compiled || compiled.sql.length === 0) return undefined;
    return compiled;
}

function compileSelectorExpression(expression: JsonObject): CompiledSelector | undefined {
    const clauses: string[] = [];
    const params: JsonPrimitive[] = [];
    for (const [key, value] of Object.entries(expression)) {
        if (key === "$and" || key === "$or" || key === "$nor") {
            if (!Array.isArray(value) || value.length === 0) return undefined;
            const children = value.map((child) => (isJsonObject(child) ? compileSelectorExpression(child) : undefined));
            if (children.some((child) => child === undefined)) return undefined;
            const compiledChildren = children as CompiledSelector[];
            const joined = compiledChildren.map((child) => `(${child.sql})`).join(key === "$and" ? " AND " : " OR ");
            clauses.push(key === "$nor" ? `NOT (${joined})` : `(${joined})`);
            for (const child of compiledChildren) params.push(...child.params);
            continue;
        }
        if (key === "$not") {
            if (!isJsonObject(value)) return undefined;
            const child = compileSelectorExpression(value);
            if (!child) return undefined;
            clauses.push(`NOT (${child.sql})`);
            params.push(...child.params);
            continue;
        }
        if (key !== "_id" && key !== "type") return undefined;
        const column = key === "_id" ? "d.doc_id" : "d.type";
        const condition = compileFieldCondition(column, value);
        if (!condition) return undefined;
        clauses.push(condition.sql);
        params.push(...condition.params);
    }
    return clauses.length > 0 ? { sql: clauses.join(" AND "), params } : undefined;
}

function compileFieldCondition(column: string, value: JsonValue): CompiledSelector | undefined {
    if (isJsonObject(value)) {
        const keys = Object.keys(value);
        if (keys.some((key) => key.startsWith("$"))) {
            const clauses: string[] = [];
            const params: JsonPrimitive[] = [];
            for (const [operator, operand] of Object.entries(value)) {
                if (!MANGO_OPERATORS.has(operator)) return undefined;
                const compiled = compileOperator(column, operator, operand);
                if (!compiled) return undefined;
                clauses.push(compiled.sql);
                params.push(...compiled.params);
            }
            return clauses.length > 0 ? { sql: clauses.join(" AND "), params } : undefined;
        }
    }
    if (value !== null && typeof value === "object") return undefined;
    return { sql: `${column} IS ?`, params: [value] };
}

function compileOperator(column: string, operator: string, operand: JsonValue): CompiledSelector | undefined {
    if (operator === "$exists") {
        if (typeof operand !== "boolean") return undefined;
        return { sql: `${column} IS ${operand ? "NOT NULL" : "NULL"}`, params: [] };
    }
    if (operator === "$in" || operator === "$nin") {
        if (!Array.isArray(operand) || operand.length === 0) {
            if (operator === "$in") return { sql: "0", params: [] };
            return { sql: "1", params: [] };
        }
        if (!operand.every((entry) => entry === null || typeof entry !== "object")) return undefined;
        const comparisons = operand.map(() => `${column} IS ?`).join(" OR ");
        return {
            sql: operator === "$nin" ? `NOT (${comparisons})` : `(${comparisons})`,
            params: operand,
        };
    }
    if (operand !== null && typeof operand === "object") return undefined;
    if (operator === "$eq") return { sql: `${column} IS ?`, params: [operand] };
    if (operator === "$ne") return { sql: `${column} IS NOT ?`, params: [operand] };
    const comparators: Record<string, string> = { $gt: ">", $gte: ">=", $lt: "<", $lte: "<=" };
    const comparator = comparators[operator];
    return comparator ? { sql: `${column} ${comparator} ?`, params: [operand] } : undefined;
}

export function matchesSelector(document: JsonObject, selector: JsonObject): boolean {
    return evaluateSelectorExpression(document, selector);
}

function evaluateSelectorExpression(document: JsonObject, expression: JsonObject): boolean {
    for (const [key, rule] of Object.entries(expression)) {
        if (key === "$and") {
            if (
                !Array.isArray(rule) ||
                !rule.every((child) => isJsonObject(child) && evaluateSelectorExpression(document, child))
            ) {
                return false;
            }
            continue;
        }
        if (key === "$or") {
            if (
                !Array.isArray(rule) ||
                !rule.some((child) => isJsonObject(child) && evaluateSelectorExpression(document, child))
            ) {
                return false;
            }
            continue;
        }
        if (key === "$nor") {
            if (
                !Array.isArray(rule) ||
                rule.some((child) => isJsonObject(child) && evaluateSelectorExpression(document, child))
            ) {
                return false;
            }
            continue;
        }
        if (key === "$not") {
            if (!isJsonObject(rule) || evaluateSelectorExpression(document, rule)) return false;
            continue;
        }
        const value = readField(document, key);
        if (!matchesFieldRule(value, rule)) return false;
    }
    return true;
}

function readField(document: JsonObject, path: string): JsonValue | undefined {
    if (!path.includes(".")) return document[path];
    let current: JsonValue | undefined = document;
    for (const segment of path.split(".")) {
        if (!isJsonObject(current)) return undefined;
        current = current[segment];
    }
    return current;
}

function matchesFieldRule(actual: JsonValue | undefined, rule: JsonValue): boolean {
    if (isJsonObject(rule)) {
        const keys = Object.keys(rule);
        if (keys.some((key) => key.startsWith("$"))) {
            return keys.every((operator) => matchesOperator(actual, operator, rule[operator]));
        }
    }
    return jsonEquals(actual, rule);
}

function matchesOperator(actual: JsonValue | undefined, operator: string, operand: JsonValue): boolean {
    switch (operator) {
        case "$eq":
            return jsonEquals(actual, operand);
        case "$ne":
            return !jsonEquals(actual, operand);
        case "$exists":
            return typeof operand === "boolean" ? (actual !== undefined) === operand : false;
        case "$in":
            return Array.isArray(operand) && operand.some((entry) => jsonEquals(actual, entry));
        case "$nin":
            return Array.isArray(operand) && !operand.some((entry) => jsonEquals(actual, entry));
        case "$gt":
            return compareScalar(actual, operand, (comparison) => comparison > 0);
        case "$gte":
            return compareScalar(actual, operand, (comparison) => comparison >= 0);
        case "$lt":
            return compareScalar(actual, operand, (comparison) => comparison < 0);
        case "$lte":
            return compareScalar(actual, operand, (comparison) => comparison <= 0);
        default:
            return false;
    }
}

function compareScalar(
    actual: JsonValue | undefined,
    operand: JsonValue,
    predicate: (comparison: number) => boolean
): boolean {
    if (
        actual === undefined ||
        actual === null ||
        operand === null ||
        typeof actual === "object" ||
        typeof operand === "object"
    ) {
        return false;
    }
    if (typeof actual !== typeof operand) return false;
    if (typeof actual === "string" && typeof operand === "string") return predicate(actual.localeCompare(operand));
    if (typeof actual === "number" && typeof operand === "number") return predicate(actual - operand);
    if (typeof actual === "boolean" && typeof operand === "boolean") return predicate(Number(actual) - Number(operand));
    return false;
}

function jsonEquals(left: JsonValue | undefined, right: JsonValue | undefined): boolean {
    if (left === right) return true;
    if (Array.isArray(left) && Array.isArray(right)) {
        return left.length === right.length && left.every((entry, index) => jsonEquals(entry, right[index]));
    }
    if (isJsonObject(left) && isJsonObject(right)) {
        const leftKeys = Object.keys(left);
        const rightKeys = Object.keys(right);
        return (
            leftKeys.length === rightKeys.length &&
            leftKeys.every(
                (key) => Object.prototype.hasOwnProperty.call(right, key) && jsonEquals(left[key], right[key])
            )
        );
    }
    return false;
}
