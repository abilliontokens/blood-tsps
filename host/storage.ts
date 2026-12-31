// `store_*` imports over `localStorage` (the original client's keys).
// `store_get` copies as much of the value as fits and always returns the full
// byte length (-1 when missing), so the Blood layer can size its buffer.
import { bytes, text, writeDoubles, type WasmEnv } from "./bridge";

const encoder = new TextEncoder();

function storage(): Storage | null {
    try {
        return globalThis.localStorage;
    } catch {
        return null;
    }
}

export function storageImports(env: WasmEnv) {
    // `navigator.storage.estimate()`/`persist()` are async, but the Blood
    // service is synchronous: serve the last resolved reading and refresh it
    // in the background on every call (the factory primes both).
    let estimateCache: [number, number] | null = null;
    let persistCache = -1;
    const refreshEstimate = (): void => {
        try {
            void navigator.storage?.estimate?.()
                .then((entry) => {
                    estimateCache = [entry.usage ?? 0, entry.quota ?? 0];
                })
                .catch(() => {});
        } catch {
            // Unsupported: estimate stays empty.
        }
    };
    const refreshPersist = (): void => {
        try {
            void navigator.storage?.persist?.()
                .then((granted) => {
                    persistCache = granted ? 1 : 0;
                })
                .catch(() => {});
        } catch {
            // Unsupported: persist stays -1.
        }
    };
    refreshEstimate();
    refreshPersist();
    return {
        store_get: (keyPtr: number, keyLen: number, outPtr: number, outLen: number): number => {
            const value = storage()?.getItem(text(env, keyPtr, keyLen));
            if (value === null || value === undefined) return -1;
            const data = encoder.encode(value);
            bytes(env, outPtr, outLen).set(data.subarray(0, outLen));
            return data.length;
        },
        store_has: (keyPtr: number, keyLen: number): number =>
            storage()?.getItem(text(env, keyPtr, keyLen)) != null ? 1 : 0,
        store_set: (keyPtr: number, keyLen: number, valuePtr: number, valueLen: number) => {
            try {
                storage()?.setItem(text(env, keyPtr, keyLen), text(env, valuePtr, valueLen));
            } catch (error) {
                console.warn("[tsps] storage set failed", error);
            }
        },
        store_remove: (keyPtr: number, keyLen: number) => {
            storage()?.removeItem(text(env, keyPtr, keyLen));
        },
        store_available: (): number => {
            const store = storage();
            if (!store) return 0;
            try {
                const probe = "__tsps_available_probe__";
                store.setItem(probe, "1");
                store.removeItem(probe);
                return 1;
            } catch {
                return 0;
            }
        },
        store_estimate: (outPtr: number, outLen: number): number => {
            refreshEstimate();
            if (!estimateCache) return 0;
            return writeDoubles(env, outPtr, outLen, estimateCache);
        },
        store_persist: (): number => {
            refreshPersist();
            return persistCache;
        },
    };
}
