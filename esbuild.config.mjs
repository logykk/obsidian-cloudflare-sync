import esbuild from "esbuild";
import process from "node:process";

const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production") || process.env.NODE_ENV === "production";

const options = {
    entryPoints: ["src/main.ts"],
    bundle: true,
    external: ["obsidian", "electron", "@codemirror/*", "@lezer/*"],
    format: "cjs",
    platform: "browser",
    target: "es2022",
    outfile: "main.js",
    sourcemap: production ? false : "inline",
    minify: production,
    treeShaking: true,
    logLevel: "info",
};

if (watch) {
    const context = await esbuild.context(options);
    await context.watch();
} else {
    await esbuild.build(options);
}
