// `dom_*` imports: cursor, title, links, fullscreen, pointer lock, vibration,
// the mobile keyboard input (#kb) and the clipboard.
import { bytes, text, writeDoubles, type WasmEnv } from "./bridge";
import { showTrapScreen } from "./trap";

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
    // The mobile-login hidden input is the shared #kb element (static in
    // index.html, wired in main.ts). Only an element created here, because
    // #kb was absent, is removed again on destroy.
    let createdMobileLoginInput = false;
    const ensureMobileLoginInput = (): HTMLInputElement | null => {
        const existing = keyboard();
        if (existing) return existing;
        if (typeof document === "undefined" || !document.body) return null;
        const input = document.createElement("input");
        input.id = "kb";
        input.type = "text";
        input.autocomplete = "off";
        input.autocapitalize = "none";
        input.setAttribute("autocorrect", "off");
        input.spellcheck = false;
        input.inputMode = "email";
        (input as HTMLInputElement & { enterKeyHint?: string }).enterKeyHint = "next";
        input.tabIndex = -1;
        input.style.position = "fixed";
        input.style.width = "16px";
        input.style.height = "16px";
        input.style.opacity = "0";
        input.style.pointerEvents = "none";
        input.style.border = "0";
        input.style.margin = "0";
        input.style.padding = "0";
        input.style.background = "transparent";
        input.style.color = "transparent";
        input.style.caretColor = "transparent";
        input.style.fontSize = "16px";
        document.body.appendChild(input);
        createdMobileLoginInput = true;
        return input;
    };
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
    // The iOS switch-label tick: WebKit plays a click when a switch checkbox
    // is toggled through its label (game/input/Haptics.ts).
    let switchLabel: HTMLLabelElement | null = null;
    const iosTick = (): boolean => {
        if (!document.body) return false;
        if (!switchLabel) {
            const label = document.createElement("label");
            const input = document.createElement("input");
            input.type = "checkbox";
            input.setAttribute("switch", "");
            input.setAttribute("aria-hidden", "true");
            input.tabIndex = -1;
            label.style.display = "none";
            label.appendChild(input);
            document.body.appendChild(label);
            switchLabel = label;
        }
        switchLabel.click();
        return true;
    };
    // The Auto GPU probe (game/performance/PerformancePolicy.ts): a fixed
    // 512x512 fill workload; milliseconds per batch, or -1 without WebGL2.
    // Computed once: the result is a stable device fact.
    let gpuProbeCache: number | null = null;
    const gpuProbeMs = (): number => {
        if (gpuProbeCache !== null) return gpuProbeCache;
        let result = -1;
        try {
            const canvas = document.createElement("canvas");
            canvas.width = 512;
            canvas.height = 512;
            const gl = canvas.getContext("webgl2", {
                alpha: false,
                antialias: false,
                depth: false,
                stencil: false,
            });
            if (gl) {
                const compile = (type: number, source: string): WebGLShader => {
                    const shader = gl.createShader(type);
                    if (!shader) throw new Error("shader");
                    gl.shaderSource(shader, source);
                    gl.compileShader(shader);
                    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error("compile");
                    return shader;
                };
                const program = gl.createProgram();
                if (!program) throw new Error("program");
                gl.attachShader(program, compile(gl.VERTEX_SHADER, `#version 300 es
                    layout(location=0) in vec2 p;
                    void main(){ gl_Position = vec4(p, 0.0, 1.0); }`));
                gl.attachShader(program, compile(gl.FRAGMENT_SHADER, `#version 300 es
                    precision mediump float;
                    out vec4 c;
                    void main(){
                        vec2 p = gl_FragCoord.xy / 512.0;
                        vec3 v = vec3(p, 0.5);
                        for (int i = 0; i < 48; i++) { v = fract(v * 1.234 + vec3(0.1, 0.2, 0.3)); }
                        c = vec4(v, 1.0);
                    }`));
                gl.linkProgram(program);
                if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error("link");
                gl.useProgram(program);
                const buffer = gl.createBuffer();
                gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
                gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
                gl.enableVertexAttribArray(0);
                gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
                gl.viewport(0, 0, 512, 512);
                const fence = (): void => {
                    gl.finish();
                    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
                };
                const drawBatch = (count: number): void => {
                    for (let i = 0; i < count; i++) gl.drawArrays(gl.TRIANGLES, 0, 3);
                };
                drawBatch(2);
                fence();
                const samples: number[] = [];
                for (let round = 0; round < 4; round++) {
                    const start = performance.now();
                    drawBatch(4);
                    fence();
                    samples.push((performance.now() - start) / 4);
                }
                const measured = samples.length > 1 ? samples.slice(1) : samples;
                const sorted = [...measured].sort((a, b) => a - b);
                result = sorted[Math.floor(sorted.length / 2)];
            }
        } catch {
            result = -1;
        }
        gpuProbeCache = result;
        return result;
    };
    const forcedLandscapeSize = (): number[] => {
        const root = document.documentElement;
        if (root?.dataset?.iosSafariForceLandscape !== "1") return [];
        const w = Number.parseFloat(root.style.getPropertyValue("--ios-safari-landscape-w"));
        const h = Number.parseFloat(root.style.getPropertyValue("--ios-safari-landscape-h"));
        if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return [];
        return [w, h];
    };
    // Each size costs a layout read, and a frame asks several times: kept until the wasm call returns.
    const cssSizes = new Map<number, number[]>();
    const canvasCssSize = (id: number): number[] => {
        // Id 0 is the page's main (scene) canvas, which is never registered
        // as a created canvas; the original reads its client box directly.
        const canvas = env.canvasById?.(id) ?? (id === 0 ? env.canvas : undefined);
        if (!canvas) return [0, 0];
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
        return [w > 0 ? w : 0, h > 0 ? h : 0];
    };
    return {
        dom_set_cursor: (kind: number) => {
            env.canvas.style.cursor = CURSORS[kind] ?? "default";
        },
        dom_set_title: (ptr: number, len: number) => {
            document.title = text(env, ptr, len);
        },
        dom_show_fatal: (ptr: number, len: number) => {
            showTrapScreen(text(env, ptr, len));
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
        dom_focus_scene_canvas: () => {
            env.canvas.focus({ preventScroll: true });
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
            let size = cssSizes.get(id);
            if (!size) {
                size = canvasCssSize(id);
                if (cssSizes.size === 0) queueMicrotask(() => cssSizes.clear());
                cssSizes.set(id, size);
            }
            return writeDoubles(env, outPtr, outLen, size);
        },
        dom_webgl2_supported: () => (webgl2Supported() ? 1 : 0),
        dom_pulse_haptic: (ms: number): number => {
            try {
                if (typeof navigator.vibrate === "function") return navigator.vibrate(ms) ? 1 : 0;
                return iosTick() ? 1 : 0;
            } catch {
                return 0;
            }
        },
        dom_hardware_concurrency: () => {
            const cores = navigator.hardwareConcurrency;
            return typeof cores === "number" && Number.isFinite(cores) && cores > 0 ? Math.floor(cores) : -1;
        },
        dom_device_memory_gb: () => {
            const memory = (navigator as Navigator & { deviceMemory?: unknown }).deviceMemory;
            return typeof memory === "number" && Number.isFinite(memory) ? memory : -1;
        },
        dom_gpu_probe_ms: () => gpuProbeMs(),
        dom_set_keyboard_field: (ptr: number, len: number, caret: number) => {
            const input = keyboard();
            if (!input) return;
            input.value = text(env, ptr, len);
            if (caret >= 0) {
                try {
                    input.setSelectionRange(caret, caret);
                } catch {
                    // The field rejects a caret outside its text; leave it be.
                }
            }
        },
        dom_pointer_lock_active: () => (document.pointerLockElement === env.canvas ? 1 : 0),
        dom_page_hostname: (outPtr: number, outLen: number) =>
            writeText(outPtr, outLen, location.hostname ?? ""),
        dom_origin: (outPtr: number, outLen: number) =>
            writeText(outPtr, outLen, location.origin ?? ""),
        dom_delete_url_params: (ptr: number, len: number) => {
            const names = text(env, ptr, len)
                .split(/[\n,]+/)
                .map((name) => name.trim())
                .filter((name) => name.length > 0);
            if (names.length === 0) return;
            const url = new URL(location.href);
            for (const name of names) url.searchParams.delete(name);
            history.replaceState({}, "", url);
        },
        dom_visual_viewport: (outPtr: number, outLen: number) => {
            const vv = window.visualViewport;
            return writeDoubles(env, outPtr, outLen, vv ? [vv.width, vv.height, vv.offsetLeft, vv.offsetTop] : []);
        },
        dom_canvas_rect: (outPtr: number, outLen: number) => {
            const rect = env.canvas.getBoundingClientRect();
            return writeDoubles(env, outPtr, outLen, [rect.left, rect.top, rect.width, rect.height]);
        },
        dom_set_image_rendering: (ptr: number, len: number) => {
            env.canvas.style.imageRendering = text(env, ptr, len);
        },
        dom_gamepad_state: (index: number, outPtr: number, outLen: number) => {
            let gamepads: (Gamepad | null)[] | null = null;
            try {
                gamepads = typeof navigator.getGamepads === "function" ? navigator.getGamepads() : null;
            } catch {
                return -1;
            }
            const gamepad = gamepads && index >= 0 ? gamepads[index] : null;
            if (!gamepad) return -1;
            const values: number[] = [
                gamepad.connected ? 1 : 0,
                gamepad.mapping === "standard" ? 0 : gamepad.mapping === "" ? 1 : 2,
                gamepad.buttons.length,
                gamepad.axes.length,
            ];
            for (const button of gamepad.buttons) {
                values.push(button.pressed ? 1 : 0, button.value);
            }
            for (const axis of gamepad.axes) {
                values.push(axis);
            }
            return writeDoubles(env, outPtr, outLen, values);
        },
        dom_mobile_login_input_exists: () => (keyboard() ? 1 : 0),
        dom_mobile_login_input_ensure: () => (ensureMobileLoginInput() ? 1 : 0),
        dom_mobile_login_input_destroy: () => {
            const input = keyboard();
            if (!input) return;
            input.blur();
            if (createdMobileLoginInput) {
                try {
                    input.remove();
                } catch {}
                createdMobileLoginInput = false;
            }
        },
        dom_mobile_login_input_set_position: (leftPtr: number, leftLen: number, topPtr: number, topLen: number) => {
            const input = keyboard();
            if (!input) return;
            input.style.left = text(env, leftPtr, leftLen);
            input.style.top = text(env, topPtr, topLen);
            input.style.transform = "translate(-50%, -50%)";
        },
        dom_mobile_login_input_focused: () => {
            const input = keyboard();
            return input && document.activeElement === input ? 1 : 0;
        },
        dom_mobile_login_input_focus: () => {
            const input = keyboard();
            if (!input) return;
            try {
                input.focus({ preventScroll: true });
            } catch {
                try {
                    input.focus();
                } catch {}
            }
            try {
                const end = input.value.length;
                input.setSelectionRange(end, end);
            } catch {}
        },
        dom_mobile_login_input_blur: () => {
            keyboard()?.blur();
        },
        dom_mobile_login_input_value: (outPtr: number, outLen: number) =>
            writeText(outPtr, outLen, keyboard()?.value ?? ""),
        dom_mobile_login_input_set_value: (ptr: number, len: number) => {
            const input = keyboard();
            if (input) input.value = text(env, ptr, len);
        },
        dom_mobile_login_input_set_type: (password: number, textMode: number) => {
            const input = keyboard();
            if (!input) return;
            input.type = password ? "password" : "text";
            input.inputMode = textMode ? "text" : "email";
            (input as HTMLInputElement & { enterKeyHint?: string }).enterKeyHint = textMode ? "go" : "next";
        },
        css_set_var: (namePtr: number, nameLen: number, valuePtr: number, valueLen: number) => {
            cssSizes.clear();
            document.documentElement.style.setProperty(text(env, namePtr, nameLen), text(env, valuePtr, valueLen));
        },
        css_remove_var: (namePtr: number, nameLen: number) => {
            cssSizes.clear();
            document.documentElement.style.removeProperty(text(env, namePtr, nameLen));
        },
        css_dataset_get: (keyPtr: number, keyLen: number, outPtr: number, outLen: number) =>
            writeText(outPtr, outLen, document.documentElement.dataset[text(env, keyPtr, keyLen)] ?? ""),
        css_dataset_set: (keyPtr: number, keyLen: number, valuePtr: number, valueLen: number) => {
            cssSizes.clear();
            document.documentElement.dataset[text(env, keyPtr, keyLen)] = text(env, valuePtr, valueLen);
        },
        css_dataset_delete: (keyPtr: number, keyLen: number) => {
            delete document.documentElement.dataset[text(env, keyPtr, keyLen)];
        },
    };
}
