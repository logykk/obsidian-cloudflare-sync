import { describe, expect, it } from "vitest";
import {
    arrayBufferToBase64,
    base64ToArrayBuffer,
    conflictCopyPath,
    createSalt,
    decryptJson,
    deriveEncryptionKey,
    documentIdForPath,
    encryptJson,
    isSyncablePath,
    isValidDatabaseName,
    normaliseServerUrl,
    sha256Hex,
} from "./helpers";

describe("Cloudflare Sync plugin helpers", () => {
    it("normalises and validates connection input", () => {
        expect(normaliseServerUrl("https://sync.example.workers.dev/")).toBe("https://sync.example.workers.dev");
        expect(isValidDatabaseName("my-vault_1")).toBe(true);
        expect(isValidDatabaseName("My Vault")).toBe(false);
        expect(isSyncablePath("notes/a.md", ".obsidian")).toBe(true);
        expect(isSyncablePath(".obsidian/plugins/cloudflare-sync/data.json", ".obsidian")).toBe(false);
        expect(isSyncablePath(".trash/old.md", ".obsidian")).toBe(false);
    });

    it("creates unique conflict copy names", () => {
        const taken = new Set(["notes/Plan (conflict 2026-12-26 091530).md"]);
        const result = conflictCopyPath("notes/Plan.md", new Date(2026, 11, 26, 9, 15, 30), (path) => taken.has(path));
        expect(result).toBe("notes/Plan (conflict 2026-12-26 091530 2).md");
    });

    it("round-trips binary data and hashes deterministically", async () => {
        const data = new TextEncoder().encode("Hello, vault!").buffer;
        expect(base64ToArrayBuffer(arrayBufferToBase64(data)).byteLength).toBe(data.byteLength);
        expect(await sha256Hex(data)).toBe(await sha256Hex(new Uint8Array(data)));
        const first = await documentIdForPath("note.md");
        const second = await documentIdForPath("note.md");
        expect(first).toBe(second);
        expect(first.startsWith("cfs-")).toBe(true);
    });

    it("encrypts and decrypts payloads with a passphrase-derived key", async () => {
        const salt = await createSalt();
        const key = await deriveEncryptionKey("correct horse battery staple", salt);
        const encrypted = await encryptJson({ path: "File.md", content: "secret" }, key);
        expect(encrypted.ciphertext).not.toContain("secret");
        await expect(decryptJson(encrypted.iv, encrypted.ciphertext, key)).resolves.toEqual({
            path: "File.md",
            content: "secret",
        });
        const wrongKey = await deriveEncryptionKey("wrong passphrase", salt);
        await expect(decryptJson(encrypted.iv, encrypted.ciphertext, wrongKey)).rejects.toBeDefined();
    });
});
