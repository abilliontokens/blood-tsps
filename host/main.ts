// Page entry: loads the cache, instantiates `main.wasm`, starts the client,
// and wires the 20 ms tick, the rAF frame loop, and DOM input listeners
// (mirroring `game/InputManager.ts`'s listener set) into the `tsps_*` exports.
import { glImports } from "./gl";
import { canvasImports } from "./canvas2d";
import { createCacheHost, type CacheHost } from "./cache";
import { netImports } from "./net";
import { httpImports } from "./http";
import { BlobStore } from "./jobs";
import { WorkerPool } from "./worker-pool";
import { storageImports } from "./storage";
import { AudioHost } from "./audio";
import { WakeLockHost } from "./wake";
import { timerImports } from "./timer";
import { domImports } from "./dom";
import { ManifestHost } from "./manifest";
import { miscImports } from "./misc";
import { buildConfigJson } from "./config";
import { formatTrap, showTrapScreen } from "./trap";
import { CrashCapture, type CrashCaptureStats } from "./crash-capture";
import { empty, versionedUrl, type Handle, type HostBridge } from "./bridge";

interface MainExports {
    memory: WebAssembly.Memory;
    blood_alloc: (len: number, align: number) => number;
    blood_free: (ptr: number, len: number, align: number) => void;
    __wasm_call_ctors?: () => void;
    __blood_last_trap_ptr?: () => number;
    tsps_start: (configPtr: number, configLen: number, assetsPtr: number, assetsLen: number) => bigint;
    tsps_tick: (handle: Handle, nowMs: number) => void;
    tsps_frame: (handle: Handle, nowMs: number) => void;
    tsps_resize: (handle: Handle, w: number, h: number, dpr: number) => void;
    tsps_visibility: (handle: Handle, hidden: number) => void;
    tsps_pointer: (handle: Handle, kind: number, id: number, type: number, x: number, y: number, button: number, buttons: number, mods: number) => void;
    tsps_wheel: (handle: Handle, x: number, y: number, dx: number, dy: number, deltaMode: number, wheelDeltaY: number, mods: number) => void;
    tsps_snapshot: (handle: Handle, out: number, outLen: number) => number;
    tsps_debug_snapshot: (handle: Handle, out: number, outLen: number) => number;
    tsps_game_state: (handle: Handle) => number;
    tsps_key: (handle: Handle, kind: number, codePtr: number, codeLen: number, textPtr: number, textLen: number, mods: number, repeat: number) => void;
    tsps_text_input: (handle: Handle, ptr: number, len: number) => void;
    tsps_focus: (handle: Handle, on: number) => void;
    tsps_gamepad: (handle: Handle, connected: number, index: number) => void;
    tsps_net_open: (handle: Handle, conn: number) => void;
    tsps_net_message: (handle: Handle, conn: number, ptr: number, len: number) => void;
    tsps_net_closed: (handle: Handle, conn: number, code: number) => void;
    tsps_http_done: (handle: Handle, req: number, status: number, ptr: number, len: number) => void;
    tsps_image_done: (handle: Handle, req: number, w: number, h: number, ptr: number, len: number) => void;
    tsps_cache_ready: (handle: Handle, index: number, archive: number) => void;
    tsps_job_done: (handle: Handle, job: number, ok: number, blobId: number, ptr: number, len: number) => void;
    tsps_audio_ended: (handle: Handle, voice: number) => void;
    tsps_audio_state: (handle: Handle, state: number) => void;
    tsps_composition: (handle: Handle, ptr: number, len: number) => void;
    tsps_composition_end: (handle: Handle) => void;
    tsps_wake_lock_settled: (handle: Handle, serial: number, ok: number, visible: number) => void;
    tsps_wake_lock_released: (handle: Handle, visible: number) => void;
    tsps_wake_visibility: (handle: Handle, visible: number) => void;
    tsps_page_hide: (handle: Handle, persisted: number) => void;
    tsps_wake_page_hide: (handle: Handle) => void;
    tsps_before_unload: (handle: Handle) => void;
    tsps_fullscreen_changed: (handle: Handle, active: number) => void;
    tsps_first_gesture: (handle: Handle) => void;
    tsps_page_show: (handle: Handle, visible: number) => void;
    tsps_gesture: (handle: Handle, visible: number) => void;
    tsps_timer_fired: (handle: Handle, kind: number, id: number) => void;
}

const encoder = new TextEncoder();

function sendBytes(ex: MainExports, data: Uint8Array, call: (ptr: number, len: number) => void): void {
    const size = Math.max(1, data.length);
    const ptr = ex.blood_alloc(size, 16) >>> 0;
    if (data.length > 0) new Uint8Array(ex.memory.buffer, ptr, data.length).set(data);
    try {
        call(ptr, data.length);
    } finally {
        ex.blood_free(ptr, size, 16);
    }
}

/** Pre-grow the login heap in one grow. This is only a starting size, not a
 * cap: measured with a 32 MiB reservation, the allocator grows the main
 * instance to about 236 MiB through login and idle play, and private bytes
 * track that grown size — so reserving the old 300 MiB simply committed
 * ~64 MiB the game never touched. 128 MiB keeps most growth off the first
 * frames without committing the rest up front. */
const MAIN_HEAP_BYTES = 128 * 1024 * 1024;

function reserveHeap(memory: WebAssembly.Memory, bytes: number): void {
    const pages = Math.ceil(bytes / 65536) - memory.buffer.byteLength / 65536;
    if (pages <= 0) return;
    try {
        memory.grow(pages);
    } catch {
        // Too little address space: the allocator grows on demand instead.
    }
}

function modifierBits(event: MouseEvent | KeyboardEvent | WheelEvent): number {
    return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
}

// A lost WebGL context is never rebuilt, so the canvas goes blank while the
// game keeps running. Say what happened instead (the original's banner).
document.addEventListener(
    "webglcontextlost",
    (event) => {
        if (event.target instanceof HTMLCanvasElement) {
            showTrapScreen("The game's graphics stopped: the browser lost its WebGL context, usually because the GPU ran out of memory. Reload the page to continue.");
        }
    },
    true,
);

// The iOS "Add to Home Screen" hint (OsrsClientApp.tsx): shown on the
// login screen only, leaves by itself after 15 s there, and is gone once
// past it. Only its close button keeps it away for good (the
// iosInstallHintDismissed client preference).
const IOS_INSTALL_HINT_MS = 15000;
const IOS_INSTALL_HINT_POLL_MS = 500;
const GAME_STATE_DOWNLOADING = -1;
const GAME_STATE_LOADING = 0;
const GAME_STATE_LOGIN_SCREEN = 10;
const GAME_STATE_LOADING_GAME = 25;

function readClientPreferences(): Record<string, unknown> {
    try {
        const raw = localStorage.getItem("osrs:clientPreferences");
        const parsed: unknown = raw ? JSON.parse(raw) : null;
        return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

function startIosInstallHint(ex: MainExports, handle: Handle): void {
    const hint = document.getElementById("ios-hint");
    if (!hint) return;
    const nav = navigator as Navigator & { standalone?: boolean };
    const ua = nav.userAgent ?? "";
    const isIos = /iPad|iPhone|iPod/.test(ua) || (ua.includes("Macintosh") && nav.maxTouchPoints >= 1);
    const isTouch = nav.maxTouchPoints > 0 || "ontouchstart" in window;
    if (!(isTouch || isIos) || !isIos) return;
    const standalone =
        window.matchMedia?.("(display-mode: standalone)").matches === true || nav.standalone === true;
    if (standalone || readClientPreferences().iosInstallHintDismissed === true) return;

    const close = hint.querySelector("button");
    let shownFor = 0;
    const timer = setInterval(() => {
        const trap = document.getElementById("trap");
        if (trap && !trap.hidden) {
            hint.hidden = true;
            return;
        }
        let state: number;
        try {
            state = ex.tsps_game_state(handle);
        } catch {
            return;
        }
        if (state === GAME_STATE_LOGIN_SCREEN) {
            shownFor += IOS_INSTALL_HINT_POLL_MS;
            hint.hidden = shownFor > IOS_INSTALL_HINT_MS;
        } else if (state !== GAME_STATE_DOWNLOADING && state !== GAME_STATE_LOADING) {
            hint.hidden = true;
        }
        if (shownFor > IOS_INSTALL_HINT_MS || state >= GAME_STATE_LOADING_GAME) {
            clearInterval(timer);
            hint.hidden = true;
        }
    }, IOS_INSTALL_HINT_POLL_MS);
    close?.addEventListener("click", () => {
        hint.hidden = true;
        clearInterval(timer);
        try {
            const prefs = readClientPreferences();
            prefs.iosInstallHintDismissed = true;
            localStorage.setItem("osrs:clientPreferences", JSON.stringify(prefs));
        } catch {}
    });
}

async function boot(): Promise<void> {
    const scene = document.getElementById("scene") as HTMLCanvasElement;
    const ui = document.getElementById("ui") as HTMLCanvasElement;
    const loading = document.getElementById("loading");

    let ex: MainExports;
    let handle: bigint = 0n;
    let stopped = false;
    // Always-on crash capture (host/crash-capture.ts): records the recent
    // session into a bounded ring and downloads it on a trap. `?capture=0`
    // turns it off (perf A/B); it also stands down under the session tool.
    const capture = new CrashCapture(new URLSearchParams(globalThis.location.search).get("capture") !== "0");
    let readSnapshotString: (() => string) | null = null;
    const snapshotNow = (): void => {
        if (!readSnapshotString) return;
        try {
            capture.pushSnapshot(readSnapshotString());
        } catch {}
    };
    const guarded = (run: () => void): void => {
        if (stopped) return;
        try {
            run();
        } catch (error) {
            stopped = true;
            const trap = formatTrap(ex, error);
            console.error(`[tsps] ${trap.message}`);
            snapshotNow();
            const recording = capture.save(trap.message);
            const saved = recording ? `\nCrash recording saved: ${recording} — please send that file to the maintainers so the crash can be replayed.` : "";
            showTrapScreen(`[tsps] Blood trap — the client stopped.\n${trap.message}${saved}`);
        }
    };

    const bridge: HostBridge = {
        netOpen: (conn) => guarded(() => ex.tsps_net_open(handle, conn)),
        netMessage: (conn, data) =>
            guarded(() => sendBytes(ex, data, (ptr, len) => ex.tsps_net_message(handle, conn, ptr, len))),
        netClosed: (conn, code) => guarded(() => ex.tsps_net_closed(handle, conn, code)),
        httpDone: (req, status, body) =>
            guarded(() => sendBytes(ex, body, (ptr, len) => ex.tsps_http_done(handle, req, status, ptr, len))),
        imageDone: (req, w, h, rgba) =>
            guarded(() => sendBytes(ex, rgba, (ptr, len) => ex.tsps_image_done(handle, req, w, h, ptr, len))),
        cacheReady: (index, archive) => guarded(() => ex.tsps_cache_ready(handle, index, archive)),
        audioEnded: (voice) => guarded(() => ex.tsps_audio_ended(handle, voice)),
        audioState: (state) => guarded(() => ex.tsps_audio_state(handle, state)),
        wakeLockSettled: (serial, ok, visible) =>
            guarded(() => ex.tsps_wake_lock_settled(handle, serial, ok ? 1 : 0, visible ? 1 : 0)),
        wakeLockReleased: (visible) => guarded(() => ex.tsps_wake_lock_released(handle, visible ? 1 : 0)),
        wakeVisibility: (visible) => guarded(() => ex.tsps_wake_visibility(handle, visible ? 1 : 0)),
        wakePageHide: () => guarded(() => ex.tsps_wake_page_hide(handle)),
        pageHide: (persisted) => guarded(() => ex.tsps_page_hide(handle, persisted ? 1 : 0)),
        beforeUnload: () => guarded(() => ex.tsps_before_unload(handle)),
        fullscreenChanged: (active) => guarded(() => ex.tsps_fullscreen_changed(handle, active ? 1 : 0)),
        firstGesture: () => guarded(() => ex.tsps_first_gesture(handle)),
        wakePageShow: (visible) => guarded(() => ex.tsps_page_show(handle, visible ? 1 : 0)),
        wakeGesture: (visible) => guarded(() => ex.tsps_gesture(handle, visible ? 1 : 0)),
        composition: (data) =>
            guarded(() => sendBytes(ex, data, (ptr, len) => ex.tsps_composition(handle, ptr, len))),
        compositionEnd: () => guarded(() => ex.tsps_composition_end(handle)),
        timerFired: (kind, id) => guarded(() => ex.tsps_timer_fired(handle, kind, id)),
    };

    const env = { memory: () => ex.memory.buffer };
    const blobs = new BlobStore();
    // Download main.wasm and the boot assets alongside the cache.
    const wasmPromise = fetch(versionedUrl("main.wasm")).then((r) => r.arrayBuffer());
    const assetsPromise = fetch(versionedUrl("assets.pak"))
        .then((r) => (r.ok ? r.arrayBuffer() : new ArrayBuffer(0)))
        .catch(() => new ArrayBuffer(0));
    let cacheHost: CacheHost | undefined;
    const pool = new WorkerPool({
        url: versionedUrl("worker.js"),
        blobs,
        onDone: (job, ok, blobId, header) =>
            guarded(() => sendBytes(ex, header, (ptr, len) => ex.tsps_job_done(handle, job, ok ? 1 : 0, blobId, ptr, len))),
        onCacheRequest: (_worker, index, archive) => cacheHost?.requestGroup(index, archive),
        cacheSnapshot: () => cacheHost?.snapshot(),
    });
    cacheHost = await createCacheHost(env, (index, archive) => {
        bridge.cacheReady(index, archive);
        const delta = cacheHost?.takeDelta();
        if (delta) pool.pushCacheDeltaAll(delta, index, archive);
    });
    pool.start();
    const audioHost = new AudioHost(bridge);
    const wakeHost = new WakeLockHost(bridge);
    const manifestHost = new ManifestHost();
    await manifestHost.ready();
    const canvasElements = new Map<number, HTMLCanvasElement>();

    const gl = glImports({
        canvases: { scene },
        memory: env.memory,
        blob: (id) => blobs.get(id),
        imageSource: (id) => {
            const canvas = canvasElements.get(id);
            if (!canvas) throw new Error(`gl: no canvas for id ${id}`);
            return canvas;
        },
    });
    const importMap = {
        ...gl,
        ...canvasImports({
            memory: env.memory,
            hostCanvas: scene,
            onCreate: (id, canvas) => canvasElements.set(id, canvas),
            uploadTexture: (canvasId, _canvas, textureId) => {
                // TEXTURE_2D, RGBA, RGBA, UNSIGNED_BYTE.
                gl.gl_bind_texture(0x0de1, textureId);
                gl.gl_tex_image_2d_canvas(0x0de1, 0, 0x1908, 0x1908, 0x1401, canvasId);
            },
        }),
        ...cacheHost.imports,
        ...netImports(env, bridge, capture),
        ...httpImports(env, bridge),
        ...blobs.imports(env),
        ...pool.imports(env),
        ...storageImports(env),
        ...manifestHost.imports(env),
        ...audioHost.imports(env),
        ...wakeHost.imports(env),
        ...timerImports(bridge),
        ...domImports({ ...env, canvas: scene, canvasById: (id) => canvasElements.get(id) }),
        ...miscImports(env),
    };

    const wasmBytes = await wasmPromise;
    const { instance } = await WebAssembly.instantiate(wasmBytes, { env: importMap });
    ex = instance.exports as unknown as MainExports;
    ex.__wasm_call_ctors?.();
    reserveHeap(ex.memory, MAIN_HEAP_BYTES);

    const assets = await assetsPromise;
    const config = encoder.encode(buildConfigJson(cacheHost.info));
    {
        const configSize = Math.max(1, config.length);
        const configPtr = ex.blood_alloc(configSize, 16) >>> 0;
        new Uint8Array(ex.memory.buffer, configPtr, config.length).set(config);
        const assetBytes = new Uint8Array(assets);
        const assetSize = Math.max(1, assetBytes.length);
        const assetsPtr = ex.blood_alloc(assetSize, 16) >>> 0;
        if (assetBytes.length > 0) new Uint8Array(ex.memory.buffer, assetsPtr, assetBytes.length).set(assetBytes);
        try {
            guarded(() => {
                handle = ex.tsps_start(configPtr, config.length, assetsPtr, assetBytes.length);
            });
        } finally {
            ex.blood_free(configPtr, configSize, 16);
            ex.blood_free(assetsPtr, assetSize, 16);
        }
    }
    if (loading) loading.hidden = true;
    console.log(`[tsps] started handle=${handle}`);
    startIosInstallHint(ex, handle);

    // Session replay hook (tools/session): the tool's injected reader
    // calls window.__tspsSessionSnapshot() and JSON-parses the result.
    // Two-pass: start with a 1 MiB blood_alloc'd buffer; tsps_snapshot
    // returns the needed byte length without writing when too small.
    // Named const: the session tool reads this well-known window hook by name.
    const snapshotHost: { __tspsSessionSnapshot?: () => string } = globalThis as unknown as { __tspsSessionSnapshot?: () => string };
    readSnapshotString = () => {
        let cap = 1024 * 1024;
        for (;;) {
            const ptr = ex.blood_alloc(cap, 16) >>> 0;
            try {
                const needed = ex.tsps_snapshot(handle, ptr, cap);
                if (needed <= 0) return JSON.stringify({ ready: false });
                if (needed > cap) {
                    cap = needed;
                    continue;
                }
                return new TextDecoder().decode(new Uint8Array(ex.memory.buffer, ptr, needed));
            } finally {
                ex.blood_free(ptr, cap, 16);
            }
        }
    };
    snapshotHost.__tspsSessionSnapshot = readSnapshotString;
    capture.startSnapshots(readSnapshotString);

    // Debug port (`window.__tsps`): a readable JSON dump of the live
    // client for the page and CDP, plus cheap host-side counters.
    // `state()`/`snapshot()` run the same two-pass as
    // __tspsSessionSnapshot above, against tsps_debug_snapshot.
    // `stats()` counters wrap the tsps_tick/tsps_frame calls below:
    // durations are those calls' measured costs, frames are rAF
    // callbacks, and ticks replicate the Blood tick loop's own
    // 20 ms accumulation (5 ms slices clamped to a 2 s backlog, at
    // most 50 ticks a slice) from the host slice timestamps, since
    // the host only sees slices. Nothing here runs unless the page
    // calls it, beyond the counter pushes in the loops.
    const readDebugSnapshotString = (): string => {
        let cap = 1024 * 1024;
        for (;;) {
            const ptr = ex.blood_alloc(cap, 16) >>> 0;
            try {
                const needed = ex.tsps_debug_snapshot(handle, ptr, cap);
                if (needed <= 0) return JSON.stringify({ ready: false });
                if (needed > cap) {
                    cap = needed;
                    continue;
                }
                return new TextDecoder().decode(new Uint8Array(ex.memory.buffer, ptr, needed));
            } finally {
                ex.blood_free(ptr, cap, 16);
            }
        }
    };
    let statFrames = 0;
    let statTicks = 0;
    let statLastTickMs = 0;
    let statLastFrameMs = 0;
    let statEpoch = performance.now();
    let statLastSliceAt = 0;
    let statTickAccumMs = 0;
    const statTickTimes: number[] = [];
    const statFrameTimes: number[] = [];
    const statTickDur: [number, number][] = [];
    const statFrameDur: [number, number][] = [];
    const statPointer: [number, number, number, number, number][] = [];
    const statLongTasks: [number, number][] = [];
    let statLongTaskObserver: PerformanceObserver | null = null;
    const pruneWindow = (rows: [number, number][], times: number[], now: number): void => {
        const cutoff = now - 5000;
        while (rows.length > 0 && rows[0]![0] < cutoff) rows.shift();
        while (times.length > 0 && times[0]! < cutoff) times.shift();
    };
    const recordTickSlice = (at: number, durationMs: number): void => {
        statLastTickMs = durationMs;
        statTickDur.push([at, durationMs]);
        if (statLastSliceAt > 0) {
            statTickAccumMs = Math.min(2000, statTickAccumMs + Math.max(0, at - statLastSliceAt));
            const run = Math.min(50, Math.floor(statTickAccumMs / 20));
            if (run > 0) {
                statTickAccumMs = Math.max(0, statTickAccumMs - run * 20);
                statTicks += run;
                for (let i = 0; i < run; i++) statTickTimes.push(at);
            }
        }
        statLastSliceAt = at;
        pruneWindow(statTickDur, statTickTimes, at);
    };
    const recordFrame = (at: number, durationMs: number): void => {
        statFrames += 1;
        statLastFrameMs = durationMs;
        statFrameDur.push([at, durationMs]);
        statFrameTimes.push(at);
        pruneWindow(statFrameDur, statFrameTimes, at);
    };
    const ensureLongTaskObserver = (): void => {
        if (statLongTaskObserver) return;
        try {
            statLongTaskObserver = new PerformanceObserver((list) => {
                for (const entry of list.getEntries()) {
                    statLongTasks.push([entry.startTime, entry.duration]);
                    if (statLongTasks.length > 60) statLongTasks.splice(0, statLongTasks.length - 60);
                }
            });
            statLongTaskObserver.observe({ entryTypes: ["longtask"] });
        } catch {
            statLongTaskObserver = null;
        }
    };
    const maxDuration = (rows: [number, number][]): number => {
        let max = 0;
        for (const row of rows) if (row[1] > max) max = row[1];
        return max;
    };
    interface TspsDebugPort {
        state: () => Record<string, unknown>;
        snapshot: () => string;
        memory: () => { mainBytes: number; workers: number[]; heapUsedMB: number; dat2AllocatedMB: number; dat2Shared: boolean };
        stats: () => {
            ticks: number;
            frames: number;
            tickRatePerSec: number;
            frameRatePerSec: number;
            lastTickMs: number;
            lastFrameMs: number;
            maxTickMs: number;
            maxFrameMs: number;
            longTasks: [number, number][];
            pointer: [number, number, number, number, number][];
            workers: number;
            pendingJobs: number;
        };
        reset: () => void;
        saveRecording: () => string;
        captureStats: () => CrashCaptureStats;
    }
    // Chrome's performance.memory is missing from the DOM lib types.
    const perfMemory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
    const debugHost: { __tsps?: TspsDebugPort } = globalThis as unknown as { __tsps?: TspsDebugPort };
    debugHost.__tsps = {
        state: () => JSON.parse(readDebugSnapshotString()) as Record<string, unknown>,
        snapshot: () => readDebugSnapshotString(),
        memory: () => ({
            mainBytes: ex.memory.buffer.byteLength,
            workers: pool.memoryBytes(),
            heapUsedMB: (perfMemory?.usedJSHeapSize ?? 0) / (1024 * 1024),
            dat2AllocatedMB: cacheHost.dat2AllocatedBytes() / (1024 * 1024),
            dat2Shared: cacheHost.dat2Shared,
        }),
        stats: () => {
            ensureLongTaskObserver();
            const now = performance.now();
            pruneWindow(statTickDur, statTickTimes, now);
            pruneWindow(statFrameDur, statFrameTimes, now);
            const windowSec = Math.min(5, Math.max(0.001, (now - statEpoch) / 1000));
            return {
                ticks: statTicks,
                frames: statFrames,
                tickRatePerSec: statTickTimes.length / windowSec,
                frameRatePerSec: statFrameTimes.length / windowSec,
                lastTickMs: statLastTickMs,
                lastFrameMs: statLastFrameMs,
                maxTickMs: maxDuration(statTickDur),
                maxFrameMs: maxDuration(statFrameDur),
                longTasks: statLongTasks.slice(),
                pointer: statPointer.slice(),
                workers: pool.workerCount(),
                pendingJobs: pool.pendingCount(),
            };
        },
        reset: () => {
            statFrames = 0;
            statTicks = 0;
            statLastTickMs = 0;
            statLastFrameMs = 0;
            statTickAccumMs = 0;
            statLastSliceAt = performance.now();
            statEpoch = statLastSliceAt;
            statTickTimes.length = 0;
            statFrameTimes.length = 0;
            statTickDur.length = 0;
            statFrameDur.length = 0;
            statPointer.length = 0;
            statLongTasks.length = 0;
        },
        saveRecording: () => {
            snapshotNow();
            return capture.save();
        },
        captureStats: () => capture.stats(),
    };

    const fit = (): { w: number; h: number; dpr: number } => {
        const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
        for (const canvas of [scene, ui]) {
            canvas.width = Math.round(globalThis.innerWidth * dpr);
            canvas.height = Math.round(globalThis.innerHeight * dpr);
        }
        return { w: globalThis.innerWidth, h: globalThis.innerHeight, dpr };
    };
    const applyResize = () => {
        const { w, h, dpr } = fit();
        guarded(() => ex.tsps_resize(handle, w, h, dpr));
    };
    applyResize();
    globalThis.addEventListener("resize", applyResize);

    // The client tick loop's 5 ms step timer (OsrsClient.startClientTickLoop):
    // each slice accumulates elapsed time into due 20 ms client ticks.
    const tickLoop = (): void => {
        if (stopped) return;
        const sliceAt = performance.now();
        guarded(() => ex.tsps_tick(handle, sliceAt));
        recordTickSlice(sliceAt, performance.now() - sliceAt);
        setTimeout(tickLoop, 5);
    };
    setTimeout(tickLoop, 0);
    const frameLoop = (): void => {
        if (stopped) return;
        const frameAt = performance.now();
        guarded(() => ex.tsps_frame(handle, frameAt));
        recordFrame(frameAt, performance.now() - frameAt);
        requestAnimationFrame(frameLoop);
    };
    requestAnimationFrame(frameLoop);

    document.addEventListener("visibilitychange", () => {
        guarded(() => ex.tsps_visibility(handle, document.hidden ? 1 : 0));
    });
    wakeHost.install();
    // Fullscreen lifecycle (OsrsClient.bindFullscreen): every change is
    // reported, and the first pointer gesture after a reload with
    // fullscreen saved on enters it (the Blood side no-ops unless the
    // saved setting asked for it, and clears its arm after one gesture).
    document.addEventListener("fullscreenchange", () => {
        bridge.fullscreenChanged(document.fullscreenElement != null);
    });
    const onFirstGesture = (): void => {
        window.removeEventListener("pointerdown", onFirstGesture, true);
        bridge.firstGesture();
    };
    window.addEventListener("pointerdown", onFirstGesture, true);

    const sendPointer = (kind: number, id: number, type: number, x: number, y: number, button: number, buttons: number, mods: number) => {
        statPointer.push([performance.now(), type, x, y, button]);
        if (statPointer.length > 20) statPointer.shift();
        guarded(() => ex.tsps_pointer(handle, kind, id, type, x, y, button, buttons, mods));
    };
    // The TS InputManager works in canvas-buffer pixels: getMousePos scales
    // CSS coordinates by canvas.width / rect.width. Mirror that here so the
    // Blood input manager (a port of the same logic) receives buffer coords;
    // raw CSS offsets are off by the DPR factor everywhere downstream.
    const bufferPoint = (clientX: number, clientY: number) => {
        const rect = scene.getBoundingClientRect();
        const sx = rect.width > 0 ? scene.width / rect.width : 1;
        const sy = rect.height > 0 ? scene.height / rect.height : 1;
        return { x: (clientX - rect.left) * sx, y: (clientY - rect.top) * sy };
    };
    const mouse = (event: MouseEvent, type: number) => {
        // Recorded in client coordinates (the session replay format); only
        // down/move/up have a replay form. Captured before the wasm call so
        // a trap caused by this event already has it in the recording.
        if (type === 0 || type === 1 || type === 2) {
            // Blood pointer types are down/move/up (0/1/2); the recording
            // format is down/up/move (0/1/2).
            const recordedType = type === 0 ? 0 : type === 2 ? 1 : 2;
            capture.inputMouse(recordedType, event.clientX, event.clientY, event.button, event.buttons, modifierBits(event));
        }
        const p = bufferPoint(event.clientX, event.clientY);
        sendPointer(0, 0, type, p.x, p.y, event.button, event.buttons, modifierBits(event));
    };
    // Document-level mouse grab (the TS InputManager's Java-AWT implicit
    // grab parity): while a button is held, moves and releases outside
    // the canvas still reach the game. Without it, a release outside
    // the canvas never lands — the held mode stays LEFT, the widget
    // release never fires, and the next press inherits the stale hold.
    let docGrabInstalled = false;
    const onDocGrabMove = (event: MouseEvent) => {
        if (scene.contains(event.target as Node)) return;
        mouse(event, 1);
    };
    const onDocGrabUp = (event: MouseEvent) => {
        // Another button lifting while the right button is still down
        // keeps the grab for the right button's release (TS keepRightDrag).
        const keepGrab = event.button !== 2 && (event.buttons & 2) !== 0;
        if (!keepGrab) removeDocumentGrab();
        if (scene.contains(event.target as Node)) return;
        mouse(event, 2);
    };
    const removeDocumentGrab = () => {
        if (!docGrabInstalled) return;
        docGrabInstalled = false;
        document.removeEventListener("mousemove", onDocGrabMove, true);
        document.removeEventListener("mouseup", onDocGrabUp, true);
    };
    const installDocumentGrab = () => {
        if (docGrabInstalled) return;
        docGrabInstalled = true;
        document.addEventListener("mousemove", onDocGrabMove, true);
        document.addEventListener("mouseup", onDocGrabUp, true);
    };
    scene.addEventListener("mousedown", (event) => {
        scene.focus();
        installDocumentGrab();
        mouse(event, 0);
    });
    scene.addEventListener("mousemove", (event) => mouse(event, 1));
    scene.addEventListener("mouseup", (event) => mouse(event, 2));
    scene.addEventListener("mouseleave", (event) => mouse(event, 4));
    scene.addEventListener("click", (event) => mouse(event, 6));
    scene.addEventListener("dblclick", (event) => mouse(event, 7));
    scene.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        mouse(event, 6);
    });
    scene.addEventListener(
        "wheel",
        (event) => {
            event.preventDefault();
            capture.inputWheel(event.clientX, event.clientY, event.deltaX, event.deltaY, modifierBits(event));
            const p = bufferPoint(event.clientX, event.clientY);
            guarded(() => ex.tsps_wheel(handle, p.x, p.y, event.deltaX, event.deltaY, event.deltaMode, (event as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY ?? 0, modifierBits(event)));
        },
        { passive: false },
    );

    const touch = (event: TouchEvent, type: number) => {
        event.preventDefault();
        for (const changed of Array.from(event.changedTouches)) {
            // Touch has no replay input kind; recorded as the matching
            // mouse down/move/up so a replay at least follows the gestures.
            capture.inputMouse(type === 0 ? 0 : type === 1 ? 2 : 1, changed.clientX, changed.clientY, 0, type === 0 ? 1 : 0, 0);
            const { x, y } = bufferPoint(changed.clientX, changed.clientY);
            sendPointer(1, changed.identifier, type, x, y, type === 0 ? 0 : -1, type === 0 ? 1 : 0, 0);
        }
    };
    scene.addEventListener("touchstart", (event) => touch(event, 0), { passive: false });
    scene.addEventListener("touchmove", (event) => touch(event, 1), { passive: false });
    scene.addEventListener("touchend", (event) => touch(event, 2), { passive: false });
    scene.addEventListener("touchcancel", (event) => touch(event, 5), { passive: false });

    const PREVENT_KEYS: Record<string, boolean> = {
        " ": true,
        Tab: true,
        ArrowUp: true,
        ArrowDown: true,
        ArrowLeft: true,
        ArrowRight: true,
    };
    const sendKey = (event: KeyboardEvent, kind: number) => {
        capture.inputKey(kind, event.code, event.key, modifierBits(event), event.repeat);
        const code = encoder.encode(event.code);
        const textBytes = event.key.length === 1 ? encoder.encode(event.key) : empty();
        guarded(() =>
            sendBytes(ex, code, (codePtr, codeLen) =>
                sendBytes(ex, textBytes, (textPtr, textLen) =>
                    ex.tsps_key(handle, kind, codePtr, codeLen, textPtr, textLen, modifierBits(event), event.repeat ? 1 : 0),
                ),
            ),
        );
        // No tsps_text_input here: the key already carries the typed
        // character. tsps_text_input is only the mobile keyboard's
        // `input` event (whole field text), below.
    };
    scene.addEventListener("keydown", (event) => {
        if (PREVENT_KEYS[event.key]) event.preventDefault();
        sendKey(event, 0);
    });
    scene.addEventListener("keyup", (event) => sendKey(event, 1));
    window.addEventListener("gamepadconnected", (event) => guarded(() => ex.tsps_gamepad(handle, 1, event.gamepad.index)));
    window.addEventListener("gamepaddisconnected", (event) => guarded(() => ex.tsps_gamepad(handle, 0, event.gamepad.index)));
    scene.addEventListener("focus", () => guarded(() => ex.tsps_focus(handle, 1)));
    scene.addEventListener("focusout", () => guarded(() => ex.tsps_focus(handle, 0)));

    // The hidden mobile-keyboard input (#kb): `dom_show_keyboard` focuses and
    // blurs it; its edits return through the same exports as scene keys.
    const kb = document.getElementById("kb") as HTMLInputElement | null;
    if (kb) {
        kb.addEventListener("input", () => {
            guarded(() =>
                sendBytes(ex, encoder.encode(kb.value), (ptr, len) => ex.tsps_text_input(handle, ptr, len)),
            );
        });
        // TS parity (render/mobileLogin.ts): the hidden input's keydown
        // handler only acts on Enter; printable keys and Backspace edit
        // the input itself and arrive whole through the `input` event.
        // Forwarding them as game keys too double-feeds the field.
        kb.addEventListener("keydown", (event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            sendKey(event, 0);
        });
        for (const type of ["compositionstart", "compositionupdate"] as const) {
            kb.addEventListener(type, (event) => {
                bridge.composition(encoder.encode(event.data ?? ""));
            });
        }
        kb.addEventListener("compositionend", () => bridge.compositionEnd());
        kb.addEventListener("blur", () => guarded(() => ex.tsps_focus(handle, 0)));
    }
}

boot().catch((error: unknown) => {
    console.error("[tsps] boot failed", error);
    showTrapScreen(`[tsps] boot failed\n${error instanceof Error ? error.message : String(error)}`);
});
