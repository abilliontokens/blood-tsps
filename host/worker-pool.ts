// The worker pool behind `job_post` / `job_cancel` / `job_post_all`.
// Workers run `worker.wasm`; replies carry `header` (to Blood) and
// `sections` (kept as a blob). A trapped worker is terminated and
// replaced, its single job rerun once on a fresh worker, and only then
// reported failed — per the port plan.
//
// Broadcast jobs (the TS pool's `runAll`: init, performance, palette,
// vars, npc instances, custom content) follow the TS semantics: every
// worker receives every broadcast, in post order, ahead of any other
// job that worker takes, and the Blood job completes once every
// worker's copy has replied. The pool retains the broadcast chain
// (a new INIT_CACHE broadcast starts a new chain; scalar setters
// supersede their earlier entry) so a respawned worker replays it
// before reuse. Until a worker has seen INIT_CACHE it takes no single
// job once an init broadcast exists — before the first init, single
// jobs flow as before (the stage-0 checksum), matching the TS worker,
// which answers them without state.
import { copyBytes, empty, type WasmEnv } from "./bridge";
import type { BlobStore } from "./jobs";
import type { CacheDelta, CacheSnapshot } from "./cache";

export type JobDoneCallback = (job: number, ok: boolean, blobId: number, header: Uint8Array) => void;

/** How long the first start may take, its script's download included. Each retry gets this much more. */
const START_LIMIT_MS = 60_000;
/** The wait before a retry: the first, and the longest. */
const RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 10_000;

/** `game.worker.JOB_INIT_CACHE`. */
const KIND_INIT_CACHE = 9;
/** Scalar setters whose latest posting supersedes earlier ones in the retained chain. */
const SUPERSEDING_KINDS = new Set([10, 11, 13, 16]); // set-vars, set-npc-instances, set-palette, set-performance

/**
 * Idle recycle: wasm linear memory only grows, so a worker's heap is its
 * session high-water mark (hundreds of MiB after a few square builds).
 * The TS workers' JS heaps are returned by V8 once freed; the wasm
 * equivalent is a fresh worker. A fresh worker replays the retained
 * broadcast chain before reuse, and per-build caches are cleared
 * between jobs anyway, so little warm state is lost. Recycle is
 * opportunistic: when the pump leaves a worker free (nothing queued
 * for it), ask its heap and replace it if over the floor. Even an idle
 * scene posts pose jobs in bursts, so no idle-duration window is
 * waited out; a fresh worker stays under the floor until it builds
 * again, which bounds the churn.
 */
const RECYCLE_MIN_BYTES = 128 * 1024 * 1024;

// Keep a pair warm for poses and loading. A worker that only sees broadcasts
// still holds a full wasm heap; let spare automatic workers go between bursts.
const WARM_WORKERS = 2;
const SPARE_IDLE_MS = 15_000;

interface PendingJob {
    kind: number;
    payload: Uint8Array;
    priority: number;
    rerun: boolean;
    cancelled: boolean;
    rec: WorkerRec | null;
}

/** One broadcast posting: delivered once to every worker alive at post time, replayed to later spawns. */
interface BroadcastEntry {
    seq: number;
    kind: number;
    /** Retained for replay; the in-flight copy is transferred per worker. */
    payload: Uint8Array;
    group: BroadcastGroup;
}

/** Completion of one `post_all`: settles when every owing worker's copy replied (or died/was superseded). */
interface BroadcastGroup {
    job: number;
    ok: boolean;
    cancelled: boolean;
    /** Workers alive at post time that still owe an ack for this entry. */
    pending: Set<WorkerRec>;
    /** Blob/header of the most recent acking copy, for the Blood completion. */
    blobId: number;
    header: Uint8Array;
}

interface WorkerRec {
    worker: Worker;
    ready: boolean;
    busy: boolean;
    /** Last wasm heap size the worker reported (`__tsps.memory()`). */
    memoryBytes: number;
    /** `performance.now()` when the worker last became free, 0 while busy/starting (idle recycle). */
    freeSince: number;
    /** Heap may have grown since the last report; refresh before recycling (idle recycle). */
    memStale: boolean;
    /** Seq of the last broadcast entry sent to this worker. */
    cursor: number;
    seenInit: boolean;
    current:
        | { type: "single"; job: number }
        | { type: "broadcast"; entry: BroadcastEntry }
        | null;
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
    private readonly recs = new Set<WorkerRec>();
    private readonly pending = new Map<number, PendingJob>();
    private readonly queue: number[] = [];
    /** Retained broadcast chain, in post order (seq ascending). */
    private chain: BroadcastEntry[] = [];
    private readonly groups = new Map<number, BroadcastGroup>();
    private nextSeq = 0;
    private nextInternalJob = -1;
    /** An INIT_CACHE broadcast has been posted at least once. */
    private hasInit = false;
    private parked = 0;
    private lastBurst = 0;
    private trimScheduled = false;
    /** Cache chunks and group arrivals not yet posted to the workers. */
    private unsent: { delta: CacheDelta; ready: [number, number][] } | undefined;

    constructor(private readonly opts: WorkerPoolOptions) {}

    start(): void {
        // Isolation by itself does not share cache chunks. Only the shared
        // dat2 store can feed multiple workers without one cache per worker.
        const snapshot = this.opts.cacheSnapshot?.();
        const count =
            this.opts.count ??
            (snapshot?.dat2Shared ? Math.min(4, Math.max(1, (navigator.hardwareConcurrency ?? 4) - 1)) : 1);
        for (let i = 0; i < count; i++) this.spawn(1, snapshot);
        if (this.opts.count === undefined && count > WARM_WORKERS) this.noteBurst();
    }

    private noteBurst(): void {
        this.lastBurst = performance.now();
        if (!this.trimScheduled) {
            this.trimScheduled = true;
            setTimeout(() => this.trimSpares(), SPARE_IDLE_MS);
        }
    }

    private trimSpares(): void {
        const remaining = SPARE_IDLE_MS - (performance.now() - this.lastBurst);
        if (remaining > 0) {
            setTimeout(() => this.trimSpares(), remaining);
            return;
        }
        this.trimScheduled = false;
        // A running job or broadcast owns its worker through the final ack.
        if (this.groups.size === 0 && this.queue.length === 0) {
            // The pump prefers the first workers; keep their warm caches.
            for (const rec of [...this.recs].reverse()) {
                if (this.recs.size <= WARM_WORKERS) break;
                if (!rec.ready || rec.busy || rec.current !== null || rec.cursor < this.nextSeq) continue;
                this.recs.delete(rec);
                rec.worker.terminate();
                this.parked++;
            }
        }
        if (this.recs.size > WARM_WORKERS) this.noteBurst();
    }

    /** Live workers (debug port `__tsps.stats()`). */
    workerCount(): number {
        return this.recs.size;
    }

    /** Single jobs queued or running plus broadcasts awaiting acks. */
    pendingCount(): number {
        return this.pending.size + this.groups.size;
    }

    /**
     * Each live worker's last reported wasm heap size, oldest spawn
     * first (debug port `__tsps.memory()`). Asks every worker to
     * re-report; the reply lands asynchronously, so a call's result
     * reflects the previous ask (the ask at spawn covers the first).
     */
    memoryBytes(): number[] {
        const out: number[] = [];
        for (const rec of this.recs) {
            out.push(rec.memoryBytes);
            rec.worker.postMessage({ type: "memory" });
        }
        return out;
    }

    imports(env: WasmEnv) {
        return {
            job_post: (job: number, kind: number, priority: number, ptr: number, len: number) => {
                this.post(job, kind, priority, copyBytes(env, ptr, len));
            },
            job_post_all: (job: number, kind: number, priority: number, ptr: number, len: number) => {
                this.postAll(job, kind, copyBytes(env, ptr, len));
            },
            job_cancel: (job: number) => this.cancel(job),
        };
    }

    post(job: number, kind: number, priority: number, payload: Uint8Array): void {
        this.pending.set(job, { kind, payload, priority, rerun: false, cancelled: false, rec: null });
        this.queue.push(job);
        if (this.opts.count === undefined && this.pending.size > WARM_WORKERS) {
            // Only replace workers retired above, never a slot awaiting a retry.
            while (this.parked > 0 && this.recs.size < this.pending.size) {
                this.parked--;
                this.spawn();
            }
            if (this.recs.size > WARM_WORKERS) this.noteBurst();
        }
        this.pump();
    }

    /**
     * Broadcasts one job to every worker (the TS `runAll`). The entry joins
     * the retained chain: INIT_CACHE starts a new chain, scalar setters
     * supersede their earlier entry. Workers alive now owe an ack each;
     * workers spawned later replay the chain without acking this group.
     */
    postAll(job: number, kind: number, payload: Uint8Array): void {
        if (kind === KIND_INIT_CACHE) {
            this.hasInit = true;
            this.discardChain();
        } else if (SUPERSEDING_KINDS.has(kind)) {
            this.discardKind(kind);
        }
        const group: BroadcastGroup = {
            job,
            ok: true,
            cancelled: false,
            pending: new Set(this.recs),
            blobId: -1,
            header: empty(),
        };
        this.groups.set(job, group);
        this.chain.push({ seq: ++this.nextSeq, kind, payload, group });
        if (group.pending.size === 0) this.settleGroup(group);
        this.pump();
    }

    cancel(job: number): void {
        const group = this.groups.get(job);
        if (group) {
            group.cancelled = true;
            this.groups.delete(job);
            // Copies still in flight drop their acks; queued chain entries
            // stay for replay (a respawned worker must still see them),
            // but no completion is reported for this job.
            for (const rec of this.recs) {
                if (rec.current?.type === "broadcast" && rec.current.entry.group === group) {
                    group.pending.delete(rec);
                }
            }
            return;
        }
        const pending = this.pending.get(job);
        if (!pending) return;
        pending.cancelled = true;
        if (!pending.rec) {
            this.pending.delete(job);
            const at = this.queue.indexOf(job);
            if (at >= 0) this.queue.splice(at, 1);
        }
        // A running job is synchronous in its worker; the flag above drops its
        // result when the reply lands.
    }

    /**
     * Drops every retained chain entry. Workers that never received an
     * entry stop owing its group an ack (the group settles with what it
     * has); a worker running the entry keeps owing it.
     */
    private discardChain(): void {
        for (const entry of this.chain) this.releaseEntry(entry);
        this.chain = [];
    }

    private discardKind(kind: number): void {
        const kept: BroadcastEntry[] = [];
        for (const entry of this.chain) {
            if (entry.kind === kind) this.releaseEntry(entry);
            else kept.push(entry);
        }
        this.chain = kept;
    }

    private releaseEntry(entry: BroadcastEntry): void {
        const group = entry.group;
        for (const rec of [...group.pending]) {
            if (rec.current?.type === "broadcast" && rec.current.entry === entry) continue;
            group.pending.delete(rec);
        }
        if (group.pending.size === 0) this.settleGroup(group);
    }

    private settleGroup(group: BroadcastGroup): void {
        if (this.groups.get(group.job) !== group) return;
        this.groups.delete(group.job);
        if (group.cancelled) return;
        this.opts.onDone(group.job, group.ok, group.blobId, group.header);
    }

    /**
     * Starts one worker, retrying a failed start with backoff (1 s doubling
     * to 10 s, indefinitely) — mirroring the original client's
     * `game/worker/WorkerStarter.ts`: a worker that never reports ready
     * must never be handed a job, and a script that fails to load must not
     * spin. Each attempt may take `START_LIMIT_MS * attempt` to report ready.
     * A successful spawn replays the retained broadcast chain before the
     * worker takes single jobs.
     */
    private spawn(attempt = 1, snapshot = this.opts.cacheSnapshot?.()): void {
        const worker = new Worker(this.opts.url, { type: "module" });
        const rec: WorkerRec = { worker, ready: false, busy: false, memoryBytes: 0, freeSince: 0, memStale: false, cursor: 0, seenInit: false, current: null };
        this.recs.add(rec);
        let settled = false;
        const fail = (error: unknown): void => {
            if (settled) return;
            settled = true;
            clearTimeout(startTimer);
            this.recs.delete(rec);
            this.releaseRec(rec);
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
                rec.ready = true;
                worker.postMessage({ type: "memory" });
            }
            this.onMessage(rec, event.data);
        });
        worker.addEventListener("error", (event: ErrorEvent) => {
            if (!settled) fail(event.message || "its script did not load");
            else this.onWorkerTrap(rec, undefined);
        });
        if (snapshot) worker.postMessage({ type: "cache", snapshot });
    }

    /** Sends only the chunks that landed since the last push to every live
     * worker. Groups that land together (a range response holds many) share
     * one message per worker: posting one each cost 0.4 s at boot. */
    pushCacheDeltaAll(delta: CacheDelta, readyIndex: number, readyArchive: number): void {
        if (!this.unsent) {
            this.unsent = { delta: { chunks: [], presenceBits: delta.presenceBits }, ready: [] };
            queueMicrotask(() => this.flushCacheDelta());
        }
        this.unsent.delta.chunks.push(...delta.chunks);
        this.unsent.delta.presenceBits = delta.presenceBits;
        this.unsent.ready.push([readyIndex, readyArchive]);
    }

    /** Runs before any job is posted, so chunks always reach a worker first. */
    private flushCacheDelta(): void {
        const unsent = this.unsent;
        if (!unsent) return;
        this.unsent = undefined;
        for (const rec of this.recs) {
            rec.worker.postMessage({ type: "cache-delta", delta: unsent.delta, ready: unsent.ready });
        }
    }

    /** A worker that will never ack (died or failed to start) stops owing every group. */
    private releaseRec(rec: WorkerRec): void {
        for (const group of this.groups.values()) {
            if (group.pending.delete(rec) && group.pending.size === 0) this.settleGroup(group);
        }
    }

    private sendToWorker(rec: WorkerRec, job: number, kind: number, payload: Uint8Array): void {
        this.flushCacheDelta();
        const copy = payload.buffer.slice(
            payload.byteOffset,
            payload.byteOffset + payload.byteLength,
        ) as ArrayBuffer;
        rec.busy = true;
        rec.freeSince = 0;
        rec.memStale = true;
        rec.worker.postMessage({ type: "job", job, kind, payload: copy }, [copy]);
    }

    private pump(): void {
        let progressed = true;
        while (progressed) {
            progressed = false;
            for (const rec of this.recs) {
                if (rec.busy || !rec.ready) continue;
                // The broadcast chain goes first, in post order, always.
                const entry = this.chain.find((e) => e.seq > rec.cursor);
                if (entry) {
                    rec.cursor = entry.seq;
                    if (entry.kind === KIND_INIT_CACHE) rec.seenInit = true;
                    rec.current = { type: "broadcast", entry };
                    this.sendToWorker(rec, this.nextInternalJob--, entry.kind, entry.payload);
                    progressed = true;
                    continue;
                }
                // Once an init broadcast exists, a worker that has not seen
                // it takes no single job (jobs issued before initCache
                // wait for the chain rather than failing uninitialized).
                if (this.hasInit && !rec.seenInit) continue;
                if (this.queue.length === 0) continue;
                // Highest priority first (squares ahead of background work),
                // FIFO within a priority: the queue can build up while a
                // worker replays its broadcast chain, and the player's
                // square must not wait behind distant scenery.
                let pick = 0;
                let pickPriority = -Infinity;
                for (let i = 0; i < this.queue.length; i++) {
                    const priority = this.pending.get(this.queue[i]!)?.priority ?? -Infinity;
                    if (priority > pickPriority) {
                        pickPriority = priority;
                        pick = i;
                    }
                }
                const job = this.queue.splice(pick, 1)[0]!;
                const pending = this.pending.get(job);
                if (!pending) {
                    progressed = true;
                    continue;
                }
                pending.rec = rec;
                rec.current = { type: "single", job };
                this.sendToWorker(rec, job, pending.kind, pending.payload);
                progressed = true;
            }
        }
        this.recycleFreeWorkers();
    }

    /** Every worker the pump just left free gets a recycle check (see RECYCLE_MIN_BYTES). */
    private recycleFreeWorkers(): void {
        for (const rec of [...this.recs]) this.maybeRecycle(rec);
    }

    /**
     * If the worker is free (ready, not busy, nothing current) and its
     * heap is over the floor, replace it with a fresh spawn (chain
     * replay on ready). A stale heap figure is refreshed first; the
     * memory reply re-checks. A worker owing a broadcast ack is left be.
     */
    private maybeRecycle(rec: WorkerRec): void {
        if (!this.recs.has(rec) || !rec.ready || rec.busy || rec.current !== null || rec.freeSince === 0) return;
        if (rec.memStale) {
            rec.memStale = false;
            rec.worker.postMessage({ type: "memory" });
            return;
        }
        if (rec.memoryBytes <= RECYCLE_MIN_BYTES) return;
        for (const group of this.groups.values()) {
            if (group.pending.has(rec)) return;
        }
        this.recs.delete(rec);
        rec.worker.terminate();
        this.spawn();
    }

    private finish(job: number, ok: boolean, blobId: number, header: Uint8Array): void {
        this.pending.delete(job);
        this.opts.onDone(job, ok, blobId, header);
    }

    private onMessage(rec: WorkerRec, data: unknown): void {
        if (!data || typeof data !== "object") return;
        const msg = data as Record<string, unknown>;
        if (msg.type === "ready") {
            rec.freeSince = performance.now();
            this.pump();
            return;
        }
        if (msg.type === "memory") {
            if (typeof msg.bytes === "number") rec.memoryBytes = msg.bytes;
            rec.memStale = false;
            this.maybeRecycle(rec);
            return;
        }
        if (msg.type === "cache-request") {
            this.opts.onCacheRequest(rec.worker, msg.index as number, msg.archive as number);
            return;
        }
        if (msg.type === "trap") {
            console.error(`[worker-pool] worker trapped on job ${msg.job}: ${msg.message}`);
            this.onWorkerTrap(rec, msg.job as number);
            return;
        }
        if (msg.type !== "reply") return;
        const current = rec.current;
        rec.current = null;
        rec.busy = false;
        rec.freeSince = performance.now();
        if (!current) {
            this.pump();
            return;
        }
        const ok = msg.ok === true;
        if (current.type === "broadcast") {
            const group = current.entry.group;
            if (group.pending.delete(rec)) {
                // An acking copy: keep its blob/header for the completion.
                // Superseded ack blobs are dropped: retaining them leaked
                // one blob per broadcast copy.
                if (group.blobId >= 0) this.opts.blobs.release(group.blobId);
                const sections = new Uint8Array((msg.sections as ArrayBuffer) ?? new ArrayBuffer(0));
                group.blobId = this.opts.blobs.put(sections);
                group.header = new Uint8Array((msg.header as ArrayBuffer) ?? new ArrayBuffer(0));
                group.ok = group.ok && ok;
                if (group.pending.size === 0) this.settleGroup(group);
            }
            // A replay copy (this worker did not owe the group an ack) is
            // dropped silently; its sections are not retained.
            this.pump();
            return;
        }
        const job = current.job;
        const pending = this.pending.get(job);
        if (!pending) {
            this.pump();
            return;
        }
        this.pending.delete(job);
        pending.rec = null;
        if (pending.cancelled) {
            // Cancelled while running: drop the result silently.
            this.pump();
            return;
        }
        const sections = new Uint8Array((msg.sections as ArrayBuffer) ?? new ArrayBuffer(0));
        const header = new Uint8Array((msg.header as ArrayBuffer) ?? new ArrayBuffer(0));
        const blobId = this.opts.blobs.put(sections);
        this.opts.onDone(job, ok, blobId, header);
        this.pump();
    }

    private onWorkerTrap(rec: WorkerRec, jobId: number | undefined): void {
        if (!this.recs.has(rec)) return;
        this.recs.delete(rec);
        rec.worker.terminate();
        this.spawn();
        // The dead worker's broadcast copies will never ack; the
        // replacement replays the chain, but the groups settle now —
        // single jobs stay gated until the replacement's chain lands.
        this.releaseRec(rec);
        const affected: number[] = [];
        for (const [job, pending] of this.pending) {
            if (pending.rec === rec) affected.push(job);
        }
        if (jobId !== undefined && jobId >= 0 && !affected.includes(jobId) && this.pending.has(jobId)) {
            affected.push(jobId);
        }
        for (const job of affected) {
            const pending = this.pending.get(job)!;
            pending.rec = null;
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
