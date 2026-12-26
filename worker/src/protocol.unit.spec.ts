import { describe, expect, it } from "vitest";
import {
    allowedCorsOrigin,
    chooseWinningRevision,
    compileMetadataSelector,
    extractStoredBody,
    formatDocument,
    isValidDatabaseName,
    leafRevisions,
    matchesSelector,
    parseRevision,
    revisionAncestors,
} from "./protocol";

describe("Cloudflare CouchDB protocol helpers", () => {
    it("parses and validates revision identifiers", () => {
        expect(parseRevision("12-abcdef")).toEqual({ generation: 12, hash: "abcdef" });
        expect(parseRevision("0-1")).toBeUndefined();
        expect(parseRevision("not-a-rev")).toBeUndefined();
    });

    it("chooses the CouchDB winning revision across deletion, generation, and hash", () => {
        const leaves = [
            { rev: "3-aaa", deleted: true },
            { rev: "2-zzz", deleted: false },
            { rev: "2-bbb", deleted: false },
        ];
        expect(chooseWinningRevision(leaves)?.rev).toBe("2-zzz");
        expect(
            chooseWinningRevision([
                { rev: "2-aaa", deleted: true },
                { rev: "2-zzz", deleted: true },
            ])?.rev
        ).toBe("2-zzz");
    });

    it("walks revision ancestry and finds leaves", () => {
        const entries = new Map([
            ["3-c", { rev: "3-c", parentRev: "2-b", available: true }],
            ["2-b", { rev: "2-b", parentRev: "1-a", available: false }],
            ["1-a", { rev: "1-a", parentRev: null, available: false }],
            ["2-x", { rev: "2-x", parentRev: "1-a", available: true }],
        ]);
        expect(revisionAncestors("3-c", entries)).toEqual(["2-b", "1-a"]);
        expect(leafRevisions(entries).sort()).toEqual(["2-x", "3-c"]);
    });

    it("strips CouchDB metadata before storing bodies and restores revision metadata", () => {
        const body = extractStoredBody({
            _id: "doc",
            _rev: "2-bbb",
            _revisions: { start: 2, ids: ["bbb", "aaa"] },
            _deleted: false,
            type: "plain",
            value: "kept",
        });
        expect(body).toEqual({ type: "plain", value: "kept" });
        const restored = formatDocument("doc", "2-bbb", body, false, ["1-aaa"], {
            includeRevisions: true,
            conflicts: ["2-zzz"],
        });
        expect(restored).toMatchObject({
            _id: "doc",
            _rev: "2-bbb",
            _revisions: { start: 2, ids: ["bbb", "aaa"] },
            _conflicts: ["2-zzz"],
            value: "kept",
        });
    });

    it("evaluates the Mango selectors used by Cloudflare Sync", () => {
        expect(matchesSelector({ _id: "a", type: "leaf" }, { _id: { $lt: "h:" }, type: "leaf" })).toBe(true);
        expect(matchesSelector({ _id: "h:a", type: "leaf" }, { _id: { $gt: "h;" }, type: "leaf" })).toBe(true);
        expect(matchesSelector({ _id: "meta", type: "plain" }, { type: { $ne: "leaf" } })).toBe(true);
        expect(matchesSelector({ _id: "chunk", type: "leaf" }, { type: { $ne: "leaf" } })).toBe(false);
        expect(matchesSelector({ _id: "meta" }, { type: { $ne: "leaf" } })).toBe(true);
    });

    it("compiles metadata selectors without requiring note bodies", () => {
        expect(compileMetadataSelector({ type: { $ne: "leaf" } })).toEqual({
            sql: "d.type IS NOT ?",
            params: ["leaf"],
        });
        expect(compileMetadataSelector({ _id: { $lt: "h:" }, type: "leaf" })).toEqual({
            sql: "d.doc_id < ? AND d.type IS ?",
            params: ["h:", "leaf"],
        });
        expect(compileMetadataSelector({ path: "notes/a.md" })).toBeUndefined();
    });

    it("validates database names and CORS origins", () => {
        expect(isValidDatabaseName("sync-vault_1")).toBe(true);
        expect(isValidDatabaseName("UpperCase")).toBe(false);
        expect(isValidDatabaseName("../escape")).toBe(false);
        expect(allowedCorsOrigin("app://obsidian.md", "app://obsidian.md")).toBe("app://obsidian.md");
        expect(allowedCorsOrigin("http://localhost:5173", "app://obsidian.md")).toBe("http://localhost:5173");
        expect(allowedCorsOrigin("https://example.invalid", "app://obsidian.md")).toBeNull();
    });
});
