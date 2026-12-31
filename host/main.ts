// Page entry: loads the cache, instantiates `main.wasm`, starts the client,
// and wires the 20 ms tick, the rAF frame loop, and DOM input listeners
// (mirroring `game/InputManager.ts`'s listener set) into the `tsps_*` exports.
import { glImports } from "./gl";
import { canvasImports } from "./canvas2d";
import { createCacheHost } from "./cache";
import { netImports } from "./net";
import { httpImports } from "./http";
import { BlobStore } from "./jobs";
import { WorkerPool } from "./worker-pool";
import { storageImports } from "./storage";
import { AudioHost } from "./audio";
import { domImports } from "./dom";
import { ManifestHost } from "./manifest";
import { miscImports } from "./misc";
import { buildConfigJson } from "./config";
import { formatTrap, showTrapScreen } from "./trap";
import { empty, type Handle, type HostBridge } from "./bridge";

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
    tsps_wheel: (handle: Handle, dx: number, dy: number, mods: number) => void;
    tsps_key: (handle: Handle, kind: number, codePtr: number, codeLen: number, textPtr: number, textLen: number, mods: number, repeat: number) => void;
    tsps_text_input: (handle: Handle, ptr: number, len: number) => void;
    tsps_focus: (handle: Handle, on: number) => void;
    tsps_net_open: (handle: Handle, conn: number) => void;
    tsps_net_message: (handle: Handle, conn: number, ptr: number, len: number) => void;
    tsps_net_closed: (handle: Handle, conn: number, code: number) => void;
    tsps_http_done: (handle: Handle, req: number, status: number, ptr: number, len: number) => void;
    tsps_image_done: (handle: Handle, req: number, w: number, h: number, ptr: number, len: number) => void;
    tsps_cache_ready: (handle: Handle, index: number, archive: number) => void;
    tsps_job_done: (handle: Handle, job: number, ok: number, blobId: number, ptr: number, len: number) => void;
    tsps_audio_ended: (handle: Handle, voice: number) => void;
    tsps_audio_state: (handle: Handle, state: number) => void;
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

function modifierBits(event: MouseEvent | KeyboardEvent | WheelEvent): number {
    return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
}

async function boot(): Promise<void> {
    const scene = document.getElementById("scene") as HTMLCanvasElement;
    const ui = document.getElementById("ui") as HTMLCanvasElement;
    const loading = document.getElementById("loading");

    let ex: MainExports;
    let handle: bigint = 0n;
    let stopped = false;
    const guarded = (run: () => void): void => {
        if (stopped) return;
        try {
            run();
        } catch (error) {
            stopped = true;
            const trap = formatTrap(ex, error);
            console.error(`[tsps] ${trap.message}`);
            showTrapScreen(`[tsps] Blood trap — the client stopped.\n${trap.message}`);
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
    };

    const env = { memory: () => ex.memory.buffer };
    const blobs = new BlobStore();
    const poolRef: { pool: WorkerPool | null } = { pool: null };
    const cacheHost = await createCacheHost(env, (index, archive) => {
        bridge.cacheReady(index, archive);
        const snapshot = cacheHost.snapshot();
        if (snapshot) poolRef.pool?.pushCacheAll(snapshot);
    });
    const pool = new WorkerPool({
        url: new URL("./worker.js", import.meta.url).href,
        blobs,
        onDone: (job, ok, blobId, header) =>
            guarded(() => sendBytes(ex, header, (ptr, len) => ex.tsps_job_done(handle, job, ok ? 1 : 0, blobId, ptr, len))),
        onCacheRequest: (_worker, index, archive) => cacheHost.requestGroup(index, archive),
        cacheSnapshot: () => cacheHost.snapshot(),
    });
    poolRef.pool = pool;
    const audioHost = new AudioHost(bridge);
    const manifestHost = new ManifestHost();
    await manifestHost.ready();
    const canvasElements = new Map<number, HTMLCanvasElement>();

    const importMap = {
        ...glImports({ canvases: { scene, ui }, memory: env.memory, blob: (id) => blobs.get(id) }),
        ...canvasImports({
            memory: env.memory,
            onCreate: (id, canvas) => canvasElements.set(id, canvas),
        }),
        ...cacheHost.imports,
        ...netImports(env, bridge),
        ...httpImports(env, bridge),
        ...blobs.imports(env),
        ...pool.imports(env),
        ...storageImports(env),
        ...manifestHost.imports(env),
        ...audioHost.imports(env),
        ...domImports({ ...env, canvas: scene, canvasById: (id) => canvasElements.get(id) }),
        ...miscImports(env),
    };

    const wasmBytes = await (await fetch(new URL("./main.wasm", import.meta.url).href)).arrayBuffer();
    const { instance } = await WebAssembly.instantiate(wasmBytes, { env: importMap });
    ex = instance.exports as unknown as MainExports;
    ex.__wasm_call_ctors?.();

    const assets = await fetch(new URL("./assets.pak", import.meta.url).href)
        .then((r) => (r.ok ? r.arrayBuffer() : new ArrayBuffer(0)))
        .catch(() => new ArrayBuffer(0));
    const config = encoder.encode(buildConfigJson());

    pool.start();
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

    const tickLoop = (): void => {
        if (stopped) return;
        guarded(() => ex.tsps_tick(handle, performance.now()));
        setTimeout(tickLoop, 20);
    };
    setTimeout(tickLoop, 20);
    const frameLoop = (): void => {
        if (stopped) return;
        guarded(() => ex.tsps_frame(handle, performance.now()));
        requestAnimationFrame(frameLoop);
    };
    requestAnimationFrame(frameLoop);

    document.addEventListener("visibilitychange", () => {
        guarded(() => ex.tsps_visibility(handle, document.hidden ? 1 : 0));
    });

    const sendPointer = (kind: number, id: number, type: number, x: number, y: number, button: number, buttons: number, mods: number) =>
        guarded(() => ex.tsps_pointer(handle, kind, id, type, x, y, button, buttons, mods));
    const mouse = (event: MouseEvent, type: number) =>
        sendPointer(0, 0, type, event.offsetX, event.offsetY, event.button, event.buttons, modifierBits(event));
    scene.addEventListener("mousedown", (event) => {
        scene.focus();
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
            guarded(() => ex.tsps_wheel(handle, event.deltaX, event.deltaY, modifierBits(event)));
        },
        { passive: false },
    );

    const touchPoint = (touch: Touch) => {
        const rect = scene.getBoundingClientRect();
        return { x: touch.clientX - rect.left, y: touch.clientY - rect.top };
    };
    const touch = (event: TouchEvent, type: number) => {
        event.preventDefault();
        for (const changed of Array.from(event.changedTouches)) {
            const { x, y } = touchPoint(changed);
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
        const code = encoder.encode(event.code);
        const textBytes = event.key.length === 1 ? encoder.encode(event.key) : empty();
        guarded(() =>
            sendBytes(ex, code, (codePtr, codeLen) =>
                sendBytes(ex, textBytes, (textPtr, textLen) =>
                    ex.tsps_key(handle, kind, codePtr, codeLen, textPtr, textLen, modifierBits(event), event.repeat ? 1 : 0),
                ),
            ),
        );
        if (kind === 0 && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
            guarded(() => sendBytes(ex, encoder.encode(event.key), (ptr, len) => ex.tsps_text_input(handle, ptr, len)));
        }
    };
    scene.addEventListener("keydown", (event) => {
        if (PREVENT_KEYS[event.key]) event.preventDefault();
        sendKey(event, 0);
    });
    scene.addEventListener("keyup", (event) => sendKey(event, 1));
    scene.addEventListener("focus", () => guarded(() => ex.tsps_focus(handle, 1)));
    scene.addEventListener("focusout", () => guarded(() => ex.tsps_focus(handle, 0)));
}

boot().catch((error: unknown) => {
    console.error("[tsps] boot failed", error);
    showTrapScreen(`[tsps] boot failed\n${error instanceof Error ? error.message : String(error)}`);
});
