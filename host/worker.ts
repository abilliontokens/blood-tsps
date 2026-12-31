// Worker entry: hosts `worker.wasm`, rebuilds the cache store from snapshots
// the page sends, and runs jobs one at a time. A Blood trap posts a `trap`
// message and closes the worker; the pool restarts it and reruns the job.
import { groupPayloadSize, storeFromSnapshot, type CacheSnapshot } from "./cache";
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
let pendingReady: { index: number; archive: number } | null = null;
let tail: Promise<void> = Promise.resolve();

const env = { memory: () => wasm!.memory.buffer };

function cacheRequest(index: number, archive: number): void {
    scope.postMessage({ type: "cache-request", index, archive });
}

/** Reports an arrived cache group to Blood, which reruns a job stashed on it. */
function noteCacheReady(index: number, archive: number): void {
    if (wasm && workerHandle !== 0n) {
        try {
            wasm.tsps_cache_ready(workerHandle, index, archive);
        } catch (error) {
            scope.postMessage({ type: "trap", job: 0, message: formatTrap(wasm, error).message });
            scope.close();
        }
        return;
    }
    // No instance yet: flush after instantiation in `ensureWasm`.
    pendingReady = { index, archive };
}

async function ensureWasm(): Promise<void> {
    if (wasm) return;
    loading ??= (async () => {
        await loadSquareStore();
        const wasmBytes = await (await fetch(versionedUrl("worker.wasm"))).arrayBuffer();
        const imports = {
            cache_size: (index: number, archive: number): number => {
                if (!store) return -1;
                if (!store.isGroupPresent(index, archive)) return -1;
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
        if (pendingReady) {
            const { index, archive } = pendingReady;
            pendingReady = null;
            noteCacheReady(index, archive);
        }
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
    try {
        wasm!.tsps_worker_job(workerHandle, job, kind, ptr, data.length);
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
        readyIndex?: number;
        readyArchive?: number;
        job?: number;
        kind?: number;
        payload?: ArrayBuffer;
    };
    if (!data || typeof data !== "object") return;
    if (data.type === "cache" && data.snapshot) {
        store = storeFromSnapshot(data.snapshot);
        if (typeof data.readyIndex === "number" && typeof data.readyArchive === "number") {
            noteCacheReady(data.readyIndex, data.readyArchive);
        }
        return;
    }
    if (data.type === "job" && typeof data.job === "number") {
        const { job, kind, payload } = data as { job: number; kind: number; payload: ArrayBuffer };
        tail = tail.then(() => runJob(job, kind, payload));
    }
};

scope.postMessage({ type: "ready" });
