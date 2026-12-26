export const META_DOCUMENT_ID = "cloudflare-sync-meta";
export const FILE_DOCUMENT_TYPE = "cloudflare-sync-file";
export const META_DOCUMENT_TYPE = "cloudflare-sync-meta";
export const META_VERSION = 1;
export const PBKDF2_ITERATIONS = 250_000;
export const MAX_SYNC_FILE_BYTES = 10 * 1024 * 1024;

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normaliseServerUrl(value: string): string {
    const trimmed = value.trim().replace(/\/+$/, "");
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
        throw new Error("Worker URL must start with https:// or http://.");
    }
    if (url.search || url.hash) {
        throw new Error("Worker URL must not contain a query string or fragment.");
    }
    return url.toString().replace(/\/+$/, "");
}

export function isValidDatabaseName(value: string): boolean {
    return /^[a-z0-9][a-z0-9._-]{0,127}$/.test(value);
}

export function isSyncablePath(path: string, configDirectory: string): boolean {
    const normalised = path.replace(/\\/g, "/");
    const configPrefix = configDirectory.replace(/\/+$/, "");
    if (normalised.length === 0 || normalised.startsWith("/") || normalised.includes("../")) return false;
    if (normalised === ".DS_Store" || normalised.endsWith("/.DS_Store")) return false;
    if (normalised.startsWith(`${configPrefix}/`) || normalised === configPrefix) return false;
    if (normalised.startsWith(".trash/") || normalised === ".trash") return false;
    if (normalised.startsWith(".git/") || normalised === ".git") return false;
    return true;
}

export function conflictCopyPath(path: string, timestamp: Date, exists: (candidate: string) => boolean): string {
    const slash = path.lastIndexOf("/");
    const directory = slash >= 0 ? path.slice(0, slash + 1) : "";
    const filename = slash >= 0 ? path.slice(slash + 1) : path;
    const dot = filename.lastIndexOf(".");
    const hasExtension = dot > 0;
    const stem = hasExtension ? filename.slice(0, dot) : filename;
    const extension = hasExtension ? filename.slice(dot) : "";
    const pad = (value: number) => String(value).padStart(2, "0");
    const stamp = `${timestamp.getFullYear()}-${pad(timestamp.getMonth() + 1)}-${pad(timestamp.getDate())} ${pad(
        timestamp.getHours()
    )}${pad(timestamp.getMinutes())}${pad(timestamp.getSeconds())}`;
    let candidate = `${directory}${stem} (conflict ${stamp})${extension}`;
    let suffix = 2;
    while (exists(candidate)) {
        candidate = `${directory}${stem} (conflict ${stamp} ${suffix})${extension}`;
        suffix++;
    }
    return candidate;
}

export function arrayBufferToBase64(value: ArrayBuffer | Uint8Array): string {
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    let binary = "";
    const chunk = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunk) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
    }
    return btoa(binary);
}

export function base64ToArrayBuffer(value: string): ArrayBuffer {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes.buffer;
}

export function utf8ToBase64(value: string): string {
    return arrayBufferToBase64(new TextEncoder().encode(value).buffer);
}

export async function sha256Hex(value: ArrayBuffer | Uint8Array | string): Promise<string> {
    const bytes =
        typeof value === "string"
            ? new TextEncoder().encode(value)
            : value instanceof Uint8Array
              ? value
              : new Uint8Array(value);
    const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function documentIdForPath(path: string): Promise<string> {
    return `cfs-${(await sha256Hex(`cloudflare-sync:${path}`)).slice(0, 40)}`;
}

export async function createSalt(): Promise<string> {
    const salt = new Uint8Array(16);
    crypto.getRandomValues(salt);
    return arrayBufferToBase64(salt);
}

export async function deriveEncryptionKey(passphrase: string, saltBase64: string): Promise<CryptoKey> {
    const keyMaterial = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, [
        "deriveKey",
    ]);
    return await crypto.subtle.deriveKey(
        {
            name: "PBKDF2",
            salt: new Uint8Array(base64ToArrayBuffer(saltBase64)),
            iterations: PBKDF2_ITERATIONS,
            hash: "SHA-256",
        },
        keyMaterial,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"]
    );
}

export async function encryptJson(value: unknown, key: CryptoKey): Promise<{ iv: string; ciphertext: string }> {
    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    const plaintext = new TextEncoder().encode(JSON.stringify(value));
    const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
    return {
        iv: arrayBufferToBase64(iv),
        ciphertext: arrayBufferToBase64(encrypted),
    };
}

export async function decryptJson<T>(ivBase64: string, ciphertextBase64: string, key: CryptoKey): Promise<T> {
    const plaintext = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: new Uint8Array(base64ToArrayBuffer(ivBase64)) },
        key,
        base64ToArrayBuffer(ciphertextBase64)
    );
    return JSON.parse(new TextDecoder().decode(plaintext)) as T;
}
