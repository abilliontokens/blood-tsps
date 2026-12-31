// `clock_now`, `rand_next` and `log_line` imports for main.wasm and
// worker.wasm (the worker builds the same map in `worker.ts`).
import { logLine, text, type WasmEnv } from "./bridge";

export function miscImports(env: WasmEnv) {
    return {
        clock_now: () => performance.now(),
        clock_epoch: () => Date.now(),
        rand_next: () => Math.random(),
        log_line: (ptr: number, len: number) => logLine(text(env, ptr, len)),
    };
}
