// Golden "audio": decoded samples for every sound effect in index 4
// (synth and sampled, onset-trimmed and not), the first 8 music samples
// of index 14 against the shared Vorbis setup, and two synthetic legacy
// music tracks (the SoundTrack synth has no records in a modern cache:
// its tracks are Ogg files, so the builder recipe below is shared with
// the Blood test instead). One record per item; field order is the schema
// shared with pkg/tsps/golden/audio_tests.blood:
//   effect/<id> and effect0/<id>: u8 present (0 no file, 1 decoded,
//     2 decode threw), then i32 sampleRate, f64 start, f64 end,
//     u8 hasDelay, f64 delayCycles (0 when none), bytes samples.
//   music/<id>: u8 present, i32 sampleRate, i32 start, i32 end,
//     u8 looped, bytes samples.
//   track/<name>-<loops>: bytes wav (header + payload).
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, cacheDir, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

interface ByteBufferLike {
    readonly __brand: unique symbol;
}

interface ArchiveReferenceLike {
    fileCount: number;
    lastFileId: number;
    fileIds: Int32Array;
    fileNameHashes?: Int32Array;
}

interface ReferenceTableLike {
    archiveIds: Int32Array;
    getArchiveReference(id: number): ArchiveReferenceLike;
}

interface ArchiveLike {
    getFile(id: number): { data: Int8Array } | undefined;
}

interface DecodedContainer {
    data: Int8Array;
}

interface RawLike {
    sampleRate: number;
    samples: Int8Array;
    start: number;
    end: number;
    delayCycles?: number;
    looped?: boolean;
}

interface Original {
    readGroup(indexId: number, archiveId: number): Int8Array;
    ByteBuffer: new (data: Int8Array) => ByteBufferLike;
    Container: { decode(buffer: ByteBufferLike): DecodedContainer };
    ReferenceTable: { decode(buffer: ByteBufferLike): ReferenceTableLike };
    Archive: {
        decode(
            id: number,
            lastFileId: number,
            fileCount: number,
            fileIds: Int32Array,
            fileNameHashes: Int32Array | undefined,
            buffer: ByteBufferLike,
        ): ArchiveLike;
    };
    decodeSoundEffect(source: { kind: "synth" | "sampled"; data: Uint8Array }, trimOnset: boolean): RawLike;
    VorbisSample: new (data: Uint8Array) => { toRawSound(): RawLike };
    initVorbisSetup(setup: Uint8Array): void;
    resetSetup(): void;
    SoundTrack: new () => {
        decode(buffer: MusicBufferLike): void;
        encode(loops: number): MusicBufferLike;
    };
    MusicBuffer: new () => MusicBufferLike & {
        putByte(v: number): void;
        putInt(v: number): void;
        putLEShort(v: number): void;
    };
}

interface MusicBufferLike {
    currentPosition: number;
    buffer: Int8Array;
}

async function loadOriginal(dir: string): Promise<Original> {
    const client = path.join(tspsDir(), "client");
    const importFrom = async (rel: string) =>
        import(pathToFileURL(path.join(client, rel)).href);
    const memMod = (await importFrom("rs/cache/store/MemoryStore.ts")) as {
        MemoryStore: { fromFiles(files: { files: Map<string, ArrayBuffer> }): { read(i: number, a: number): Int8Array } };
    };
    const bbMod = (await importFrom("rs/io/ByteBuffer.ts")) as { ByteBuffer: Original["ByteBuffer"] };
    const contMod = (await importFrom("rs/cache/Container.ts")) as { Container: Original["Container"] };
    const refMod = (await importFrom("rs/cache/ref/ReferenceTable.ts")) as { ReferenceTable: Original["ReferenceTable"] };
    const archMod = (await importFrom("rs/cache/Archive.ts")) as { Archive: Original["Archive"] };
    const loaderMod = (await importFrom("rs/audio/SoundEffectLoader.ts")) as {
        decodeSoundEffect: Original["decodeSoundEffect"];
    };
    const vorbisMod = (await importFrom("rs/audio/vorbis/VorbisSample.ts")) as {
        VorbisSample: Original["VorbisSample"];
        initVorbisSetup: Original["initVorbisSetup"];
        resetSetup: Original["resetSetup"];
    };
    const trackMod = (await importFrom("rs/audio/music/SoundTrack.ts")) as { SoundTrack: Original["SoundTrack"] };
    const musicBufMod = (await importFrom("rs/audio/music/MusicBuffer.ts")) as { MusicBuffer: Original["MusicBuffer"] };
    const bzMod = (await importFrom("rs/compression/Bzip2.ts")) as { Bzip2: { initWasm(): Promise<unknown> } };
    try {
        await bzMod.Bzip2.initWasm();
    } catch {
        // Fall back to the JS bzip2 decoder, as the original does.
    }

    const names = (await readdir(dir)).filter((n) => n.startsWith("main_file_cache."));
    const files = new Map<string, ArrayBuffer>();
    for (const name of names) {
        const buf = await readFile(path.join(dir, name));
        files.set(name, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
    }
    const store = memMod.MemoryStore.fromFiles({ files });
    return {
        readGroup: (i, a) => store.read(i, a),
        ByteBuffer: bbMod.ByteBuffer,
        Container: contMod.Container,
        ReferenceTable: refMod.ReferenceTable,
        Archive: archMod.Archive,
        decodeSoundEffect: loaderMod.decodeSoundEffect,
        VorbisSample: vorbisMod.VorbisSample,
        initVorbisSetup: vorbisMod.initVorbisSetup,
        resetSetup: vorbisMod.resetSetup,
        SoundTrack: trackMod.SoundTrack,
        MusicBuffer: musicBufMod.MusicBuffer,
    };
}

function tableFor(orig: Original, indexId: number): ReferenceTableLike {
    const meta = orig.readGroup(255, indexId);
    const container = orig.Container.decode(new orig.ByteBuffer(meta));
    return orig.ReferenceTable.decode(new orig.ByteBuffer(container.data));
}

function fileBytes(orig: Original, indexId: number, archiveId: number, fileId: number): Uint8Array | undefined {
    try {
        const table = tableFor(orig, indexId);
        const ref = table.getArchiveReference(archiveId);
        const raw = orig.readGroup(indexId, archiveId);
        if (raw.byteLength === 0) return undefined;
        const container = orig.Container.decode(new orig.ByteBuffer(raw));
        const archive = orig.Archive.decode(archiveId, ref.lastFileId, ref.fileCount, ref.fileIds, ref.fileNameHashes, new orig.ByteBuffer(container.data));
        const file = archive.getFile(fileId);
        if (!file) return undefined;
        return Uint8Array.from(file.data);
    } catch {
        return undefined;
    }
}

function effectRecord(orig: Original, table: ReferenceTableLike, archiveId: number, trim: boolean): GoldenEntry {
    const id = trim ? `effect/${archiveId}` : `effect0/${archiveId}`;
    const ref = table.getArchiveReference(archiveId);
    const fileIds = Array.from(ref.fileIds);
    const sampled = fileIds.length > 0 && fileIds[0] === 1;
    const bytes = fileBytes(orig, 4, archiveId, sampled ? 1 : 0);
    const writer = new Writer();
    if (!bytes) {
        writer.u8("present", 0);
        return { id, writer };
    }
    try {
        const raw = orig.decodeSoundEffect({ kind: sampled ? "sampled" : "synth", data: bytes }, trim);
        writer
            .u8("present", 1)
            .i32("sampleRate", raw.sampleRate)
            .f64("start", raw.start)
            .f64("end", raw.end)
            .u8("hasDelay", raw.delayCycles === undefined ? 0 : 1)
            .f64("delayCycles", raw.delayCycles ?? 0)
            .bytes("samples", Uint8Array.from(raw.samples));
    } catch {
        writer.u8("present", 2);
    }
    return { id, writer };
}

function musicRecord(orig: Original, table: ReferenceTableLike, archiveId: number): GoldenEntry {
    const id = `music/${archiveId}`;
    const ref = table.getArchiveReference(archiveId);
    const fileId = Array.from(ref.fileIds)[0];
    const bytes = fileId === undefined ? undefined : fileBytes(orig, 14, archiveId, fileId);
    const writer = new Writer();
    if (!bytes) {
        writer.u8("present", 0);
        return { id, writer };
    }
    try {
        const raw = new orig.VorbisSample(bytes).toRawSound();
        writer
            .u8("present", 1)
            .i32("sampleRate", raw.sampleRate)
            .i32("start", raw.start)
            .i32("end", raw.end)
            .u8("looped", raw.looped ? 1 : 0)
            .bytes("samples", Uint8Array.from(raw.samples));
    } catch {
        writer.u8("present", 2);
    }
    return { id, writer };
}

// Synthetic track builders; shared recipe with the Blood golden test.
// The LE readers in the synth read the first byte as the high byte, so
// 200 ms is written for a read-back of 200 as putLEShort(51200), etc.
function buildTrackA(orig: Original): MusicBufferLike {
    const b = new orig.MusicBuffer();
    b.putByte(2); // instrument active; pitch form 2
    b.putInt(100); b.putInt(100); // pitch start/end
    b.putByte(1); b.putLEShort(65535); b.putLEShort(65535); // shape
    b.putByte(2); b.putInt(0); b.putInt(0); // volume env
    b.putByte(1); b.putLEShort(65535); b.putLEShort(30000);
    b.putByte(0); b.putByte(0); b.putByte(0); // no mods/gating
    b.putByte(80); b.putByte(64); b.putByte(0); // osc: vol 80, signed-smart 0, delay 0
    b.putByte(0); // end oscillators
    b.putByte(0); b.putByte(100); // delayTime 0, feedback 100 (smart)
    b.putLEShort(51200); b.putLEShort(0); // soundMillis reads back 200, pause 0
    b.putByte(0); // filter none
    for (let i = 0; i < 9; i++) b.putByte(0); // instruments 1..9 inactive
    b.putLEShort(0); b.putLEShort(25600); // loop begin 0, end reads back 100ms
    return b;
}

function buildTrackB(orig: Original): MusicBufferLike {
    const b = new orig.MusicBuffer();
    b.putByte(2); // pitch form 2 (sine)
    b.putInt(120); b.putInt(240);
    b.putByte(2); b.putLEShort(40000); b.putLEShort(60000); b.putLEShort(20000); b.putLEShort(65535);
    b.putByte(1); b.putInt(0); b.putInt(0); // volume form 1 (square)
    b.putByte(1); b.putLEShort(65535); b.putLEShort(50000);
    b.putByte(1); // pitch mod present (re-read as its form=1 square)
    b.putInt(0); b.putInt(1000);
    b.putByte(1); b.putLEShort(65535); b.putLEShort(20000);
    b.putByte(2); b.putInt(0); b.putInt(0); // pitch mod amp form 2
    b.putByte(1); b.putLEShort(65535); b.putLEShort(10000);
    b.putByte(1); // volume mod present (form 1)
    b.putInt(30000); b.putInt(40000);
    b.putByte(1); b.putLEShort(65535); b.putLEShort(15000);
    b.putByte(2); b.putInt(0); b.putInt(0); // volume mod amp form 2
    b.putByte(1); b.putLEShort(65535); b.putLEShort(8000);
    b.putByte(1); // gating present (form 1)
    b.putInt(0); b.putInt(1000);
    b.putByte(1); b.putLEShort(65535); b.putLEShort(16384);
    b.putByte(2); b.putInt(0); b.putInt(0); // attack form 2
    b.putByte(1); b.putLEShort(65535); b.putLEShort(32768);
    b.putByte(90); b.putByte(70); b.putByte(1); // osc: vol 90, pitchDelta +6, delay 1
    b.putByte(40); b.putByte(58); b.putByte(0); // osc2: vol 40, pitchDelta -6, delay 0
    b.putByte(0);
    b.putByte(50); b.putByte(50); // delayTime 50, feedback 50
    b.putLEShort(51200); b.putLEShort(2560); // sound 200ms (reads back), pause reads back 10
    b.putByte(0x11); // filter pairs (1,1)
    b.putLEShort(25600); b.putLEShort(25600); // unity equal (reads back 100,100)
    b.putByte(0); // migrated 0
    b.putLEShort(10240); b.putLEShort(20480); // dir0 pair phase/magnitude (read back 40/80)
    b.putLEShort(30720); b.putLEShort(40960); // dir1 pair (read back 120/160)
    for (let i = 0; i < 9; i++) b.putByte(0); // instruments 1..9 inactive
    b.putLEShort(0); b.putLEShort(2560); // loop begin 0, end reads back 10ms
    return b;
}

function trackRecord(orig: Original, name: string, build: (o: Original) => MusicBufferLike, loops: number): GoldenEntry {
    const buf = build(orig);
    buf.currentPosition = 0;
    const track = new orig.SoundTrack();
    track.decode(buf);
    const wav = track.encode(loops);
    const bytes = new Uint8Array(wav.buffer.buffer, wav.buffer.byteOffset, wav.currentPosition);
    const writer = new Writer().bytes("wav", bytes);
    return { id: `track/${name}-${loops}`, writer };
}

const MUSIC_SAMPLE_COUNT = 8;

async function generate(): Promise<GoldenEntry[]> {
    const orig = await loadOriginal(cacheDir());
    const entries: GoldenEntry[] = [];
    const effects = tableFor(orig, 4);
    for (const archiveId of effects.archiveIds) {
        entries.push(effectRecord(orig, effects, archiveId, true));
        entries.push(effectRecord(orig, effects, archiveId, false));
    }
    const music = tableFor(orig, 14);
    const setup = fileBytes(orig, 14, 0, 0);
    if (setup) {
        orig.initVorbisSetup(setup);
        const ids = Array.from(music.archiveIds).filter((id) => id > 0).slice(0, MUSIC_SAMPLE_COUNT);
        for (const archiveId of ids) {
            entries.push(musicRecord(orig, music, archiveId));
        }
        orig.resetSetup();
    }
    for (const loops of [1, 2]) {
        entries.push(trackRecord(orig, "a", buildTrackA, loops));
        entries.push(trackRecord(orig, "b", buildTrackB, loops));
    }
    return entries;
}

async function generateOne(id: string): Promise<GoldenEntry | undefined> {
    const orig = await loadOriginal(cacheDir());
    let m = /^(effect0?)\/(\d+)$/.exec(id);
    if (m) {
        return effectRecord(orig, tableFor(orig, 4), Number(m[2]), m[1] === "effect");
    }
    m = /^music\/(\d+)$/.exec(id);
    if (m) {
        const setup = fileBytes(orig, 14, 0, 0);
        if (!setup) return undefined;
        orig.initVorbisSetup(setup);
        const entry = musicRecord(orig, tableFor(orig, 14), Number(m[1]));
        orig.resetSetup();
        return entry;
    }
    m = /^track\/([ab])-(\d+)$/.exec(id);
    if (m) {
        return trackRecord(orig, m[1], m[1] === "a" ? buildTrackA : buildTrackB, Number(m[2]));
    }
    return undefined;
}

const driver: GoldenDriver = { name: "audio", generate, generateOne };
export default driver;
