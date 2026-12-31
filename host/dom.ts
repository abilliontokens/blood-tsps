// `dom_*` imports: cursor, title, links, fullscreen, pointer lock, vibration,
// the mobile keyboard input (#kb) and the clipboard.
import { text, type WasmEnv } from "./bridge";

const CURSORS = ["default", "pointer", "text", "none", "grab", "grabbing", "move", "wait"];

export interface DomEnv {
    canvas: HTMLCanvasElement;
}

export function domImports(env: WasmEnv & DomEnv) {
    const keyboard = () => document.getElementById("kb") as HTMLInputElement | null;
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
    };
}
