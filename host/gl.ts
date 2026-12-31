// Implements the `gl_*` imports of main.wasm on the page's two WebGL2 contexts.
export function glImports(canvases: { scene: HTMLCanvasElement; ui: HTMLCanvasElement }) {
    const contexts = [canvases.scene, canvases.ui].map((c) => {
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
