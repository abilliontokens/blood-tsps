// Minimal Chrome DevTools Protocol client for the session tool.
//
// Adapted from tools/shots.ts (same launch/probe approach): spawn the
// installed Chrome with a throwaway profile, read its DevToolsActivePort,
// and drive pages through a flattened target session. Kept self-contained
// so the session tool does not depend on shots.ts internals.
//
// The tool never starts a game/cache server; it only launches (or attaches
// to) Chrome. Serving the client pages is the operator's job (see the
// header of session.ts).

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export function sleep(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
}

interface CdpReply {
    id?: number;
    method?: string;
    params?: Record<string, unknown>;
    result?: Record<string, unknown>;
    error?: { message: string };
}

type Listener = (params: Record<string, unknown>) => void;

export class Cdp {
    private ws: WebSocket;
    private nextId = 1;
    private pending = new Map<
        number,
        { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
    >();
    private listeners = new Map<string, Listener[]>();

    constructor(ws: WebSocket) {
        this.ws = ws;
        ws.addEventListener("message", (ev) => {
            let msg: CdpReply;
            try {
                msg = JSON.parse(String(ev.data)) as CdpReply;
            } catch {
                return;
            }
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

    call(
        method: string,
        params: Record<string, unknown> = {},
        sessionId?: string,
        timeoutMs = 30_000,
    ): Promise<Record<string, unknown>> {
        const id = this.nextId++;
        const payload: Record<string, unknown> = { id, method, params };
        if (sessionId) payload.sessionId = sessionId;
        const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
        const timer = setTimeout(() => {
            if (this.pending.delete(id)) reject(new Error(`CDP call timed out after ${timeoutMs}ms: ${method}`));
        }, timeoutMs);
        this.pending.set(id, {
            resolve: (v) => {
                clearTimeout(timer);
                resolve(v);
            },
            reject: (e) => {
                clearTimeout(timer);
                reject(e);
            },
        });
        this.ws.send(JSON.stringify(payload));
        return promise;
    }

    on(method: string, fn: Listener): void {
        const list = this.listeners.get(method) ?? [];
        list.push(fn);
        this.listeners.set(method, list);
    }

    close(): void {
        try {
            this.ws.close();
        } catch {
            // already gone
        }
    }
}

export function findChrome(explicit?: string): string {
    const candidates = [
        explicit,
        process.env.CHROME_PATH,
        process.env.LOCALAPPDATA
            ? path.join(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe")
            : undefined,
        process.env.PROGRAMFILES
            ? path.join(process.env.PROGRAMFILES, "Google/Chrome/Application/chrome.exe")
            : undefined,
        process.env["PROGRAMFILES(X86)"]
            ? path.join(process.env["PROGRAMFILES(X86)"], "Google/Chrome/Application/chrome.exe")
            : undefined,
    ].filter((c): c is string => !!c);
    for (const c of candidates) {
        if (existsSync(c)) return c;
    }
    throw new Error(`Chrome not found; tried ${candidates.join(", ")} (set CHROME_PATH)`);
}

export interface Launched {
    proc: ChildProcess | null;
    userDataDir: string | null;
    cdp: Cdp;
}

async function launchChrome(
    chrome: string,
    extraFlags: string[],
    width: number,
    height: number,
    headed: boolean,
): Promise<Launched> {
    const userDataDir = await mkdtemp(path.join(tmpdir(), "session-chrome-"));
    const args = [
        ...(headed ? [] : ["--headless=new"]),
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
    ];
    const proc = spawn(chrome, args, { stdio: "ignore" });
    const portFile = path.join(userDataDir, "DevToolsActivePort");
    const deadline = Date.now() + 15_000;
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

export async function stopLaunched(l: Launched): Promise<void> {
    try {
        l.cdp.close();
    } catch {
        // already gone
    }
    if (l.proc) {
        l.proc.kill();
        await sleep(200);
    }
    if (l.userDataDir) {
        await rm(l.userDataDir, { recursive: true, force: true }).catch(() => {});
    }
}

async function hasWebGl2(cdp: Cdp): Promise<boolean> {
    const target = await cdp.call("Target.createTarget", { url: "about:blank" });
    const targetId = String(target.targetId);
    try {
        const attached = await cdp.call("Target.attachToTarget", { targetId, flatten: true });
        const sessionId = String(attached.sessionId);
        const res = await cdp.call(
            "Runtime.evaluate",
            { expression: "!!document.createElement('canvas').getContext('webgl2')", returnByValue: true },
            sessionId,
        );
        const result = res.result as { value?: unknown } | undefined;
        return result?.value === true;
    } finally {
        await cdp.call("Target.closeTarget", { targetId }).catch(() => {});
    }
}

export interface BrowserOptions {
    chromePath?: string;
    headed?: boolean;
    width: number;
    height: number;
    /** Attach to an already-running Chrome DevTools endpoint instead of launching one. */
    cdpUrl?: string;
}

/** Launch Chrome (probing for a WebGL2-capable flag set), or attach to --cdp-url. */
export async function pickBrowser(opts: BrowserOptions): Promise<Launched> {
    if (opts.cdpUrl) {
        const cdp = await Cdp.connect(opts.cdpUrl);
        return { proc: null, userDataDir: null, cdp };
    }
    const chrome = findChrome(opts.chromePath);
    const attempts: string[][] = [["--use-angle=gl"], [], ["--use-angle=swiftshader"]];
    let last: Launched | undefined;
    for (const flags of attempts) {
        const launched = await launchChrome(chrome, flags, opts.width, opts.height, !!opts.headed);
        last = launched;
        if (opts.headed) return launched;
        if (await hasWebGl2(launched.cdp).catch(() => false)) return launched;
    }
    return last!;
}

/** Creates a page target, attaches flattened, enables the domains the tool uses. */
export async function openPage(cdp: Cdp, width: number, height: number): Promise<{ targetId: string; sessionId: string }> {
    const target = await cdp.call("Target.createTarget", { url: "about:blank" });
    const targetId = String(target.targetId);
    const attached = await cdp.call("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = String(attached.sessionId);
    await cdp.call("Page.enable", {}, sessionId);
    await cdp.call("Runtime.enable", {}, sessionId);
    await cdp.call("Log.enable", {}, sessionId);
    await cdp.call(
        "Emulation.setDeviceMetricsOverride",
        { width, height, deviceScaleFactor: 1, mobile: false },
        sessionId,
    );
    return { targetId, sessionId };
}

/** Runtime.evaluate by value; throws with the page exception text on failure. */
export async function evaluate<T>(
    cdp: Cdp,
    sessionId: string,
    expression: string,
    timeoutMs = 30_000,
): Promise<T> {
    const res = await cdp.call(
        "Runtime.evaluate",
        { expression, returnByValue: true, awaitPromise: true },
        sessionId,
        timeoutMs,
    );
    const exception = res.exceptionDetails as
        | { exception?: { description?: string }; text?: string }
        | undefined;
    if (exception) {
        const text = exception.exception?.description ?? exception.text ?? "page exception";
        throw new Error(`page evaluate failed: ${text}\n  expression: ${expression.slice(0, 200)}`);
    }
    const result = res.result as { value?: unknown } | undefined;
    return result?.value as T;
}
