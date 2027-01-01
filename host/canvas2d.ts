// `canvas_*` imports: the page's 2D contexts, by id (0 is none). Canvases are
// created offscreen with `canvas_create`; sizes, styles, paths, text and raw
// RGBA pixels map 1:1 onto CanvasRenderingContext2D.
// `canvas_upload_texture` draws a canvas into a WebGL texture: the GL layer
// owns texture objects, so the page supplies `uploadTexture` (see `main.ts`).
import { bytes, copyBytes, text, type WasmEnv } from "./bridge";

export interface CanvasEnv {
    uploadTexture?: (canvasId: number, canvas: HTMLCanvasElement, textureId: number) => void;
    /** Notified with each created canvas, by service id (for `dom_canvas_css_size`). */
    onCreate?: (id: number, canvas: HTMLCanvasElement) => void;
    /** The scene canvas: attached canvases join its parent, above it. */
    hostCanvas?: HTMLCanvasElement;
}

const TEXT_ALIGNS = ["left", "center", "right", "start", "end"];
const TEXT_BASELINES = ["alphabetic", "top", "middle", "bottom", "hanging", "ideographic"];

interface CanvasEntry {
    canvas: HTMLCanvasElement;
    /** Made on the first 2D call: a canvas drawn with WebGL (the widget renderer's) never takes one. */
    ctx?: CanvasRenderingContext2D;
}

export function canvasImports(env: WasmEnv & CanvasEnv) {
    const entries: (CanvasEntry | null)[] = [null];
    // Glyph canvases by font image hash, then character and colour.
    const glyphs = new Map<number, Map<number, number>>();
    const glyphKey = (ch: number, rgb: number): number => (ch & 0xff) * 0x1000000 + (rgb & 0xffffff);
    let warnedUpload = false;
    const entry = (id: number): CanvasEntry => {
        const found = entries[id];
        if (!found) throw new Error(`unknown canvas id ${id}`);
        return found;
    };
    const ctx = (id: number): CanvasRenderingContext2D => {
        const found = entry(id);
        if (!found.ctx) {
            const context = found.canvas.getContext("2d");
            if (!context) throw new Error(`2d context unavailable for canvas ${id}`);
            found.ctx = context;
        }
        return found.ctx;
    };

    return {
        canvas_create: (w: number, h: number): number => {
            const canvas = document.createElement("canvas");
            canvas.width = Math.max(0, w);
            canvas.height = Math.max(0, h);
            entries.push({ canvas });
            const id = entries.length - 1;
            env.onCreate?.(id, canvas);
            return id;
        },
        canvas_resize: (id: number, w: number, h: number) => {
            const canvas = entry(id).canvas;
            canvas.width = Math.max(0, w);
            canvas.height = Math.max(0, h);
        },
        canvas_width: (id: number) => entry(id).canvas.width,
        canvas_height: (id: number) => entry(id).canvas.height,
        canvas_set_fill_style: (id: number, ptr: number, len: number) => {
            ctx(id).fillStyle = text(env, ptr, len);
        },
        canvas_set_stroke_style: (id: number, ptr: number, len: number) => {
            ctx(id).strokeStyle = text(env, ptr, len);
        },
        canvas_set_font: (id: number, ptr: number, len: number) => {
            ctx(id).font = text(env, ptr, len);
        },
        canvas_set_text_align: (id: number, align: number) => {
            ctx(id).textAlign = (TEXT_ALIGNS[align] as CanvasTextAlign) ?? "left";
        },
        canvas_set_text_baseline: (id: number, baseline: number) => {
            ctx(id).textBaseline = (TEXT_BASELINES[baseline] as CanvasTextBaseline) ?? "alphabetic";
        },
        canvas_set_line_width: (id: number, width: number) => {
            ctx(id).lineWidth = width;
        },
        canvas_set_global_alpha: (id: number, alpha: number) => {
            ctx(id).globalAlpha = alpha;
        },
        canvas_global_alpha: (id: number) => ctx(id).globalAlpha,
        canvas_set_global_composite_operation: (id: number, ptr: number, len: number) => {
            // An unknown operation name is valid input here: the assignment is ignored.
            ctx(id).globalCompositeOperation = text(env, ptr, len) as GlobalCompositeOperation;
        },
        canvas_set_image_smoothing: (id: number, on: number) => {
            ctx(id).imageSmoothingEnabled = on !== 0;
        },
        canvas_image_smoothing: (id: number) => (ctx(id).imageSmoothingEnabled ? 1 : 0),
        canvas_set_image_smoothing_quality: (id: number, ptr: number, len: number) => {
            const quality = text(env, ptr, len);
            if (quality === "low" || quality === "medium" || quality === "high") {
                ctx(id).imageSmoothingQuality = quality;
            }
        },
        canvas_fill_gradient_rect: (id: number, x: number, y: number, w: number, h: number, startColor: number, endColor: number) => {
            // Mirrors the login renderer's drawGradientRect: a vertical
            // gradient from (x, y) to (x, y + h), left as the fill style.
            const context = ctx(id);
            const gradient = context.createLinearGradient(x, y, x, y + h);
            const hex = (color: number): string => `#${(color & 0xffffff).toString(16).padStart(6, "0")}`;
            gradient.addColorStop(0, hex(startColor));
            gradient.addColorStop(1, hex(endColor));
            context.fillStyle = gradient;
            context.fillRect(x, y, w, h);
        },
        canvas_attach: (id: number) => {
            const canvas = entry(id).canvas;
            canvas.style.position = "absolute";
            canvas.style.inset = "0";
            canvas.style.width = "100%";
            canvas.style.height = "100%";
            canvas.style.pointerEvents = "none";
            canvas.style.background = "transparent";
            canvas.style.display = "";
            const parent = env.hostCanvas?.parentElement ?? document.body;
            if (parent && canvas.parentElement !== parent) parent.appendChild(canvas);
        },
        canvas_detach: (id: number) => {
            entry(id).canvas.remove();
        },
        canvas_set_visible: (id: number, on: number) => {
            entry(id).canvas.style.display = on !== 0 ? "" : "none";
        },
        canvas_set_line_dash: (id: number, ptr: number, len: number) => {
            const dash = new Float64Array(env.memory(), ptr >>> 0, len >>> 0);
            ctx(id).setLineDash(Array.from(dash));
        },
        canvas_save: (id: number) => ctx(id).save(),
        canvas_restore: (id: number) => ctx(id).restore(),
        canvas_translate: (id: number, x: number, y: number) => ctx(id).translate(x, y),
        canvas_rotate: (id: number, radians: number) => ctx(id).rotate(radians),
        canvas_scale: (id: number, x: number, y: number) => ctx(id).scale(x, y),
        canvas_set_transform: (id: number, a: number, b: number, c: number, d: number, e: number, f: number) =>
            ctx(id).setTransform(a, b, c, d, e, f),
        canvas_begin_path: (id: number) => ctx(id).beginPath(),
        canvas_move_to: (id: number, x: number, y: number) => ctx(id).moveTo(x, y),
        canvas_line_to: (id: number, x: number, y: number) => ctx(id).lineTo(x, y),
        canvas_close_path: (id: number) => ctx(id).closePath(),
        canvas_path_rect: (id: number, x: number, y: number, w: number, h: number) => ctx(id).rect(x, y, w, h),
        canvas_path_arc: (id: number, x: number, y: number, r: number, start: number, end: number) =>
            ctx(id).arc(x, y, r, start, end),
        canvas_fill_path: (id: number) => ctx(id).fill(),
        canvas_stroke_path: (id: number) => ctx(id).stroke(),
        canvas_clip: (id: number) => ctx(id).clip(),
        canvas_fill_rect: (id: number, x: number, y: number, w: number, h: number) => ctx(id).fillRect(x, y, w, h),
        canvas_clear_rect: (id: number, x: number, y: number, w: number, h: number) => ctx(id).clearRect(x, y, w, h),
        canvas_stroke_rect: (id: number, x: number, y: number, w: number, h: number) => ctx(id).strokeRect(x, y, w, h),
        canvas_fill_text: (id: number, ptr: number, len: number, x: number, y: number) =>
            ctx(id).fillText(text(env, ptr, len), x, y),
        canvas_stroke_text: (id: number, ptr: number, len: number, x: number, y: number) =>
            ctx(id).strokeText(text(env, ptr, len), x, y),
        canvas_measure_text: (id: number, ptr: number, len: number) =>
            ctx(id).measureText(text(env, ptr, len)).width,
        canvas_draw_image: (
            id: number, src: number,
            sx: number, sy: number, sw: number, sh: number,
            dx: number, dy: number, dw: number, dh: number,
        ) => ctx(id).drawImage(entry(src).canvas, sx, sy, sw, sh, dx, dy, dw, dh),
        canvas_create_image_data: (id: number, w: number, h: number, outPtr: number, outLen: number) => {
            const out = bytes(env, outPtr, outLen);
            out.fill(0);
            try {
                const data = ctx(id).createImageData(Math.max(0, w), Math.max(0, h));
                out.set(data.data.subarray(0, outLen));
            } catch {
                // Caller asked for a size the context rejects; zeros stand.
            }
        },
        canvas_get_image_data: (id: number, x: number, y: number, w: number, h: number, outPtr: number, outLen: number) => {
            const out = bytes(env, outPtr, outLen);
            out.fill(0);
            try {
                const data = ctx(id).getImageData(x, y, w, h);
                out.set(data.data.subarray(0, outLen));
            } catch {
                // Out-of-bounds reads return zeros, like a cleared region.
            }
        },
        canvas_put_image_data: (id: number, w: number, h: number, ptr: number, len: number, dx: number, dy: number) => {
            const rgba = copyBytes(env, ptr, len);
            const clamped = new Uint8ClampedArray(Math.max(0, w) * Math.max(0, h) * 4);
            clamped.set(rgba.subarray(0, clamped.length));
            ctx(id).putImageData(new ImageData(clamped, Math.max(0, w), Math.max(0, h)), dx, dy);
        },
        canvas_cached_glyph: (font: number, ch: number, rgb: number): number =>
            glyphs.get(font >>> 0)?.get(glyphKey(ch, rgb)) ?? 0,
        canvas_cache_glyph: (font: number, ch: number, rgb: number, canvas: number) => {
            let byGlyph = glyphs.get(font >>> 0);
            if (!byGlyph) glyphs.set(font >>> 0, (byGlyph = new Map()));
            byGlyph.set(glyphKey(ch, rgb), canvas >>> 0);
        },
        canvas_upload_texture: (canvasId: number, textureId: number) => {
            if (env.uploadTexture) {
                env.uploadTexture(canvasId, entry(canvasId).canvas, textureId);
            } else if (!warnedUpload) {
                warnedUpload = true;
                console.warn("[tsps] canvas_upload_texture: no GL texture hook wired");
            }
        },
    };
}
