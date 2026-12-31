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

const shells: [string, string][] = [
    ["main_wasm", "main.wasm"],
    ["worker_wasm", "worker.wasm"],
    ["synth_wasm", "synth.wasm"],
];
for (const [pkg, out] of shells) {
    console.log(`[tsps] blood build pkg/${pkg} -> dist/${out}`);
    const run = Bun.spawnSync(
        [bloodBin, "build", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", path.join("pkg", pkg), "-o", path.join("dist", out)],
        { cwd: root, env: bloodEnv, stdio: ["inherit", "inherit", "inherit"] },
    );
    if (run.exitCode !== 0) {
        console.error(`[tsps] blood build for ${pkg} failed (${run.exitCode ?? "killed"})`);
        process.exit(run.exitCode ?? 1);
    }
}

await buildAssets(path.join(dist, "assets.pak"));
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
