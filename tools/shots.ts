// Screenshot comparison over CDP: drives the installed Chrome headless
// (GPU ANGLE first, then defaults) at a fixed viewport, screenshots two
// URLs after a wait, and pixel-diffs them. Pass when at most 0.5% of
// pixels differ by more than 8/255 in any channel. Writes the two
// screenshots and a diff PNG (differing pixels in red) per pair.
//
// Library use (later tools):
//   import { compareShots } from "./shots";
//   const results = await compareShots([{ name, a, b }], { outDir, width, height, waitMs });
// CLI: bun tools/shots.ts <expectedUrl> <actualUrl> [--out dir] [--width n]
//        [--height n] [--wait ms] [--name n]   (non-zero exit on failure)
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";

// ---------------------------------------------------------------- PNG codec

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(data: Uint8Array): number {
    let crc = 0xffffffff;
    for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

export interface PngImage {
    width: number;
    height: number;
    /** RGBA, row-major, 4 bytes per pixel. */
    data: Uint8Array;
}

function paeth(a: number, b: number, c: number): number {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

export function decodePng(bytes: Uint8Array): PngImage {
    const sig = [137, 80, 78, 71, 13, 10, 26, 10];
    if (bytes.length < 8 || sig.some((v, i) => bytes[i] !== v)) throw new Error("not a PNG");
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = -1;
    let palette: Uint8Array | undefined;
    const idat: Buffer[] = [];
    let off = 8;
    while (off + 8 <= bytes.length) {
        const len = new DataView(bytes.buffer, bytes.byteOffset + off, 4).getUint32(0);
        const type = String.fromCharCode(bytes[off + 4]!, bytes[off + 5]!, bytes[off + 6]!, bytes[off + 7]!);
        const body = bytes.subarray(off + 8, off + 8 + len);
        if (type === "IHDR") {
            const view = new DataView(body.buffer, body.byteOffset, 13);
            width = view.getUint32(0);
            height = view.getUint32(4);
            bitDepth = body[8]!;
            colorType = body[9]!;
            if (body[12]! !== 0) throw new Error("interlaced PNG not supported");
        } else if (type === "PLTE") {
            palette = body;
        } else if (type === "IDAT") {
            idat.push(Buffer.from(body));
        } else if (type === "IEND") {
            break;
        }
        off += 12 + len;
    }
    if (bitDepth !== 8) throw new Error(`unsupported PNG bit depth ${bitDepth}`);
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType] as number | undefined;
    if (!channels) throw new Error(`unsupported PNG color type ${colorType}`);
    const raw = inflateSync(Buffer.concat(idat));
    const stride = width * channels;
    const unfiltered = new Uint8Array(width * height * channels);
    for (let y = 0; y < height; y++) {
        const filter = raw[y * (stride + 1)]!;
        const rowAt = y * (stride + 1) + 1;
        const outAt = y * stride;
        for (let x = 0; x < stride; x++) {
            const v = raw[rowAt + x]!;
            const left = x >= channels ? unfiltered[outAt + x - channels]! : 0;
            const up = y > 0 ? unfiltered[outAt - stride + x]! : 0;
            const upLeft = y > 0 && x >= channels ? unfiltered[outAt - stride + x - channels]! : 0;
            let value = v;
            if (filter === 1) value = (v + left) & 0xff;
            else if (filter === 2) value = (v + up) & 0xff;
            else if (filter === 3) value = (v + ((left + up) >> 1)) & 0xff;
            else if (filter === 4) value = (v + paeth(left, up, upLeft)) & 0xff;
            else if (filter !== 0) throw new Error(`unknown PNG filter ${filter}`);
            unfiltered[outAt + x] = value;
        }
    }
    const data = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
        const s = i * channels;
        const d = i * 4;
        if (colorType === 6) {
            data[d] = unfiltered[s]!;
            data[d + 1] = unfiltered[s + 1]!;
            data[d + 2] = unfiltered[s + 2]!;
            data[d + 3] = unfiltered[s + 3]!;
        } else if (colorType === 2) {
            data[d] = unfiltered[s]!;
            data[d + 1] = unfiltered[s + 1]!;
            data[d + 2] = unfiltered[s + 2]!;
            data[d + 3] = 255;
        } else if (colorType === 4) {
            data[d] = data[d + 1] = data[d + 2] = unfiltered[s]!;
            data[d + 3] = unfiltered[s + 1]!;
        } else if (colorType === 3) {
            if (!palette) throw new Error("palette PNG without PLTE");
            const p = unfiltered[s]! * 3;
            data[d] = palette[p]!;
            data[d + 1] = palette[p + 1]!;
            data[d + 2] = palette[p + 2]!;
            data[d + 3] = 255;
        } else {
            data[d] = data[d + 1] = data[d + 2] = unfiltered[s]!;
            data[d + 3] = 255;
        }
    }
    return { width, height, data };
}

function chunk(type: string, body: Uint8Array): Buffer {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "ascii"), body])), 0);
    return Buffer.concat([head, body, crc]);
}

export function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const stride = width * 4;
    const raw = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y++) {
        raw[y * (stride + 1)] = 0;
        raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
    }
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk("IHDR", ihdr),
        chunk("IDAT", deflateSync(raw, { level: 6 })),
        chunk("IEND", new Uint8Array(0)),
    ]);
}

// ---------------------------------------------------------------- diffing

export interface PixelDiff {
    diffPixels: number;
    totalPixels: number;
    diffPct: number;
    /** Pixels that differ, count and share; threshold is > 8/255 per channel. */
    pass: boolean;
    diff: PngImage;
}

export function diffPixels(a: PngImage, b: PngImage, maxPct = 0.5, channelTol = 8): PixelDiff {
    if (a.width !== b.width || a.height !== b.height) {
        throw new Error(`size mismatch: ${a.width}x${a.height} vs ${b.width}x${b.height}`);
    }
    const total = a.width * a.height;
    const diffData = new Uint8Array(a.data);
    let diffPixels = 0;
    for (let i = 0; i < total; i++) {
        const o = i * 4;
        const off = Math.abs(a.data[o]! - b.data[o]!) > channelTol
            || Math.abs(a.data[o + 1]! - b.data[o + 1]!) > channelTol
            || Math.abs(a.data[o + 2]! - b.data[o + 2]!) > channelTol
            || Math.abs(a.data[o + 3]! - b.data[o + 3]!) > channelTol;
        if (off) {
            diffPixels++;
            diffData[o] = 255;
            diffData[o + 1] = 0;
            diffData[o + 2] = 0;
            diffData[o + 3] = 255;
        }
    }
    const diffPct = total === 0 ? 0 : (diffPixels / total) * 100;
    return {
        diffPixels,
        totalPixels: total,
        diffPct,
        pass: diffPct <= maxPct,
        diff: { width: a.width, height: a.height, data: diffData },
    };
}

// ---------------------------------------------------------------- CDP client

interface CdpReply {
    id?: number;
    method?: string;
    params?: Record<string, unknown>;
    result?: Record<string, unknown>;
    error?: { message: string };
}

class Cdp {
    private ws: WebSocket;
    private nextId = 1;
    private pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
    private listeners = new Map<string, ((params: Record<string, unknown>) => void)[]>();

    constructor(ws: WebSocket) {
        this.ws = ws;
        ws.addEventListener("message", (ev) => {
            const msg = JSON.parse(String(ev.data)) as CdpReply;
            if (msg.id !== undefined) {
                const p = this.pending.get(msg.id);
                if (!p) return;
                this.pending.delete(msg.id);
                if (msg.error) p.reject(new Error(`CDP error: ${msg.error.message}`));
                else p.resolve(msg.result ?? {});
            } else if (msg.method) {
                for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params ?? {});
            }
        });
    }

    static connect(url: string): Promise<Cdp> {
        const { promise, resolve, reject } = Promise.withResolvers<Cdp>();
        const ws = new WebSocket(url);
        ws.addEventListener("open", () => resolve(new Cdp(ws)), { once: true });
        ws.addEventListener("error", () => reject(new Error(`CDP websocket failed: ${url}`)), { once: true });
        return promise;
    }

    call(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
        const id = this.nextId++;
        const payload: Record<string, unknown> = { id, method, params };
        if (sessionId) payload.sessionId = sessionId;
        const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
        this.pending.set(id, { resolve, reject });
        this.ws.send(JSON.stringify(payload));
        return promise;
    }

    on(method: string, fn: (params: Record<string, unknown>) => void): void {
        const list = this.listeners.get(method) ?? [];
        list.push(fn);
        this.listeners.set(method, list);
    }

    close(): void {
        this.ws.close();
    }
}

function findChrome(explicit?: string): string {
    const candidates = [
        explicit,
        process.env.CHROME_PATH,
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe") : undefined,
        process.env.PROGRAMFILES ? path.join(process.env.PROGRAMFILES, "Google/Chrome/Application/chrome.exe") : undefined,
        process.env["PROGRAMFILES(X86)"] ? path.join(process.env["PROGRAMFILES(X86)"], "Google/Chrome/Application/chrome.exe") : undefined,
    ].filter((c): c is string => !!c);
    for (const c of candidates) {
        if (existsSync(c)) return c;
    }
    throw new Error(`Chrome not found; tried ${candidates.join(", ")} (set CHROME_PATH)`);
}

function sleep(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
}

interface Launched {
    proc: ChildProcess;
    userDataDir: string;
    cdp: Cdp;
}

async function launchChrome(chrome: string, extraFlags: string[], width: number, height: number): Promise<Launched> {
    const userDataDir = await mkdtemp(path.join(tmpdir(), "shots-chrome-"));
    const proc = spawn(chrome, [
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--hide-scrollbars",
        "--mute-audio",
        `--window-size=${width},${height}`,
        "--force-device-scale-factor=1",
        ...extraFlags,
        "about:blank",
    ], { stdio: "ignore" });
    const portFile = path.join(userDataDir, "DevToolsActivePort");
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
        if (existsSync(portFile)) {
            const lines = (await readFile(portFile, "utf8")).trim().split(/\r?\n/);
            const port = lines[0];
            const wsPath = lines[1];
            if (port && wsPath) {
                const cdp = await Cdp.connect(`ws://127.0.0.1:${port}${wsPath}`);
                return { proc, userDataDir, cdp };
            }
        }
        if (proc.exitCode !== null) break;
        await sleep(100);
    }
    proc.kill();
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    throw new Error("Chrome did not open a DevTools port");
}

async function stopChrome(l: Launched): Promise<void> {
    try {
        l.cdp.close();
    } catch {
        // already gone
    }
    l.proc.kill();
    await sleep(300);
    await rm(l.userDataDir, { recursive: true, force: true }).catch(() => {});
}

/** True when the browser can create a WebGL2 context (GPU ANGLE or a fallback). */
async function hasWebGl2(cdp: Cdp): Promise<boolean> {
    const target = await cdp.call("Target.createTarget", { url: "about:blank" });
    const targetId = String(target.targetId);
    const attached = await cdp.call("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = String(attached.sessionId);
    const res = await cdp.call("Runtime.evaluate", {
        expression: "!!document.createElement('canvas').getContext('webgl2')",
        returnByValue: true,
    }, sessionId);
    const result = res.result as { value?: unknown } | undefined;
    await cdp.call("Target.closeTarget", { targetId }).catch(() => {});
    return result?.value === true;
}

async function pickBrowser(opts: ShotsOptions): Promise<Launched> {
    const chrome = findChrome(opts.chromePath);
    const attempts: string[][] = [
        ["--use-angle=gl"],
        [],
        ["--use-angle=swiftshader"],
    ];
    let last: Launched | undefined;
    for (const flags of attempts) {
        const launched = await launchChrome(chrome, flags, opts.width, opts.height);
        last = launched;
        if (await hasWebGl2(launched.cdp).catch(() => false)) return launched;
    }
    return last!;
}

export interface ShotOptions {
    width: number;
    height: number;
    /** Milliseconds to wait after load before capturing. */
    waitMs: number;
    timeoutMs: number;
}

async function screenshotWith(cdp: Cdp, url: string, opts: ShotOptions): Promise<Uint8Array> {
    const target = await cdp.call("Target.createTarget", { url: "about:blank" });
    const targetId = String(target.targetId);
    try {
        const attached = await cdp.call("Target.attachToTarget", { targetId, flatten: true });
        const sessionId = String(attached.sessionId);
        await cdp.call("Page.enable", {}, sessionId);
        await cdp.call("Emulation.setDeviceMetricsOverride", {
            width: opts.width,
            height: opts.height,
            deviceScaleFactor: 1,
            mobile: false,
        }, sessionId);
        const loaded = Promise.withResolvers<void>();
        cdp.on("Page.loadEventFired", () => loaded.resolve());
        const nav = cdp.call("Page.navigate", { url }, sessionId);
        await Promise.race([
            loaded.promise,
            sleep(opts.timeoutMs).then(() => {
                throw new Error(`timeout loading ${url}`);
            }),
        ]);
        await nav.catch(() => {});
        // readyState poll guards against loadEventFired from a prior page.
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
            const res = await cdp.call("Runtime.evaluate", {
                expression: "document.readyState",
                returnByValue: true,
            }, sessionId);
            const result = res.result as { value?: unknown } | undefined;
            if (result?.value === "complete") break;
            await sleep(100);
        }
        if (opts.waitMs > 0) await sleep(opts.waitMs);
        const shot = await cdp.call("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, sessionId);
        return Buffer.from(String(shot.data), "base64");
    } finally {
        await cdp.call("Target.closeTarget", { targetId }).catch(() => {});
    }
}

/** Screenshots one URL in a fresh Chrome. Prefer compareShots for pairs. */
export async function screenshot(url: string, input: Partial<ShotsOptions> = {}): Promise<Uint8Array> {
    const opts = normalizeOptions(input);
    const launched = await pickBrowser(opts);
    try {
        return await screenshotWith(launched.cdp, url, opts);
    } finally {
        await stopChrome(launched);
    }
}

// ---------------------------------------------------------------- pairs

export interface ShotPair {
    name: string;
    /** Expected (original) page URL. */
    a: string;
    /** Actual (port) page URL. */
    b: string;
    waitMs?: number;
}

export interface ShotResult {
    name: string;
    pass: boolean;
    diffPixels: number;
    totalPixels: number;
    diffPct: number;
    aPng: string;
    bPng: string;
    diffPng: string;
}

export interface ShotsOptions {
    outDir: string;
    width: number;
    height: number;
    waitMs: number;
    timeoutMs: number;
    chromePath?: string;
}

function normalizeOptions(input: Partial<ShotsOptions>): ShotsOptions {
    return {
        outDir: input.outDir ?? "shots",
        width: input.width ?? 1280,
        height: input.height ?? 720,
        waitMs: input.waitMs ?? 2000,
        timeoutMs: input.timeoutMs ?? 30000,
        chromePath: input.chromePath,
    };
}

export async function compareShots(pairs: ShotPair[], input: Partial<ShotsOptions> = {}): Promise<ShotResult[]> {
    const opts = normalizeOptions(input);
    await mkdir(opts.outDir, { recursive: true });
    const launched = await pickBrowser(opts);
    const results: ShotResult[] = [];
    try {
        for (const pair of pairs) {
            const shotOpts: ShotOptions = { ...opts, waitMs: pair.waitMs ?? opts.waitMs };
            const aPngBytes = await screenshotWith(launched.cdp, pair.a, shotOpts);
            const bPngBytes = await screenshotWith(launched.cdp, pair.b, shotOpts);
            const aImg = decodePng(aPngBytes);
            const bImg = decodePng(bPngBytes);
            const d = diffPixels(aImg, bImg);
            const safe = pair.name.replace(/[^A-Za-z0-9._-]/g, "_");
            const aPath = path.join(opts.outDir, `${safe}.expected.png`);
            const bPath = path.join(opts.outDir, `${safe}.actual.png`);
            const dPath = path.join(opts.outDir, `${safe}.diff.png`);
            await writeFile(aPath, aPngBytes);
            await writeFile(bPath, bPngBytes);
            await writeFile(dPath, encodePng(d.diff.width, d.diff.height, d.diff.data));
            results.push({
                name: pair.name,
                pass: d.pass,
                diffPixels: d.diffPixels,
                totalPixels: d.totalPixels,
                diffPct: d.diffPct,
                aPng: aPath,
                bPng: bPath,
                diffPng: dPath,
            });
        }
    } finally {
        await stopChrome(launched);
    }
    return results;
}

// ---------------------------------------------------------------- CLI

function parseArgs(argv: string[]): { urls: string[]; opts: Partial<ShotsOptions>; name: string } {
    const urls: string[] = [];
    const opts: Partial<ShotsOptions> = {};
    let name = "compare";
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]!;
        if (a === "--out") opts.outDir = argv[++i];
        else if (a === "--width") opts.width = Number(argv[++i]);
        else if (a === "--height") opts.height = Number(argv[++i]);
        else if (a === "--wait") opts.waitMs = Number(argv[++i]);
        else if (a === "--timeout") opts.timeoutMs = Number(argv[++i]);
        else if (a === "--name") name = argv[++i]!;
        else urls.push(a);
    }
    return { urls, opts, name };
}

// Bun sets import.meta.main; no @types/bun here, hence the local shape.
const meta: { main?: boolean } = import.meta;
if (meta.main) {
    const { urls, opts, name } = parseArgs(Bun.argv.slice(2));
    if (urls.length !== 2) {
        console.error("usage: bun tools/shots.ts <expectedUrl> <actualUrl> [--out dir] [--width n] [--height n] [--wait ms] [--name n]");
        process.exit(2);
    }
    const results = await compareShots([{ name, a: urls[0]!, b: urls[1]! }], opts);
    let failed = false;
    for (const r of results) {
        console.log(
            `${r.pass ? "PASS" : "FAIL"} ${r.name}: ${r.diffPixels}/${r.totalPixels} pixels differ (${r.diffPct.toFixed(4)}%, limit 0.5%)` +
            ` expected=${r.aPng} actual=${r.bPng} diff=${r.diffPng}`,
        );
        if (!r.pass) failed = true;
    }
    process.exit(failed ? 1 : 0);
}
