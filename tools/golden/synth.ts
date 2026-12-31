// Golden "synth": the original worklet processor's rendered output for four
// fixed message scripts. The worklet class arrives as a code string inside
// RealtimeMidiSynth.ts; it is evaluated here with a stub AudioWorkletProcessor
// (the same harness as tests/music-stereo-pan.test.ts), fed messages, and
// rendered in 128-frame blocks at 48000 Hz. Record ids: centre, envelopes,
// panbend, scheduled. Fields per record: left f32[], right f32[] (concatenated
// blocks). The Blood side drives SynthEngine with the same messages/times.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

const RATE = 48000;
const BLOCK = 128;

type WorkletMsg = { type: string; [key: string]: unknown };

type Proc = {
    handleMessage(msg: WorkletMsg): void;
    process(inputs: unknown, outputs: unknown, params: unknown): boolean;
};

type SynthModule = {
    RealtimeMidiSynth: {
        prototype: { getWorkletProcessorCode(): string };
    };
};

type ProcessorCtor = new () => Proc;

async function makeProcessor(): Promise<Proc> {
    const client = path.join(tspsDir(), "client");
    // Dynamic import: the original-client path is runtime-selected by
    // TSPS_DIR (the golden harness convention in lib.ts).
    const mod = (await import(
        pathToFileURL(path.join(client, "game/audio/music/realtime/RealtimeMidiSynth.ts")).href
    )) as SynthModule;
    const code = mod.RealtimeMidiSynth.prototype.getWorkletProcessorCode.call({});
    let Processor: ProcessorCtor | undefined;
    // Unchecked cast: evaluating the original's worklet code string, whose
    // registerProcessor callback hands back the processor class.
    const evaluate = new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", code) as unknown as (
        base: unknown,
        register: (name: string, cls: ProcessorCtor) => void,
        rate: number,
    ) => void;
    evaluate(
        class {
            port = { onmessage: null, postMessage() {} };
        },
        (_name: string, cls: ProcessorCtor) => {
            Processor = cls;
        },
        RATE,
    );
    if (!Processor) throw new Error("worklet code did not register a processor");
    return new Processor();
}

function render(p: Proc, left: number[], right: number[], blocks: number, startBlock: number): void {
    for (let b = startBlock; b < startBlock + blocks; b++) {
        // The worklet code reads the global `currentTime` (AudioWorklet scope).
        Object.assign(globalThis, { currentTime: (b * BLOCK) / RATE });
        const l = new Float32Array(BLOCK);
        const r = new Float32Array(BLOCK);
        p.process([], [[l, r]], {});
        for (let i = 0; i < BLOCK; i++) {
            left.push(l[i]);
            right.push(r[i]);
        }
    }
}

const NOTE_BASE = {
    velocity: 100,
    sampleIndex: 1,
    patchVolume: 128,
    pan: 64,
    exclusiveClass: -1,
    looped: true,
    loopStart: 0,
    loopEnd: 0,
    volumeEnvelope: null,
    releaseEnvelope: null,
    decayRate: 0,
    volumeEnvRate: 0,
    releaseEnvRate: 0,
    decayModifier: 0,
    vibratoDepth: 0,
    vibratoRate: 0,
    vibratoDelay: 0,
};

function constSample(p: Proc): void {
    p.handleMessage({
        type: "loadSample",
        index: 1,
        samples: new Float32Array(64).fill(0.5),
        sampleRate: 22050,
        looped: true,
        loopStart: 0,
        loopEnd: 64,
    });
}

function rampSample(p: Proc): void {
    const ramp = new Float32Array(1000);
    for (let i = 0; i < 1000; i++) ramp[i] = i / 1000;
    p.handleMessage({
        type: "loadSample",
        index: 1,
        samples: ramp,
        sampleRate: RATE,
        looped: true,
        loopStart: 0,
        loopEnd: 1000,
    });
}

async function scenarioCentre(): Promise<GoldenEntry> {
    const p = await makeProcessor();
    constSample(p);
    p.handleMessage({
        type: "noteOn",
        ...NOTE_BASE,
        channel: 0,
        key: 60,
        velocity: 127,
        basePitch: 60 << 8,
        sampleRate: 22050,
    });
    const left: number[] = [];
    const right: number[] = [];
    render(p, left, right, 4, 0);
    const w = new Writer();
    w.f32s("left", left);
    w.f32s("right", right);
    return { id: "centre", writer: w };
}

async function scenarioEnvelopes(): Promise<GoldenEntry> {
    const p = await makeProcessor();
    rampSample(p);
    p.handleMessage({
        type: "noteOn",
        ...NOTE_BASE,
        channel: 0,
        key: 60,
        basePitch: 0,
        sampleRate: RATE,
        decayRate: 10,
        decayModifier: 2,
        volumeEnvelope: [0, 64, 8, 32, 40, 0],
        releaseEnvelope: [0, 64, 6, 20, 30, 0],
    });
    const left: number[] = [];
    const right: number[] = [];
    render(p, left, right, 40, 0);
    p.handleMessage({ type: "noteOff", channel: 0, key: 60 });
    render(p, left, right, 160, 40);
    const w = new Writer();
    w.f32s("left", left);
    w.f32s("right", right);
    return { id: "envelopes", writer: w };
}

async function scenarioPanBend(): Promise<GoldenEntry> {
    const p = await makeProcessor();
    constSample(p);
    p.handleMessage({
        type: "noteOn",
        ...NOTE_BASE,
        channel: 0,
        key: 60,
        velocity: 127,
        basePitch: 60 << 8,
        pan: 0,
        sampleRate: 22050,
    });
    p.handleMessage({
        type: "noteOn",
        ...NOTE_BASE,
        channel: 1,
        key: 64,
        velocity: 90,
        basePitch: 64 << 8,
        pan: 128,
        patchVolume: 100,
        sampleRate: 22050,
    });
    p.handleMessage({ type: "pitchBend", channel: 0, value: 16383, time: 300 / RATE });
    p.handleMessage({ type: "controlChange", channel: 1, controller: 7, value: 64, time: 500 / RATE });
    const left: number[] = [];
    const right: number[] = [];
    render(p, left, right, 8, 0);
    const w = new Writer();
    w.f32s("left", left);
    w.f32s("right", right);
    return { id: "panbend", writer: w };
}

async function scenarioScheduled(): Promise<GoldenEntry> {
    const p = await makeProcessor();
    rampSample(p);
    p.handleMessage({
        type: "noteOn",
        ...NOTE_BASE,
        channel: 0,
        key: 60,
        basePitch: 0,
        sampleRate: RATE,
        time: 100 / RATE,
    });
    const left: number[] = [];
    const right: number[] = [];
    render(p, left, right, 4, 0);
    const w = new Writer();
    w.f32s("left", left);
    w.f32s("right", right);
    return { id: "scheduled", writer: w };
}

const driver: GoldenDriver = {
    name: "synth",
    async generate(): Promise<GoldenEntry[]> {
        return [
            await scenarioCentre(),
            await scenarioEnvelopes(),
            await scenarioPanBend(),
            await scenarioScheduled(),
        ];
    },
};

export default driver;
