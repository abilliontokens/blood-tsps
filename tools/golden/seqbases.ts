// Golden "seqbases": every skeleton (SeqBase) in the skeletons index (1),
// decoded by the original Dat2SeqBase path. One record per base
// ("base/<id>"); field order is the schema shared with
// pkg/tsps/golden/seqbases_tests.blood:
//   id, count, types[], transformActor bytes, masks[],
//   per group: labels[],
//   hasSkeletal, [poseCount, boneCount,
//     per bone: parentId, per pose: localMatrix[16], rotation[3],
//       translation[3], scaling[3], modelMatrix0[16], invertedModelMatrix0[16]]
// NaN floats canonicalize to 0 on both sides.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, cacheDir, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

interface BoneLike {
    parentId: number;
    localMatrices: Float32Array[];
    rotations: Float32Array[];
    translations: Float32Array[];
    scalings: Float32Array[];
    getModelMatrix(poseId: number): Float32Array;
    getInvertedModelMatrix(poseId: number): Float32Array;
}
interface SkeletalBaseLike {
    bones: BoneLike[];
    poseCount: number;
}
interface SeqBaseLike {
    id: number;
    count: number;
    types: number[];
    transformActor: boolean[];
    masks: Uint16Array;
    labels: number[][];
    skeletalBase?: SkeletalBaseLike;
}
interface IndexLike {
    getArchiveIds(): number[];
}
interface BaseLoaderLike {
    load(id: number): SeqBaseLike | undefined;
}
interface Original {
    bases: BaseLoaderLike;
    skeletons: IndexLike;
}

async function loadOriginal(dir: string): Promise<Original> {
    const client = path.join(tspsDir(), "client");
    const imp = async (rel: string): Promise<Record<string, unknown>> =>
        (await import(pathToFileURL(path.join(client, rel)).href)) as Record<string, unknown>;
    const memMod = await imp("rs/cache/store/MemoryStore.ts");
    const idxMod = await imp("rs/cache/CacheIndex.ts");
    const baseMod = await imp("rs/model/seq/SeqBaseLoader.ts");

    const names = (await readdir(dir)).filter((n) => n.startsWith("main_file_cache."));
    const files = new Map<string, ArrayBuffer>();
    for (const name of names) {
        const buf = await readFile(path.join(dir, name));
        files.set(name, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
    }
    const storeFactory = memMod.MemoryStore as { fromFiles(a: { files: Map<string, ArrayBuffer> }): unknown };
    const store = storeFactory.fromFiles({ files });
    const fromStore = (idxMod.CacheIndexDat2 as { fromStore(id: number, s: unknown): unknown }).fromStore;
    const skeletons = fromStore(1, store) as unknown as IndexLike;
    const info = { name: "osrs-243_2026-12-09", game: "oldschool", environment: "live", revision: 243, timestamp: "2026-12-09T12:15:05.785040Z", size: 0 };
    const basesCtor = baseMod.IndexSeqBaseLoader as new (info: unknown, index: unknown) => BaseLoaderLike;
    const bases = new basesCtor(info, skeletons);
    return { bases, skeletons };
}

function canon(values: ArrayLike<number>): number[] {
    const out: number[] = [];
    for (let i = 0; i < values.length; i++) {
        const v = values[i];
        out.push(Number.isNaN(v) ? 0 : v);
    }
    return out;
}

function recordFor(orig: Original, id: number): GoldenEntry | undefined {
    const base = orig.bases.load(id);
    if (!base) return undefined;
    const writer = new Writer()
        .i32("id", base.id)
        .i32("count", base.count)
        .i32s("types", Array.from(base.types))
        .bytes("transformActor", Uint8Array.from(base.transformActor.map((b) => (b ? 1 : 0))))
        .i32s("masks", Array.from(base.masks));
    for (const labels of base.labels) {
        writer.i32s("labels", Array.from(labels));
    }
    const skel = base.skeletalBase;
    if (!skel) {
        writer.i32("hasSkeletal", 0);
    } else {
        writer.i32("hasSkeletal", 1).i32("poseCount", skel.poseCount).i32("boneCount", skel.bones.length);
        for (const bone of skel.bones) {
            writer.i32("parentId", bone.parentId);
            for (let p = 0; p < skel.poseCount; p++) {
                writer
                    .f32s("localMatrix", canon(bone.localMatrices[p]))
                    .f32s("rotation", canon(bone.rotations[p]))
                    .f32s("translation", canon(bone.translations[p]))
                    .f32s("scaling", canon(bone.scalings[p]));
            }
            // Bones of a poseCount-0 skeleton have no local matrices; the
            // original's getters throw there. The Blood port yields identity.
            const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
            writer
                .f32s("modelMatrix0", canon(skel.poseCount > 0 ? bone.getModelMatrix(0) : identity))
                .f32s("invertedModelMatrix0", canon(skel.poseCount > 0 ? bone.getInvertedModelMatrix(0) : identity));
        }
    }
    return { id: `base/${id}`, writer };
}

async function generate(): Promise<GoldenEntry[]> {
    const orig = await loadOriginal(cacheDir());
    const entries: GoldenEntry[] = [];
    for (const id of [...orig.skeletons.getArchiveIds()].sort((a, b) => a - b)) {
        const entry = recordFor(orig, id);
        if (entry) entries.push(entry);
    }
    return entries;
}

async function generateOne(id: string): Promise<GoldenEntry | undefined> {
    const m = /^base\/(\d+)$/.exec(id);
    if (!m) return undefined;
    return recordFor(await loadOriginal(cacheDir()), Number(m[1]));
}

const driver: GoldenDriver = { name: "seqbases", generate, generateOne };
export default driver;
