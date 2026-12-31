// Golden "skeletals": every skeletal sequence in the keyframes index (22),
// decoded by the original SkeletalSeq path. One record per sequence
// ("skeletal/<packedId>"); field order is the schema shared with
// pkg/tsps/golden/skeletals_tests.blood:
//   id, version, poseId, curveCount, baseId, boneCount, baseCount, hasAlpha,
//   per bone: boneCurveCrc (over slot, curve id/type, ticks and sampled
//     values of every present bone curve),
//   per sample frame [0, 7, 100]: per bone finalMatrixCrc,
//   per base group: groupCurveCrc (0 when the group has no curves).
// Curve value arrays are too large to store (396M floats in rev 243), hence
// CRCs; NaN floats canonicalize to 0 on both sides.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, cacheDir, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

interface CurveLike {
    id: number;
    type: number;
    startTick: number;
    endTick: number;
    values: Float32Array;
    minValue: number;
    maxValue: number;
}
interface SeqLike {
    id: number;
    version: number;
    poseId: number;
    curveCount: number;
    base: { id: number; count: number };
    skeletalBase: {
        bones: { getFinalMatrix(poseId: number): Float32Array }[];
        updateAnimMatrices(seq: unknown, frame: number): void;
    };
    boneCurves: (CurveLike[] | undefined)[];
    curves: (CurveLike[] | undefined)[];
    hasAlphaTransform: boolean;
}
interface ArchiveLike {
    files: { id: number; data: Int8Array }[];
}
interface IndexLike {
    getArchiveIds(): number[];
    getArchive(id: number): ArchiveLike;
}
interface Original {
    keyframes: IndexLike;
    loadSeq(packedId: number, data: Int8Array): SeqLike;
    crc32(data: Uint8Array): number;
}

async function loadOriginal(dir: string): Promise<Original> {
    const client = path.join(tspsDir(), "client");
    // Runtime-selected module path (TSPS_DIR): static imports cannot name it.
    const imp = async (rel: string): Promise<Record<string, unknown>> =>
        (await import(pathToFileURL(path.join(client, rel)).href)) as Record<string, unknown>;
    const memMod = await imp("rs/cache/store/MemoryStore.ts");
    const idxMod = await imp("rs/cache/CacheIndex.ts");
    const baseMod = await imp("rs/model/seq/SeqBaseLoader.ts");
    const seqMod = await imp("rs/model/skeletal/SkeletalSeq.ts");
    const crcMod = await imp("rs/util/Crc32.ts");

    const names = (await readdir(dir)).filter((n) => n.startsWith("main_file_cache."));
    const files = new Map<string, ArrayBuffer>();
    for (const name of names) {
        const buf = await readFile(path.join(dir, name));
        files.set(name, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
    }
    const storeFactory = memMod.MemoryStore as { fromFiles(a: { files: Map<string, ArrayBuffer> }): unknown };
    const store = storeFactory.fromFiles({ files });
    const fromStore = (idxMod.CacheIndexDat2 as { fromStore(id: number, s: unknown): unknown }).fromStore;
    const info = { name: "osrs-243_2026-12-09", game: "oldschool", environment: "live", revision: 243, timestamp: "2026-12-09T12:15:05.785040Z", size: 0 };
    const basesCtor = baseMod.IndexSeqBaseLoader as new (info: unknown, index: unknown) => unknown;
    const bases = new basesCtor(info, fromStore(1, store));
    const seqCtor = seqMod.SkeletalSeq as { load(loader: unknown, id: number, data: Int8Array): SeqLike };
    return {
        keyframes: fromStore(22, store) as unknown as IndexLike,
        loadSeq: (packedId, data) => seqCtor.load(bases, packedId, data),
        crc32: crcMod.crc32 as (data: Uint8Array) => number,
    };
}

function pushI32(parts: number[], v: number): void {
    parts.push(v | 0);
}

function curveBytes(crc32: (d: Uint8Array) => number, curves: (CurveLike | undefined)[], startSlot: number): number {
    const ints: number[] = [];
    const floats: number[] = [];
    for (let slot = startSlot; slot < curves.length; slot++) {
        const curve = curves[slot];
        if (!curve) continue;
        pushI32(ints, slot);
        pushI32(ints, curve.id);
        pushI32(ints, curve.type);
        pushI32(ints, curve.startTick);
        pushI32(ints, curve.endTick);
        pushI32(ints, curve.values.length);
        for (const v of curve.values) floats.push(Number.isNaN(v) ? 0 : v);
        floats.push(Number.isNaN(curve.minValue) ? 0 : curve.minValue);
        floats.push(Number.isNaN(curve.maxValue) ? 0 : curve.maxValue);
    }
    if (ints.length === 0 && floats.length === 0) return 0;
    const intBuf = Buffer.alloc(ints.length * 4);
    ints.forEach((v, i) => intBuf.writeInt32LE(v | 0, i * 4));
    const floatBuf = Buffer.alloc(floats.length * 4);
    floats.forEach((v, i) => floatBuf.writeFloatLE(v, i * 4));
    return crc32(Buffer.concat([intBuf, floatBuf])) | 0;
}

function matrixCrc(crc32: (d: Uint8Array) => number, m: Float32Array): number {
    const buf = Buffer.alloc(16 * 4);
    for (let i = 0; i < 16; i++) {
        const v = m[i];
        buf.writeFloatLE(Number.isNaN(v) ? 0 : v, i * 4);
    }
    return crc32(buf) | 0;
}

const SAMPLE_FRAMES = [0, 7, 100];

function recordFor(orig: Original, packedId: number, data: Int8Array): GoldenEntry {
    const seq = orig.loadSeq(packedId, data);
    const bones = seq.skeletalBase.bones;
    const writer = new Writer()
        .i32("id", seq.id)
        .i32("version", seq.version)
        .i32("poseId", seq.poseId)
        .i32("curveCount", seq.curveCount)
        .i32("baseId", seq.base.id)
        .i32("boneCount", bones.length)
        .i32("baseCount", seq.base.count)
        .i32("hasAlpha", seq.hasAlphaTransform ? 1 : 0);
    for (let b = 0; b < bones.length; b++) {
        writer.i32("boneCurveCrc", curveBytes(orig.crc32, seq.boneCurves[b] ?? [], 0));
    }
    for (const frame of SAMPLE_FRAMES) {
        seq.skeletalBase.updateAnimMatrices(seq, frame);
        for (const bone of bones) {
            writer.i32("finalMatrixCrc", matrixCrc(orig.crc32, bone.getFinalMatrix(seq.poseId)));
        }
    }
    for (let g = 0; g < seq.base.count; g++) {
        writer.i32("groupCurveCrc", curveBytes(orig.crc32, seq.curves[g] ?? [], 0));
    }
    return { id: `skeletal/${packedId}`, writer };
}

async function generate(): Promise<GoldenEntry[]> {
    const orig = await loadOriginal(cacheDir());
    const entries: GoldenEntry[] = [];
    for (const archiveId of [...orig.keyframes.getArchiveIds()].sort((a, b) => a - b)) {
        for (const file of orig.keyframes.getArchive(archiveId).files) {
            entries.push(recordFor(orig, (archiveId << 16) | file.id, file.data));
        }
    }
    return entries;
}

async function generateOne(id: string): Promise<GoldenEntry | undefined> {
    const m = /^skeletal\/(\d+)$/.exec(id);
    if (!m) return undefined;
    const orig = await loadOriginal(cacheDir());
    const packedId = Number(m[1]);
    const archive = orig.keyframes.getArchive(packedId >> 16);
    const file = archive.files.find((f) => f.id === (packedId & 0xffff));
    if (!file) return undefined;
    return recordFor(orig, packedId, file.data);
}

const driver: GoldenDriver = { name: "skeletals", generate, generateOne };
export default driver;
