import { readFileSync, writeFileSync } from "node:fs";

const declarationFile = new URL("../worker-configuration.d.ts", import.meta.url);
const generated = readFileSync(declarationFile, "utf8");
const cleaned = generated
    .replace(/^\/\* eslint-disable \*\/\r?\n/gm, "")
    .replace(/[ \t]*\/\/ eslint-disable-line[^\r\n]*/g, "")
    .replace(/^\/\* eslint-disable @typescript-eslint\/no-empty-object-type[^\r\n]*\*\/\r?\n/gm, "")
    .replace(/\r?\n\/\* eslint-enable @typescript-eslint\/no-empty-object-type[^\r\n]*\*\/\r?\n?$/g, "")
    .trimEnd();
const directive =
    "/* eslint-disable @typescript-eslint/no-empty-object-type -- Wrangler emits declaration-merged interfaces without their own members. */";

writeFileSync(
    declarationFile,
    `${directive}\n${cleaned}\n/* eslint-enable @typescript-eslint/no-empty-object-type -- End of generated declarations. */\n`
);
