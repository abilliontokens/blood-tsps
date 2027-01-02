// Session record/replay: drive the original TSPS client (or the Blood
// client) in Chrome over CDP, record WebSocket frames + scripted input,
// replay a recording into either client with a fake WebSocket, a virtual
// clock and a seeded Math.random, and compare outbound bytes byte-for-byte
// plus canonical actor/varp/interface state at checkpoints.
//
// Everything client-facing here is injected by this tool
// (Page.addScriptToEvaluateOnNewDocument, CDP Input). No client test code.
//
// Usage
// -----
// Prerequisites (the tool starts none of these itself):
//   * game server listening for record (default ws://localhost:43594 via
//     the page config), e.g. tsps `yarn start` / start-local.sh;
//   * original page server for the original client: tsps serve-build on
//     http://127.0.0.1:3000 (scripts/serve-build.mjs, PORT=3000);
//   * Blood page server for the Blood client: `bun run serve` in
//     D:/blood-tsps/client on http://127.0.0.1:3100 (tools/serve.mjs).
//   Replay does not need the game server, but both pages still fetch the
//   cache over HTTP exactly as in record, so the page/cache servers must
//   be running and serving the same cache.
//
// Record (drives the original client; add --kind blood for the Blood page):
//   bun tools/session/session.ts record --out golden/session-login.json \
//       --username alice --password secret --duration 60
//   # or credentials via env TSPS_USERNAME / TSPS_PASSWORD (preferred).
//   # --duration is seconds (default 60); Ctrl-C finalizes the file.
//   # --inputs script.json injects scripted input at wall-clock times
//   # (t in ms from navigation; shapes in "Scripted inputs" below).
//   # Real gestures in a --headed run are captured the same way.
//
// Replay a recording into the other (or same) client and compare:
//   bun tools/session/session.ts replay --recording golden/session-login.json
//       --kind blood --password secret
//   # --kind original|blood selects the target page (default: blood when
//   # --url is the 3100 Blood server, else original).
//   # username defaults to the recording's; the password is never stored
//   # in a recording and must be supplied again (flag or TSPS_PASSWORD).
//   # Exit 0 = outbound bytes and checkpoint state match; 1 = mismatch;
//   # 2 = tool/usage error. --report file.json writes the full diff.
//
// Pure-logic check (no browser, no server):
//   bun tools/session/session.ts self-test
//
// Common flags: --url (page base), --width/--height (default: recording's,
// else 1280x720), --headed, --chrome <path>, --cdp-url ws://... (attach to
// a running Chrome instead of launching one), --seed (record; replay uses
// the recording's seed), --boot-timeout-ms (default 180000),
// --snapshot-ms (record; default 600), --step-ms (replay virtual step,
// default 20 = one client tick), --no-require-state (replay; downgrade a
// missing Blood snapshot hook from failure to warning).
//
// Scripted inputs (--inputs file.json): array of {t, do} where t is ms
// from navigation and do is one of the recorded input shapes:
//   {kind:"mouse", type:"down"|"up"|"move", x, y, button, buttons, mods}
//   {kind:"wheel", x, y, dx, dy, mods}
//   {kind:"key", type:"down"|"up", code, key, mods, repeat}
// plus convenience {kind:"text", text:"hi"} (one key down/up per char).
// mods bitfield: alt=1 ctrl=2 meta=4 shift=8 (the host's modifier bits).
//
// Determinism model
// -----------------
// * Math.random is replaced in both modes by a seeded mulberry32.
// * Record: performance.now/Date.now are quantized to the 20 ms client
//   tick, so tick counts and clock-derived packet bytes (keepalive ping
//   time, client-cycle fallbacks) do not depend on timer wake jitter.
// * Replay: the clock is frozen and advanced by the tool in step-ms
//   increments; inbound frames are delivered at their exact recorded t
//   (the clock is set to t first, so handler clock reads match record),
//   inputs are dispatched at their t, and after each step the tool waits
//   until outbound count + client cycle are stable before moving on.
//   Delivering in <=step-ms jumps keeps the original client's tick
//   accumulator exact (its caps are 50 ticks/slice, 2000 ms backlog).
//   Events at one t are replayed in recorded seq order: a snapshot
//   stamped at the same t as a following inbound frame was taken
//   before that frame in record mode (the snapshot poll races packet
//   delivery within the 20 ms quantum), so the checkpoint is compared
//   before later-seq frames at that t are delivered.
// * Outbound comparison is by socket creation index, in order, exact
//   bytes — except JSON ping frames, whose `time` field is compared
//   after zeroing (the drift values are reported). Real iterative
//   sessions should still expect occasional ping-only diffs to be the
//   only mismatches; anything else is a real divergence.
// * Tick origin: the recorded tick counter starts when the recorded
//   client's tick loop starts (after its boot load); the replay clock
//   is frozen during boot, collapsing that start to 0. Replay therefore
//   infers the origin (median t-20*tick over post-login snapshots) and
//   starts its clock there, and skips pre-origin checkpoints (boot-load
//   transients the frozen boot cannot re-observe) plus snapshots whose
//   implied origin is an outlier (capture-time artefacts).
// * Cycle-derived snapshot fields (tick, cycle-stamped varc/varp
//   values, glide-interpolated actor sub-tile positions/rotations) are
//   compared within the record/replay tick-scheduling race bound
//   (tick ±2, varcs ±5, varps ±1, positions ±64 subtiles, rotations
//   one facing step circularly): the recorded client's tick slices lag its quantized clock
//   by a few ticks under load bursts, which replay (settled per step)
//   does not reproduce — measured identical for the original client
//   replayed into itself. Presence, ids, interfaces, controlled
//   player, sequences and outbound bytes stay exact; tolerated diffs
//   are listed per checkpoint in the report.
// * Not virtualized: Web Workers (own clock/random), `new Date()`,
//   crypto.getRandomValues, rAF timestamps, fetch/cache HTTP. The
//   websocket transport needs none of these for its packet bytes.
//
// Transport scope: plain WebSocket only. If the client picks WebRTC
// (persisted lastServer transport, ?browser-host-world, /world/<id>),
// the tool detects RTCPeerConnection use and fails clearly: game frames
// then travel in a data channel this tool does not fake. Use a fresh
// Chrome profile (the default) and the default local server.
//
// What the Blood client must expose for state comparison
// -------------------------------------------------------
// The replay compares canonical snapshots (schema in recording.ts): actor
// sub-tile positions/levels/rotations/animations/interactions, nonzero
// varps, varc ints, open interfaces, controlled player, client tick.
// For the original client the tool's injected reader pulls this from
// window.osrsClient / window.__osrsClient (public getters, raw ECS arrays
// preferred over glide-interpolated getters).
//
// For the Blood client the reader calls window.__tspsSessionSnapshot()
// if present, else reports state unavailable. The Blood side is wired:
//   1. pkg/main_wasm: export tsps_snapshot(handle, out:[u8]) -> i32
//      writes the canonical JSON snapshot into a caller buffer; when
//      the buffer is too small it writes nothing and returns the needed
//      length (0 = no live App).
//   2. host/main.ts: window.__tspsSessionSnapshot = () => string, calling
//      that export with a blood_alloc'd buffer (1 MiB, two-pass).
//   3. pkg/tsps game.App.session_snapshot() (game/session_snapshot.blood)
//      builds the JSON from the ECS/var/interface state, with the same
//      field meanings and sorting as recording.ts (players/npcs by id,
//      varps/varcInts by id, interfaces.open sorted unique [group,type],
//      x/y raw sub-tile).
//   4. host/net.ts: messageBytes must encode string frames as UTF-8
//      instead of returning empty, or a JSON welcome/hello frame would
//      arrive empty in Blood (recordings preserve frame kind).
// host/misc.ts already routes clock_now/rand_next through
// performance.now()/Math.random(), so the injected clock/seed apply to
// Blood with no host change. Until (1)-(3) land, Blood replay still
// compares every outbound byte; state comparison reports the missing
// hook (exit 1 unless --no-require-state).

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { evaluate, openPage, pickBrowser, sleep, stopLaunched, type Cdp } from "./cdp";
import { recordPrelude, replayPrelude } from "./prelude";
import {
    compareOutbound,
    diffSnapshot,
    readRecording,
    type FrameData,
    type InputEvent,
    type OutFrame,
    type Recording,
    type SessionEvent,
    type Snapshot,
} from "./recording";

type ClientKind = "original" | "blood";

interface Options {
    out?: string;
    recording?: string;
    report?: string;
    url?: string;
    kind?: ClientKind;
    username?: string;
    password?: string;
    durationSec: number;
    inputs?: string;
    seed?: number;
    width?: number;
    height?: number;
    headed: boolean;
    chrome?: string;
    cdpUrl?: string;
    bootTimeoutMs: number;
    snapshotMs: number;
    stepMs: number;
    requireState: boolean;
}

const DEFAULT_URLS: Record<ClientKind, string> = {
    original: "http://127.0.0.1:3000/",
    blood: "http://127.0.0.1:3100/",
};

function parseArgs(argv: string[]): { command: string; opts: Options } {
    const [command, ...rest] = argv;
    if (!command || !["record", "replay", "self-test"].includes(command)) {
        throw new Error("usage: session.ts <record|replay|self-test> [flags] (see header)");
    }
    const opts: Options = {
        durationSec: 60,
        headed: false,
        bootTimeoutMs: 180_000,
        snapshotMs: 600,
        stepMs: 20,
        requireState: true,
    };
    for (let i = 0; i < rest.length; i++) {
        const arg = rest[i]!;
        const eq = arg.indexOf("=");
        const name = eq > 0 ? arg.slice(0, eq) : arg;
        const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
        const value = (): string => {
            if (inline !== undefined) return inline;
            const next = rest[++i];
            if (next === undefined) throw new Error(`flag ${name} needs a value`);
            return next;
        };
        switch (name) {
            case "--out":
                opts.out = value();
                break;
            case "--recording":
                opts.recording = value();
                break;
            case "--report":
                opts.report = value();
                break;
            case "--url":
                opts.url = value();
                break;
            case "--kind": {
                const v = value();
                if (v !== "original" && v !== "blood") throw new Error(`--kind must be original|blood, got ${v}`);
                opts.kind = v;
                break;
            }
            case "--username":
                opts.username = value();
                break;
            case "--password":
                opts.password = value();
                break;
            case "--duration":
                opts.durationSec = Number(value());
                break;
            case "--inputs":
                opts.inputs = value();
                break;
            case "--seed":
                opts.seed = Number(value()) >>> 0;
                break;
            case "--width":
                opts.width = Number(value());
                break;
            case "--height":
                opts.height = Number(value());
                break;
            case "--chrome":
                opts.chrome = value();
                break;
            case "--cdp-url":
                opts.cdpUrl = value();
                break;
            case "--boot-timeout-ms":
                opts.bootTimeoutMs = Number(value());
                break;
            case "--snapshot-ms":
                opts.snapshotMs = Number(value());
                break;
            case "--step-ms":
                opts.stepMs = Number(value());
                break;
            case "--headed":
                opts.headed = true;
                break;
            case "--no-require-state":
                opts.requireState = false;
                break;
            default:
                throw new Error(`unknown flag ${name}`);
        }
    }
    return { command, opts };
}

function credentials(opts: Options): { username?: string; password?: string } {
    return {
        username: opts.username ?? process.env.TSPS_USERNAME,
        password: opts.password ?? process.env.TSPS_PASSWORD,
    };
}

function buildUrl(base: string, kind: ClientKind, username?: string, password?: string): string {
    const u = new URL(base);
    if (kind === "original") u.searchParams.set("renderer", "webgl");
    if (username) u.searchParams.set("username", username);
    if (password) u.searchParams.set("password", password);
    return u.toString();
}

const BUTTON_NAMES = ["left", "middle", "right"];

async function dispatchInput(cdp: Cdp, sessionId: string, input: InputEvent | { kind: "text"; text: string }): Promise<void> {
    if (input.kind === "text") {
        for (const ch of input.text) {
            await dispatchInput(cdp, sessionId, { kind: "key", type: "down", code: "", key: ch, mods: 0, repeat: false });
            await dispatchInput(cdp, sessionId, { kind: "key", type: "up", code: "", key: ch, mods: 0, repeat: false });
        }
        return;
    }
    if (input.kind === "mouse") {
        const type = input.type === "move" ? "mouseMoved" : input.type === "down" ? "mousePressed" : "mouseReleased";
        await cdp.call(
            "Input.dispatchMouseEvent",
            {
                type,
                x: input.x,
                y: input.y,
                button: input.type === "move" ? "none" : (BUTTON_NAMES[input.button] ?? "left"),
                buttons: input.buttons,
                modifiers: input.mods,
            },
            sessionId,
        );
        return;
    }
    if (input.kind === "wheel") {
        await cdp.call(
            "Input.dispatchMouseEvent",
            { type: "mouseWheel", x: input.x, y: input.y, deltaX: input.dx, deltaY: input.dy, modifiers: input.mods },
            sessionId,
        );
        return;
    }
    const printable = input.key.length === 1;
    await cdp.call(
        "Input.dispatchKeyEvent",
        {
            type: input.type === "down" ? "keyDown" : "keyUp",
            key: input.key,
            code: input.code || undefined,
            modifiers: input.mods,
            text: input.type === "down" && printable ? input.key : "",
            unmodifiedText: input.type === "down" && printable ? input.key : "",
        },
        sessionId,
    );
}

async function focusCanvas(cdp: Cdp, sessionId: string): Promise<void> {
    await evaluate(cdp, sessionId, `(()=>{try{var c=document.querySelector('canvas');if(c&&document.activeElement!==c&&c.focus)c.focus({preventScroll:true});}catch(e){}return 1;})()`).catch(() => {});
}

interface PageBoot {
    sockets: number;
    out: number;
    rtcUsed: boolean;
    t: number;
}

async function navigateAndWait(cdp: Cdp, sessionId: string, url: string, timeoutMs: number): Promise<void> {
    const loaded = Promise.withResolvers<void>();
    cdp.on("Page.loadEventFired", () => loaded.resolve());
    const nav = cdp.call("Page.navigate", { url }, sessionId).catch(() => ({}));
    await Promise.race([
        loaded.promise,
        sleep(timeoutMs).then(() => {
            throw new Error(`timeout loading ${url}`);
        }),
    ]);
    await nav;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
        const state = await evaluate<string>(cdp, sessionId, "document.readyState").catch(() => "");
        if (state === "complete") return;
        await sleep(100);
    }
}

interface DrainResult {
    events: Array<Record<string, unknown>>;
    t: number;
    epoch0: number;
    perf0: number;
    rtcUsed: boolean;
    sockets: number;
}

async function drain(cdp: Cdp, sessionId: string): Promise<DrainResult> {
    return evaluate<DrainResult>(cdp, sessionId, "window.__sessionDrain ? window.__sessionDrain() : null");
}

async function snapshot(cdp: Cdp, sessionId: string): Promise<Snapshot> {
    return evaluate<Snapshot>(cdp, sessionId, "window.__sessionSnapshot ? window.__sessionSnapshot() : {ready:false}");
}

// ------------------------------------------------------------------ record

interface ScriptStep {
    t: number;
    do: InputEvent | { kind: "text"; text: string };
}

async function loadScript(file: string): Promise<ScriptStep[]> {
    const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
    if (!Array.isArray(parsed)) throw new Error(`inputs file ${file} must be a JSON array`);
    return parsed as ScriptStep[];
}

async function record(opts: Options): Promise<number> {
    if (!opts.out) throw new Error("record needs --out <file.json>");
    const kind: ClientKind = opts.kind ?? "original";
    const { username, password } = credentials(opts);
    const url = buildUrl(opts.url ?? DEFAULT_URLS[kind], kind, username, password);
    const seed = opts.seed ?? (Math.floor(Math.random() * 0xffffffff) >>> 0);
    const width = opts.width ?? 1280;
    const height = opts.height ?? 720;
    const script = opts.inputs ? await loadScript(opts.inputs) : [];
    script.sort((a, b) => a.t - b.t);

    const launched = await pickBrowser({ chromePath: opts.chrome, headed: opts.headed, width, height, cdpUrl: opts.cdpUrl });
    const events: SessionEvent[] = [];
    let seq = 0;
    let epoch0 = 0;
    let perf0 = 0;
    let rtcUsed = false;
    let stopped = false;
    const onSigint = () => {
        stopped = true;
    };
    process.on("SIGINT", onSigint);
    try {
        const { sessionId } = await openPage(launched.cdp, width, height);
        await launched.cdp.call(
            "Page.addScriptToEvaluateOnNewDocument",
            { source: recordPrelude(seed) },
            sessionId,
        );
        const navStarted = Date.now();
        await navigateAndWait(launched.cdp, sessionId, url, 60_000);
        console.log(`[session] recording ${kind} client at ${width}x${height} for ${opts.durationSec}s (Ctrl-C stops early)`);

        let nextSnapAt = navStarted + opts.snapshotMs;
        let scriptIdx = 0;
        const deadline = navStarted + opts.durationSec * 1000;
        while (!stopped && Date.now() < deadline) {
            const nowMs = Date.now() - navStarted;
            while (scriptIdx < script.length && script[scriptIdx]!.t <= nowMs) {
                const step = script[scriptIdx++]!;
                if (step.do.kind === "key") await focusCanvas(launched.cdp, sessionId);
                await dispatchInput(launched.cdp, sessionId, step.do).catch((e: unknown) => {
                    console.warn(`[session] scripted input at t=${step.t} failed: ${e instanceof Error ? e.message : String(e)}`);
                });
            }
            const d = await drain(launched.cdp, sessionId).catch(() => null);
            if (d) {
                epoch0 = d.epoch0;
                perf0 = d.perf0;
                rtcUsed = rtcUsed || d.rtcUsed;
                for (const ev of d.events) {
                    events.push({ ...ev, seq: seq++ } as SessionEvent);
                }
            }
            if (stopped) break;
            if (Date.now() < deadline) await sleep(Math.min(200, opts.snapshotMs));
            if (Date.now() >= nextSnapAt && Date.now() < deadline) {
                await settleRecordCycle(launched.cdp, sessionId);
                const combined = await evaluate<{ t: number; events: Array<Record<string, unknown>>; state: Snapshot }>(
                    launched.cdp,
                    sessionId,
                    "(()=>{const d=window.__sessionDrain();return {t:d.t,events:d.events,state:window.__sessionSnapshot()};})()",
                ).catch(() => null);
                if (combined) {
                    for (const ev of combined.events) events.push({ ...ev, seq: seq++ } as SessionEvent);
                    events.push({ t: combined.t, seq: seq++, dir: "snapshot", state: combined.state });
                }
                nextSnapAt = Date.now() + opts.snapshotMs;
            }
        }
        const tail = await drain(launched.cdp, sessionId).catch(() => null);
        if (tail) {
            epoch0 = tail.epoch0;
            perf0 = tail.perf0;
            rtcUsed = rtcUsed || tail.rtcUsed;
            for (const ev of tail.events) events.push({ ...ev, seq: seq++ } as SessionEvent);
        }
        await settleRecordCycle(launched.cdp, sessionId);
        const finalSnap = await evaluate<{ t: number; events: Array<Record<string, unknown>>; state: Snapshot }>(
            launched.cdp,
            sessionId,
            "(()=>{const d=window.__sessionDrain();return {t:d.t,events:d.events,state:window.__sessionSnapshot()};})()",
        ).catch(() => null);
        if (finalSnap) {
            for (const ev of finalSnap.events) events.push({ ...ev, seq: seq++ } as SessionEvent);
            events.push({ t: finalSnap.t, seq: seq++, dir: "snapshot", state: finalSnap.state });
        }
    } finally {
        process.off("SIGINT", onSigint);
        await stopLaunched(launched).catch(() => {});
    }

    const recording: Recording = {
        format: "tsps-session/1",
        kind,
        seed,
        epoch0,
        perf0,
        tickMs: 20,
        width,
        height,
        ...(username ? { username } : {}),
        startedAt: new Date().toISOString(),
        events,
    };
    await mkdir(path.dirname(path.resolve(opts.out)), { recursive: true });
    await writeFile(opts.out, JSON.stringify(recording));
    const counts = { in: 0, out: 0, input: 0, snapshot: 0 };
    for (const e of events) {
        if (e.dir === "in") counts.in++;
        else if (e.dir === "out") counts.out++;
        else if (e.dir === "input") counts.input++;
        else if (e.dir === "snapshot") counts.snapshot++;
    }
    console.log(
        `[session] wrote ${opts.out}: ${events.length} events (in ${counts.in}, out ${counts.out}, input ${counts.input}, snapshots ${counts.snapshot}), seed ${seed}`,
    );
    if (rtcUsed) {
        console.warn(
            "[session] WARNING: the client used RTCPeerConnection; recorded frames may be WebRTC signalling only. " +
                "This tool replays the plain-WebSocket transport only — re-record with the websocket server selected.",
        );
    }
    return 0;
}

// ------------------------------------------------------------------ replay

interface CheckpointResult {
    t: number;
    diffs: Array<{ path: string; expected: string; actual: string }>;
    stateMissing: boolean;
    skipped?: boolean;
    tolerated?: Array<{ path: string; expected: string; actual: string }>;
}

function diffDelta(d: { expected: string; actual: string }): number {
    const num = (s: string): number => {
        try {
            const v: unknown = JSON.parse(s);
            return typeof v === "number" ? v : Number.NaN;
        } catch {
            return Number(s);
        }
    };
    return num(d.actual) - num(d.expected);
}

/**
 * Cycle-race tolerance for checkpoint diffs. Values derived from the
 * 20 ms client cycle (the tick counter itself, cycle-stamped varc/varp
 * writes, and glide-interpolated actor sub-tile positions/rotations)
 * differ between record and replay by the tick-slice scheduling lag
 * the recorded client experienced under load bursts, even for the
 * original client replayed into itself (measured: tick ±1-2, cycle
 * varcs ±5, glide positions up to 40 subtiles). Presence, ids,
 * interfaces, controlled player, sequences and every outbound byte
 * stay exact; only these clock-derived numeric fields are compared
 * within the race bound, and tolerated diffs are listed in the report.
 */
function toleratedDiff(d: { path: string; expected: string; actual: string }): boolean {
    const delta = Math.abs(diffDelta(d));
    if (!Number.isFinite(delta)) return false;
    if (d.path === "$.tick") return delta <= 2;
    if (/^\$\.varcInts\[\d+\]\[1\]$/.test(d.path)) return delta <= 5;
    if (/^\$\.varps\[\d+\]\[1\]$/.test(d.path)) return delta <= 1;
    if (/^\$\.(players|npcs)\[id=\d+\]\.(x|y)$/.test(d.path)) return delta <= 64;
    if (/^\$\.(players|npcs)\[id=\d+\]\.rotation$/.test(d.path)) {
        // Rotations are circular (2048 = full turn); tolerate one
        // facing step (512) of turn-timing race, measured circularly.
        return Math.min(delta, 2048 - delta) <= 512;
    }
    return false;
}

/**
 * The recording's client-tick origin: the virtual t at which the
 * recorded client's tick counter was 0 (tick = (t - origin) / 20 after
 * login). In record mode the tick loop starts after the boot load, so
 * the origin is the boot duration; in replay the clock is frozen during
 * boot, so without alignment every tick-derived value (clientclock
 * varcs, glide positions) is shifted by the boot duration. Inferring
 * the origin from post-first-outbound snapshots (median of
 * t - 20*tick) and starting the replay clock there makes the replayed
 * tick counter track the recording's.
 */
function tickOriginOf(recording: Recording): number {
    let firstOutT = Number.POSITIVE_INFINITY;
    for (const e of recording.events) {
        if (e.dir === "out" && e.t < firstOutT) firstOutT = e.t;
    }
    const origins: number[] = [];
    for (const e of recording.events) {
        if (e.dir !== "snapshot") continue;
        const s = e.state;
        if (!s.ready || typeof s.tick !== "number" || s.tick <= 0) continue;
        if (!(e.t >= firstOutT)) continue;
        origins.push(e.t - 20 * s.tick);
    }
    if (origins.length === 0) return 0;
    origins.sort((a, b) => a - b);
    return origins[Math.floor(origins.length / 2)] ?? 0;
}

/**
 * Record-mode snapshot settle: wait until the client cycle has just
 * advanced and is stable for one more poll, so the snapshot's tick is
 * the completed boundary tick for its quantized t (not the previous
 * tick whose slice had not run yet when the snapshot evaluate raced
 * it). Best-effort with a short cap: the live session keeps running.
 */
async function settleRecordCycle(cdp: Cdp, sessionId: string): Promise<void> {
    const started = Date.now();
    let lastCycle: number | null = null;
    let sawChange = false;
    while (Date.now() - started < 150) {
        const act = await evaluate<{ cycle: number }>(cdp, sessionId, "window.__sessionActivity()").catch(() => null);
        if (!act) return;
        if (lastCycle !== null && act.cycle !== lastCycle) sawChange = true;
        else if (sawChange && act.cycle === lastCycle) return;
        lastCycle = act.cycle;
        await sleep(3);
    }
}

async function settle(cdp: Cdp, sessionId: string): Promise<boolean> {
    const started = Date.now();
    let last = "";
    let stablePolls = 0;
    while (Date.now() - started < 300) {
        const act = await evaluate<{ out: number; cycle: number }>(cdp, sessionId, "window.__sessionActivity()").catch(() => null);
        if (!act) return false;
        const key = `${act.out}|${act.cycle}`;
        if (key === last) stablePolls++;
        else {
            last = key;
            stablePolls = 0;
        }
        if (stablePolls >= 1 && Date.now() - started >= 25) return true;
        await sleep(6);
    }
    return false;
}

async function waitForBoot(cdp: Cdp, sessionId: string, timeoutMs: number): Promise<PageBoot> {
    const deadline = Date.now() + timeoutMs;
    let last: PageBoot = { sockets: 0, out: 0, rtcUsed: false, t: 0 };
    while (Date.now() < deadline) {
        const boot = await evaluate<PageBoot>(cdp, sessionId, "window.__sessionBoot ? window.__sessionBoot() : null").catch(() => null);
        if (boot) {
            last = boot;
            if (boot.rtcUsed) {
                throw new Error(
                    "target client constructed an RTCPeerConnection (WebRTC transport). " +
                        "Session replay supports the plain WebSocket transport only; select the websocket server / clear the persisted webrtc lastServer and retry.",
                );
            }
            if (boot.out >= 1) return boot;
        }
        await sleep(250);
    }
    throw new Error(
        `page never sent a first frame within ${timeoutMs}ms (last boot state ${JSON.stringify(last)}). ` +
            "Is the page/cache server up, did cache loading finish, and do --username/--password match the recording? " +
            "For a Blood target before its login flow lands, this is expected.",
    );
}

async function replay(opts: Options): Promise<number> {
    if (!opts.recording) throw new Error("replay needs --recording <file.json>");
    const recording = readRecording(await readFile(opts.recording, "utf8"));
    const baseUrl = opts.url ?? null;
    const kind: ClientKind = opts.kind ?? (baseUrl?.includes(":3100") ? "blood" : "original");
    const { username: flagUser, password } = credentials(opts);
    const username = flagUser ?? recording.username;
    if (kind === "original" && !password) {
        throw new Error(
            "replay into the original client needs --password (or TSPS_PASSWORD) matching the recording: " +
                "the login frame is built from the URL credentials and compared byte-for-byte. Passwords are never stored in recordings.",
        );
    }
    const url = buildUrl(baseUrl ?? DEFAULT_URLS[kind], kind, username, password);
    // The original's page carries a 26px sidebar, so its recorded window
    // width is 26px wider than the scene the recorded mouse coordinates
    // were picked in. Blood has no sidebar (scene = window), so shrink
    // its window by the same 26px or every pick ray's NDC x shifts and
    // boundary picks land one tile off.
    const width = opts.width ?? (kind === "blood" ? recording.width - 26 : recording.width);
    const height = opts.height ?? recording.height;
    const tickOrigin = tickOriginOf(recording);

    if (!(opts.stepMs > 0)) throw new Error("--step-ms must be > 0");
    const timeline = [...recording.events].sort((a, b) => a.t - b.t || a.seq - b.seq);
    const actions = timeline.filter((e) => e.dir === "in" || e.dir === "close" || e.dir === "input");
    const checkpoints = timeline.filter((e) => e.dir === "snapshot");
    const expectedOut: OutFrame[] = [];
    for (const e of timeline) {
        if (e.dir === "out") expectedOut.push({ sock: e.sock, t: e.t, data: e.data });
    }
    const endT = timeline.length > 0 ? timeline[timeline.length - 1]!.t : 0;

    const launched = await pickBrowser({ chromePath: opts.chrome, headed: opts.headed, width, height, cdpUrl: opts.cdpUrl });
    const checkpointResults: CheckpointResult[] = [];
    let actualOut: OutFrame[] = [];
    let unsettledSteps = 0;
    let initialSkipped = 0;
    try {
        const { sessionId } = await openPage(launched.cdp, width, height);
        await launched.cdp.call(
            "Page.addScriptToEvaluateOnNewDocument",
            { source: replayPrelude(recording.seed, recording.epoch0, recording.perf0, tickOrigin) },
            sessionId,
        );
        await navigateAndWait(launched.cdp, sessionId, url, 60_000);
        const boot = await waitForBoot(launched.cdp, sessionId, opts.bootTimeoutMs);
        console.log(`[session] target booted and sent its first frame (virtual t=${boot.t}); replaying ${endT}ms, ${actions.length} actions, ${checkpoints.length} checkpoints (tick origin ${tickOrigin}ms)`);

        let curT = tickOrigin;
        let actionIdx = 0;
        let checkpointIdx = 0;
        // Checkpoints before the tick origin are boot-load transients
        // (pre-login snapshots taken while the recorded page loaded):
        // the replay clock was frozen at the origin throughout its own
        // boot, so those states cannot be re-observed. Report them as
        // skipped instead of diffing the post-boot state against them.
        while (checkpointIdx < checkpoints.length && checkpoints[checkpointIdx]!.t < tickOrigin) {
            checkpointResults.push({ t: checkpoints[checkpointIdx]!.t, diffs: [], stateMissing: false, skipped: true });
            checkpointIdx++;
        }
        // Snapshots whose implied tick origin deviates from the median
        // origin by more than two ticks were captured at a different
        // virtual time than their stamp (the record driver's final
        // snapshot in older recordings): skip them as capture outliers.
        {
            let write = checkpointIdx;
            for (let read = checkpointIdx; read < checkpoints.length; read++) {
                const cp = checkpoints[read]!;
                const st = cp.state;
                const outlier =
                    st.ready === true &&
                    typeof st.tick === "number" &&
                    st.tick > 0 &&
                    Math.abs(cp.t - 20 * st.tick - tickOrigin) > 40;
                if (outlier) {
                    checkpointResults.push({ t: cp.t, diffs: [], stateMissing: false, skipped: true });
                } else {
                    checkpoints[write++] = cp;
                }
            }
            checkpoints.length = write;
        }
        initialSkipped = checkpointIdx;
        let lastProgressLog = 0;
        // Actions stamped <= boot time were already "live" in the target
        // (e.g. its own hello at t~0 in record): deliver everything from
        // the start so socket indices and login flow replay from frame 0.
        while (curT < endT || actionIdx < actions.length || checkpointIdx < checkpoints.length) {
            const nextActionT = actionIdx < actions.length ? actions[actionIdx]!.t : Number.POSITIVE_INFINITY;
            const nextCheckpointT = checkpointIdx < checkpoints.length ? checkpoints[checkpointIdx]!.t : Number.POSITIVE_INFINITY;
            const nextT = Math.min(nextActionT, nextCheckpointT, curT + opts.stepMs, endT);
            if (nextT > curT) {
                curT = nextT;
                await evaluate(launched.cdp, sessionId, `window.__sessionSetT(${curT})`);
            }
            // Let a frame render at the new virtual t before dispatching
            // inputs due at it: clients pick the world tile (and lay out
            // widgets) from the last rendered frame, and in record mode
            // the click was processed on the frame after the input
            // arrived, picking with that frame's camera. Without this,
            // replay processes the click in the first settle frame,
            // picking with the previous frame's camera — one tile off
            // when the pick sits on a tile boundary. The clock stays
            // frozen during the wait, so packet timestamps are unchanged.
            if (actions.slice(actionIdx).some((a) => a.t <= curT && a.dir === "input")) {
                await evaluate(
                    launched.cdp,
                    sessionId,
                    "new Promise((r) => { let done = false; const f = () => { if (!done) { done = true; r(1); } }; requestAnimationFrame(f); setTimeout(f, 800); })",
                ).catch(() => {});
            }
            while (actionIdx < actions.length && actions[actionIdx]!.t <= curT) {
                // Recorded snapshots are sequenced with the frames/inputs
                // around them: a snapshot stamped with the same t as a
                // following inbound frame was taken BEFORE that frame was
                // applied (record-mode snapshot polls race packet delivery
                // within one 20 ms quantum). Delivering the later-seq
                // frame first would compare post-packet state (NPC
                // removals, script-driven varc steps) against the
                // pre-packet snapshot. Hold actions whose seq passes the
                // next due checkpoint until after its snapshot.
                const dueCp = checkpointIdx < checkpoints.length ? checkpoints[checkpointIdx]! : undefined;
                if (dueCp && dueCp.t <= curT && actions[actionIdx]!.seq > dueCp.seq) break;
                const ev = actions[actionIdx++]!;
                if (ev.dir === "in") {
                    await evaluate(
                        launched.cdp,
                        sessionId,
                        `window.__sessionDeliver(${ev.sock}, ${JSON.stringify(ev.data)})`,
                    );
                } else if (ev.dir === "close") {
                    await evaluate(launched.cdp, sessionId, `window.__sessionClose(${ev.sock}, ${ev.code})`);
                } else if (ev.dir === "input") {
                    if (ev.input.kind === "key") await focusCanvas(launched.cdp, sessionId);
                    await dispatchInput(launched.cdp, sessionId, ev.input);
                }
            }
            if (!(await settle(launched.cdp, sessionId))) unsettledSteps++;
            while (checkpointIdx < checkpoints.length && checkpoints[checkpointIdx]!.t <= curT) {
                const cp = checkpoints[checkpointIdx++]!;
                const actual = await snapshot(launched.cdp, sessionId);
                const expected = (cp as Extract<SessionEvent, { dir: "snapshot" }>).state;
                const stateMissing = expected.ready === true && actual.ready !== true;
                const rawDiffs = stateMissing ? [] : diffSnapshot(expected, actual);
                checkpointResults.push({
                    t: cp.t,
                    diffs: rawDiffs.filter((d) => !toleratedDiff(d)),
                    tolerated: rawDiffs.filter((d) => toleratedDiff(d)),
                    stateMissing,
                });
            }
            if (curT - lastProgressLog >= 5000) {
                lastProgressLog = curT;
                console.log(`[session] replay at ${curT}/${endT}ms virtual (${actionIdx}/${actions.length} actions)`);
            }
            if (nextT === endT && actionIdx >= actions.length && checkpointIdx >= checkpoints.length) break;
        }
        actualOut = await evaluate<OutFrame[]>(launched.cdp, sessionId, "window.__sessionOutbox()");
    } finally {
        await stopLaunched(launched).catch(() => {});
    }

    const outbound = compareOutbound(expectedOut, actualOut);
    const stateMissingAny = checkpointResults.some((c) => c.stateMissing);
    const snapshotDiffCount = checkpointResults.reduce((n, c) => n + c.diffs.length, 0);
    const ok = outbound.ok && snapshotDiffCount === 0 && (!stateMissingAny || !opts.requireState);

    console.log(
        `[session] outbound: ${outbound.compared} frames compared, ${outbound.mismatches.length} mismatch(es)${outbound.mismatches.length ? " (first shown in report)" : ""}` +
            (outbound.pingDrifts.length ? `; ping time drift ms: min ${Math.min(...outbound.pingDrifts)}, max ${Math.max(...outbound.pingDrifts)}` : ""),
    );
    for (const m of outbound.mismatches.slice(0, 10)) {
        console.log(
            `  out sock=${m.sock} idx=${m.index} kind=${m.kind} expectedT=${m.expectedT} actualT=${m.actualT ?? "-"}` +
                (m.offset !== undefined ? ` offset=${m.offset}\n    expected: ${m.expectedHex}\n    actual:   ${m.actualHex}` : ""),
        );
    }
    console.log(
        `[session] state: ${checkpoints.length} checkpoints (${initialSkipped} pre-origin skipped), ${snapshotDiffCount} diff(s), missing-state=${stateMissingAny}, unsettled steps=${unsettledSteps}`,
    );
    if (stateMissingAny) {
        console.log(
            "[session] target exposed no snapshot state. For the Blood client this needs window.__tspsSessionSnapshot " +
                "(see the header contract). Re-run with --no-require-state to pass on outbound bytes alone.",
        );
    }
    let shown = 0;
    for (const c of checkpointResults) {
        for (const d of c.diffs) {
            if (shown++ >= 10) break;
            console.log(`  state t=${c.t} ${d.path}: expected ${d.expected} actual ${d.actual}`);
        }
        if (shown >= 10) break;
    }
    if (opts.report) {
        await mkdir(path.dirname(path.resolve(opts.report)), { recursive: true });
        await writeFile(
            opts.report,
            JSON.stringify(
                {
                    recording: opts.recording,
                    kind,
                    ok,
                    tickOrigin,
                    outbound: { compared: outbound.compared, pingDrifts: outbound.pingDrifts, mismatches: outbound.mismatches },
                    checkpoints: checkpointResults,
                    unsettledSteps,
                },
                null,
                2,
            ),
        );
        console.log(`[session] wrote report ${opts.report}`);
    }
    console.log(ok ? "[session] PASS" : "[session] FAIL");
    return ok ? 0 : 1;
}

// --------------------------------------------------------------- self-test

function selfTest(): number {
    let failures = 0;
    const check = (name: string, cond: boolean, detail?: string) => {
        console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond || !detail ? "" : ` — ${detail}`}`);
        if (!cond) failures++;
    };
    const bin = (bytes: number[]): FrameData => ({ b64: Buffer.from(bytes).toString("base64") });
    const txt = (s: string): FrameData => ({ text: s });

    const identical = compareOutbound(
        [
            { sock: 0, t: 0, data: bin([1, 2, 3]) },
            { sock: 0, t: 20, data: txt('{"type":"ping","payload":{"time":1000}}') },
        ],
        [
            { sock: 0, t: 3, data: bin([1, 2, 3]) },
            { sock: 0, t: 21, data: txt('{"type":"ping","payload":{"time":1040}}') },
        ],
    );
    check("identical outbound passes (ping time ignored)", identical.ok && identical.pingDrifts[0] === 40, JSON.stringify(identical));

    const byteDiff = compareOutbound(
        [{ sock: 0, t: 0, data: bin([1, 2, 3, 4]) }],
        [{ sock: 0, t: 0, data: bin([1, 2, 9, 4]) }],
    );
    check(
        "byte mismatch reported with offset",
        !byteDiff.ok && byteDiff.mismatches[0]?.kind === "bytes" && byteDiff.mismatches[0]?.offset === 2,
        JSON.stringify(byteDiff.mismatches),
    );

    const missing = compareOutbound([{ sock: 0, t: 0, data: bin([1]) }], []);
    check("missing frame reported", !missing.ok && missing.mismatches[0]?.kind === "missing");

    const state = {
        ready: true,
        tick: 10,
        controlled: 7,
        players: [{ id: 7, x: 41232, y: 100, level: 0, rotation: 0, animSeq: 162, name: "alice", combatLevel: 3, interaction: -1 }],
        npcs: [],
        varps: [
            [123, 456],
            [9, 1],
        ] as Array<[number, number]>,
        varcInts: [],
        interfaces: { root: 548, open: [[548, 0]] as Array<[number, number]> },
    };
    check("identical snapshot has no diffs", diffSnapshot(state, JSON.parse(JSON.stringify(state)) as unknown).length === 0);

    const moved = JSON.parse(JSON.stringify(state)) as typeof state;
    moved.players[0]!.x = 41239;
    const diffs = diffSnapshot(state, moved);
    check(
        "player x diff path",
        diffs.length === 1 && diffs[0]!.path === "$.players[id=7].x",
        JSON.stringify(diffs),
    );

    const varpDiffs = diffSnapshot(state, { ...state, varps: [[123, 457]] });
    check("varp diff reported", varpDiffs.some((d) => d.path === "$.varps[0][1]"), JSON.stringify(varpDiffs));

    let rejected = false;
    try {
        readRecording('{"format":"nope","events":[]}');
    } catch {
        rejected = true;
    }
    check("bad recording format rejected", rejected);

    console.log(failures === 0 ? "[session] self-test PASS" : `[session] self-test FAIL (${failures})`);
    return failures === 0 ? 0 : 1;
}

// --------------------------------------------------------------------- CLI

async function main(): Promise<number> {
    if (process.argv[2] === "--help" || process.argv[2] === "-h" || process.argv[2] === "help") {
        console.log(
            "usage: bun tools/session/session.ts <record|replay|self-test> [flags]\n" +
                "  record  --out file.json [--kind original|blood] [--duration sec] [--inputs script.json]\n" +
                "  replay  --recording file.json [--kind original|blood] [--password pw] [--report file.json] [--no-require-state]\n" +
                "  self-test\n" +
                "Full documentation (prerequisites, determinism model, Blood snapshot contract): header of tools/session/session.ts",
        );
        return 0;
    }
    const { command, opts } = parseArgs(process.argv.slice(2));
    if (command === "self-test") return selfTest();
    if (command === "record") return record(opts);
    return replay(opts);
}

const meta: { main?: boolean } = import.meta;
if (meta.main) {
    main()
        .then((code) => {
            process.exit(code);
        })
        .catch((error: unknown) => {
            console.error(`[session] ${error instanceof Error ? error.message : String(error)}`);
            process.exit(2);
        });
}
