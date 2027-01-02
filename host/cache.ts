// The cache store behind `cache_*`, built on the copied cache files:
// `Caches.ts` downloads/loads the latest cache (sparse dat2 over HTTP Range
// when possible, full download otherwise), `SparseMemoryStore` serves groups
// and reports misses, and `Js5RangeClient` fetches missing spans. Blood only
// ever sees `size` / `read` / `request` / `start_sparse_prefetch`; a group the page has not fetched yet
// is size -1, and `cache_ready` tells Blood to retry.
import { fetchCacheList, loadCacheFilesAuto, startSparsePrefetch } from "./game/Caches";
import { Js5RangeClient } from "./rs/cache/js5/Js5RangeClient";
import { PresenceBitset } from "./rs/cache/js5/PresenceBitset";
import { MemoryStore } from "./rs/cache/store/MemoryStore";
import { SparseDat2 } from "./rs/cache/store/SparseDat2";
import { SparseMemoryStore } from "./rs/cache/store/SparseMemoryStore";
import { bytes, type WasmEnv } from "./bridge";
import type { CacheInfo } from "./rs/cache/CacheInfo";

/** Everything a worker needs to rebuild the same store (see `worker.ts`). */
export interface CacheSnapshot {
    presenceBits: ArrayBufferLike;
    dat2Url: string;
    dat2ByteLength: number;
    dat2Shared: boolean;
    dat2Chunks: (ArrayBuffer | undefined)[];
    indexFiles: (ArrayBuffer | undefined)[];
    metaFile?: ArrayBuffer;
}

/** Incremental cache update for live workers: only chunks not yet pushed, so
 * a group fetch costs one chunk per worker instead of a full snapshot clone. */
export interface CacheDelta {
    chunks: { index: number; buffer: ArrayBufferLike }[];
    presenceBits: ArrayBufferLike;
}

/** Group payload size from the 6-byte idx entry, -1 when there is no entry. */
export function groupPayloadSize(store: MemoryStore, index: number, archive: number): number {
    const file = store.getIndexFile(index);
    if (!file) return -1;
    const offset = archive * 6;
    if (offset < 0 || offset + 6 > file.byteLength) return -1;
    const u8 = new Uint8Array(file, offset, 6);
    const size = (u8[0] << 16) | (u8[1] << 8) | u8[2];
    return size > 0 ? size : -1;
}

export interface CacheImports {
    cache_size: (index: number, archive: number) => number;
    cache_read: (index: number, archive: number, outPtr: number, outLen: number) => void;
    cache_request: (index: number, archive: number) => void;
    cache_start_sparse_prefetch: () => void;
}

export function cacheImportsForStore(
    env: WasmEnv,
    store: MemoryStore,
    sparse: SparseMemoryStore | undefined,
    requestMissing: (index: number, archive: number) => void,
    startPrefetch: () => void = () => {},
): CacheImports {
    return {
        cache_size: (index: number, archive: number): number => {
            if (sparse && !sparse.isGroupPresent(index, archive)) return -1;
            return groupPayloadSize(store, index, archive);
        },
        cache_read: (index: number, archive: number, outPtr: number, outLen: number) => {
            const out = bytes(env, outPtr, outLen);
            try {
                out.set(store.read(index, archive).subarray(0, outLen));
            } catch {
                out.fill(0);
            }
        },
        cache_request: (index: number, archive: number) => requestMissing(index, archive),
        cache_start_sparse_prefetch: () => startPrefetch(),
    };
}

/** Rebuilds a sparse store in a worker from a snapshot sent by the page. */
export function storeFromSnapshot(snapshot: CacheSnapshot): SparseMemoryStore {
    const dat2 = new SparseDat2(snapshot.dat2ByteLength, snapshot.dat2Shared, snapshot.dat2Chunks);
    const presence = new PresenceBitset(new Uint8Array(snapshot.presenceBits));
    return new SparseMemoryStore(dat2, snapshot.indexFiles, presence, snapshot.metaFile);
}

export interface CacheHost {
    imports: CacheImports;
    store: MemoryStore;
    /** The downloaded cache's info (OsrsClientApp's LoadedCache.info), handed to Blood in the start config. */
    info: CacheInfo;
    snapshot: () => CacheSnapshot | undefined;
    /** Chunks landed since the last delta (marked seen), or undefined when not sparse. */
    takeDelta: () => CacheDelta | undefined;
    /** Bytes of sparse dat2 chunks resident in this context (0 when not sparse). */
    dat2AllocatedBytes: () => number;
    /** Whether those chunks are SharedArrayBuffers shared with workers. */
    dat2Shared: boolean;
    requestGroup: (index: number, archive: number) => void;
}

/** Loads the latest cache on the main thread and wires the `cache_*` imports. */
export async function createCacheHost(
    env: WasmEnv,
    onReady: (index: number, archive: number) => void,
): Promise<CacheHost> {
    const list = await fetchCacheList();
    if (!list) throw new Error("[tsps] cache list unavailable");
    const loaded = await loadCacheFilesAuto(list.latest);

    let sparse: SparseMemoryStore | undefined;
    let rangeClient: Js5RangeClient | undefined;
    let store: MemoryStore;
    if (loaded.sparse) {
        sparse = SparseMemoryStore.fromSparseFiles(
            loaded.files,
            new PresenceBitset(loaded.sparse.presenceBits),
            loaded.sparse.dat2,
        );
        store = sparse;
        rangeClient = new Js5RangeClient(loaded.sparse.dat2Url, sparse);
    } else {
        store = MemoryStore.fromFiles(loaded.files);
    }

    // The initial snapshot carries these already. The first delta should
    // not post a second copy of the initial chunks in non-shared mode.
    const sentChunks = new Set<number>();
    loaded.sparse?.dat2.chunks.forEach((chunk, index) => {
        if (chunk) sentChunks.add(index);
    });
    const requestGroup = (index: number, archive: number) => {
        if (!rangeClient) return;
        void rangeClient.requestGroup(index, archive).then(
            () => onReady(index, archive),
            (error: unknown) => console.warn(`[tsps] cache fetch ${index}/${archive} failed`, error),
        );
    };

    return {
        imports: cacheImportsForStore(env, store, sparse, requestGroup, () => startSparsePrefetch(loaded)),
        store,
        info: loaded.info,
        requestGroup,
        snapshot: () => {
            if (!sparse || !loaded.sparse) return undefined;
            return {
                presenceBits: loaded.sparse.presenceBits.buffer,
                dat2Url: loaded.sparse.dat2Url,
                dat2ByteLength: loaded.sparse.dat2.byteLength,
                dat2Shared: loaded.sparse.dat2.shared,
                dat2Chunks: [...loaded.sparse.dat2.chunks],
                indexFiles: [...store.indexFiles],
                metaFile: store.metaFile,
            };
        },
        dat2AllocatedBytes: () => loaded.sparse?.dat2.allocatedBytes ?? 0,
        dat2Shared: loaded.sparse?.dat2.shared ?? false,
        takeDelta: () => {
            if (!sparse || !loaded.sparse) return undefined;
            const chunks: CacheDelta["chunks"] = [];
            const all = loaded.sparse.dat2.chunks;
            for (let i = 0; i < all.length; i++) {
                const buffer = all[i];
                if (buffer && !sentChunks.has(i)) {
                    sentChunks.add(i);
                    chunks.push({ index: i, buffer });
                }
            }
            return { chunks, presenceBits: loaded.sparse.presenceBits.buffer };
        },
    };
}
