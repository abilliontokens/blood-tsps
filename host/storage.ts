// `store_*` imports over `localStorage` (the original client's keys).
// `store_get` copies as much of the value as fits and always returns the full
// byte length (-1 when missing), so the Blood layer can size its buffer.
import { bytes, text, type WasmEnv } from "./bridge";

const encoder = new TextEncoder();

function storage(): Storage | null {
    try {
        return globalThis.localStorage;
    } catch {
        return null;
    }
}

export function storageImports(env: WasmEnv) {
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
    };
}
