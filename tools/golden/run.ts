// Usage: bun tools/golden/run.ts <name> [--full <id>]
// Regenerates golden/<name>.bin from the original TypeScript, or diffs one
// record field by field. The driver itself runs under tsx with the tsps
// client's tsconfig (re-exec below), so original imports resolve as they do
// in the client's own tests.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runDriver, tspsDir, type GoldenDriver } from "./lib";

// Every other .ts file here is one golden: `export default` a GoldenDriver.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const NAMES = readdirSync(HERE)
    .filter((f) => f.endsWith(".ts") && f !== "lib.ts" && f !== "run.ts")
    .map((f) => f.slice(0, -3));

async function main(): Promise<number> {
    // process.argv, not Bun.argv: after the tsx re-exec this runs under node.
    const [name, ...rest] = process.argv.slice(2);
    if (!name || !NAMES.includes(name)) {
        console.error(`usage: bun tools/golden/run.ts <${NAMES.join("|")}> [--full <id>]`);
        return 2;
    }
    // Dynamic import: the golden is chosen by name at run time (driver registry is the directory).
    const driver: GoldenDriver = (await import(`./${name}.ts`)).default;
    if (!rest.includes("--under-tsx")) {
        const client = path.join(tspsDir(), "client");
        const tsxCli = path.join(client, "node_modules/tsx/dist/cli.mjs");
        if (existsSync(tsxCli)) {
            const self = fileURLToPath(import.meta.url);
            // Real node, not process.execPath: when launched by bun that is
            // bun.exe, and tsx's loader preload fails under it.
            const run = spawnSync(
                process.env.NODE ?? "node",
                [tsxCli, "--tsconfig", path.join(client, "tsconfig.json"), self, name, ...rest, "--under-tsx"],
                { cwd: client, env: process.env, stdio: "inherit" },
            );
            return run.status ?? 1;
        }
    }
    return runDriver(driver, rest.filter((a) => a !== "--under-tsx"));
}

process.exit(await main());
