// Runs the pinned Blood compiler with the repo's Clang 23.1.7 toolchain.
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
export const bloodEnv = {
    ...process.env,
    BLOOD_CC: process.env.BLOOD_CC ?? path.join(root, ".toolchain/bin/clang.exe"),
    BLOOD_WASM_LD: process.env.BLOOD_WASM_LD ?? path.join(root, ".toolchain/bin/wasm-ld.exe"),
};
export const bloodBin = process.env.BLOOD_BIN ?? path.join(process.env.LOCALAPPDATA ?? "", "Programs/Blood/bin/blood.exe");

if (import.meta.main) {
    const run = Bun.spawnSync([bloodBin, ...Bun.argv.slice(2)], { env: bloodEnv, stdio: ["inherit", "inherit", "inherit"] });
    process.exit(run.exitCode ?? 1);
}
