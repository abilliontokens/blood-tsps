// The worker's `sq_*` imports: the built map-square cache (`map-square-cache`
// IndexedDB, the original client's database and store names) behind
// `host.Squares`. The Blood service is synchronous, so entries are mirrored
// in memory: `loadSquareStore` reads the database once before the first job
// runs, and every write/touch/remove updates the mirror immediately and
// writes through to IndexedDB in the background. Values are the opaque
// framed bytes Blood packs (`game.worker.map_square_cache`); entries holding
// the original client's structured-clone objects are skipped, never read.
// Every failure resolves to "no cache", as in the original.
import { bytes, text, type WasmEnv } from "./bridge";

const DB_NAME = "map-square-cache";
const DB_VERSION = 1;

interface SquareEntry {
    bytes: Uint8Array;
    lastUsed: number;
}

const entries = new Map<string, SquareEntry>();
let dbPromise: Promise<IDBDatabase | undefined> | undefined;

function openDb(): Promise<IDBDatabase | undefined> {
    if (!dbPromise) {
        const { promise, resolve } = Promise.withResolvers<IDBDatabase | undefined>();
        dbPromise = promise;
        try {
            const open = indexedDB.open(DB_NAME, DB_VERSION);
            open.onupgradeneeded = () => {
                const db = open.result;
                db.createObjectStore("data");
                db.createObjectStore("meta").createIndex("lastUsed", "lastUsed");
            };
            open.onsuccess = () => resolve(open.result);
            open.onerror = open.onblocked = () => resolve(undefined);
        } catch {
            resolve(undefined);
        }
    }
    return dbPromise;
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    return promise;
}

/** Loads every byte-valued entry into the in-memory mirror. Call once, before jobs run. */
export async function loadSquareStore(): Promise<void> {
    try {
        const db = await openDb();
        if (!db) return;
        const tx = db.transaction(["data", "meta"], "readonly");
        const dataStore = tx.objectStore("data");
        const metaStore = tx.objectStore("meta");
        const [keys, values, metas] = await Promise.all([
            idbRequest(dataStore.getAllKeys()) as Promise<string[]>,
            idbRequest(dataStore.getAll()),
            idbRequest(metaStore.getAll()),
        ]);
        for (let i = 0; i < keys.length; i++) {
            const value = values[i];
            if (!(value instanceof Uint8Array) && !(value instanceof ArrayBuffer)) continue;
            const meta = metas[i] as { lastUsed?: unknown } | undefined;
            entries.set(keys[i], {
                bytes: value instanceof Uint8Array ? value : new Uint8Array(value),
                lastUsed: typeof meta?.lastUsed === "number" ? meta.lastUsed : 0,
            });
        }
    } catch {
        // No IndexedDB: the mirror stays empty, as the original's reads do.
    }
}

async function idbPut(key: string, entry: SquareEntry): Promise<void> {
    try {
        const db = await openDb();
        if (!db) return;
        const tx = db.transaction(["data", "meta"], "readwrite");
        tx.objectStore("data").put(entry.bytes, key);
        tx.objectStore("meta").put({ lastUsed: entry.lastUsed }, key);
    } catch {}
}

async function idbRemove(key: string): Promise<void> {
    try {
        const db = await openDb();
        if (!db) return;
        const tx = db.transaction(["data", "meta"], "readwrite");
        tx.objectStore("data").delete(key);
        tx.objectStore("meta").delete(key);
    } catch {}
}

/** `u32le key length + key bytes + i64le last-used ms` per entry, concatenated. */
function encodeKeys(): Uint8Array {
    let total = 0;
    const parts: Uint8Array[] = [];
    const encoder = new TextEncoder();
    for (const [key, entry] of entries) {
        const keyBytes = encoder.encode(key);
        total += 4 + keyBytes.length + 8;
        parts.push(keyBytes, new Uint8Array(12));
        const tail = parts[parts.length - 1];
        new DataView(tail.buffer).setUint32(0, keyBytes.length, true);
        new DataView(tail.buffer).setBigInt64(4, BigInt(Math.trunc(entry.lastUsed)), true);
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
}

export function squareStoreImports(env: WasmEnv) {
    return {
        sq_size: (keyPtr: number, keyLen: number): number => {
            return entries.get(text(env, keyPtr, keyLen))?.bytes.length ?? -1;
        },
        sq_read: (keyPtr: number, keyLen: number, outPtr: number, outLen: number) => {
            const entry = entries.get(text(env, keyPtr, keyLen));
            if (entry) bytes(env, outPtr, outLen).set(entry.bytes.subarray(0, outLen));
        },
        sq_write: (keyPtr: number, keyLen: number, bytesPtr: number, bytesLen: number, lastUsedMs: number) => {
            const key = text(env, keyPtr, keyLen);
            const entry: SquareEntry = {
                bytes: bytes(env, bytesPtr, bytesLen).slice(),
                lastUsed: lastUsedMs,
            };
            entries.set(key, entry);
            void idbPut(key, entry);
        },
        sq_remove: (keyPtr: number, keyLen: number) => {
            const key = text(env, keyPtr, keyLen);
            entries.delete(key);
            void idbRemove(key);
        },
        sq_touch: (keyPtr: number, keyLen: number, lastUsedMs: number) => {
            const key = text(env, keyPtr, keyLen);
            const entry = entries.get(key);
            if (entry) {
                entry.lastUsed = lastUsedMs;
                void idbPut(key, entry);
            }
        },
        sq_keys_size: (): number => encodeKeys().length,
        sq_keys_read: (outPtr: number, outLen: number) => {
            bytes(env, outPtr, outLen).set(encodeKeys().subarray(0, outLen));
        },
        canvas2d_available: (): number => (typeof OffscreenCanvas !== "undefined" ? 1 : 0),
    };
}
