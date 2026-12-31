// Golden "models": lit + animated output for a sample of cache models.
// One record per recipe; the record id encodes the recipe so the Blood test
// (pkg/tsps/golden/models_tests.blood) executes the same steps:
//   m<modelIds joined "+">/<ambient>,<contrast>,<lx>,<ly>,<lz>/<ops joined ",">
// Op tokens (applied sequentially to the lit model, state recorded after
// each): a<packedFrame> animate, i<packed>><packed>@<alpha> interpolated,
// v<packed>:<packed>:<interleave dots> interleaved frames,
// s<packedSeq>@<tick> skeletal, c<baseSeq>@<tick>:<overlaySeq>@<tick>:<maskHex>
// skeletal composite, r<angle> rotate, t<x>.<y>.<z> translate,
// s<x>.<y>.<z> scale (no "@").
// Per stage the writer emits verticesX/Y/Z (f32), faceColors1/2/3, faceColors,
// alphasPresent, alphas; at the end bounds fields after calculateBounds() +
// calculateBoundsCylinder(). NaN floats canonicalize to 0 on both sides.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, cacheDir, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

interface ModelLike {
    verticesX: Int32Array | Float32Array;
    verticesY: Int32Array | Float32Array;
    verticesZ: Int32Array | Float32Array;
    faceColors: Int32Array;
    faceColors1: Int32Array;
    faceColors2: Int32Array;
    faceColors3: Int32Array;
    faceAlphas?: Int8Array;
    height: number;
    bottomY: number;
    xzRadius: number;
    radius: number;
    diameter: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
    contourHeight: number;
    boundsType: number;
    animate(frame: unknown, next: unknown, op14: boolean): void;
    animateInterpolated(frame: unknown, next: unknown, alpha: number, op14: boolean): void;
    animateSkeletal(seq: unknown, frame: number): void;
    animateSkeletalComposite(seq: unknown, frame: number, options: unknown): void;
    animateInterleavedFrames(a: unknown, aOp14: boolean, b: unknown, bOp14: boolean, interleave: number[]): void;
    rotate(angle: number): void;
    translate(x: number, y: number, z: number): void;
    scale(x: number, y: number, z: number): void;
    calculateBounds(): void;
    calculateBoundsCylinder(): void;
}
interface ModelDataLike {
    faceCount: number;
    vertexLabels?: Int32Array[];
    animMayaGroups?: Int32Array[];
    computeAnimationTables(): void;
    light(textureLoader: unknown, ambient: number, contrast: number, lx: number, ly: number, lz: number): ModelLike;
}
interface FrameLike {
    base: { id: number };
}
interface SkeletalSeqLike {
    poseId: number;
    base: { id: number };
    skeletalBase: { bones: unknown[]; poseCount: number };
}
interface Original {
    modelIds: number[];
    getModelData(id: number): ModelDataLike | undefined;
    mergeModels(datas: ModelDataLike[]): ModelDataLike;
    textureLoader: unknown;
    loadFrame(packed: number): FrameLike | undefined;
    loadSkeletal(packed: number): SkeletalSeqLike | undefined;
    skeletalPackedIds(): number[];
}

async function loadOriginal(dir: string): Promise<Original> {
    const client = path.join(tspsDir(), "client");
    // Runtime-selected module path (TSPS_DIR): static imports cannot name it.
    const imp = async (rel: string): Promise<Record<string, unknown>> =>
        (await import(pathToFileURL(path.join(client, rel)).href)) as Record<string, unknown>;
    const memMod = await imp("rs/cache/store/MemoryStore.ts");
    const idxMod = await imp("rs/cache/CacheIndex.ts");
    const sysMod = await imp("rs/cache/CacheSystem.ts");
    const factoryMod = await imp("rs/cache/loader/Dat2CacheLoaderFactory.ts");
    const modelDataMod = await imp("rs/model/ModelData.ts");

    const names = (await readdir(dir)).filter((n) => n.startsWith("main_file_cache."));
    const files = new Map<string, ArrayBuffer>();
    for (const name of names) {
        const buf = await readFile(path.join(dir, name));
        files.set(name, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
    }
    const storeFactory = memMod.MemoryStore as { fromFiles(a: { files: Map<string, ArrayBuffer> }): unknown };
    const store = storeFactory.fromFiles({ files });
    const fromStore = (idxMod.CacheIndexDat2 as { fromStore(id: number, s: unknown): unknown }).fromStore;
    const indices: unknown[] = [];
    for (const id of [0, 1, 2, 7, 8, 9, 22]) indices[id] = fromStore(id, store);
    const systemCtor = sysMod.CacheSystem as new (indices: unknown[]) => unknown;
    const system = new systemCtor(indices);
    const info = { name: "osrs-243_2026-12-09", game: "oldschool", environment: "live", revision: 243, timestamp: "2026-12-09T12:15:05.785040Z", size: 0 };
    const factoryCtor = factoryMod.Dat2CacheLoaderFactory as new (info: unknown, kind: string, system: unknown) => {
        getModelLoader(): { getModel(id: number): ModelDataLike | undefined };
        getTextureLoader(): unknown;
        getSeqFrameLoader(): { load(id: number): FrameLike | undefined };
        getSkeletalSeqLoader(): { load(id: number): SkeletalSeqLike | undefined };
    };
    const factory = new factoryCtor(info, "dat2", system);
    const modelLoader = factory.getModelLoader();
    const frameLoader = factory.getSeqFrameLoader();
    const skeletalLoader = factory.getSkeletalSeqLoader();
    const modelsIndex = fromStore(7, store) as { getArchiveIds(): number[] };
    const keyframesIndex = fromStore(22, store) as { getArchiveIds(): number[]; getArchive(id: number): { fileIds: Int32Array } };
    const mergeFn = modelDataMod.ModelData as unknown as { merge(models: ModelDataLike[], count: number): ModelDataLike };

    return {
        modelIds: [...modelsIndex.getArchiveIds()].sort((a, b) => a - b),
        getModelData: (id) => modelLoader.getModel(id),
        mergeModels: (datas) => mergeFn.merge(datas, datas.length),
        textureLoader: factory.getTextureLoader(),
        loadFrame: (packed) => frameLoader.load(packed),
        loadSkeletal: (packed) => skeletalLoader.load(packed),
        skeletalPackedIds: () => {
            const out: number[] = [];
            for (const archiveId of [...keyframesIndex.getArchiveIds()].sort((a, b) => a - b)) {
                for (const fileId of keyframesIndex.getArchive(archiveId).fileIds) {
                    out.push((archiveId << 16) | fileId);
                }
            }
            return out;
        },
    };
}

function canon(values: ArrayLike<number>): number[] {
    const out: number[] = [];
    for (let i = 0; i < values.length; i++) {
        const v = values[i];
        out.push(Number.isNaN(v) ? 0 : v);
    }
    return out;
}

function writeStage(writer: Writer, model: ModelLike): void {
    writer
        .f32s("vx", canon(model.verticesX))
        .f32s("vy", canon(model.verticesY))
        .f32s("vz", canon(model.verticesZ))
        .i32s("fc1", Array.from(model.faceColors1))
        .i32s("fc2", Array.from(model.faceColors2))
        .i32s("fc3", Array.from(model.faceColors3))
        .i32s("fc", Array.from(model.faceColors))
        .i32("alphasPresent", model.faceAlphas ? 1 : 0)
        .i32s("alphas", model.faceAlphas ? Array.from(model.faceAlphas) : []);
}

function writeBounds(writer: Writer, model: ModelLike): void {
    model.calculateBounds();
    model.calculateBoundsCylinder();
    writer
        .i32("height", model.height | 0)
        .i32("bottomY", model.bottomY | 0)
        .i32("xzRadius", model.xzRadius | 0)
        .i32("radius", model.radius | 0)
        .i32("diameter", model.diameter | 0)
        .i32("minX", model.minX | 0)
        .i32("maxX", model.maxX | 0)
        .i32("minY", model.minY | 0)
        .i32("maxY", model.maxY | 0)
        .i32("minZ", model.minZ | 0)
        .i32("maxZ", model.maxZ | 0)
        .i32("contourHeight", model.contourHeight | 0)
        .i32("boundsType", model.boundsType | 0);
}

interface Recipe {
    id: string;
    modelIds: number[];
    skeletalSeqs?: number[];
}

async function buildRecipes(orig: Original): Promise<Recipe[]> {
    const keyframeModels: number[] = [];
    const skeletalModels: { id: number; maxBone: number }[] = [];
    for (const id of orig.modelIds) {
        if (keyframeModels.length >= 20 && skeletalModels.length >= 6) break;
        const md = orig.getModelData(id);
        if (!md || md.faceCount === 0) continue;
        md.computeAnimationTables();
        const hasLabels = !!md.vertexLabels && md.vertexLabels.length > 0;
        let maxBone = -1;
        if (md.animMayaGroups) {
            for (const group of md.animMayaGroups) {
                for (const b of group) maxBone = Math.max(maxBone, b);
            }
        }
        if (hasLabels && keyframeModels.length < 20) keyframeModels.push(id);
        if (maxBone >= 0 && skeletalModels.length < 6) skeletalModels.push({ id, maxBone });
    }

    // First existing frames, and the first pair sharing a skeleton (for a
    // real blend). Packed ids are archive << 16 | file; early archives are
    // sparse, so scan by existence.
    let frameA = -1;
    let frameB = -1;
    let pair: [number, number] = [-1, -1];
    {
        const byBase = new Map<number, number>();
        for (let packed = 0; packed < 200000 && (frameB < 0 || pair[0] < 0); packed++) {
            const frame = orig.loadFrame(packed);
            if (!frame) continue;
            if (frameA < 0) frameA = packed;
            else if (frameB < 0 && packed !== frameA) frameB = packed;
            const prev = byBase.get(frame.base.id);
            if (prev !== undefined && pair[0] < 0) pair = [prev, packed];
            else if (prev === undefined) byBase.set(frame.base.id, packed);
        }
    }
    if (frameA < 0) throw new Error("no animation frames found");
    if (frameB < 0) frameB = frameA;
    if (pair[0] < 0) pair = [frameA, frameB];

    const recipes: Recipe[] = [];
    const light = "100,768,-50,-10,-50";
    keyframeModels.forEach((id, i) => {
        if (i === 0) {
            recipes.push({ id: `m${id}/${light}/r256,t10.-5.3,s128.96.128,a${frameA}` });
        } else if (i === 1) {
            recipes.push({ id: `m${id}/${light}/v${pair[0]}:${pair[1]}:0.1.2.3` });
        } else {
            recipes.push({ id: `m${id}/${light}/a${frameA},i${pair[0]}>${pair[1]}@0.5` });
        }
    });
    if (keyframeModels.length >= 2) {
        recipes.push({ id: `m${keyframeModels[0]}+${keyframeModels[1]}/${light}/a${frameB}` });
    }

    const packedSeqs = orig.skeletalPackedIds();
    const chosen: { modelId: number; seqId: number }[] = [];
    for (const entry of skeletalModels) {
        for (const packed of packedSeqs) {
            const seq = orig.loadSkeletal(packed);
            if (seq && seq.skeletalBase.bones.length > entry.maxBone && seq.poseId < seq.skeletalBase.poseCount) {
                chosen.push({ modelId: entry.id, seqId: packed });
                break;
            }
        }
    }
    chosen.forEach((c, i) => {
        recipes.push({ id: `m${c.modelId}/${light}/s${c.seqId}@0,s${c.seqId}@37` });
        void i;
    });
    if (chosen.length >= 1) {
        const first = orig.loadSkeletal(chosen[0].seqId);
        let overlayId = -1;
        if (first) {
            for (const packed of packedSeqs) {
                if (packed === chosen[0].seqId) continue;
                const seq = orig.loadSkeletal(packed);
                if (seq && seq.base.id === first.base.id) {
                    overlayId = packed;
                    break;
                }
            }
        }
        if (overlayId >= 0 && first) {
            const bones = first.skeletalBase.bones.length;
            const bytes: number[] = [];
            for (let k = 0; k * 8 < bones; k++) {
                let byte = 0;
                for (let b = 0; b < 8; b++) {
                    if ((8 * k + b) % 3 === 0) byte |= 1 << b;
                }
                bytes.push(byte);
            }
            const maskHex = bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
            recipes.push({ id: `m${chosen[0].modelId}/${light}/c${chosen[0].seqId}@0:${overlayId}@0:${maskHex}` });
        }
    }
    return recipes.map((r) => ({ id: r.id, modelIds: [], skeletalSeqs: [] }));
}

function maskFromHex(hex: string): boolean[] {
    const out: boolean[] = [];
    for (let k = 0; k < hex.length; k += 2) {
        const byte = Number.parseInt(hex.slice(k, k + 2), 16);
        for (let b = 0; b < 8; b++) out.push((byte & (1 << b)) !== 0);
    }
    return out;
}

function execute(orig: Original, recipeId: string): GoldenEntry {
    const [modelsPart, lightPart, opsPart] = recipeId.split("/");
    const modelIds = modelsPart.slice(1).split("+").map(Number);
    const [ambient, contrast, lx, ly, lz] = lightPart.split(",").map(Number);
    const datas: ModelDataLike[] = [];
    for (const id of modelIds) {
        const md = orig.getModelData(id);
        if (!md) throw new Error(`missing model ${id}`);
        datas.push(md);
    }
    const data = datas.length === 1 ? datas[0] : orig.mergeModels(datas);
    const model = data.light(orig.textureLoader, ambient, contrast, lx, ly, lz);
    const writer = new Writer();
    const frames = new Map<number, unknown>();
    const frame = (packed: number): unknown => {
        if (!frames.has(packed)) frames.set(packed, orig.loadFrame(packed));
        return frames.get(packed);
    };
    const ops = opsPart.split(",");
    writeStage(writer, model);
    for (const op of ops) {
        const kind = op[0];
        if (kind === "a") {
            model.animate(frame(Number(op.slice(1))), undefined, false);
        } else if (kind === "i") {
            const [both, alpha] = op.slice(1).split("@");
            const [a, b] = both.split(">");
            model.animateInterpolated(frame(Number(a)), frame(Number(b)), Number(alpha), false);
        } else if (kind === "v") {
            const parts = op.slice(1).split(":");
            const interleave = parts[2] ? parts[2].split(".").map(Number) : [];
            model.animateInterleavedFrames(frame(Number(parts[0])), false, frame(Number(parts[1])), false, interleave);
        } else if (kind === "s" && op.includes("@")) {
            const [packed, tick] = op.slice(1).split("@");
            model.animateSkeletal(orig.loadSkeletal(Number(packed)), Number(tick));
        } else if (kind === "c") {
            const [basePart, overlayPart, maskHex] = op.slice(1).split(":");
            const [basePacked, baseTick] = basePart.split("@");
            const [overlayPacked, overlayTick] = overlayPart.split("@");
            const baseSeq = orig.loadSkeletal(Number(basePacked));
            const overlaySeq = orig.loadSkeletal(Number(overlayPacked));
            model.animateSkeletalComposite(baseSeq, Number(baseTick), {
                masks: maskFromHex(maskHex),
                overlay: { seq: overlaySeq, frame: Number(overlayTick) },
            });
        } else if (kind === "r") {
            model.rotate(Number(op.slice(1)));
        } else if (kind === "t") {
            const [x, y, z] = op.slice(1).split(".").map(Number);
            model.translate(x, y, z);
        } else if (kind === "s") {
            const [x, y, z] = op.slice(1).split(".").map(Number);
            model.scale(x, y, z);
        }
        writeStage(writer, model);
    }
    writeBounds(writer, model);
    return { id: recipeId, writer };
}

async function generate(): Promise<GoldenEntry[]> {
    const orig = await loadOriginal(cacheDir());
    const recipes = await buildRecipes(orig);
    return recipes.map((r) => execute(orig, r.id));
}

async function generateOne(id: string): Promise<GoldenEntry | undefined> {
    const orig = await loadOriginal(cacheDir());
    const recipes = await buildRecipes(orig);
    if (!recipes.some((r) => r.id === id)) return undefined;
    return execute(orig, id);
}

const driver: GoldenDriver = { name: "models", generate, generateOne };
export default driver;
