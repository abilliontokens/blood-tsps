// Implements the `gl_*` imports of main.wasm on the page's two WebGL2 contexts.

/** What the GL imports need from the page. `memory` is main.wasm's linear memory; `blob` is a kept worker result. */
export interface GlEnv {
    canvases: { scene: HTMLCanvasElement; ui: HTMLCanvasElement };
    memory: () => ArrayBuffer;
    blob: (id: number) => Uint8Array;
}

export function glImports(env: GlEnv) {
    const contexts = [env.canvases.scene, env.canvases.ui].map((c) => {
        const gl = c.getContext("webgl2");
        if (!gl) throw new Error("WebGL2 is not available");
        return gl;
    });
    let gl = contexts[0];
    return {
        gl_use_context: (ctx: number) => {
            gl = contexts[ctx];
        },
        gl_clear_color: (r: number, g: number, b: number, a: number) => gl.clearColor(r, g, b, a),
        gl_clear: (mask: number) => gl.clear(mask >>> 0),
    };
}
