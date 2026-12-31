// Kept worker-result blobs. A worker reply's `sections` buffer is stored here
// under a fresh id; Blood reads it back with `job_read_blob` / `job_blob_size`
// and the GL layer uploads straight from it (`gl.ts` asks via `get`).
import { bytes, type WasmEnv } from "./bridge";

export class BlobStore {
    private nextId = 1;
    private readonly blobs = new Map<number, Uint8Array>();

    put(data: Uint8Array): number {
        const id = this.nextId++;
        this.blobs.set(id, data);
        return id;
    }

    get(id: number): Uint8Array {
        return this.blobs.get(id) ?? new Uint8Array(0);
    }

    has(id: number): boolean {
        return this.blobs.has(id);
    }

    release(id: number): void {
        this.blobs.delete(id);
    }

    imports(env: WasmEnv) {
        return {
            job_release_blob: (blobId: number) => this.release(blobId),
            job_blob_size: (blobId: number) => this.blobs.get(blobId)?.length ?? -1,
            job_read_blob: (blobId: number, offset: number, outPtr: number, outLen: number) => {
                const data = this.blobs.get(blobId);
                if (!data) return;
                const start = Math.max(0, offset);
                bytes(env, outPtr, outLen).set(data.subarray(start, start + outLen));
            },
        };
    }
}
