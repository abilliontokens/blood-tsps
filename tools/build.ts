// Builds dist/: the three wasm shells (via the pinned Blood toolchain in
// `tools/blood.ts`), the boot assets (`assets.pak`, from `build-assets.ts`),
// the page, and the Bun-bundled host entry points.
import fs from "node:fs";
import path from "node:path";
import { bloodBin, bloodEnv } from "./blood.ts";
import { buildAssets } from "./build-assets.ts";

const root = path.resolve(import.meta.dir, "..");
const dist = path.join(root, "dist");
fs.mkdirSync(dist, { recursive: true });

// Shadow-stack bytes per shell. The default (1 MiB) is too small for main and
// worker: export frames reach hundreds of KiB (large by-value structs), and a
// stack overflow surfaces as "memory access out of bounds" at boot.
const shells: [string, string, number][] = [
    ["main_wasm", "main.wasm", 16 << 20],
    ["worker_wasm", "worker.wasm", 16 << 20],
    ["synth_wasm", "synth.wasm", 1 << 20],
];
for (const [pkg, out, stack] of shells) {
    console.log(`[tsps] blood build pkg/${pkg} -> dist/${out}`);
    const run = Bun.spawnSync(
        // --symbols keeps the wasm name section so release profiles (CDP Profiler)
        // attribute time by function instead of wasm-function[N].
        [bloodBin, "build", "--target", "wasm32-unknown-unknown", "--wasm-stack-size", String(stack), "--emit", "cdylib", "--opt=3", "--lto=thin", "--symbols", path.join("pkg", pkg), "-o", path.join("dist", out)],
        // SIMD and bulk memory are already Blood's wasm32 baseline.
        { cwd: root, env: bloodEnv, stdio: ["inherit", "inherit", "inherit"] },
    );
    if (run.exitCode !== 0) {
        console.error(`[tsps] blood build for ${pkg} failed (${run.exitCode ?? "killed"})`);
        process.exit(run.exitCode ?? 1);
    }
}

await buildAssets(path.join(dist, "assets.pak"));
// The TS client's public/ files (login art, water textures, runelite icons,
// server list) are fetched by URL at runtime, as in the original build.
const publicDir = path.join(process.env.TSPS_DIR ?? "D:/blood-tsps/tsps", "client", "public");
const skip: Record<string, true> = { "index.html": true, "service-worker.js": true, ".htaccess": true };
fs.cpSync(publicDir, dist, { recursive: true, filter: (src) => !Object.hasOwn(skip, path.basename(src)) });
fs.copyFileSync(path.join(root, "host/index.html"), path.join(dist, "index.html"));

// The copied cache/clientEnv sources read CRA-style env vars; in the browser
// bundle they are all unset, which is exactly the local-dev default path.
const defines: Record<string, string> = {
    "process.env.NODE_ENV": '"production"',
    "process.env.PUBLIC_URL": '""',
};
for (const key of [
    "REACT_APP_CACHE_BASE_URL",
    "REACT_APP_DEFAULT_SERVER_ADDRESS",
    "REACT_APP_DEFAULT_SERVER_NAME",
    "REACT_APP_DEFAULT_SERVER_SECURE",
    "REACT_APP_DEFAULT_WS_URL",
    "REACT_APP_DISABLE_DEBUG_ID",
    "REACT_APP_SERVERS_JSON",
    "REACT_APP_SERVER_LIST_URL",
    "REACT_APP_WEBRTC_ICE_SERVERS",
    "REACT_APP_WEBRTC_SIGNAL_URL",
]) {
    defines[`process.env.${key}`] = "undefined";
}

const result = await Bun.build({
    entrypoints: [
        path.join(root, "host/main.ts"),
        path.join(root, "host/worker.ts"),
        path.join(root, "host/synth-worklet.ts"),
    ],
    outdir: dist,
    target: "browser",
    format: "esm",
    naming: "[name].js",
    define: defines,
});
if (!result.success) {
    for (const log of result.logs) console.error(log.message);
    process.exit(1);
}
console.log("[tsps] built dist/ (main.wasm, worker.wasm, synth.wasm, assets.pak, main.js, worker.js, synth-worklet.js)");
