// `audio_*` imports: an AudioContext graph (buffers, voices with gain/pan/
// rate/loop) plus the music synth node in an AudioWorklet. The context and
// worklet are created lazily on first use; `unlock` resumes after a gesture.
import { copyBytes, versionedUrl, type HostBridge, type WasmEnv } from "./bridge";

interface Voice {
    source: AudioBufferSourceNode;
    gain: GainNode;
    pan: StereoPannerNode;
    manualStop: boolean;
}

const SYNTH_BYTES_PER_FRAME = 4;

export class AudioHost {
    private ctx: AudioContext | null = null;
    // One worklet node (hence one synth engine) per MusicSystem synth slot,
    // as in the original: sharing an engine lets one synth's stop-all or
    // zero output gain silence another synth's music.
    private readonly synthNodes: Array<AudioWorkletNode | null> = [null, null, null];
    private readonly synthQueues: Array<ArrayBuffer[]> = [[], [], []];
    private readonly buffers = new Map<number, AudioBuffer>();
    private readonly voices = new Map<number, Voice>();
    // Page-lifecycle bookkeeping, mirroring game.audio.ManagedAudioContexts:
    // managed contexts auto-suspend while the page is hidden/closed/frozen
    // and resume when it returns or on a user gesture.
    private lifecycleInstalled = false;
    private suspendedFlag = false;
    private readonly autoSuspended = new Set<AudioContext>();
    private readonly pendingResumes = new Set<AudioContext>();

    constructor(private readonly bridge: HostBridge) {}

    private ensureGraph(): AudioContext | null {
        if (this.ctx) return this.ctx;
        // Safari still exposes the prefixed constructor name.
        const globalWithWebkit = globalThis as { webkitAudioContext?: typeof AudioContext };
        const AC = globalThis.AudioContext ?? globalWithWebkit.webkitAudioContext;
        if (!AC) return null;
        const ctx = new AC();
        this.ctx = ctx;
        ctx.addEventListener("statechange", () => this.reportState());
        this.reportState();
        this.installLifecycle();
        if (this.suspendedFlag) {
            this.autoSuspended.add(ctx);
            void ctx.suspend().catch(() => {});
        }
        void this.loadSynth(ctx);
        return ctx;
    }

    private stateCode(ctx: AudioContext): number {
        return ctx.state === "running" ? 1 : ctx.state === "interrupted" ? 2 : 0;
    }

    private installLifecycle(): void {
        if (this.lifecycleInstalled || typeof document === "undefined") return;
        this.lifecycleInstalled = true;
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "hidden") this.suspendManaged();
            else if (document.visibilityState === "visible") this.resumeManaged();
        });
        window.addEventListener("pagehide", () => this.suspendManaged());
        document.addEventListener("freeze", () => this.suspendManaged());
        document.addEventListener("resume", () => this.resumeManaged());
        const gesture = (): void => {
            const ctx = this.ctx;
            if (!ctx || this.suspendedFlag) return;
            const state = this.stateCode(ctx);
            if (state === 0 || state === 2) {
                // Call resume() directly here, bypassing the pendingResumes
                // guard in resumeCtx: a resume() issued before any user
                // activation stays pending in Chrome and is NOT completed by
                // a later gesture, so the guarded path would never re-ask
                // and the context would stay suspended (silent) forever.
                // Mirrors addAudioContextResumeListeners in the TS original,
                // which also resumes synchronously inside the gesture.
                void ctx.resume().catch(() => {});
            }
        };
        for (const type of ["click", "keydown", "mousedown", "pointerup", "touchend", "touchstart"]) {
            document.addEventListener(type, gesture, true);
        }
    }

    private suspendManaged(): void {
        this.suspendedFlag = true;
        const ctx = this.ctx;
        if (!ctx) return;
        const state = this.stateCode(ctx);
        if (state === 1 || state === 2 || this.pendingResumes.has(ctx)) this.autoSuspended.add(ctx);
        void ctx.suspend().catch(() => {});
    }

    private resumeManaged(): void {
        if (!this.suspendedFlag) return;
        this.suspendedFlag = false;
        const resume = Array.from(this.autoSuspended);
        this.autoSuspended.clear();
        for (const ctx of resume) {
            // Direct resume(), as in the TS original's
            // resumeAutoSuspendedAudioContexts: bypasses the pendingResumes
            // guard (see the gesture handler for why that guard must not
            // swallow a post-suspension resume).
            if (ctx === this.ctx) void ctx.resume().catch(() => {});
        }
    }

    private resumeCtx(ctx: AudioContext): void {
        if (this.pendingResumes.has(ctx)) return;
        const state = this.stateCode(ctx);
        if (state !== 0 && state !== 2) return;
        this.pendingResumes.add(ctx);
        void ctx
            .resume()
            .catch(() => {})
            .finally(() => {
                this.pendingResumes.delete(ctx);
            });
    }

    private reportState(): void {
        if (!this.ctx) return;
        const state = this.ctx.state === "running" ? 1 : this.ctx.state === "interrupted" ? 2 : 0;
        this.bridge.audioState(state);
    }

    private async loadSynth(ctx: AudioContext): Promise<void> {
        try {
            // Versioned URLs: AudioWorklet modules are cached aggressively,
            // so a stale cached module would otherwise keep running old
            // code (e.g. the removed TextDecoder call) indefinitely.
            const moduleUrl = versionedUrl("synth-worklet.js");
            const wasmUrl = versionedUrl("synth.wasm");
            // The worklet scope has no fetch: pull the bytes here and hand
            // them to the processor in processorOptions.
            const wasmBytes = await (await fetch(wasmUrl)).arrayBuffer();
            await ctx.audioWorklet.addModule(moduleUrl);
            for (let slot = 0; slot < 3; slot++) {
                const node = new AudioWorkletNode(ctx, "tsps-synth", {
                    processorOptions: { wasmBytes, sampleRate: ctx.sampleRate },
                    numberOfInputs: 0,
                    numberOfOutputs: 1,
                    outputChannelCount: [2],
                });
                node.connect(ctx.destination);
                this.synthNodes[slot] = node;
                for (const data of this.synthQueues[slot]) node.port.postMessage({ type: "synth", data }, [data]);
                this.synthQueues[slot] = [];
            }
        } catch (error) {
            console.warn("[tsps] synth worklet failed to load", error);
        }
    }

    imports(env: WasmEnv) {
        return {
            audio_unlock: () => {
                const ctx = this.ensureGraph();
                if (ctx && !this.suspendedFlag) this.resumeCtx(ctx);
                this.reportState();
            },
            // Blood-side page-lifecycle decisions (ManagedAudioContexts):
            // suspend/resume the existing context only, never create one
            // just to suspend it.
            audio_suspend: () => {
                const ctx = this.ctx;
                if (!ctx) return;
                this.suspendedFlag = true;
                this.autoSuspended.add(ctx);
                void ctx.suspend().catch(() => {});
                this.reportState();
            },
            audio_resume: () => {
                const ctx = this.ctx;
                if (!ctx) return;
                this.suspendedFlag = false;
                this.autoSuspended.delete(ctx);
                this.resumeCtx(ctx);
                this.reportState();
            },
            audio_time: () => this.ensureGraph()?.currentTime ?? 0,
            audio_synth_supported: () => {
                const ctx = this.ensureGraph();
                if (!ctx) return 0;
                return "audioWorklet" in ctx && globalThis.isSecureContext ? 1 : 0;
            },
            audio_upload_buffer: (buffer: number, channels: number, sampleRate: number, ptr: number, len: number) => {
                const ctx = this.ensureGraph();
                if (!ctx || channels <= 0) return;
                const frames = copyBytes(env, ptr, len);
                const perChannel = Math.floor(frames.length / SYNTH_BYTES_PER_FRAME / channels);
                const audioBuffer = ctx.createBuffer(channels, perChannel, sampleRate);
                const view = new DataView(frames.buffer, frames.byteOffset, frames.byteLength);
                for (let ch = 0; ch < channels; ch++) {
                    const data = audioBuffer.getChannelData(ch);
                    for (let i = 0; i < perChannel; i++) {
                        data[i] = view.getFloat32((i * channels + ch) * SYNTH_BYTES_PER_FRAME, true);
                    }
                }
                this.buffers.set(buffer, audioBuffer);
            },
            audio_play: (voice: number, buffer: number, gain: number, pan: number, rate: number, loopOn: number, loopStart: number, loopEnd: number) => {
                const ctx = this.ensureGraph();
                const audioBuffer = this.buffers.get(buffer);
                if (!ctx || !audioBuffer) return;
                this.stopVoice(voice);
                const source = ctx.createBufferSource();
                source.buffer = audioBuffer;
                source.loop = loopOn !== 0;
                if (loopOn !== 0 && loopEnd > loopStart && loopStart >= 0 && loopStart < audioBuffer.duration) {
                    source.loopStart = loopStart;
                    source.loopEnd = Math.min(loopEnd, audioBuffer.duration);
                    if (source.loopEnd <= source.loopStart) source.loopEnd = audioBuffer.duration;
                }
                source.playbackRate.value = rate;
                const gainNode = ctx.createGain();
                gainNode.gain.value = gain;
                const panNode = ctx.createStereoPanner();
                panNode.pan.value = Math.max(-1, Math.min(1, pan));
                source.connect(gainNode).connect(panNode).connect(ctx.destination);
                const entry: Voice = { source, gain: gainNode, pan: panNode, manualStop: false };
                source.onended = () => {
                    if (this.voices.get(voice) === entry) this.voices.delete(voice);
                    if (!entry.manualStop) this.bridge.audioEnded(voice);
                };
                this.voices.set(voice, entry);
                source.start();
            },
            audio_set: (voice: number, gain: number, pan: number, rate: number, loopOn: number) => {
                const entry = this.voices.get(voice);
                if (!entry) return;
                entry.gain.gain.value = gain;
                entry.pan.pan.value = Math.max(-1, Math.min(1, pan));
                entry.source.playbackRate.value = rate;
                entry.source.loop = loopOn !== 0;
            },
            audio_stop: (voice: number) => this.stopVoice(voice),
            audio_synth_send: (synth: number, ptr: number, len: number) => {
                this.ensureGraph();
                const slot = synth >= 0 && synth < 3 ? synth : 0;
                const data = copyBytes(env, ptr, len).buffer as ArrayBuffer;
                const node = this.synthNodes[slot];
                if (node) node.port.postMessage({ type: "synth", data }, [data]);
                else this.synthQueues[slot].push(data);
            },
        };
    }

    private stopVoice(voice: number): void {
        const entry = this.voices.get(voice);
        if (!entry) return;
        this.voices.delete(voice);
        entry.manualStop = true;
        try {
            entry.source.stop();
        } catch {
            // Already ended.
        }
        entry.source.disconnect();
    }
}
