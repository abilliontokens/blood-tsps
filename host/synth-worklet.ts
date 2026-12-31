// AudioWorklet processor hosting `synth.wasm`. The main thread fetches the
// wasm bytes and hands them over in `processorOptions` (no `fetch` or
// `TextDecoder` exists in the worklet scope); instantiation here is therefore
// synchronous. Messages from the page go to `tsps_synth_message`; each render
// quantum calls `tsps_synth_render` into staging buffers inside wasm memory
// and copies the result into the output channels.

// The AudioWorklet global scope's own declarations (absent from TS's libs).
declare abstract class AudioWorkletProcessor {
    readonly port: MessagePort;
    abstract process(
        inputs: Float32Array[][],
        outputs: Float32Array[][],
        parameters: Record<string, Float32Array>,
    ): boolean;
}
declare function registerProcessor(
    name: string,
    processor: new (...args: never[]) => AudioWorkletProcessor,
): void;
declare const sampleRate: number;
declare const currentTime: number;

interface SynthExports {
    memory: WebAssembly.Memory;
    blood_alloc: (len: number, align: number) => number;
    blood_free: (ptr: number, len: number, align: number) => void;
    __wasm_call_ctors?: () => void;
    tsps_synth_init: (sampleRate: number) => bigint;
    tsps_synth_message: (handle: bigint, ptr: number, len: number) => void;
    tsps_synth_render: (handle: bigint, nowSec: number, leftPtr: number, leftLen: number, rightPtr: number, rightLen: number) => void;
}

const QUANTUM = 128;

/** Minimal UTF-8 decoder (the worklet scope has no `TextDecoder`). */
function decodeUtf8(bytes: Uint8Array): string {
    let out = "";
    let i = 0;
    while (i < bytes.length) {
        const b0 = bytes[i];
        if (b0 < 0x80) {
            out += String.fromCharCode(b0);
            i += 1;
            continue;
        }
        let codePoint = 0;
        let extra = 0;
        if ((b0 & 0xe0) === 0xc0) {
            codePoint = b0 & 0x1f;
            extra = 1;
        } else if ((b0 & 0xf0) === 0xe0) {
            codePoint = b0 & 0x0f;
            extra = 2;
        } else if ((b0 & 0xf8) === 0xf0) {
            codePoint = b0 & 0x07;
            extra = 3;
        } else {
            out += "�";
            i += 1;
            continue;
        }
        let valid = i + extra < bytes.length;
        for (let j = 1; valid && j <= extra; j++) {
            const bx = bytes[i + j];
            if ((bx & 0xc0) !== 0x80) valid = false;
            else codePoint = (codePoint << 6) | (bx & 0x3f);
        }
        if (!valid) {
            out += "�";
            i += 1;
            continue;
        }
        out += String.fromCodePoint(codePoint);
        i += extra + 1;
    }
    return out;
}

class SynthProcessor extends AudioWorkletProcessor {
    private wasm: SynthExports | null = null;
    private handle: bigint = 0n;
    private staging: { leftPtr: number; rightPtr: number } | null = null;

    constructor(options?: { processorOptions?: { wasmBytes?: ArrayBuffer; sampleRate?: number } }) {
        super();
        this.port.onmessage = (event: MessageEvent) => {
            const data = event.data as { type?: string; data?: ArrayBuffer };
            if (data?.type !== "synth" || !data.data) return;
            this.deliver(new Uint8Array(data.data));
        };
        const wasmBytes = options?.processorOptions?.wasmBytes;
        const rate = options?.processorOptions?.sampleRate ?? sampleRate;
        if (wasmBytes) this.start(wasmBytes, rate);
        else console.warn("[tsps] synth worklet started without wasm bytes; staying silent");
    }

    private start(wasmBytes: ArrayBuffer, sampleRate: number): void {
        try {
            let memory: WebAssembly.Memory | undefined;
            const env = {
                log_line: (ptr: number, len: number) => {
                    const line = decodeUtf8(new Uint8Array(memory!.buffer, ptr, len));
                    console.log(line.startsWith("[tsps]") ? line : `[tsps] ${line}`);
                },
            };
            const instance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), { env });
            const wasm = instance.exports as unknown as SynthExports;
            memory = wasm.memory;
            wasm.__wasm_call_ctors?.();
            this.wasm = wasm;
            this.handle = wasm.tsps_synth_init(sampleRate);
        } catch (error) {
            console.warn("[tsps] synth.wasm failed to instantiate in worklet", error);
        }
    }

    private deliver(bytes: Uint8Array): void {
        const wasm = this.wasm;
        if (!wasm) return;
        const ptr = wasm.blood_alloc(Math.max(1, bytes.length), 16) >>> 0;
        if (bytes.length > 0) new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
        wasm.tsps_synth_message(this.handle, ptr, bytes.length);
        wasm.blood_free(ptr, Math.max(1, bytes.length), 16);
    }

    override process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
        const outLeft = outputs[0]?.[0];
        const outRight = outputs[0]?.[1] ?? outLeft;
        if (!outLeft) return true;
        const wasm = this.wasm;
        if (!wasm) {
            outLeft.fill(0);
            outRight?.fill(0);
            return true;
        }
        if (!this.staging) {
            this.staging = {
                leftPtr: wasm.blood_alloc(QUANTUM * 4, 4) >>> 0,
                rightPtr: wasm.blood_alloc(QUANTUM * 4, 4) >>> 0,
            };
        }
        const { leftPtr, rightPtr } = this.staging;
        wasm.tsps_synth_render(this.handle, currentTime, leftPtr, QUANTUM, rightPtr, QUANTUM);
        const buffer = wasm.memory.buffer;
        const left = new Float32Array(buffer, leftPtr, QUANTUM);
        const right = new Float32Array(buffer, rightPtr, QUANTUM);
        outLeft.set(left.subarray(0, outLeft.length));
        if (outRight && outRight !== outLeft) outRight.set(right.subarray(0, outRight.length));
        return true;
    }
}

registerProcessor("tsps-synth", SynthProcessor);
