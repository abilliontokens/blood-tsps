// Trap reporting for freestanding wasm32 Blood modules, adapted from
// `local://spike/web/trap.js`: a trapped call writes
// `@__blood_last_trap = { i32 kind, i32 expr_id, ptr fn_name_or_id, i32 fn_len }`
// (16 bytes, align 4) into linear memory before unwinding into JS.

const decoder = new TextDecoder();

export interface TrapInfo {
    kind: number;
    exprId: number;
    fnWord: number;
    fnLen: number;
    fn: string;
}

type TrapExports = {
    memory?: WebAssembly.Memory;
    __blood_last_trap_ptr?: () => number;
};

export function decodeTrap(exports: TrapExports | undefined): TrapInfo | null {
    if (!exports?.__blood_last_trap_ptr || !exports.memory) return null;
    const ptr = exports.__blood_last_trap_ptr() >>> 0;
    const buf = exports.memory.buffer;
    if (!ptr || ptr + 16 > buf.byteLength) return null;
    const view = new DataView(buf, ptr, 16);
    const kind = view.getUint32(0, true);
    const exprId = view.getUint32(4, true);
    const fnWord = view.getUint32(8, true);
    const fnLen = view.getUint32(12, true);
    let fn = "";
    if (fnLen > 0 && fnWord + fnLen <= buf.byteLength) {
        fn = decoder.decode(new Uint8Array(buf, fnWord, fnLen));
    }
    return { kind, exprId, fnWord, fnLen, fn };
}

export function formatTrap(exports: TrapExports | undefined, err: unknown): Error {
    const trap = decodeTrap(exports);
    if (!trap || (!trap.kind && !trap.exprId && !trap.fnWord && !trap.fnLen)) {
        return err instanceof Error ? err : Error(String(err));
    }
    const where = trap.fn ? ` in ${trap.fn}` : trap.fnWord ? ` (fn #${trap.fnWord})` : "";
    return Error(`Blood Wasm trap kind=${trap.kind} expr=${trap.exprId}${where}`);
}

/** Shows the reload screen for a fatal main-thread trap and stops the page. */
export function showTrapScreen(message: string): void {
    const el = document.getElementById("trap");
    if (!el) {
        console.error(message);
        return;
    }
    const pre = el.querySelector("pre");
    if (pre) pre.textContent = message;
    el.hidden = false;
    const button = el.querySelector("button");
    if (button) button.addEventListener("click", () => location.reload(), { once: true });
}
