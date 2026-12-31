// The worker pool behind `job_post` / `job_cancel`. Workers run
// `worker.wasm`; replies carry `header` (to Blood) and `sections` (kept as a
// blob). A trapped worker is terminated and replaced, its job rerun once on a
// fresh worker, and only then reported failed — per the port plan.
import { copyBytes, empty, type WasmEnv } from "./bridge";
import type { BlobStore } from "./jobs";
import type { CacheSnapshot } from "./cache";

export type JobDoneCallback = (job: number, ok: boolean, blobId: number, header: Uint8Array) => void;

/** How long the first start may take, its script's download included. Each retry gets this much more. */
const START_LIMIT_MS = 60_000;
/** The wait before a retry: the first, and the longest. */
const RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 10_000;

interface PendingJob {
    kind: number;
    payload: Uint8Array;
    priority: number;
    rerun: boolean;
    cancelled: boolean;
    worker: Worker | null;
}

export interface WorkerPoolOptions {
    url: string;
    blobs: BlobStore;
    onDone: JobDoneCallback;
    onCacheRequest: (worker: Worker, index: number, archive: number) => void;
    cacheSnapshot?: () => CacheSnapshot | undefined;
    count?: number;
}

export class WorkerPool {
    private readonly workers = new Set<Worker>();
    private readonly idle: Worker[] = [];
    private readonly pending = new Map<number, PendingJob>();
    private readonly queue: number[] = [];

    constructor(private readonly opts: WorkerPoolOptions) {}

    start(): void {
        const count = this.opts.count ?? Math.min(4, Math.max(1, (navigator.hardwareConcurrency ?? 4) - 1));
        for (let i = 0; i < count; i++) this.spawn();
    }

    imports(env: WasmEnv) {
        return {
            job_post: (job: number, kind: number, priority: number, ptr: number, len: number) => {
                this.post(job, kind, priority, copyBytes(env, ptr, len));
            },
            job_cancel: (job: number) => this.cancel(job),
        };
    }

    post(job: number, kind: number, priority: number, payload: Uint8Array): void {
        this.pending.set(job, { kind, payload, priority, rerun: false, cancelled: false, worker: null });
        this.queue.push(job);
        this.pump();
    }

    cancel(job: number): void {
        const pending = this.pending.get(job);
        if (!pending) return;
        pending.cancelled = true;
        if (!pending.worker) {
            this.pending.delete(job);
            const at = this.queue.indexOf(job);
            if (at >= 0) this.queue.splice(at, 1);
        }
        // A running job is synchronous in its worker; the flag above drops its
        // result when the reply lands.
    }

    /**
     * Starts one worker, retrying a failed start with backoff (1 s doubling
     * to 10 s, indefinitely) — mirroring the original client's
     * `game/worker/WorkerStarter.ts`: a worker that never reports ready
     * must never be handed a job, and a script that fails to load must not
     * spin. Each attempt may take `START_LIMIT_MS * attempt` to report ready.
     */
    private spawn(attempt = 1): void {
        const worker = new Worker(this.opts.url, { type: "module" });
        this.workers.add(worker);
        let settled = false;
        const fail = (error: unknown): void => {
            if (settled) return;
            settled = true;
            clearTimeout(startTimer);
            this.workers.delete(worker);
            worker.terminate();
            const delay = Math.min(MAX_RETRY_DELAY_MS, RETRY_DELAY_MS * 2 ** (attempt - 1));
            console.warn(`[tsps] worker start ${attempt} failed, trying again in ${delay / 1000} s`, error);
            setTimeout(() => this.spawn(attempt + 1), delay);
        };
        const startTimer = setTimeout(
            () => fail(new Error("worker did not report ready in time")),
            START_LIMIT_MS * attempt,
        );
        worker.addEventListener("message", (event: MessageEvent) => {
            if (!settled && (event.data as { type?: string } | null)?.type === "ready") {
                settled = true;
                clearTimeout(startTimer);
            }
            this.onMessage(worker, event.data);
        });
        worker.addEventListener("error", (event: ErrorEvent) => {
            if (!settled) fail(event.message || "its script did not load");
            else this.onWorkerTrap(worker, undefined);
        });
        const snapshot = this.opts.cacheSnapshot?.();
        if (snapshot) worker.postMessage({ type: "cache", snapshot });
    }

    /** Sends a fresh cache snapshot to one worker (after a range fetch). */
    pushCache(worker: Worker, snapshot: CacheSnapshot, readyIndex?: number, readyArchive?: number): void {
        worker.postMessage({ type: "cache", snapshot, readyIndex, readyArchive });
    }

    /** Sends a fresh cache snapshot to every live worker, naming the group that just landed. */
    pushCacheAll(snapshot: CacheSnapshot, readyIndex?: number, readyArchive?: number): void {
        for (const worker of this.workers) this.pushCache(worker, snapshot, readyIndex, readyArchive);
    }

    private pump(): void {
        while (this.idle.length > 0 && this.queue.length > 0) {
            const job = this.queue.shift()!;
            const pending = this.pending.get(job);
            if (!pending) continue;
            const worker = this.idle.pop()!;
            pending.worker = worker;
            const payload = pending.payload.buffer.slice(
                pending.payload.byteOffset,
                pending.payload.byteOffset + pending.payload.byteLength,
            ) as ArrayBuffer;
            worker.postMessage({ type: "job", job, kind: pending.kind, payload }, [payload]);
        }
    }

    private release(worker: Worker): void {
        if (!this.workers.has(worker)) return;
        if (!this.idle.includes(worker)) this.idle.push(worker);
        this.pump();
    }

    private finish(job: number, ok: boolean, blobId: number, header: Uint8Array): void {
        this.pending.delete(job);
        this.opts.onDone(job, ok, blobId, header);
    }

    private onMessage(worker: Worker, data: unknown): void {
        if (!data || typeof data !== "object") return;
        const msg = data as Record<string, unknown>;
        if (msg.type === "ready") {
            this.release(worker);
            return;
        }
        if (msg.type === "cache-request") {
            this.opts.onCacheRequest(worker, msg.index as number, msg.archive as number);
            return;
        }
        if (msg.type === "trap") {
            this.onWorkerTrap(worker, msg.job as number);
            return;
        }
        if (msg.type !== "reply") return;
        const job = msg.job as number;
        const pending = this.pending.get(job);
        this.release(worker);
        if (!pending) return;
        this.pending.delete(job);
        if (pending.cancelled) {
            // Cancelled while running: drop the result silently.
            return;
        }
        pending.worker = null;
        const sections = new Uint8Array((msg.sections as ArrayBuffer) ?? new ArrayBuffer(0));
        const header = new Uint8Array((msg.header as ArrayBuffer) ?? new ArrayBuffer(0));
        const blobId = this.opts.blobs.put(sections);
        this.opts.onDone(job, msg.ok === true, blobId, header);
    }

    private onWorkerTrap(worker: Worker, jobId: number | undefined): void {
        if (!this.workers.has(worker)) return;
        this.workers.delete(worker);
        const idleAt = this.idle.indexOf(worker);
        if (idleAt >= 0) this.idle.splice(idleAt, 1);
        worker.terminate();
        this.spawn();
        const affected: number[] = [];
        for (const [job, pending] of this.pending) {
            if (pending.worker === worker) affected.push(job);
        }
        if (jobId !== undefined && !affected.includes(jobId) && this.pending.has(jobId)) {
            affected.push(jobId);
        }
        for (const job of affected) {
            const pending = this.pending.get(job)!;
            pending.worker = null;
            if (pending.rerun) {
                this.finish(job, false, -1, empty());
            } else {
                pending.rerun = true;
                this.queue.push(job);
            }
        }
        this.pump();
    }
}
