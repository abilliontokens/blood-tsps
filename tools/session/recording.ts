// Recording format and comparison for the session tool.
//
// A recording is one JSON file:
//
//   {
//     "format": "tsps-session/1",
//     "kind": "original" | "blood",        // client that was recorded
//     "seed": 12345,                        // Math.random seed (both modes)
//     "epoch0": 1735689600000,              // Date.now() at harness install
//     "perf0": 1234.5,                      // performance.now() at install
//     "tickMs": 20,
//     "width": 1280, "height": 720,
//     "username": "alice",                  // never the password
//     "startedAt": "2026-12-31T00:00:00Z",
//     "events": [ ... ]
//   }
//
// Events are in capture order; `seq` is the capture order index and `t`
// is quantized virtual ms from harness install (multiples of tickMs).
//   {t, seq, dir:"in",     sock, data:{b64}|{text}}   server -> client
//   {t, seq, dir:"out",    sock, data:{b64}|{text}}   client -> server
//   {t, seq, dir:"open",   sock, url}                 socket opened
//   {t, seq, dir:"close",  sock, code}                socket closed
//   {t, seq, dir:"input",  input:{kind:"mouse"|"wheel"|"key", ...}}
//   {t, seq, dir:"snapshot", state:{...}}             canonical state (below)
//
// Canonical snapshot state (produced by the tool's injected reader for
// the original client, and required from the Blood client — see the
// __tspsSessionSnapshot contract in session.ts):
//   { ready, tick, controlled,
//     players: [{id,x,y,level,rotation,animSeq,name,combatLevel,interaction}]
//     npcs:    [{ecs,id,type,x,y,level,rotation,seq,interaction}]
//     varps:   [[id,value]...]        nonzero only, sorted by id
//     varcInts:[[id,value]...]        sorted by id
//     interfaces: {root, open:[[group,type]...] sorted, unique} }
// Player/npc x,y are raw sub-tile coordinates (tile*128 + fine).

export type FrameData = { b64: string } | { text: string };

export type InputEvent =
    | { kind: "mouse"; type: "down" | "up" | "move"; x: number; y: number; button: number; buttons: number; mods: number }
    | { kind: "wheel"; x: number; y: number; dx: number; dy: number; mods: number }
    | { kind: "key"; type: "down" | "up"; code: string; key: string; mods: number; repeat: boolean };

export type SessionEvent =
    | { t: number; seq: number; dir: "in" | "out"; sock: number; data: FrameData }
    | { t: number; seq: number; dir: "open"; sock: number; url: string }
    | { t: number; seq: number; dir: "close"; sock: number; code: number }
    | { t: number; seq: number; dir: "input"; input: InputEvent }
    | { t: number; seq: number; dir: "snapshot"; state: Snapshot };

export interface SnapshotPlayer {
    id: number;
    x: number;
    y: number;
    level: number;
    rotation: number;
    animSeq: number;
    name: string | null;
    combatLevel: number;
    interaction: number;
}

export interface SnapshotNpc {
    ecs: number;
    id: number;
    type: number;
    x: number;
    y: number;
    level: number;
    rotation: number;
    seq: number;
    interaction: number;
}

export interface Snapshot {
    ready: boolean;
    tick?: number;
    controlled?: number;
    players?: SnapshotPlayer[];
    npcs?: SnapshotNpc[];
    varps?: Array<[number, number]>;
    varcInts?: Array<[number, number]>;
    interfaces?: { root: number; open: Array<[number, number]> };
    [key: string]: unknown;
}

export interface Recording {
    format: "tsps-session/1";
    kind: "original" | "blood";
    seed: number;
    epoch0: number;
    perf0: number;
    tickMs: number;
    width: number;
    height: number;
    username?: string;
    startedAt: string;
    events: SessionEvent[];
}

export function readRecording(text: string): Recording {
    const parsed = JSON.parse(text) as Recording;
    if (parsed.format !== "tsps-session/1") {
        throw new Error(`not a tsps-session/1 recording (format=${JSON.stringify(parsed.format)})`);
    }
    if (!Array.isArray(parsed.events)) throw new Error("recording has no events array");
    return parsed;
}

export function frameBytes(data: FrameData): Uint8Array {
    if ("text" in data) return new TextEncoder().encode(data.text);
    return Uint8Array.from(Buffer.from(data.b64, "base64"));
}

function isPingText(data: FrameData): boolean {
    if (!("text" in data)) return false;
    try {
        const parsed = JSON.parse(data.text) as { type?: unknown };
        return parsed?.type === "ping";
    } catch {
        return false;
    }
}

/** Ping payloads carry Date.now(); compare them ignoring `time` (drift is reported separately). */
function normalizeForCompare(data: FrameData): { bytes: Uint8Array; pingDriftMs?: number } {
    if (isPingText(data) && "text" in data) {
        const parsed = JSON.parse(data.text) as { type: string; payload?: { time?: unknown } };
        const time = typeof parsed.payload?.time === "number" ? parsed.payload.time : undefined;
        const copy = JSON.parse(data.text) as Record<string, unknown>;
        if (copy.payload && typeof copy.payload === "object") {
            (copy.payload as Record<string, unknown>).time = 0;
        }
        return { bytes: new TextEncoder().encode(JSON.stringify(copy)), pingDriftMs: time };
    }
    return { bytes: frameBytes(data) };
}

export interface OutFrame {
    sock: number;
    t: number;
    data: FrameData;
}

export interface OutboundMismatch {
    sock: number;
    index: number;
    expectedT: number;
    actualT?: number;
    kind: "bytes" | "missing" | "extra" | "kind";
    offset?: number;
    expectedHex?: string;
    actualHex?: string;
}

const hexHead = (bytes: Uint8Array, start: number, len = 32): string =>
    Array.from(bytes.subarray(start, start + len))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join(" ");

export interface OutboundReport {
    ok: boolean;
    compared: number;
    pingDrifts: number[];
    mismatches: OutboundMismatch[];
}

/**
 * Compares recorded outbound frames against replayed ones, per socket, in
 * order. Times are informational (a replay send lands on the next settled
 * tick); bytes must match exactly, except ping `time` fields.
 */
export function compareOutbound(expected: OutFrame[], actual: OutFrame[], maxReport = 20): OutboundReport {
    const mismatches: OutboundMismatch[] = [];
    const pingDrifts: number[] = [];
    const socks = new Set([...expected.map((f) => f.sock), ...actual.map((f) => f.sock)]);
    let compared = 0;
    for (const sock of [...socks].sort((a, b) => a - b)) {
        const exp = expected.filter((f) => f.sock === sock);
        const act = actual.filter((f) => f.sock === sock);
        const n = Math.max(exp.length, act.length);
        for (let i = 0; i < n; i++) {
            const e = exp[i];
            const a = act[i];
            if (!e || !a) {
                if (mismatches.length < maxReport) {
                    mismatches.push({
                        sock,
                        index: i,
                        expectedT: e?.t ?? -1,
                        actualT: a?.t,
                        kind: e ? "missing" : "extra",
                    });
                }
                continue;
            }
            compared++;
            const eKind = "text" in e.data ? "text" : "binary";
            const aKind = "text" in a.data ? "text" : "binary";
            if (eKind !== aKind) {
                if (mismatches.length < maxReport) {
                    mismatches.push({ sock, index: i, expectedT: e.t, actualT: a.t, kind: "kind" });
                }
                continue;
            }
            const en = normalizeForCompare(e.data);
            const an = normalizeForCompare(a.data);
            if (en.pingDriftMs !== undefined && an.pingDriftMs !== undefined) {
                pingDrifts.push(an.pingDriftMs - en.pingDriftMs);
            }
            const eb = en.bytes;
            const ab = an.bytes;
            const len = Math.min(eb.length, ab.length);
            let offset = -1;
            for (let k = 0; k < len; k++) {
                if (eb[k] !== ab[k]) {
                    offset = k;
                    break;
                }
            }
            if (offset === -1 && eb.length !== ab.length) offset = len;
            if (offset !== -1 && mismatches.length < maxReport) {
                mismatches.push({
                    sock,
                    index: i,
                    expectedT: e.t,
                    actualT: a.t,
                    kind: "bytes",
                    offset,
                    expectedHex: hexHead(eb, offset),
                    actualHex: hexHead(ab, offset),
                });
            }
        }
    }
    return { ok: mismatches.length === 0, compared, pingDrifts, mismatches };
}

export interface SnapshotDiff {
    path: string;
    expected: string;
    actual: string;
}

function showValue(v: unknown): string {
    const s = JSON.stringify(v);
    if (s === undefined) return "undefined";
    return s.length > 120 ? `${s.slice(0, 117)}...` : s;
}

function isIdObject(v: unknown): v is { id: number } {
    return typeof v === "object" && v !== null && typeof (v as { id?: unknown }).id === "number";
}

/** Recursive diff; arrays of {id} objects are matched by id for stable paths. */
export function diffSnapshot(
    expected: unknown,
    actual: unknown,
    path = "$",
    out: SnapshotDiff[] = [],
    cap = 40,
): SnapshotDiff[] {
    if (out.length >= cap) return out;
    if (Object.is(expected, actual)) return out;
    const eArr = Array.isArray(expected);
    const aArr = Array.isArray(actual);
    if (eArr && aArr) {
        const expById = new Map<number, unknown>();
        const actById = new Map<number, unknown>();
        const idKeyed =
            expected.every(isIdObject) && actual.every(isIdObject) && (expected.length > 0 || actual.length > 0);
        if (idKeyed) {
            for (const el of expected as Array<{ id: number }>) expById.set(el.id, el);
            for (const el of actual as Array<{ id: number }>) actById.set(el.id, el);
            const ids = [...new Set([...expById.keys(), ...actById.keys()])].sort((x, y) => x - y);
            for (const id of ids) {
                const p = `${path}[id=${id}]`;
                if (!expById.has(id)) out.push({ path: p, expected: "<absent>", actual: showValue(actById.get(id)) });
                else if (!actById.has(id)) out.push({ path: p, expected: showValue(expById.get(id)), actual: "<absent>" });
                else diffSnapshot(expById.get(id), actById.get(id), p, out, cap);
                if (out.length >= cap) return out;
            }
            return out;
        }
        const n = Math.max(expected.length, actual.length);
        for (let i = 0; i < n; i++) {
            const p = `${path}[${i}]`;
            if (i >= expected.length) out.push({ path: p, expected: "<absent>", actual: showValue(actual[i]) });
            else if (i >= actual.length) out.push({ path: p, expected: showValue(expected[i]), actual: "<absent>" });
            else diffSnapshot(expected[i], actual[i], p, out, cap);
            if (out.length >= cap) return out;
        }
        return out;
    }
    const eObj = typeof expected === "object" && expected !== null;
    const aObj = typeof actual === "object" && actual !== null;
    if (eObj && aObj && !eArr && !aArr) {
        const eRec = expected as Record<string, unknown>;
        const aRec = actual as Record<string, unknown>;
        const keys = [...new Set([...Object.keys(eRec), ...Object.keys(aRec)])].sort();
        for (const key of keys) {
            const p = `${path}.${key}`;
            if (!(key in eRec)) out.push({ path: p, expected: "<absent>", actual: showValue(aRec[key]) });
            else if (!(key in aRec)) out.push({ path: p, expected: showValue(eRec[key]), actual: "<absent>" });
            else diffSnapshot(eRec[key], aRec[key], p, out, cap);
            if (out.length >= cap) return out;
        }
        return out;
    }
    out.push({ path, expected: showValue(expected), actual: showValue(actual) });
    return out;
}
