// `http_*` and `img_*` imports over fetch and canvas image decoding.
// Failures report status 0 (http) or 0x0 (image) through the bridge.
import { copyBytes, empty, text, type HostBridge, type WasmEnv } from "./bridge";

async function request(
    bridge: HostBridge,
    req: number,
    run: (signal: AbortSignal) => Promise<Response>,
    timeoutMs: number,
): Promise<void> {
    // Dispatch on a fresh macrotask: a request started inside a long
    // synchronous wasm call (boot takes seconds here) otherwise sits in
    // the renderer queue behind the blocked main thread while its
    // timeout burns, and the overdue abort kills it as it dispatches.
    const deferred = Promise.withResolvers<void>();
    setTimeout(deferred.resolve, 0);
    await deferred.promise;
    const controller = new AbortController();
    let timer: number | undefined;
    if (timeoutMs > 0) {
        timer = setTimeout(() => controller.abort(), timeoutMs);
    }
    try {
        const response = await run(controller.signal);
        bridge.httpDone(req, response.status, new Uint8Array(await response.arrayBuffer()));
    } catch {
        bridge.httpDone(req, 0, empty());
    } finally {
        clearTimeout(timer);
    }
}

function imageType(data: Uint8Array): string {
    if (data[0] === 0x89 && data[1] === 0x50) return "image/png";
    if (data[0] === 0xff && data[1] === 0xd8) return "image/jpeg";
    if (data[0] === 0x47 && data[1] === 0x49) return "image/gif";
    if (data[0] === 0x52 && data[1] === 0x49) return "image/webp";
    return "image/png";
}

export function httpImports(env: WasmEnv, bridge: HostBridge) {
    return {
        http_get: (req: number, urlPtr: number, urlLen: number, timeoutMs: number) => {
            const url = text(env, urlPtr, urlLen);
            void request(bridge, req, (signal) => fetch(url, { signal }), timeoutMs);
        },
        http_post: (req: number, urlPtr: number, urlLen: number, bodyPtr: number, bodyLen: number, timeoutMs: number) => {
            const url = text(env, urlPtr, urlLen);
            const body = copyBytes(env, bodyPtr, bodyLen);
            void request(
                bridge,
                req,
                (signal) => fetch(url, { method: "POST", body, signal }),
                timeoutMs,
            );
        },
        // Headers cross as "Name: value" lines joined by '\n'.
        http_post_headers: (
            req: number,
            urlPtr: number,
            urlLen: number,
            bodyPtr: number,
            bodyLen: number,
            headersPtr: number,
            headersLen: number,
            timeoutMs: number,
        ) => {
            const url = text(env, urlPtr, urlLen);
            const body = copyBytes(env, bodyPtr, bodyLen);
            const headers: Record<string, string> = {};
            for (const line of text(env, headersPtr, headersLen).split("\n")) {
                const colon = line.indexOf(":");
                if (colon > 0) headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
            }
            void request(
                bridge,
                req,
                (signal) => fetch(url, { method: "POST", body, headers, signal }),
                timeoutMs,
            );
        },
        img_decode: (req: number, ptr: number, len: number) => {
            const data = copyBytes(env, ptr, len);
            const finish = (w: number, h: number, rgba: Uint8Array) =>
                bridge.imageDone(req, w, h, rgba);
            const fail = () => finish(0, 0, empty());
            // A `data:` URL is already an image source (the Blood caller may
            // hand us the URL text instead of decoded bytes).
            const isDataUrl =
                data.length >= 5 && data[0] === 0x64 && data[1] === 0x61 && data[2] === 0x74 && data[3] === 0x61 && data[4] === 0x3a;
            const url = isDataUrl
                ? ""
                : URL.createObjectURL(new Blob([data.buffer as ArrayBuffer], { type: imageType(data) }));
            const img = new Image();
            img.onload = () => {
                if (url) URL.revokeObjectURL(url);
                try {
                    const canvas = document.createElement("canvas");
                    canvas.width = img.naturalWidth;
                    canvas.height = img.naturalHeight;
                    const ctx = canvas.getContext("2d");
                    if (!ctx) return fail();
                    ctx.drawImage(img, 0, 0);
                    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
                    finish(canvas.width, canvas.height, new Uint8Array(pixels.data));
                } catch {
                    fail();
                }
            };
            img.onerror = () => {
                if (url) URL.revokeObjectURL(url);
                fail();
            };
            img.src = isDataUrl ? text(env, ptr, len) : url;
        },
    };
}
