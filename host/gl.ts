// Implements the `gl_*` imports of main.wasm: the scene canvas's WebGL2 context,
// plus one per offscreen canvas Blood draws on (the widget renderer's).

/** What the GL imports need from the page. `memory` is main.wasm's linear memory;
 * `blob` is a kept worker result. `imageSource` resolves a canvas/image id for
 * `tex_image_2d_canvas` uploads (wired by the Canvas2d host code). */
export interface GlEnv {
    canvases: { scene: HTMLCanvasElement };
    memory: () => ArrayBuffer;
    blob: (id: number) => Uint8Array;
    imageSource?: (id: number) => TexImageSource;
}

// Every `gl_*` import crosses the wasm boundary as JS numbers (i32/f32/f64
// parameters and i32 returns; slices arrive as pointer/length number pairs).
export function glImports(env: GlEnv): Record<string, (...args: number[]) => number | void> {
    // As the original's createApp: the canvas only receives the composited frame
    // texture and 2D overlays. Depth and MSAA live on the offscreen scene target.
    const sceneGl = env.canvases.scene.getContext("webgl2", { antialias: false, depth: false });
    if (!sceneGl) throw new Error("WebGL2 is not available");
    // Keyed by canvas2d id; 0 is the scene canvas.
    const contexts = new Map<number, WebGL2RenderingContext>([[0, sceneGl]]);
    let ctx = 0;
    let gl: WebGL2RenderingContext = sceneGl;
    // Capability state per context, so redundant enable/disable calls (the
    // port toggles caps around every pass) never reach GL. Every cap change
    // funnels through these imports, so the sets stay truthful; a fresh
    // context starts with every capability disabled, as GL specifies.
    // Context ids are canvas2d ids (small sequential ints), so per-context
    // state lives in arrays indexed by id: these lookups run on every
    // enable/disable/bind call, hundreds per frame.
    const enabledCaps: Array<Set<number>> = [new Set<number>()];
    const capsFor = (id: number): Set<number> => {
        let s = enabledCaps[id];
        if (!s) {
            s = new Set<number>();
            enabledCaps[id] = s;
        }
        return s;
    };
    // Currently bound buffer (Blood id) per context and bind target, so a
    // rebind of what is already bound never reaches GL. The ARRAY_BUFFER
    // binding is context-global; the ELEMENT_ARRAY_BUFFER binding is
    // per-vertex-array state, so a VAO switch invalidates that entry.
    const boundBuffers: Array<Map<number, number>> = [];
    const buffersFor = (id: number): Map<number, number> => {
        let m = boundBuffers[id];
        if (!m) {
            m = new Map<number, number>();
            boundBuffers[id] = m;
        }
        return m;
    };

    // Views over wasm memory are created per call: memory can grow between calls.
    // The buffer is cached and refreshed when growth detaches it (byteLength 0).
    let memCache: ArrayBuffer | null = null;
    const mem = (): ArrayBuffer => {
        if (!memCache || memCache.byteLength === 0) memCache = env.memory();
        return memCache;
    };
    const u8v = (ptr: number, len: number) => new Uint8Array(mem(), ptr, len);
    const i16v = (ptr: number, len: number) => new Int16Array(mem(), ptr, len);
    const u16v = (ptr: number, len: number) => new Uint16Array(mem(), ptr, len);
    const i32v = (ptr: number, len: number) => new Int32Array(mem(), ptr, len);
    const u32v = (ptr: number, len: number) => new Uint32Array(mem(), ptr, len);
    const f32v = (ptr: number, len: number) => new Float32Array(mem(), ptr, len);
    const dec = new TextDecoder();
    const enc = new TextEncoder();
    const str = (ptr: number, len: number) => dec.decode(u8v(ptr, len));
    const writeText = (ptr: number, len: number, text: string) => {
        const bytes = enc.encode(text);
        u8v(ptr, len).set(bytes.subarray(0, len));
        return Math.min(bytes.length, len);
    };
    const paramNum = (v: unknown): number => (typeof v === "boolean" ? (v ? 1 : 0) : typeof v === "number" ? v | 0 : 0);

    // GL object tables keyed by Blood id. Ids come from one sequential
    // counter, so plain arrays indexed by id beat Map hashing on the hot
    // bind/uniform paths; the Map-shaped surface keeps call sites unchanged.
    class IdTable<T> {
        private items: Array<T | undefined> = [];
        get(id: number): T | undefined { return this.items[id]; }
        set(id: number, value: T): void { this.items[id] = value; }
        delete(id: number): void { this.items[id] = undefined; }
    }
    const programs = new IdTable<WebGLProgram>();
    const shaders = new IdTable<WebGLShader>();
    const buffers = new IdTable<WebGLBuffer>();
    const vertexArrays = new IdTable<WebGLVertexArrayObject>();
    const textures = new IdTable<WebGLTexture>();
    const framebuffers = new IdTable<WebGLFramebuffer>();
    const renderbuffers = new IdTable<WebGLRenderbuffer>();
    const queries = new IdTable<WebGLQuery>();
    let nextId = 1;
    const addId = <T,>(table: IdTable<T>, obj: T | null) => {
        if (!obj) return 0;
        const id = nextId++;
        table.set(id, obj);
        return id;
    };
    const locations = new IdTable<WebGLUniformLocation>();
    const locationByKey = new Map<string, number>();
    const uniformLocation = (program: WebGLProgram | null, programId: number, name: string) => {
        const key = programId + ":" + name;
        const existing = locationByKey.get(key);
        if (existing !== undefined) return existing;
        const loc = gl.getUniformLocation(program as WebGLProgram, name);
        if (!loc) return 0;
        const id = nextId++;
        locations.set(id, loc);
        locationByKey.set(key, id);
        return id;
    };
    const locOf = (id: number) => (id === 0 ? null : locations.get(id) ?? null);
    const blobBytes = (id: number, offset: number, len: number) => env.blob(id).subarray(offset, offset + len);
    // WebGL requires the ArrayBufferView constructor to match the GL type
    // exactly (BYTE needs Int8Array, HALF_FLOAT needs Uint16Array, ...).
    const typeCtors: Record<
        number,
        {
            new (length: number): ArrayBufferView & { buffer: ArrayBufferLike };
            new (buffer: ArrayBufferLike, byteOffset: number, length: number): ArrayBufferView;
            BYTES_PER_ELEMENT: number;
        }
    > = {
        [sceneGl.BYTE]: Int8Array,
        [sceneGl.UNSIGNED_BYTE]: Uint8Array,
        [sceneGl.SHORT]: Int16Array,
        [sceneGl.UNSIGNED_SHORT]: Uint16Array,
        [sceneGl.INT]: Int32Array,
        [sceneGl.UNSIGNED_INT]: Uint32Array,
        [sceneGl.FLOAT]: Float32Array,
        [sceneGl.HALF_FLOAT]: Uint16Array,
    };
    const blobView = (bytes: Uint8Array, type: number) => {
        const Ctor = typeCtors[type >>> 0];
        if (!Ctor) return bytes;
        const count = Math.floor(bytes.byteLength / Ctor.BYTES_PER_ELEMENT);
        try {
            return new Ctor(bytes.buffer, bytes.byteOffset, count);
        } catch {
            const buf = new ArrayBuffer(count * Ctor.BYTES_PER_ELEMENT);
            new Uint8Array(buf).set(bytes.subarray(0, count * Ctor.BYTES_PER_ELEMENT));
            return new Ctor(buf, 0, count);
        }
    };
    // Same reinterpretation for wasm-memory uploads: `byteLen` bytes at `ptr`
    // viewed as the GL `type`. Falls back to a copy when `ptr` is unaligned
    // for the element type.
    const memViewForType = (ptr: number, byteLen: number, type: number) => {
        const Ctor = typeCtors[type >>> 0];
        if (!Ctor || Ctor === Uint8Array) return u8v(ptr, byteLen);
        const count = Math.floor(byteLen / Ctor.BYTES_PER_ELEMENT);
        try {
            return new Ctor(mem(), ptr, count);
        } catch {
            const buf = new ArrayBuffer(count * Ctor.BYTES_PER_ELEMENT);
            new Uint8Array(buf).set(u8v(ptr, count * Ctor.BYTES_PER_ELEMENT));
            return new Ctor(buf, 0, count);
        }
    };
    const extCache = new Map<string, unknown>();
    const ext = (name: string) => {
        const key = ctx + ":" + name;
        if (!extCache.has(key)) extCache.set(key, gl.getExtension(name));
        return extCache.get(key);
    };
    const imageSource = (id: number) => {
        const source = env.imageSource?.(id);
        if (!source) throw new Error("gl: no image source for id " + id);
        return source;
    };
    // Memoized per context: the multi-draw calls run per draw batch and the
    // context only changes on use_context.
    let multiExtCtx = -1;
    let multiExtVal: Record<string, ((...args: unknown[]) => void) | undefined> | null = null;
    const multiExt = () => {
        if (multiExtCtx !== ctx) {
            multiExtCtx = ctx;
            multiExtVal = gl.getExtension("WEBGL_multi_draw") as Record<string, ((...args: unknown[]) => void) | undefined> | null;
        }
        return multiExtVal;
    };
    const multiDrawArrays = (mode: number, firsts: Int32Array, firstOff: number, counts: Int32Array, countOff: number, instances: Int32Array, instOff: number, drawCount: number) => {
        const e = multiExt();
        const fn = e?.multiDrawArraysInstancedWEBGL ?? e?.multiDrawArraysInstancedANGLE;
        if (fn) { fn.call(e, mode, firsts, firstOff, counts, countOff, instances, instOff, drawCount); return; }
        for (let i = 0; i < drawCount; i++) gl.drawArraysInstanced(mode, firsts[firstOff + i], counts[countOff + i], instances[instOff + i]);
    };
    const multiDrawElements = (mode: number, counts: Int32Array, countOff: number, type: number, offsets: Int32Array, offOff: number, instances: Int32Array, instOff: number, drawCount: number) => {
        const e = multiExt();
        const fn = e?.multiDrawElementsInstancedWEBGL ?? e?.multiDrawElementsInstancedANGLE;
        if (fn) { fn.call(e, mode, counts, countOff, type, offsets, offOff, instances, instOff, drawCount); return; }
        for (let i = 0; i < drawCount; i++) gl.drawElementsInstanced(mode, counts[countOff + i], type, offsets[offOff + i], instances[instOff + i]);
    };

    return {
        gl_use_context: (canvasId) => {
            let next = contexts.get(canvasId);
            if (!next) {
                // The original's createGL for the widget renderer's canvas.
                const canvas = imageSource(canvasId) as HTMLCanvasElement;
                next = canvas.getContext("webgl2", {
                    alpha: true,
                    antialias: false,
                    premultipliedAlpha: true,
                    preserveDrawingBuffer: false,
                }) ?? undefined;
                if (!next) throw new Error(`gl: canvas ${canvasId} has no WebGL2 context`);
                contexts.set(canvasId, next);
            }
            ctx = canvasId;
            gl = next;
        },
        gl_viewport: (x, y, width, height) => {
            gl.viewport(x, y, width, height);
        },
        gl_scissor: (x, y, width, height) => {
            gl.scissor(x, y, width, height);
        },
        gl_enable: (cap) => {
            const c = cap >>> 0;
            const s = capsFor(ctx);
            if (s.has(c)) return;
            s.add(c);
            gl.enable(c);
        },
        gl_disable: (cap) => {
            const c = cap >>> 0;
            const s = capsFor(ctx);
            if (!s.has(c)) return;
            s.delete(c);
            gl.disable(c);
        },
        gl_is_enabled: (cap) => {
            return gl.isEnabled(cap >>> 0) ? 1 : 0;
        },
        gl_provoking_vertex: (mode) => {
            const epv = ext("WEBGL_provoking_vertex") as { provokingVertexWEBGL(mode: number): void } | null;
            if (!epv) return 0;
            epv.provokingVertexWEBGL(mode >>> 0);
            return 1;
        },
        gl_color_mask: (red, green, blue, alpha) => {
            gl.colorMask(red !== 0, green !== 0, blue !== 0, alpha !== 0);
        },
        gl_clear_color: (r, g, b, a) => {
            gl.clearColor(r, g, b, a);
        },
        gl_clear: (mask) => {
            gl.clear(mask >>> 0);
        },
        gl_depth_mask: (mask) => {
            gl.depthMask(mask !== 0);
        },
        gl_depth_func: (func) => {
            gl.depthFunc(func >>> 0);
        },
        gl_depth_range: (near, far) => {
            gl.depthRange(near, far);
        },
        gl_blend_func: (src, dest) => {
            gl.blendFunc(src >>> 0, dest >>> 0);
        },
        gl_blend_func_separate: (src_rgb, dest_rgb, src_alpha, dest_alpha) => {
            gl.blendFuncSeparate(src_rgb >>> 0, dest_rgb >>> 0, src_alpha >>> 0, dest_alpha >>> 0);
        },
        gl_blend_equation: (mode) => {
            gl.blendEquation(mode >>> 0);
        },
        gl_stencil_mask: (mask) => {
            gl.stencilMask(mask);
        },
        gl_stencil_mask_separate: (face, mask) => {
            gl.stencilMaskSeparate(face >>> 0, mask);
        },
        gl_stencil_func: (func, ref, mask) => {
            gl.stencilFunc(func >>> 0, ref, mask);
        },
        gl_stencil_func_separate: (face, func, ref, mask) => {
            gl.stencilFuncSeparate(face >>> 0, func >>> 0, ref, mask);
        },
        gl_stencil_op: (stencil_fail, depth_fail, pass_) => {
            gl.stencilOp(stencil_fail >>> 0, depth_fail >>> 0, pass_ >>> 0);
        },
        gl_stencil_op_separate: (face, stencil_fail, depth_fail, pass_) => {
            gl.stencilOpSeparate(face >>> 0, stencil_fail >>> 0, depth_fail >>> 0, pass_ >>> 0);
        },
        gl_polygon_offset: (factor, units) => {
            gl.polygonOffset(factor, units);
        },
        gl_read_buffer: (mode) => {
            gl.readBuffer(mode >>> 0);
        },
        gl_pixel_storei: (pname, param) => {
            gl.pixelStorei(pname >>> 0, param);
        },
        gl_get_parameter: (pname) => {
            return paramNum(gl.getParameter(pname >>> 0));
        },
        gl_drawing_buffer_width: () => {
            return gl.drawingBufferWidth;
        },
        gl_drawing_buffer_height: () => {
            return gl.drawingBufferHeight;
        },
        gl_canvas_resize: (width, height) => {
            gl.canvas.width = width;
            gl.canvas.height = height;
        },
        gl_get_extension: (namePtr, nameLen) => {
            return ext(str(namePtr, nameLen)) ? 1 : 0;
        },
        gl_create_program: () => {
            return addId(programs, gl.createProgram());
        },
        gl_delete_program: (program) => {
            const obj = programs.get(program);
            if (obj) gl.deleteProgram(obj);
            programs.delete(program);
        },
        gl_create_shader: (type_) => {
            return addId(shaders, gl.createShader(type_ >>> 0));
        },
        gl_delete_shader: (shader) => {
            const obj = shaders.get(shader);
            if (obj) gl.deleteShader(obj);
            shaders.delete(shader);
        },
        gl_shader_source: (shader, sourcePtr, sourceLen) => {
            gl.shaderSource(shaders.get(shader)!, str(sourcePtr, sourceLen));
        },
        gl_compile_shader: (shader) => {
            gl.compileShader(shaders.get(shader)!);
        },
        gl_get_shader_parameter: (shader, pname) => {
            return paramNum(gl.getShaderParameter(shaders.get(shader)!, pname >>> 0));
        },
        gl_get_shader_info_log: (shader, outPtr, outLen) => {
            return writeText(outPtr, outLen, gl.getShaderInfoLog(shaders.get(shader)!) ?? "");
        },
        gl_attach_shader: (program, shader) => {
            gl.attachShader(programs.get(program)!, shaders.get(shader)!);
        },
        gl_link_program: (program) => {
            gl.linkProgram(programs.get(program)!);
        },
        gl_get_program_parameter: (program, pname) => {
            return paramNum(gl.getProgramParameter(programs.get(program)!, pname >>> 0));
        },
        gl_get_program_info_log: (program, outPtr, outLen) => {
            return writeText(outPtr, outLen, gl.getProgramInfoLog(programs.get(program)!) ?? "");
        },
        gl_use_program: (program) => {
            gl.useProgram(programs.get(program)!);
        },
        gl_get_uniform_location: (program, namePtr, nameLen) => {
            return uniformLocation(programs.get(program)!, program, str(namePtr, nameLen));
        },
        gl_active_uniform_name: (program, index, outPtr, outLen) => {
            return writeText(outPtr, outLen, gl.getActiveUniform(programs.get(program)!, index)?.name ?? "");
        },
        gl_active_uniform_type: (program, index) => {
            return gl.getActiveUniform(programs.get(program)!, index)?.type ?? 0;
        },
        gl_active_uniform_size: (program, index) => {
            return gl.getActiveUniform(programs.get(program)!, index)?.size ?? 0;
        },
        gl_get_uniform_block_index: (program, namePtr, nameLen) => {
            return gl.getUniformBlockIndex(programs.get(program)!, str(namePtr, nameLen));
        },
        gl_active_uniform_block_name: (program, index, outPtr, outLen) => {
            return writeText(outPtr, outLen, gl.getActiveUniformBlockName(programs.get(program)!, index) ?? "");
        },
        gl_uniform_block_binding: (program, block_index, base) => {
            gl.uniformBlockBinding(programs.get(program)!, block_index >>> 0, base >>> 0);
        },
        gl_bind_attrib_location: (program, index, namePtr, nameLen) => {
            gl.bindAttribLocation(programs.get(program)!, index, str(namePtr, nameLen));
        },
        gl_create_buffer: () => {
            return addId(buffers, gl.createBuffer());
        },
        gl_delete_buffer: (buffer) => {
            const obj = buffers.get(buffer);
            if (obj) gl.deleteBuffer(obj);
            buffers.delete(buffer);
        },
        gl_bind_buffer: (target, buffer) => {
            const t = target >>> 0;
            const m = buffersFor(ctx);
            if (m.get(t) === buffer) return;
            m.set(t, buffer);
            gl.bindBuffer(t, buffers.get(buffer)!);
        },
        gl_bind_buffer_base: (target, index, buffer) => {
            // Also rebinds the target's generic binding point.
            buffersFor(ctx).set(target >>> 0, buffer);
            gl.bindBufferBase(target >>> 0, index >>> 0, buffers.get(buffer)!);
        },
        gl_buffer_data_size: (target, byte_length, usage) => {
            gl.bufferData(target >>> 0, byte_length, usage >>> 0);
        },
        gl_buffer_data_u8: (target, dataPtr, dataLen, usage) => {
            gl.bufferData(target >>> 0, u8v(dataPtr, dataLen), usage >>> 0);
        },
        gl_buffer_data_i16: (target, dataPtr, dataLen, usage) => {
            gl.bufferData(target >>> 0, i16v(dataPtr, dataLen), usage >>> 0);
        },
        gl_buffer_data_u16: (target, dataPtr, dataLen, usage) => {
            gl.bufferData(target >>> 0, u16v(dataPtr, dataLen), usage >>> 0);
        },
        gl_buffer_data_i32: (target, dataPtr, dataLen, usage) => {
            gl.bufferData(target >>> 0, i32v(dataPtr, dataLen), usage >>> 0);
        },
        gl_buffer_data_u32: (target, dataPtr, dataLen, usage) => {
            gl.bufferData(target >>> 0, u32v(dataPtr, dataLen), usage >>> 0);
        },
        gl_buffer_data_f32: (target, dataPtr, dataLen, usage) => {
            gl.bufferData(target >>> 0, f32v(dataPtr, dataLen), usage >>> 0);
        },
        gl_buffer_sub_data_u8: (target, offset, dataPtr, dataLen) => {
            gl.bufferSubData(target >>> 0, offset, u8v(dataPtr, dataLen));
        },
        gl_buffer_sub_data_i16: (target, offset, dataPtr, dataLen) => {
            gl.bufferSubData(target >>> 0, offset, i16v(dataPtr, dataLen));
        },
        gl_buffer_sub_data_u16: (target, offset, dataPtr, dataLen) => {
            gl.bufferSubData(target >>> 0, offset, u16v(dataPtr, dataLen));
        },
        gl_buffer_sub_data_i32: (target, offset, dataPtr, dataLen) => {
            gl.bufferSubData(target >>> 0, offset, i32v(dataPtr, dataLen));
        },
        gl_buffer_sub_data_u32: (target, offset, dataPtr, dataLen) => {
            gl.bufferSubData(target >>> 0, offset, u32v(dataPtr, dataLen));
        },
        gl_buffer_sub_data_f32: (target, offset, dataPtr, dataLen) => {
            gl.bufferSubData(target >>> 0, offset, f32v(dataPtr, dataLen));
        },
        gl_buffer_data_blob: (target, blob_id, blob_offset, len, usage) => {
            gl.bufferData(target >>> 0, blobBytes(blob_id, blob_offset, len), usage >>> 0);
        },
        gl_buffer_sub_data_blob: (target, offset, blob_id, blob_offset, len) => {
            gl.bufferSubData(target >>> 0, offset, blobBytes(blob_id, blob_offset, len));
        },
        gl_create_vertex_array: () => {
            return addId(vertexArrays, gl.createVertexArray());
        },
        gl_delete_vertex_array: (vertex_array) => {
            const obj = vertexArrays.get(vertex_array);
            if (obj) gl.deleteVertexArray(obj);
            vertexArrays.delete(vertex_array);
            // Deleting the bound array switches to the default one.
            buffersFor(ctx).delete(gl.ELEMENT_ARRAY_BUFFER);
        },
        gl_bind_vertex_array: (vertex_array) => {
            buffersFor(ctx).delete(gl.ELEMENT_ARRAY_BUFFER);
            gl.bindVertexArray(vertexArrays.get(vertex_array)!);
        },
        gl_vertex_attrib_pointer: (index, size, type_, normalized, stride, offset) => {
            gl.vertexAttribPointer(index, size, type_ >>> 0, normalized !== 0, stride, offset);
        },
        gl_vertex_attrib_i_pointer: (index, size, type_, stride, offset) => {
            gl.vertexAttribIPointer(index, size, type_ >>> 0, stride, offset);
        },
        gl_vertex_attrib_divisor: (index, divisor) => {
            gl.vertexAttribDivisor(index, divisor >>> 0);
        },
        gl_enable_vertex_attrib_array: (index) => {
            gl.enableVertexAttribArray(index);
        },
        gl_vertex_attrib_2f: (index, x, y) => {
            gl.vertexAttrib2f(index, x, y);
        },
        gl_vertex_attrib_4f: (index, x, y, z, w) => {
            gl.vertexAttrib4f(index, x, y, z, w);
        },
        gl_create_texture: () => {
            return addId(textures, gl.createTexture());
        },
        gl_delete_texture: (texture) => {
            const obj = textures.get(texture);
            if (obj) gl.deleteTexture(obj);
            textures.delete(texture);
        },
        gl_bind_texture: (target, texture) => {
            gl.bindTexture(target >>> 0, textures.get(texture)!);
        },
        gl_active_texture: (unit) => {
            // Callers pass the GL enum itself (TEXTURE0 + unit), as in TS PicoGL.
            gl.activeTexture(unit >>> 0);
        },
        gl_tex_parameteri: (target, pname, param) => {
            gl.texParameteri(target >>> 0, pname >>> 0, param);
        },
        gl_tex_parameterf: (target, pname, param) => {
            gl.texParameterf(target >>> 0, pname >>> 0, param);
        },
        gl_tex_storage_2d: (target, levels, internal_format, width, height) => {
            gl.texStorage2D(target >>> 0, levels, internal_format >>> 0, width, height);
        },
        gl_tex_storage_3d: (target, levels, internal_format, width, height, depth) => {
            gl.texStorage3D(target >>> 0, levels, internal_format >>> 0, width, height, depth);
        },
        gl_tex_image_2d_u8: (target, level, internal_format, width, height, border, format, type_, dataPtr, dataLen) => {
            gl.texImage2D(target >>> 0, level, internal_format >>> 0, width, height, border, format >>> 0, type_ >>> 0, memViewForType(dataPtr, dataLen, type_));
        },
        gl_tex_image_2d_i32: (target, level, internal_format, width, height, border, format, type_, dataPtr, dataLen) => {
            gl.texImage2D(target >>> 0, level, internal_format >>> 0, width, height, border, format >>> 0, type_ >>> 0, memViewForType(dataPtr, dataLen * 4, type_));
        },
        gl_tex_image_2d_u32: (target, level, internal_format, width, height, border, format, type_, dataPtr, dataLen) => {
            gl.texImage2D(target >>> 0, level, internal_format >>> 0, width, height, border, format >>> 0, type_ >>> 0, memViewForType(dataPtr, dataLen * 4, type_));
        },
        gl_tex_image_2d_f32: (target, level, internal_format, width, height, border, format, type_, dataPtr, dataLen) => {
            gl.texImage2D(target >>> 0, level, internal_format >>> 0, width, height, border, format >>> 0, type_ >>> 0, memViewForType(dataPtr, dataLen * 4, type_));
        },
        gl_tex_image_2d_canvas: (target, level, internal_format, format, type_, source) => {
            gl.texImage2D(target >>> 0, level, internal_format >>> 0, format >>> 0, type_ >>> 0, imageSource(source >>> 0)!);
        },
        gl_tex_sub_image_2d_u8: (target, level, x, y, width, height, format, type_, dataPtr, dataLen) => {
            gl.texSubImage2D(target >>> 0, level, x, y, width, height, format >>> 0, type_ >>> 0, memViewForType(dataPtr, dataLen, type_));
        },
        gl_tex_sub_image_2d_i32: (target, level, x, y, width, height, format, type_, dataPtr, dataLen) => {
            gl.texSubImage2D(target >>> 0, level, x, y, width, height, format >>> 0, type_ >>> 0, memViewForType(dataPtr, dataLen * 4, type_));
        },
        gl_tex_sub_image_2d_u32: (target, level, x, y, width, height, format, type_, dataPtr, dataLen) => {
            gl.texSubImage2D(target >>> 0, level, x, y, width, height, format >>> 0, type_ >>> 0, memViewForType(dataPtr, dataLen * 4, type_));
        },
        gl_tex_sub_image_2d_f32: (target, level, x, y, width, height, format, type_, dataPtr, dataLen) => {
            gl.texSubImage2D(target >>> 0, level, x, y, width, height, format >>> 0, type_ >>> 0, memViewForType(dataPtr, dataLen * 4, type_));
        },
        gl_tex_sub_image_2d_canvas: (target, level, x, y, format, type_, source) => {
            gl.texSubImage2D(target >>> 0, level, x, y, format >>> 0, type_ >>> 0, imageSource(source >>> 0)!);
        },
        gl_tex_sub_image_3d_u8: (target, level, x, y, z, width, height, depth, format, type_, dataPtr, dataLen) => {
            gl.texSubImage3D(target >>> 0, level, x, y, z, width, height, depth, format >>> 0, type_ >>> 0, memViewForType(dataPtr, dataLen, type_));
        },
        gl_tex_sub_image_3d_i32: (target, level, x, y, z, width, height, depth, format, type_, dataPtr, dataLen) => {
            gl.texSubImage3D(target >>> 0, level, x, y, z, width, height, depth, format >>> 0, type_ >>> 0, memViewForType(dataPtr, dataLen * 4, type_));
        },
        gl_tex_sub_image_3d_u32: (target, level, x, y, z, width, height, depth, format, type_, dataPtr, dataLen) => {
            gl.texSubImage3D(target >>> 0, level, x, y, z, width, height, depth, format >>> 0, type_ >>> 0, memViewForType(dataPtr, dataLen * 4, type_));
        },
        gl_tex_sub_image_3d_f32: (target, level, x, y, z, width, height, depth, format, type_, dataPtr, dataLen) => {
            gl.texSubImage3D(target >>> 0, level, x, y, z, width, height, depth, format >>> 0, type_ >>> 0, memViewForType(dataPtr, dataLen * 4, type_));
        },
        gl_compressed_tex_sub_image_2d: (target, level, x, y, width, height, format, dataPtr, dataLen) => {
            gl.compressedTexSubImage2D(target >>> 0, level, x, y, width, height, format >>> 0, u8v(dataPtr, dataLen));
        },
        gl_compressed_tex_sub_image_3d: (target, level, x, y, z, width, height, depth, format, dataPtr, dataLen) => {
            gl.compressedTexSubImage3D(target >>> 0, level, x, y, z, width, height, depth, format >>> 0, u8v(dataPtr, dataLen));
        },
        gl_tex_image_blob: (target, level, internal_format, width, height, border, format, type_, blob_id, blob_offset, len) => {
            gl.texImage2D(target >>> 0, level, internal_format >>> 0, width, height, border, format >>> 0, type_ >>> 0, blobView(blobBytes(blob_id, blob_offset, len), type_));
        },
        gl_tex_sub_image_blob: (target, level, x, y, width, height, format, type_, blob_id, blob_offset, len) => {
            gl.texSubImage2D(target >>> 0, level, x, y, width, height, format >>> 0, type_ >>> 0, blobView(blobBytes(blob_id, blob_offset, len), type_));
        },
        gl_tex_sub_image_3d_blob: (target, level, x, y, z, width, height, depth, format, type_, blob_id, blob_offset, len) => {
            gl.texSubImage3D(target >>> 0, level, x, y, z, width, height, depth, format >>> 0, type_ >>> 0, blobView(blobBytes(blob_id, blob_offset, len), type_));
        },
        gl_generate_mipmap: (target) => {
            gl.generateMipmap(target >>> 0);
        },
        gl_create_framebuffer: () => {
            return addId(framebuffers, gl.createFramebuffer());
        },
        gl_delete_framebuffer: (framebuffer) => {
            const obj = framebuffers.get(framebuffer);
            if (obj) gl.deleteFramebuffer(obj);
            framebuffers.delete(framebuffer);
        },
        gl_bind_framebuffer: (target, framebuffer) => {
            gl.bindFramebuffer(target >>> 0, framebuffers.get(framebuffer)!);
        },
        gl_framebuffer_texture_2d: (target, attachment, tex_target, texture, level) => {
            gl.framebufferTexture2D(target >>> 0, attachment >>> 0, tex_target >>> 0, textures.get(texture)!, level);
        },
        gl_framebuffer_texture_layer: (target, attachment, texture, level, layer) => {
            gl.framebufferTextureLayer(target >>> 0, attachment >>> 0, textures.get(texture)!, level, layer);
        },
        gl_framebuffer_renderbuffer: (target, attachment, rb_target, renderbuffer) => {
            gl.framebufferRenderbuffer(target >>> 0, attachment >>> 0, rb_target >>> 0, renderbuffers.get(renderbuffer)!);
        },
        gl_draw_buffers: (buffersPtr, buffersLen) => {
            gl.drawBuffers(Array.from(u32v(buffersPtr, buffersLen)));
        },
        gl_check_framebuffer_status: (target) => {
            return gl.checkFramebufferStatus(target >>> 0);
        },
        gl_create_renderbuffer: () => {
            return addId(renderbuffers, gl.createRenderbuffer());
        },
        gl_delete_renderbuffer: (renderbuffer) => {
            const obj = renderbuffers.get(renderbuffer);
            if (obj) gl.deleteRenderbuffer(obj);
            renderbuffers.delete(renderbuffer);
        },
        gl_bind_renderbuffer: (target, renderbuffer) => {
            gl.bindRenderbuffer(target >>> 0, renderbuffers.get(renderbuffer)!);
        },
        gl_renderbuffer_storage_multisample: (target, samples, internal_format, width, height) => {
            gl.renderbufferStorageMultisample(target >>> 0, samples, internal_format >>> 0, width, height);
        },
        gl_blit_framebuffer: (src_x, src_y, src_x2, src_y2, dst_x, dst_y, dst_x2, dst_y2, mask, filter) => {
            gl.blitFramebuffer(src_x, src_y, src_x2, src_y2, dst_x, dst_y, dst_x2, dst_y2, mask >>> 0, filter >>> 0);
        },
        gl_draw_arrays: (mode, first, count) => {
            gl.drawArrays(mode >>> 0, first, count);
        },
        gl_draw_elements: (mode, count, type_, offset) => {
            gl.drawElements(mode >>> 0, count, type_ >>> 0, offset);
        },
        gl_draw_arrays_instanced: (mode, first, count, instances) => {
            gl.drawArraysInstanced(mode >>> 0, first, count, instances);
        },
        gl_draw_elements_instanced: (mode, count, type_, offset, instances) => {
            gl.drawElementsInstanced(mode >>> 0, count, type_ >>> 0, offset, instances);
        },
        gl_multi_draw_arrays_instanced: (mode, firstsPtr, firstsLen, first_offset, countsPtr, countsLen, count_offset, instance_countsPtr, instance_countsLen, instance_offset, draw_count) => {
            multiDrawArrays(mode >>> 0, i32v(firstsPtr, firstsLen), first_offset, i32v(countsPtr, countsLen), count_offset, i32v(instance_countsPtr, instance_countsLen), instance_offset, draw_count);
        },
        gl_multi_draw_elements_instanced: (mode, countsPtr, countsLen, count_offset, type_, offsetsPtr, offsetsLen, offset_offset, instance_countsPtr, instance_countsLen, instance_offset, draw_count) => {
            multiDrawElements(mode >>> 0, i32v(countsPtr, countsLen), count_offset, type_ >>> 0, i32v(offsetsPtr, offsetsLen), offset_offset, i32v(instance_countsPtr, instance_countsLen), instance_offset, draw_count);
        },
        gl_uniform1i: (location, x) => {
            gl.uniform1i(locOf(location), x);
        },
        gl_uniform1ui: (location, x) => {
            gl.uniform1ui(locOf(location), x >>> 0);
        },
        gl_uniform1f: (location, x) => {
            gl.uniform1f(locOf(location), x);
        },
        gl_uniform2f: (location, x, y) => {
            gl.uniform2f(locOf(location), x, y);
        },
        gl_uniform3f: (location, x, y, z) => {
            gl.uniform3f(locOf(location), x, y, z);
        },
        gl_uniform4f: (location, x, y, z, w) => {
            gl.uniform4f(locOf(location), x, y, z, w);
        },
        gl_uniform2i: (location, x, y) => {
            gl.uniform2i(locOf(location), x, y);
        },
        gl_uniform3i: (location, x, y, z) => {
            gl.uniform3i(locOf(location), x, y, z);
        },
        gl_uniform4i: (location, x, y, z, w) => {
            gl.uniform4i(locOf(location), x, y, z, w);
        },
        gl_uniform2ui: (location, x, y) => {
            gl.uniform2ui(locOf(location), x >>> 0, y >>> 0);
        },
        gl_uniform3ui: (location, x, y, z) => {
            gl.uniform3ui(locOf(location), x >>> 0, y >>> 0, z >>> 0);
        },
        gl_uniform4ui: (location, x, y, z, w) => {
            gl.uniform4ui(locOf(location), x >>> 0, y >>> 0, z >>> 0, w >>> 0);
        },
        gl_uniform1iv: (location, valuesPtr, valuesLen) => {
            gl.uniform1iv(locOf(location), i32v(valuesPtr, valuesLen));
        },
        gl_uniform1uiv: (location, valuesPtr, valuesLen) => {
            gl.uniform1uiv(locOf(location), u32v(valuesPtr, valuesLen));
        },
        gl_uniform1fv: (location, valuesPtr, valuesLen) => {
            gl.uniform1fv(locOf(location), f32v(valuesPtr, valuesLen));
        },
        gl_uniform2fv: (location, valuesPtr, valuesLen) => {
            gl.uniform2fv(locOf(location), f32v(valuesPtr, valuesLen));
        },
        gl_uniform3fv: (location, valuesPtr, valuesLen) => {
            gl.uniform3fv(locOf(location), f32v(valuesPtr, valuesLen));
        },
        gl_uniform4fv: (location, valuesPtr, valuesLen) => {
            gl.uniform4fv(locOf(location), f32v(valuesPtr, valuesLen));
        },
        gl_uniform2iv: (location, valuesPtr, valuesLen) => {
            gl.uniform2iv(locOf(location), i32v(valuesPtr, valuesLen));
        },
        gl_uniform3iv: (location, valuesPtr, valuesLen) => {
            gl.uniform3iv(locOf(location), i32v(valuesPtr, valuesLen));
        },
        gl_uniform4iv: (location, valuesPtr, valuesLen) => {
            gl.uniform4iv(locOf(location), i32v(valuesPtr, valuesLen));
        },
        gl_uniform2uiv: (location, valuesPtr, valuesLen) => {
            gl.uniform2uiv(locOf(location), u32v(valuesPtr, valuesLen));
        },
        gl_uniform3uiv: (location, valuesPtr, valuesLen) => {
            gl.uniform3uiv(locOf(location), u32v(valuesPtr, valuesLen));
        },
        gl_uniform4uiv: (location, valuesPtr, valuesLen) => {
            gl.uniform4uiv(locOf(location), u32v(valuesPtr, valuesLen));
        },
        gl_uniform_matrix2fv: (location, transpose, valuesPtr, valuesLen) => {
            gl.uniformMatrix2fv(locOf(location), transpose !== 0, f32v(valuesPtr, valuesLen));
        },
        gl_uniform_matrix3fv: (location, transpose, valuesPtr, valuesLen) => {
            gl.uniformMatrix3fv(locOf(location), transpose !== 0, f32v(valuesPtr, valuesLen));
        },
        gl_uniform_matrix4fv: (location, transpose, valuesPtr, valuesLen) => {
            gl.uniformMatrix4fv(locOf(location), transpose !== 0, f32v(valuesPtr, valuesLen));
        },
        gl_uniform_matrix2x3fv: (location, transpose, valuesPtr, valuesLen) => {
            gl.uniformMatrix2x3fv(locOf(location), transpose !== 0, f32v(valuesPtr, valuesLen));
        },
        gl_uniform_matrix2x4fv: (location, transpose, valuesPtr, valuesLen) => {
            gl.uniformMatrix2x4fv(locOf(location), transpose !== 0, f32v(valuesPtr, valuesLen));
        },
        gl_uniform_matrix3x2fv: (location, transpose, valuesPtr, valuesLen) => {
            gl.uniformMatrix3x2fv(locOf(location), transpose !== 0, f32v(valuesPtr, valuesLen));
        },
        gl_uniform_matrix3x4fv: (location, transpose, valuesPtr, valuesLen) => {
            gl.uniformMatrix3x4fv(locOf(location), transpose !== 0, f32v(valuesPtr, valuesLen));
        },
        gl_uniform_matrix4x2fv: (location, transpose, valuesPtr, valuesLen) => {
            gl.uniformMatrix4x2fv(locOf(location), transpose !== 0, f32v(valuesPtr, valuesLen));
        },
        gl_uniform_matrix4x3fv: (location, transpose, valuesPtr, valuesLen) => {
            gl.uniformMatrix4x3fv(locOf(location), transpose !== 0, f32v(valuesPtr, valuesLen));
        },
        gl_create_query: () => {
            return addId(queries, gl.createQuery());
        },
        gl_delete_query: (query) => {
            const obj = queries.get(query);
            if (obj) gl.deleteQuery(obj);
            queries.delete(query);
        },
        gl_begin_query: (target, query) => {
            gl.beginQuery(target >>> 0, queries.get(query)!);
        },
        gl_end_query: (target) => {
            gl.endQuery(target >>> 0);
        },
        gl_get_query_parameter: (query, pname) => {
            return Number(gl.getQueryParameter(queries.get(query)!, pname >>> 0));
        },
        gl_read_pixels_u8: (x, y, width, height, format, type_, outPtr, outLen) => {
            const Ctor = typeCtors[type_ >>> 0];
            if (!Ctor || Ctor === Uint8Array || Ctor === Int8Array) {
                gl.readPixels(x, y, width, height, format >>> 0, type_ >>> 0, memViewForType(outPtr, outLen, type_));
                return;
            }
            const count = Math.floor(outLen / Ctor.BYTES_PER_ELEMENT);
            const tmp = new Ctor(count);
            gl.readPixels(x, y, width, height, format >>> 0, type_ >>> 0, tmp);
            u8v(outPtr, outLen).set(new Uint8Array(tmp.buffer, tmp.byteOffset, count * Ctor.BYTES_PER_ELEMENT));
        },
        gl_read_pixels_f32: (x, y, width, height, format, type_, outPtr, outLen) => {
            const Ctor = typeCtors[type_ >>> 0];
            if (!Ctor || Ctor === Float32Array) {
                gl.readPixels(x, y, width, height, format >>> 0, type_ >>> 0, memViewForType(outPtr, outLen * 4, type_));
                return;
            }
            const count = Math.floor((outLen * 4) / Ctor.BYTES_PER_ELEMENT);
            const tmp = new Ctor(count);
            gl.readPixels(x, y, width, height, format >>> 0, type_ >>> 0, tmp);
            u8v(outPtr, outLen * 4).set(new Uint8Array(tmp.buffer, tmp.byteOffset, count * Ctor.BYTES_PER_ELEMENT));
        },
    };
}
