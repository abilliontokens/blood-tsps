// Always-on crash capture: a bounded ring of the recent session, serialised
// on a Blood trap (or by hand via `window.__tsps.saveRecording()`) into the
// session tool's recording format (`tsps-session/1`, see
// tools/session/recording.ts), so
//   bun tools/session/session.ts replay --recording <file> --kind blood
// replays the frames and inputs that led up to the trap.
//
// What is captured, in capture order, with the virtual tick-quantized time
// `t` (ms since capture install, multiples of 20 like the session tool's
// record prelude): socket open/close, inbound and outbound frames (kind
// preserved: text frames stay text, binary frames base64), pointer / wheel /
// key input (client coordinates, like the record prelude; touch is mapped
// to mouse down/move/up), and a full canonical snapshot every 2 s. On a
// trap a final snapshot is attempted before saving; a trapped wasm may
// refuse it, in which case the last periodic snapshot stands.
//
// Determinism: when enabled (and the session tool's own prelude is not
// already driving the page), Math.random is replaced with the same seeded
// mulberry32 the replay prelude installs, and the seed is stored in the
// recording, so the main-thread random sequence replays exactly. Not
// reproducible: Web Worker randomness/clocks (workers keep their own), wall
// clock reads other than the virtualized Date.now/performance.now
// (e.g. `new Date()`), crypto.getRandomValues, rAF timestamps and any
// fetch/cache timing. The replay tool tolerates those: its clock is frozen
// and stepped, cycle-derived snapshot fields are compared within the
// documented race bound, and ping `time` fields are compared after zeroing.
//
// Cost model (the ring is preallocated once; there is no per-event
// allocation on the net/input path — frame bytes are copied into the arena
// and input fields into typed arrays; the one exception is the periodic
// snapshot, whose JSON string replaces the slot's string twice a second):
//   * event ring: CRASH_CAPTURE_SLOTS (32768) struct-of-arrays headers,
//     ~3 MiB (timestamps/sequences/fields as Float64/Int32Array, plus two
//     string-slot arrays).
//   * frame arena: CRASH_CAPTURE_ARENA_BYTES (8 MiB) circular byte buffer,
//     owned in 256-byte blocks (a frame occupies whole blocks); reusing a
//     block invalidates the event that owned it, so retained frame bytes
//     never exceed the arena. Frames
//     larger than CRASH_CAPTURE_MAX_FRAME_BYTES (1 MiB) are dropped (and
//     counted in stats / the recording's `capture` metadata).
//   * sockets map: one entry per socket ever opened (reconnects included).
// Total ~11 MiB, allocated up front and flat for the life of the page.
// The ring keeps the most recent events only: once full, the oldest events
// (including, on a very long session, the login exchange) fall out, and a
// replay from a truncated window may not boot into the same state — the
// recording's `capture` metadata says how much was dropped or invalidated.
// Pointer moves with no button held are thinned to one per 33 ms, matching
// the session tool's record prelude.

const TICK_MS = 20;
const SNAPSHOT_MS = 2000;
const MOVE_THIN_MS = 33;

export const CRASH_CAPTURE_SLOTS = 32768;
export const CRASH_CAPTURE_ARENA_BYTES = 8 * 1024 * 1024;
export const CRASH_CAPTURE_MAX_FRAME_BYTES = 1024 * 1024;
// Frames occupy whole blocks (a frame smaller than a block wastes the rest
// of its last block): one owner per block keeps reuse exact — a frame is
// invalidated only when a later write actually overwrites its blocks.
const ARENA_BLOCK_BYTES = 256;
const ARENA_BLOCKS = CRASH_CAPTURE_ARENA_BYTES / ARENA_BLOCK_BYTES;

// Slot directions (Int8Array).
const DIR_EMPTY = -1;
const DIR_IN = 0;
const DIR_OUT = 1;
const DIR_OPEN = 2;
const DIR_CLOSE = 3;
const DIR_INPUT = 4;
const DIR_SNAPSHOT = 5;
const DIR_INVALID = 9;

// Input kinds (iA for DIR_INPUT); mouse types match the recording format.
const INPUT_MOUSE = 0;
const INPUT_WHEEL = 1;
const INPUT_KEY = 2;
const MOUSE_DOWN = 0;
const MOUSE_UP = 1;
const MOUSE_MOVE = 2;

// dataLen sentinel: payload is the text frame in strA, not arena bytes.
const DATA_TEXT = -2;
// dataLen sentinel: frame exceeded the max size and was dropped.
const DATA_DROPPED = -1;

export interface CrashCaptureStats {
    enabled: boolean;
    seed: number;
    eventsRetained: number;
    pushes: number;
    avgPushUs: number;
    arenaBytes: number;
    droppedOversize: number;
    invalidatedByArenaReuse: number;
    snapshots: number;
    rtcUsed: boolean;
}

function b64encode(bytes: Uint8Array): string {
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
        s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, Math.min(i + 0x8000, bytes.length))));
    }
    return btoa(s);
}

function installSeededRandom(): number {
    let seed = 0;
    try {
        seed = crypto.getRandomValues(new Uint32Array(1))[0]! >>> 0;
    } catch {}
    if (!seed) seed = (Date.now() ^ Math.floor(performance.now() * 1000)) >>> 0;
    if (!seed) seed = 1;
    let rngState = seed;
    Math.random = (): number => {
        rngState |= 0;
        rngState = (rngState + 0x6d2b79f5) | 0;
        let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return seed >>> 0;
}

export class CrashCapture {
    readonly enabled: boolean;
    readonly seed: number;
    private readonly epoch0: number;
    private readonly perf0: number;

    // Struct-of-arrays ring headers, allocated once (only when enabled: a
    // disabled capture — ?capture=0 or under the session tool — allocates
    // nothing and every push early-returns).
    private readonly dir: Int8Array;
    private readonly tMs: Float64Array;
    private readonly seqAtSlot: Float64Array;
    private readonly sock: Int32Array;
    private readonly dataOff: Int32Array;
    private readonly dataLen: Int32Array;
    private readonly iA: Int32Array;
    private readonly iB: Int32Array;
    private readonly iC: Int32Array;
    private readonly iD: Int32Array;
    private readonly fA: Float64Array;
    private readonly fB: Float64Array;
    private readonly fC: Float64Array;
    private readonly fD: Float64Array;
    private readonly strA: Array<string | null>;
    private readonly strB: Array<string | null>;

    private readonly arena: Uint8Array;
    private readonly blockOwnerSeq: Float64Array;
    private readonly blockOwnerSlot: Int32Array;
    // Arena write cursor in bytes; always block-aligned (see writeArena).
    private arenaCursor = 0;

    private head = 0;
    private nextSeq = 0;
    private pushes = 0;
    private pushTotalMs = 0;
    private droppedOversize = 0;
    private invalidated = 0;
    private snapshotCount = 0;
    private lastMoveAtMs = -1000;
    private rtcUsed = false;
    private snapshotTimer: unknown = null;

    private readonly sockByConn = new Map<number, number>();
    private nextSock = 0;

    constructor(requested: boolean) {
        // The session tool's prelude already records/replays with its own
        // seeded clock and socket wrappers; capturing on top of it would
        // double-record and fight its virtual clock, so stand down.
        // __sessionBoot is defined by the shared prelude in both modes
        // (record also defines __sessionDrain; replay does not).
        const sessionHost: { __sessionBoot?: unknown } = globalThis as unknown as { __sessionBoot?: unknown };
        const sessionTool = typeof sessionHost.__sessionBoot === "function";
        this.enabled = requested && !sessionTool;
        if (this.enabled) {
            this.dir = new Int8Array(CRASH_CAPTURE_SLOTS).fill(DIR_EMPTY);
            this.tMs = new Float64Array(CRASH_CAPTURE_SLOTS);
            this.seqAtSlot = new Float64Array(CRASH_CAPTURE_SLOTS).fill(-1);
            this.sock = new Int32Array(CRASH_CAPTURE_SLOTS);
            this.dataOff = new Int32Array(CRASH_CAPTURE_SLOTS);
            this.dataLen = new Int32Array(CRASH_CAPTURE_SLOTS);
            this.iA = new Int32Array(CRASH_CAPTURE_SLOTS);
            this.iB = new Int32Array(CRASH_CAPTURE_SLOTS);
            this.iC = new Int32Array(CRASH_CAPTURE_SLOTS);
            this.iD = new Int32Array(CRASH_CAPTURE_SLOTS);
            this.fA = new Float64Array(CRASH_CAPTURE_SLOTS);
            this.fB = new Float64Array(CRASH_CAPTURE_SLOTS);
            this.fC = new Float64Array(CRASH_CAPTURE_SLOTS);
            this.fD = new Float64Array(CRASH_CAPTURE_SLOTS);
            this.strA = new Array<string | null>(CRASH_CAPTURE_SLOTS).fill(null);
            this.strB = new Array<string | null>(CRASH_CAPTURE_SLOTS).fill(null);
            this.arena = new Uint8Array(CRASH_CAPTURE_ARENA_BYTES);
            this.blockOwnerSeq = new Float64Array(ARENA_BLOCKS).fill(-1);
            this.blockOwnerSlot = new Int32Array(ARENA_BLOCKS).fill(-1);
        } else {
            this.dir = new Int8Array(0);
            this.tMs = new Float64Array(0);
            this.seqAtSlot = new Float64Array(0);
            this.sock = new Int32Array(0);
            this.dataOff = new Int32Array(0);
            this.dataLen = new Int32Array(0);
            this.iA = new Int32Array(0);
            this.iB = new Int32Array(0);
            this.iC = new Int32Array(0);
            this.iD = new Int32Array(0);
            this.fA = new Float64Array(0);
            this.fB = new Float64Array(0);
            this.fC = new Float64Array(0);
            this.fD = new Float64Array(0);
            this.strA = [];
            this.strB = [];
            this.arena = new Uint8Array(0);
            this.blockOwnerSeq = new Float64Array(0);
            this.blockOwnerSlot = new Int32Array(0);
        }
        this.epoch0 = Date.now();
        this.perf0 = performance.now();
        this.seed = this.enabled ? installSeededRandom() : 0;
    }

    private stamp(): number {
        return Math.floor((performance.now() - this.perf0) / TICK_MS) * TICK_MS;
    }

    private sockIndex(conn: number): number {
        let idx = this.sockByConn.get(conn);
        if (idx === undefined) {
            idx = this.nextSock++;
            this.sockByConn.set(conn, idx);
        }
        return idx;
    }

    private invalidateBlock(block: number): void {
        const ownerSlot = this.blockOwnerSlot[block]!;
        const ownerSeq = this.blockOwnerSeq[block]!;
        this.blockOwnerSlot[block] = -1;
        this.blockOwnerSeq[block] = -1;
        if (ownerSlot < 0 || this.seqAtSlot[ownerSlot] !== ownerSeq) return;
        const d = this.dir[ownerSlot]!;
        if (d === DIR_IN || d === DIR_OUT) {
            this.dir[ownerSlot] = DIR_INVALID;
            this.invalidated++;
        }
    }

    /** Writes frame bytes into the arena ring; returns [offset, length]. */
    private writeArena(bytes: Uint8Array, slot: number, seq: number): [number, number] {
        if (bytes.length > CRASH_CAPTURE_MAX_FRAME_BYTES) {
            this.droppedOversize++;
            return [-1, DATA_DROPPED];
        }
        const blocks = Math.ceil(bytes.length / ARENA_BLOCK_BYTES);
        let first = this.arenaCursor / ARENA_BLOCK_BYTES;
        if (first + blocks > ARENA_BLOCKS) {
            // The tail blocks this pass are wasted; invalidate their owners
            // like any reused blocks, then wrap to block 0.
            for (let b = first; b < ARENA_BLOCKS; b++) this.invalidateBlock(b);
            first = 0;
        }
        for (let b = first; b < first + blocks; b++) {
            this.invalidateBlock(b);
            this.blockOwnerSlot[b] = slot;
            this.blockOwnerSeq[b] = seq;
        }
        const off = first * ARENA_BLOCK_BYTES;
        if (bytes.length > 0) this.arena.set(bytes, off);
        this.arenaCursor = (first + blocks) * ARENA_BLOCK_BYTES;
        if (this.arenaCursor >= CRASH_CAPTURE_ARENA_BYTES) this.arenaCursor = 0;
        return [off, bytes.length];
    }

    private frameBytes(off: number, len: number): Uint8Array {
        if (off + len <= CRASH_CAPTURE_ARENA_BYTES) return this.arena.slice(off, off + len);
        const out = new Uint8Array(len);
        const headLen = CRASH_CAPTURE_ARENA_BYTES - off;
        out.set(this.arena.subarray(off), 0);
        out.set(this.arena.subarray(0, len - headLen), headLen);
        return out;
    }

    private beginPush(): number {
        const slot = this.head;
        this.head = (this.head + 1) % CRASH_CAPTURE_SLOTS;
        this.strA[slot] = null;
        this.strB[slot] = null;
        this.dir[slot] = DIR_EMPTY;
        this.dataOff[slot] = -1;
        this.dataLen[slot] = 0;
        this.iA[slot] = 0;
        this.iB[slot] = 0;
        this.iC[slot] = 0;
        this.iD[slot] = 0;
        this.fA[slot] = 0;
        this.fB[slot] = 0;
        this.fC[slot] = 0;
        this.fD[slot] = 0;
        return slot;
    }

    private endPush<T>(startedAt: number, value: T): T {
        this.pushTotalMs += performance.now() - startedAt;
        this.pushes++;
        return value;
    }

    private pushFrame(dir: number, conn: number, bytes: Uint8Array): void {
        if (!this.enabled) return;
        const startedAt = performance.now();
        const slot = this.beginPush();
        const seq = this.nextSeq++;
        const [off, len] = this.writeArena(bytes, slot, seq);
        this.seqAtSlot[slot] = seq;
        this.tMs[slot] = this.stamp();
        this.dir[slot] = dir;
        this.sock[slot] = this.sockIndex(conn);
        this.dataOff[slot] = off;
        this.dataLen[slot] = len;
        this.endPush(startedAt, undefined);
    }

    pushOpen(conn: number, url: string, transport: number): void {
        if (!this.enabled) return;
        if (transport === 1) this.rtcUsed = true;
        const startedAt = performance.now();
        const slot = this.beginPush();
        this.seqAtSlot[slot] = this.nextSeq++;
        this.tMs[slot] = this.stamp();
        this.dir[slot] = DIR_OPEN;
        this.sock[slot] = this.sockIndex(conn);
        this.strA[slot] = url;
        this.endPush(startedAt, undefined);
    }

    pushClose(conn: number, code: number): void {
        if (!this.enabled) return;
        const startedAt = performance.now();
        const slot = this.beginPush();
        this.seqAtSlot[slot] = this.nextSeq++;
        this.tMs[slot] = this.stamp();
        this.dir[slot] = DIR_CLOSE;
        this.sock[slot] = this.sockIndex(conn);
        this.iA[slot] = code | 0;
        this.endPush(startedAt, undefined);
    }

    pushIn(conn: number, bytes: Uint8Array): void {
        this.pushFrame(DIR_IN, conn, bytes);
    }

    pushInText(conn: number, text: string): void {
        if (!this.enabled) return;
        const startedAt = performance.now();
        const slot = this.beginPush();
        this.seqAtSlot[slot] = this.nextSeq++;
        this.tMs[slot] = this.stamp();
        this.dir[slot] = DIR_IN;
        this.sock[slot] = this.sockIndex(conn);
        this.dataLen[slot] = DATA_TEXT;
        this.strA[slot] = text;
        this.endPush(startedAt, undefined);
    }

    pushOut(conn: number, bytes: Uint8Array): void {
        this.pushFrame(DIR_OUT, conn, bytes);
    }

    inputMouse(type: number, x: number, y: number, button: number, buttons: number, mods: number): void {
        if (!this.enabled) return;
        if (type === MOUSE_MOVE && buttons === 0) {
            const now = performance.now();
            if (now - this.lastMoveAtMs < MOVE_THIN_MS) return;
            this.lastMoveAtMs = now;
        }
        const startedAt = performance.now();
        const slot = this.beginPush();
        this.seqAtSlot[slot] = this.nextSeq++;
        this.tMs[slot] = this.stamp();
        this.dir[slot] = DIR_INPUT;
        this.iA[slot] = INPUT_MOUSE;
        this.iB[slot] = type;
        this.iC[slot] = button | 0;
        this.iD[slot] = buttons | 0;
        // mods rides in fC as an exact small integer.
        this.fA[slot] = x | 0;
        this.fB[slot] = y | 0;
        this.fC[slot] = mods | 0;
        this.endPush(startedAt, undefined);
    }

    inputWheel(x: number, y: number, dx: number, dy: number, mods: number): void {
        if (!this.enabled) return;
        const startedAt = performance.now();
        const slot = this.beginPush();
        this.seqAtSlot[slot] = this.nextSeq++;
        this.tMs[slot] = this.stamp();
        this.dir[slot] = DIR_INPUT;
        this.iA[slot] = INPUT_WHEEL;
        this.iB[slot] = mods | 0;
        this.fA[slot] = x | 0;
        this.fB[slot] = y | 0;
        this.fC[slot] = dx;
        this.fD[slot] = dy;
        this.endPush(startedAt, undefined);
    }

    inputKey(type: number, code: string, key: string, mods: number, repeat: boolean): void {
        if (!this.enabled) return;
        const startedAt = performance.now();
        const slot = this.beginPush();
        this.seqAtSlot[slot] = this.nextSeq++;
        this.tMs[slot] = this.stamp();
        this.dir[slot] = DIR_INPUT;
        this.iA[slot] = INPUT_KEY;
        this.iB[slot] = type;
        this.iC[slot] = mods | 0;
        this.iD[slot] = repeat ? 1 : 0;
        this.strA[slot] = code;
        this.strB[slot] = key;
        this.endPush(startedAt, undefined);
    }

    pushSnapshot(stateJson: string): void {
        if (!this.enabled) return;
        const slot = this.beginPush();
        this.seqAtSlot[slot] = this.nextSeq++;
        this.tMs[slot] = this.stamp();
        this.dir[slot] = DIR_SNAPSHOT;
        this.strA[slot] = stateJson;
        this.snapshotCount++;
    }

    /** Periodic snapshots; the getter may throw while a trap unwinds. */
    startSnapshots(getStateJson: () => string): void {
        if (!this.enabled || this.snapshotTimer) return;
        this.snapshotTimer = setInterval(() => {
            try {
                this.pushSnapshot(getStateJson());
            } catch {}
        }, SNAPSHOT_MS);
    }

    stats(): CrashCaptureStats {
        let retained = 0;
        for (let i = 0; i < this.dir.length; i++) {
            const d = this.dir[i]!;
            if (d !== DIR_EMPTY && d !== DIR_INVALID) retained++;
        }
        return {
            enabled: this.enabled,
            seed: this.seed,
            eventsRetained: retained,
            pushes: this.pushes,
            avgPushUs: this.pushes > 0 ? (this.pushTotalMs * 1000) / this.pushes : 0,
            arenaBytes: CRASH_CAPTURE_ARENA_BYTES,
            droppedOversize: this.droppedOversize,
            invalidatedByArenaReuse: this.invalidated,
            snapshots: this.snapshotCount,
            rtcUsed: this.rtcUsed,
        };
    }

    private serialize(trapMessage?: string): string {
        const events: unknown[] = [];
        let seq = 0;
        const total = Math.min(this.nextSeq, CRASH_CAPTURE_SLOTS);
        const start = this.nextSeq >= CRASH_CAPTURE_SLOTS ? this.head : 0;
        for (let n = 0; n < total; n++) {
            const slot = (start + n) % CRASH_CAPTURE_SLOTS;
            const d = this.dir[slot]!;
            if (d === DIR_EMPTY || d === DIR_INVALID) continue;
            const t = Math.round(this.tMs[slot]!);
            if (d === DIR_IN || d === DIR_OUT) {
                const len = this.dataLen[slot]!;
                if (len === DATA_DROPPED) continue;
                const data = len === DATA_TEXT ? { text: this.strA[slot] ?? "" } : { b64: b64encode(this.frameBytes(this.dataOff[slot]!, len)) };
                events.push({ t, seq: seq++, dir: d === DIR_IN ? "in" : "out", sock: this.sock[slot]!, data });
            } else if (d === DIR_OPEN) {
                events.push({ t, seq: seq++, dir: "open", sock: this.sock[slot]!, url: this.strA[slot] ?? "" });
            } else if (d === DIR_CLOSE) {
                events.push({ t, seq: seq++, dir: "close", sock: this.sock[slot]!, code: this.iA[slot]! });
            } else if (d === DIR_INPUT) {
                const kind = this.iA[slot]!;
                if (kind === INPUT_MOUSE) {
                    const type = this.iB[slot] === MOUSE_DOWN ? "down" : this.iB[slot] === MOUSE_UP ? "up" : "move";
                    events.push({
                        t,
                        seq: seq++,
                        dir: "input",
                        input: {
                            kind: "mouse",
                            type,
                            x: this.fA[slot]!,
                            y: this.fB[slot]!,
                            button: this.iC[slot]!,
                            buttons: this.iD[slot]!,
                            mods: this.fC[slot]!,
                        },
                    });
                } else if (kind === INPUT_WHEEL) {
                    events.push({
                        t,
                        seq: seq++,
                        dir: "input",
                        input: { kind: "wheel", x: this.fA[slot]!, y: this.fB[slot]!, dx: this.fC[slot]!, dy: this.fD[slot]!, mods: this.iB[slot]! },
                    });
                } else {
                    events.push({
                        t,
                        seq: seq++,
                        dir: "input",
                        input: {
                            kind: "key",
                            type: this.iB[slot] === 0 ? "down" : "up",
                            code: this.strA[slot] ?? "",
                            key: this.strB[slot] ?? "",
                            mods: this.iC[slot]!,
                            repeat: this.iD[slot] !== 0,
                        },
                    });
                }
            } else if (d === DIR_SNAPSHOT) {
                let state: unknown = { ready: false };
                try {
                    state = JSON.parse(this.strA[slot] ?? "{}");
                } catch {}
                events.push({ t, seq: seq++, dir: "snapshot", state });
            }
        }
        const username = new URLSearchParams(globalThis.location.search).get("username") ?? undefined;
        const recording = {
            format: "tsps-session/1",
            kind: "blood",
            seed: this.seed,
            epoch0: this.epoch0,
            perf0: this.perf0,
            tickMs: TICK_MS,
            width: globalThis.innerWidth,
            height: globalThis.innerHeight,
            ...(username ? { username } : {}),
            startedAt: new Date().toISOString(),
            capture: {
                slots: CRASH_CAPTURE_SLOTS,
                arenaBytes: CRASH_CAPTURE_ARENA_BYTES,
                maxFrameBytes: CRASH_CAPTURE_MAX_FRAME_BYTES,
                pushes: this.pushes,
                eventsRetained: events.length,
                droppedOversize: this.droppedOversize,
                invalidatedByArenaReuse: this.invalidated,
                snapshots: this.snapshotCount,
                rtcUsed: this.rtcUsed,
                ...(trapMessage ? { trap: trapMessage } : {}),
            },
            events,
        };
        return JSON.stringify(recording);
    }

    /** Serialises the ring and downloads it; returns the file name ("" on failure). */
    save(trapMessage?: string): string {
        if (!this.enabled) return "";
        try {
            const stamp = new Date().toISOString().replace(/[:.]/g, "-");
            const name = `tsps-crash-${stamp}-${this.seed}.json`;
            const blob = new Blob([this.serialize(trapMessage)], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = name;
            document.body.appendChild(a);
            a.click();
            // Removing the anchor or revoking the blob URL right away can
            // cancel the download in Chrome; a full ring serialises to
            // tens of MB, so give it a minute.
            setTimeout(() => {
                a.remove();
                URL.revokeObjectURL(url);
            }, 60_000);
            return name;
        } catch {
            return "";
        }
    }
}
