// The `manifest_*` imports: the cache-download manifest in IndexedDB
// (`osrs-typescript-cache-manifest`, as in `common/utils/CacheManifest.ts`)
// plus its Cache Storage completeness walk. The Blood service is synchronous,
// so entries are mirrored in memory (loaded before `tsps_start`, updated on
// every put/delete) and completeness answers are cached per cache name and
// refreshed in the background; `ready()` resolves once the mirror is loaded.
import { canUseCacheStorage, resolveCacheKey } from "./rs/cache/CacheFiles";
import { bytes, text, type WasmEnv } from "./bridge";

const DB_NAME = "osrs-typescript-cache-manifest";
const DB_VERSION = 1;
const STORE_NAME = "manifests";

interface ManifestEntry {
    cacheName: string;
    files: string[];
    updatedAt?: string;
    size?: number;
    revision?: number;
}

function openDB(): Promise<IDBDatabase> {
    const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
    if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB not available"));
        return promise;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
    request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: "cacheName" });
        }
    };
    return promise;
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    return promise;
}

function extractCacheFileName(url: string): string {
    try {
        const origin = typeof window !== "undefined" && window.location ? window.location.origin : "http://local";
        const parsed = new URL(url, origin);
        return parsed.pathname.substring(parsed.pathname.lastIndexOf("/") + 1);
    } catch {
        const idx = url.lastIndexOf("/");
        return idx >= 0 ? url.substring(idx + 1) : url;
    }
}

// Retained full-download parts have a completion manifest and a contiguous prefix.
// Length headers describe the producer's writes; they do not verify body integrity.
async function hasCompleteRetainedParts(cache: Cache, manifestRequest: Request): Promise<boolean> {
    const response = await cache.match(manifestRequest);
    if (!response) return false;
    const manifest = await response.json();
    const total = manifest?.total;
    if (!Number.isSafeInteger(total) || total <= 0) return false;

    const partUrl = new URL(manifestRequest.url);
    partUrl.pathname = partUrl.pathname.slice(0, -"manifest".length);
    partUrl.search = "";
    let length = 0;
    for (let index = 0; length <= total; index++) {
        if (!Number.isSafeInteger(index)) return false;
        partUrl.searchParams.set("p", String(index));
        const part = await cache.match(partUrl.toString());
        if (!part) return length === total;
        const partLength = Number(part.headers.get("Content-Length"));
        if (part.headers.get("Cache-Part") !== String(index) || !Number.isSafeInteger(partLength) || partLength <= 0) {
            return false;
        }
        length += partLength;
        if (!Number.isSafeInteger(length)) return false;
    }
    return false;
}

async function computeComplete(entry: ManifestEntry): Promise<boolean> {
    if (!canUseCacheStorage()) return true;
    try {
        const cacheStorage = (globalThis as { caches?: CacheStorage }).caches;
        if (!cacheStorage) return true;
        const cache = await cacheStorage.open(resolveCacheKey(entry.cacheName));
        const requests: Request[] = await cache.keys();
        const existing = new Set<string>();
        for (const req of requests) {
            existing.add(extractCacheFileName(req.url));
            // Streaming stores dat2 as ranges; its manifest replaces the full-file entry.
            if (new URL(req.url).pathname.endsWith("/main_file_cache.dat2/range/manifest")) {
                existing.add("main_file_cache.dat2");
            }
        }
        if (!existing.has("main_file_cache.dat2") && entry.files.includes("main_file_cache.dat2")) {
            for (const req of requests) {
                if (
                    new URL(req.url).pathname.endsWith("/main_file_cache.dat2/part/manifest") &&
                    (await hasCompleteRetainedParts(cache, req))
                ) {
                    existing.add("main_file_cache.dat2");
                    break;
                }
            }
        }
        for (const expected of entry.files) {
            if (!existing.has(expected)) return false;
        }
        return true;
    } catch {
        return false;
    }
}

const encoder = new TextEncoder();

export class ManifestHost {
    private readonly entries = new Map<string, string>();
    private readonly complete = new Map<string, boolean>();
    private readonly loaded: Promise<void>;

    constructor() {
        this.loaded = this.loadAll().then(() => {
            for (const name of this.entries.keys()) void this.refresh(name);
        });
    }

    /** Resolves once the in-memory mirror matches IndexedDB. */
    ready(): Promise<void> {
        return this.loaded;
    }

    private async loadAll(): Promise<void> {
        try {
            const db = await openDB();
            const tx = db.transaction(STORE_NAME, "readonly");
            const all = await idbRequest(tx.objectStore(STORE_NAME).getAll() as IDBRequest<ManifestEntry[]>);
            for (const entry of all) {
                if (entry && typeof entry.cacheName === "string") {
                    this.entries.set(entry.cacheName, JSON.stringify(entry));
                }
            }
        } catch {
            // No IndexedDB: the mirror stays empty, as the original's reads do.
        }
    }

    private async refresh(cacheName: string): Promise<void> {
        const json = this.entries.get(cacheName);
        if (json === undefined) {
            this.complete.delete(cacheName);
            return;
        }
        let entry: ManifestEntry;
        try {
            entry = JSON.parse(json) as ManifestEntry;
        } catch {
            this.complete.set(cacheName, false);
            return;
        }
        if (!Array.isArray(entry.files)) entry.files = [];
        this.complete.set(cacheName, await computeComplete(entry));
    }

    private async idbPut(entry: ManifestEntry): Promise<void> {
        try {
            const db = await openDB();
            const tx = db.transaction(STORE_NAME, "readwrite");
            await idbRequest(tx.objectStore(STORE_NAME).put(entry));
        } catch {}
    }

    private async idbDelete(cacheName: string): Promise<void> {
        try {
            const db = await openDB();
            const tx = db.transaction(STORE_NAME, "readwrite");
            await idbRequest(tx.objectStore(STORE_NAME).delete(cacheName));
        } catch {}
    }

    imports(env: WasmEnv) {
        return {
            manifest_get_entry: (namePtr: number, nameLen: number, outPtr: number, outLen: number): number => {
                const json = this.entries.get(text(env, namePtr, nameLen));
                if (json === undefined) return -1;
                const data = encoder.encode(json);
                bytes(env, outPtr, outLen).set(data.subarray(0, outLen));
                return data.length;
            },
            manifest_put_entry: (namePtr: number, nameLen: number, jsonPtr: number, jsonLen: number) => {
                const name = text(env, namePtr, nameLen);
                const json = text(env, jsonPtr, jsonLen);
                this.entries.set(name, json);
                let entry: ManifestEntry = { cacheName: name, files: [] };
                try {
                    const parsed = JSON.parse(json) as ManifestEntry;
                    if (parsed && typeof parsed.cacheName === "string") entry = parsed;
                } catch {}
                if (!Array.isArray(entry.files)) entry.files = [];
                void this.idbPut(entry);
                void this.refresh(name);
            },
            manifest_delete_entry: (namePtr: number, nameLen: number) => {
                const name = text(env, namePtr, nameLen);
                this.entries.delete(name);
                this.complete.delete(name);
                void this.idbDelete(name);
            },
            manifest_is_complete: (jsonPtr: number, jsonLen: number): number => {
                if (!canUseCacheStorage()) return 1;
                let entry: ManifestEntry;
                try {
                    entry = JSON.parse(text(env, jsonPtr, jsonLen)) as ManifestEntry;
                } catch {
                    return 0;
                }
                if (!entry || typeof entry.cacheName !== "string") return 0;
                const cached = this.complete.get(entry.cacheName);
                if (cached === undefined) {
                    this.entries.set(entry.cacheName, JSON.stringify(entry));
                    void this.refresh(entry.cacheName);
                    return 0;
                }
                return cached ? 1 : 0;
            },
        };
    }
}
