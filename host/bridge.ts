// Shared plumbing between the wasm imports and the page: wasm memory views
// and the callbacks that carry completions back into Blood (`tsps_*` exports).

/** A wasm handle (`u64`): JS sees these as `bigint`. */
export type Handle = bigint;

/** What every import factory needs to read and write wasm memory. */
export interface WasmEnv {
    memory: () => ArrayBuffer;
}

/** Completions from the page into Blood. `main.ts` wires these to exports. */
export interface HostBridge {
    netOpen(conn: number): void;
    netMessage(conn: number, data: Uint8Array): void;
    netClosed(conn: number, code: number): void;
    httpDone(req: number, status: number, body: Uint8Array): void;
    imageDone(req: number, width: number, height: number, rgba: Uint8Array): void;
    cacheReady(index: number, archive: number): void;
    audioEnded(voice: number): void;
    audioState(state: number): void;
    wakeLockSettled(serial: number, ok: boolean, visible: boolean): void;
    wakeLockReleased(visible: boolean): void;
    wakeVisibility(visible: boolean): void;
    wakePageHide(): void;
    pageHide(persisted: boolean): void;
    beforeUnload(): void;
    fullscreenChanged(active: boolean): void;
    firstGesture(): void;
    wakePageShow(visible: boolean): void;
    wakeGesture(visible: boolean): void;
    composition(data: Uint8Array): void;
    compositionEnd(): void;
    timerFired(kind: number, id: number): void;
}

/** View over wasm memory. Always re-read `env.memory()`: growth detaches. */
export function bytes(env: WasmEnv, ptr: number, len: number): Uint8Array<ArrayBuffer> {
    return new Uint8Array(env.memory(), ptr >>> 0, len >>> 0);
}

const decoder = new TextDecoder();

export function text(env: WasmEnv, ptr: number, len: number): string {
    return decoder.decode(bytes(env, ptr, len));
}

/** Copy of a wasm slice, safe to keep after the call returns. */
export function copyBytes(env: WasmEnv, ptr: number, len: number): Uint8Array<ArrayBuffer> {
    return bytes(env, ptr, len).slice();
}

/** Writes f64 values into wasm memory; returns the full count (two-pass reads). */
export function writeDoubles(env: WasmEnv, ptr: number, len: number, values: number[]): number {
    const out = new Float64Array(env.memory(), ptr >>> 0, len >>> 0);
    out.set(values.slice(0, len));
    return values.length;
}

export function empty(): Uint8Array<ArrayBuffer> {
    return new Uint8Array(0);
}

/**
 * Cache-bust stamp for the built host/wasm files. Worker scripts, module
 * scripts and AudioWorklet modules are cached aggressively enough that a
 * stale copy can keep running old code indefinitely (the synth worklet's
 * removed `TextDecoder` call was the first casualty), so every dist file
 * the page fetches by URL carries `?v=HOST_ASSET_VERSION`. Bump this (and
 * the `main.js` query in `index.html`) whenever host behaviour changes.
 */
export const HOST_ASSET_VERSION = 10;

/** URL of a dist file next to the current bundle, cache-busted. */
export function versionedUrl(file: string): string {
    return new URL(`./${file}?v=${HOST_ASSET_VERSION}`, import.meta.url).href;
}

export function logLine(line: string): void {
    console.log(line.startsWith("[tsps]") ? line : `[tsps] ${line}`);
}
