// `dom_*` imports: cursor, title, links, fullscreen, pointer lock, vibration,
// the mobile keyboard input (#kb) and the clipboard.
import { bytes, text, writeDoubles, type WasmEnv } from "./bridge";

const CURSORS = ["default", "pointer", "text", "none", "grab", "grabbing", "move", "wait"];

export interface DomEnv {
    canvas: HTMLCanvasElement;
    /** Canvas elements created through `host.Canvas2d`, by service id. */
    canvasById?: (id: number) => HTMLCanvasElement | undefined;
}

const encoder = new TextEncoder();

function readInsetPx(value: string): number {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export function domImports(env: WasmEnv & DomEnv) {
    const keyboard = () => document.getElementById("kb") as HTMLInputElement | null;
    const writeText = (ptr: number, len: number, value: string): number => {
        const data = encoder.encode(value);
        bytes(env, ptr, len).set(data.subarray(0, len));
        return data.length;
    };
    let webgl2Cache: boolean | null = null;
    const webgl2Supported = (): boolean => {
        if (webgl2Cache === null) {
            try {
                webgl2Cache = !!document.createElement("canvas").getContext("webgl2");
            } catch {
                webgl2Cache = false;
            }
        }
        return webgl2Cache;
    };
    let safeAreaProbe: HTMLDivElement | null = null;
    let safeAreaCache: number[] = [0, 0, 0, 0];
    let safeAreaCacheKey = "";
    const safeAreaInsets = (): number[] => {
        const vv = window.visualViewport;
        const key = vv
            ? `${window.innerWidth}:${window.innerHeight}:${vv.width}:${vv.height}:${vv.offsetLeft}:${vv.offsetTop}`
            : `${window.innerWidth}:${window.innerHeight}:novp`;
        if (key === safeAreaCacheKey) return safeAreaCache;
        safeAreaCacheKey = key;
        if (!safeAreaProbe?.isConnected) {
            const parent = document.body || document.documentElement;
            if (!parent) return safeAreaCache;
            const probe = document.createElement("div");
            probe.style.position = "fixed";
            probe.style.inset = "0";
            probe.style.width = "0";
            probe.style.height = "0";
            probe.style.visibility = "hidden";
            probe.style.pointerEvents = "none";
            probe.style.paddingTop = "env(safe-area-inset-top)";
            probe.style.paddingRight = "env(safe-area-inset-right)";
            probe.style.paddingBottom = "env(safe-area-inset-bottom)";
            probe.style.paddingLeft = "env(safe-area-inset-left)";
            parent.appendChild(probe);
            safeAreaProbe = probe;
        }
        const style = window.getComputedStyle(safeAreaProbe);
        safeAreaCache = [
            readInsetPx(style.paddingTop),
            readInsetPx(style.paddingRight),
            readInsetPx(style.paddingBottom),
            readInsetPx(style.paddingLeft),
        ];
        return safeAreaCache;
    };
    const forcedLandscapeSize = (): number[] => {
        const root = document.documentElement;
        if (root?.dataset?.iosSafariForceLandscape !== "1") return [];
        const w = Number.parseFloat(root.style.getPropertyValue("--ios-safari-landscape-w"));
        const h = Number.parseFloat(root.style.getPropertyValue("--ios-safari-landscape-h"));
        if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return [];
        return [w, h];
    };
    return {
        dom_set_cursor: (kind: number) => {
            env.canvas.style.cursor = CURSORS[kind] ?? "default";
        },
        dom_set_title: (ptr: number, len: number) => {
            document.title = text(env, ptr, len);
        },
        dom_open_link: (ptr: number, len: number) => {
            window.open(text(env, ptr, len), "_blank", "noopener");
        },
        dom_vibrate: (ms: number) => {
            navigator.vibrate?.(ms);
        },
        dom_set_fullscreen: (on: number) => {
            if (on) void document.documentElement.requestFullscreen?.().catch(() => {});
            else if (document.fullscreenElement) void document.exitFullscreen?.().catch(() => {});
        },
        dom_pointer_lock: (on: number) => {
            if (on) env.canvas.requestPointerLock?.();
            else document.exitPointerLock?.();
        },
        dom_show_keyboard: (on: number) => {
            const input = keyboard();
            if (!input) return;
            if (on) input.focus({ preventScroll: true });
            else input.blur();
        },
        dom_copy_text: (ptr: number, len: number) => {
            void navigator.clipboard?.writeText(text(env, ptr, len)).catch(() => {});
        },
        dom_user_agent: (outPtr: number, outLen: number) =>
            writeText(outPtr, outLen, navigator.userAgent ?? ""),
        dom_max_touch_points: () => navigator.maxTouchPoints ?? 0,
        dom_has_touch_start: () => ("ontouchstart" in document.documentElement ? 1 : 0),
        dom_url_param: (namePtr: number, nameLen: number, outPtr: number, outLen: number) =>
            writeText(outPtr, outLen, new URLSearchParams(location.search).get(text(env, namePtr, nameLen)) ?? ""),
        dom_url_param_present: (namePtr: number, nameLen: number) =>
            new URLSearchParams(location.search).has(text(env, namePtr, nameLen)) ? 1 : 0,
        dom_match_media: (ptr: number, len: number) =>
            typeof window.matchMedia === "function" && window.matchMedia(text(env, ptr, len)).matches ? 1 : 0,
        dom_standalone: () => {
            const nav = navigator as Navigator & { standalone?: boolean };
            const media = typeof window.matchMedia === "function" && window.matchMedia("(display-mode: standalone)").matches;
            return media || nav.standalone === true ? 1 : 0;
        },
        dom_editable_focused: () => {
            const el = document.activeElement as HTMLElement | null;
            if (!el) return 0;
            const tag = el.tagName;
            return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable === true ? 1 : 0;
        },
        dom_mobile_chat_focused: () =>
            (document.activeElement as HTMLElement | null)?.dataset.mobileChatInput === "true" ? 1 : 0,
        dom_safe_area_insets: (outPtr: number, outLen: number) =>
            writeDoubles(env, outPtr, outLen, safeAreaInsets()),
        dom_viewport_size: (outPtr: number, outLen: number) => {
            const vv = window.visualViewport;
            return writeDoubles(env, outPtr, outLen, vv ? [vv.width, vv.height] : [window.innerWidth, window.innerHeight]);
        },
        dom_forced_landscape_size: (outPtr: number, outLen: number) =>
            writeDoubles(env, outPtr, outLen, forcedLandscapeSize()),
        dom_ios_safari_rotated: () => (document.querySelector(".ios-safari-force-landscape-rotated") ? 1 : 0),
        dom_canvas_css_size: (id: number, outPtr: number, outLen: number) => {
            const canvas = env.canvasById?.(id);
            if (!canvas) return writeDoubles(env, outPtr, outLen, [0, 0]);
            const clientW = canvas.clientWidth || canvas.offsetWidth;
            const clientH = canvas.clientHeight || canvas.offsetHeight;
            let rectW = 0;
            let rectH = 0;
            try {
                const rect = canvas.getBoundingClientRect();
                rectW = Number.isFinite(rect.width) ? rect.width : 0;
                rectH = Number.isFinite(rect.height) ? rect.height : 0;
            } catch {}
            const preferClient = !!document.documentElement?.dataset?.iosSafariForceLandscape;
            const w = preferClient ? (clientW > 0 ? clientW : rectW) : rectW > 0 ? rectW : clientW;
            const h = preferClient ? (clientH > 0 ? clientH : rectH) : rectH > 0 ? rectH : clientH;
            return writeDoubles(env, outPtr, outLen, [w > 0 ? w : 0, h > 0 ? h : 0]);
        },
        dom_webgl2_supported: () => (webgl2Supported() ? 1 : 0),
    };
}
