// Worker entry: hosts `worker.wasm`, rebuilds the cache store from snapshots
// the page sends, and runs jobs one at a time. A Blood trap posts a `trap`
// message and closes the worker; the pool restarts it and reruns the job.
import { groupPayloadSize, storeFromSnapshot, type CacheDelta, type CacheSnapshot } from "./cache";
import { miscImports } from "./misc";
import { formatTrap } from "./trap";
import { bytes, versionedUrl } from "./bridge";
import { loadSquareStore, squareStoreImports } from "./square-store";
import type { SparseMemoryStore } from "./rs/cache/store/SparseMemoryStore";

interface WorkerScope {
    onmessage: ((event: MessageEvent) => void) | null;
    postMessage(message: unknown, transfer?: Transferable[]): void;
    close(): void;
}

const scope = globalThis as unknown as WorkerScope;

interface WorkerExports {
    memory: WebAssembly.Memory;
    blood_alloc: (len: number, align: number) => number;
    blood_free: (ptr: number, len: number, align: number) => void;
    __wasm_call_ctors?: () => void;
    tsps_worker_init: () => bigint;
    tsps_worker_job: (handle: bigint, job: number, kind: number, ptr: number, len: number) => void;
    tsps_cache_ready: (handle: bigint, index: number, archive: number) => void;
}

let wasm: WorkerExports | null = null;
let workerHandle: bigint = 0n;
let store: SparseMemoryStore | undefined;
let loading: Promise<void> | null = null;
let tail: Promise<void> = Promise.resolve();

const env = { memory: () => wasm!.memory.buffer };

// Sparse waits (the original's `runWithSparseRetry`): a job Blood stashed on
// missing groups reruns once every group it requested has landed, or after
// the original's GROUP_WAIT_TIMEOUT_MS.
const GROUP_WAIT_TIMEOUT_MS = 3000;
/** Groups requested from the page and not landed yet. */
const pending = new Set<string>();
/** A job returned without replying: Blood holds it until `tsps_cache_ready`. */
let stashed = false;
let groupWait: number | undefined;

function cacheRequest(index: number, archive: number): void {
    const key = `${index}:${archive}`;
    if (pending.has(key)) return;
    pending.add(key);
    scope.postMessage({ type: "cache-request", index, archive });
}

/** Starts the group wait of a stashed job. */
function awaitGroups(): void {
    clearTimeout(groupWait);
    if (!stashed) return;
    groupWait = setTimeout(() => {
        pending.clear();
        rerunStashed(-1, -1);
    }, GROUP_WAIT_TIMEOUT_MS);
}

/** Reruns the stashed job; `index`/`archive` name the last group that landed, -1 after a timeout. */
function rerunStashed(index: number, archive: number): void {
    clearTimeout(groupWait);
    try {
        wasm!.tsps_cache_ready(workerHandle, index, archive);
    } catch (error) {
        scope.postMessage({ type: "trap", job: 0, message: formatTrap(wasm!, error).message });
        scope.close();
        return;
    }
    awaitGroups();
}

function groupArrived(index: number, archive: number): void {
    pending.delete(`${index}:${archive}`);
    if (stashed && pending.size === 0) rerunStashed(index, archive);
}

async function ensureWasm(): Promise<void> {
    if (wasm) return;
    loading ??= (async () => {
        await loadSquareStore();
        const wasmBytes = await (await fetch(versionedUrl("worker.wasm"))).arrayBuffer();
        const imports = {
            cache_size: (index: number, archive: number): number => {
                if (!store) return -1;
                if (!store.isGroupPresent(index, archive)) {
                    // The original's `store.onMiss` requests every group a build misses.
                    cacheRequest(index, archive);
                    return -1;
                }
                return groupPayloadSize(store, index, archive);
            },
            cache_read: (index: number, archive: number, outPtr: number, outLen: number) => {
                const out = bytes(env, outPtr, outLen);
                try {
                    if (!store) throw new Error("cache store not loaded yet");
                    out.set(store.read(index, archive).subarray(0, outLen));
                } catch {
                    out.fill(0);
                }
            },
            cache_request: (index: number, archive: number) => cacheRequest(index, archive),
            cache_start_sparse_prefetch: () => {},
            ...miscImports(env),
            ...squareStoreImports(env),
            worker_reply: (job: number, ok: number, headerPtr: number, headerLen: number, sectionsPtr: number, sectionsLen: number) => {
                stashed = false;
                pending.clear();
                const header = new Uint8Array(env.memory(), headerPtr >>> 0, headerLen >>> 0).slice();
                const sections = new Uint8Array(env.memory(), sectionsPtr >>> 0, sectionsLen >>> 0).slice();
                scope.postMessage(
                    { type: "reply", job, ok: ok !== 0, header: header.buffer, sections: sections.buffer },
                    [header.buffer, sections.buffer],
                );
            },
        };
        const { instance } = await WebAssembly.instantiate(wasmBytes, { env: imports });
        wasm = instance.exports as unknown as WorkerExports;
        wasm.__wasm_call_ctors?.();
        workerHandle = wasm.tsps_worker_init();
    })();
    await loading;
}

async function runJob(job: number, kind: number, payload: ArrayBuffer): Promise<void> {
    try {
        await ensureWasm();
    } catch (error) {
        scope.postMessage({ type: "trap", job, message: String(error) });
        scope.close();
        return;
    }
    const data = new Uint8Array(payload);
    const size = Math.max(1, data.length);
    const ptr = wasm!.blood_alloc(size, 16) >>> 0;
    new Uint8Array(wasm!.memory.buffer, ptr, data.length).set(data);
    stashed = true; // until the reply arrives
    try {
        wasm!.tsps_worker_job(workerHandle, job, kind, ptr, data.length);
        awaitGroups();
    } catch (error) {
        scope.postMessage({ type: "trap", job, message: formatTrap(wasm!, error).message });
        scope.close();
    } finally {
        wasm!.blood_free(ptr, size, 16);
    }
}

scope.onmessage = (event: MessageEvent) => {
    const data = event.data as {
        type?: string;
        snapshot?: CacheSnapshot;
        delta?: CacheDelta;
        ready?: [number, number][];
        job?: number;
        kind?: number;
        payload?: ArrayBuffer;
    };
    if (!data || typeof data !== "object") return;
    if (data.type === "memory") {
        // Debug port (`__tsps.memory()`): report this worker's wasm heap
        // size. Not loaded yet reads 0 rather than forcing the load.
        scope.postMessage({ type: "memory", bytes: wasm ? wasm.memory.buffer.byteLength : 0 });
        return;
    }
    if (data.type === "cache" && data.snapshot) {
        store = storeFromSnapshot(data.snapshot);
        return;
    }
    if (data.type === "cache-delta" && data.delta) {
        // Incremental update: new chunks join the existing store in place
        // (no rebuild, no index-file re-clone). Shared presence bits arrive
        // by reference; a plain copy is refreshed in place.
        if (store) {
            for (const { index, buffer } of data.delta.chunks) {
                store.dat2.addChunk(index, buffer as ArrayBuffer);
            }
            const bits = store.presence.bits;
            if (typeof SharedArrayBuffer === "undefined" || !(bits.buffer instanceof SharedArrayBuffer)) {
                const incoming = new Uint8Array(data.delta.presenceBits);
                if (incoming.byteLength === bits.byteLength) bits.set(incoming);
            }
            for (const [index, archive] of data.ready ?? []) groupArrived(index, archive);
        }
        return;
    }
    if (data.type === "job" && typeof data.job === "number") {
        const { job, kind, payload } = data as { job: number; kind: number; payload: ArrayBuffer };
        tail = tail.then(() => runJob(job, kind, payload));
    }
};

scope.postMessage({ type: "ready" });
