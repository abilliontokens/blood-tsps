// Golden "loctypes": every loc definition in the configs index (index 2,
// archive 6), decoded by the original ArchiveLocTypeLoader. One record per
// id ("<id>"), fields in the fixed order mirrored by
// pkg/tsps/golden/loctypes_tests.blood. Booleans are i32 0/1; optional
// lists/strings carry a present flag before their value; actions and
// entity ops carry lengths and per-entry presence.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, cacheDir, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

// The original tree lives outside this repo at a runtime path (TSPS_DIR), so
// its modules are dynamic-imported and described structurally (as in
// containers.ts).
interface ByteBufferLike {
    readonly __brand: unique symbol;
}

interface ArchiveLike {
    fileIds: Int32Array;
}

interface ReferenceTableLike {
    getArchiveReference(id: number): {
        lastFileId: number;
        fileCount: number;
        fileIds: Int32Array;
        fileNameHashes: Int32Array;
    };
}

interface ConditionalOpNameLike {
    varpId: number;
    varbitId: number;
    min: number;
    max: number;
    name: string;
}

interface EntitySubOpLike {
    name?: string;
    conditional?: ConditionalOpNameLike[];
}

interface EntityOpsLike {
    conditional: Map<number, ConditionalOpNameLike[]>;
    subOps: Map<number, Map<number, EntitySubOpLike>>;
}

interface ParamsLike extends Map<number, number | string> {}

interface LocTypeLike {
    id: number;
    lowDetail: boolean;
    name: string;
    desc?: string;
    models?: number[][];
    types?: number[];
    recolorFrom?: number[];
    recolorTo?: number[];
    retextureFrom?: number[];
    retextureTo?: number[];
    sizeX: number;
    sizeY: number;
    clipType: number;
    clipMask: number;
    blocksProjectile: boolean;
    isInteractive: number;
    contouredGround: number;
    contourGroundType: number;
    contourGroundParam: number;
    mergeNormals: boolean;
    modelClipped: boolean;
    seqId: number;
    decorDisplacement: number;
    ambient: number;
    contrast: number;
    actions: (string | undefined)[];
    entityOps: unknown;
    mapFunctionId: number;
    mapSceneId: number;
    flipMapSceneSprite: boolean;
    isRotated: boolean;
    clipped: boolean;
    modelSizeX: number;
    modelSizeHeight: number;
    modelSizeY: number;
    offsetX: number;
    offsetHeight: number;
    offsetY: number;
    obstructsGround: boolean;
    isHollow: boolean;
    supportItems: number;
    transforms?: number[];
    transformVarbit: number;
    transformVarp: number;
    ambientSoundId: number;
    soundMaxDistance: number;
    ambientSoundChangeTicksMin: number;
    ambientSoundChangeTicksMax: number;
    soundMinDistance: number;
    soundDistanceFadeCurve: number;
    soundFadeInDuration: number;
    soundFadeOutDuration: number;
    soundFadeInCurve: number;
    soundFadeOutCurve: number;
    soundAreaRadiusOverride: number;
    hasSpatialAmbient: boolean;
    loopMultiSoundSequentially: boolean;
    useExactSoundPosition: boolean;
    deferredAmbientSwap: boolean;
    resetAmbientOnLoopRestart: boolean;
    ambientSoundIds?: number[];
    seqRandomStart: boolean;
    randomSeqIds?: number[];
    randomSeqDelays?: number[];
    params?: ParamsLike;
}

interface CacheInfoLike {
    name: string;
    game: string;
    environment: string;
    revision: number;
    timestamp: string;
    size: number;
}

interface Original {
    Archive: {
        decode(
            id: number,
            lastFileId: number,
            fileCount: number,
            fileIds: Int32Array,
            fileNameHashes: Int32Array,
            data: ByteBufferLike,
        ): ArchiveLike;
    };
    ArchiveLocTypeLoader: new (cacheInfo: CacheInfoLike, archive: ArchiveLike) => {
        load(id: number): LocTypeLike;
        getCount(): number;
    };
    ByteBuffer: new (data?: Int8Array) => ByteBufferLike;
    Container: { decode(buffer: ByteBufferLike): { data: Int8Array } };
    ReferenceTable: { decode(buffer: ByteBufferLike): ReferenceTableLike };
    cacheInfo: CacheInfoLike;
    archive: ArchiveLike;
}

async function loadOriginal(dir: string): Promise<Original> {
    const client = path.join(tspsDir(), "client");
    const importFrom = async (rel: string) => import(pathToFileURL(path.join(client, rel)).href);
    const memMod = (await importFrom("rs/cache/store/MemoryStore.ts")) as {
        MemoryStore: { fromFiles(files: { files: Map<string, ArrayBuffer> }): { read(i: number, a: number): Int8Array } };
    };
    const bbMod = (await importFrom("rs/io/ByteBuffer.ts")) as { ByteBuffer: Original["ByteBuffer"] };
    const contMod = (await importFrom("rs/cache/Container.ts")) as { Container: Original["Container"] };
    const refMod = (await importFrom("rs/cache/ref/ReferenceTable.ts")) as { ReferenceTable: Original["ReferenceTable"] };
    const archMod = (await importFrom("rs/cache/Archive.ts")) as { Archive: Original["Archive"] };
    const locLoaderMod = (await importFrom("rs/config/loctype/LocTypeLoader.ts")) as {
        ArchiveLocTypeLoader: Original["ArchiveLocTypeLoader"];
    };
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

    let cacheInfo: CacheInfoLike = {
        name: "osrs-243_2026-12-09",
        game: "oldschool",
        environment: "live",
        revision: 243,
        timestamp: "2026-12-09T12:15:05.785040Z",
        size: 215336364,
    };
    try {
        const list = JSON.parse(await readFile(path.join(path.dirname(dir), "caches.json"), "utf8")) as CacheInfoLike[];
        const match = list.find((e) => e.name === path.basename(dir));
        if (match) cacheInfo = match;
    } catch {
        // Keep the fallback above.
    }

    const meta = store.read(255, 2);
    const table = refMod.ReferenceTable.decode(new bbMod.ByteBuffer(contMod.Container.decode(new bbMod.ByteBuffer(meta)).data));
    const ref = table.getArchiveReference(6);
    const raw = store.read(2, 6);
    const archive = archMod.Archive.decode(
        6,
        ref.lastFileId,
        ref.fileCount,
        ref.fileIds,
        ref.fileNameHashes,
        new bbMod.ByteBuffer(contMod.Container.decode(new bbMod.ByteBuffer(raw)).data),
    );

    return {
        Archive: archMod.Archive,
        ArchiveLocTypeLoader: locLoaderMod.ArchiveLocTypeLoader,
        ByteBuffer: bbMod.ByteBuffer,
        Container: contMod.Container,
        ReferenceTable: refMod.ReferenceTable,
        cacheInfo,
        archive,
    };
}

function b(writer: Writer, label: string, v: unknown): void {
    writer.i32(label, v ? 1 : 0);
}

function optI32s(writer: Writer, label: string, v: number[] | undefined): void {
    b(writer, `${label}Present`, v !== undefined);
    if (v !== undefined) writer.i32s(label, v);
}

function writeParams(writer: Writer, params: ParamsLike | undefined): void {
    b(writer, "paramsPresent", params !== undefined);
    if (params === undefined) return;
    writer.i32("paramsCount", params.size);
    for (const [key, value] of params) {
        writer.i32("paramKey", key);
        if (typeof value === "string") {
            writer.i32("paramKind", 1);
            writer.str("paramValue", value);
        } else {
            writer.i32("paramKind", 0);
            writer.i32("paramValue", value ?? 0);
        }
    }
}

function writeEntityOps(writer: Writer, entityOps: unknown): void {
    const ops = entityOps as EntityOpsLike;
    writer.i32("entityOpsConditionalCount", ops.conditional.size);
    for (const [op, list] of ops.conditional) {
        writer.i32("condOp", op);
        writer.i32("condCount", list.length);
        for (const c of list) {
            writer.i32("condVarp", c.varpId);
            writer.i32("condVarbit", c.varbitId);
            writer.i32("condMin", c.min);
            writer.i32("condMax", c.max);
            writer.str("condName", c.name);
        }
    }
    writer.i32("entityOpsSubOpsCount", ops.subOps.size);
    for (const [op, inner] of ops.subOps) {
        writer.i32("subOpIndex", op);
        writer.i32("subCount", inner.size);
        for (const [sub, entry] of inner) {
            writer.i32("subId", sub);
            b(writer, "subNamePresent", entry.name !== undefined);
            if (entry.name !== undefined) writer.str("subName", entry.name);
            const list = entry.conditional ?? [];
            writer.i32("subCondCount", list.length);
            for (const c of list) {
                writer.i32("condVarp", c.varpId);
                writer.i32("condVarbit", c.varbitId);
                writer.i32("condMin", c.min);
                writer.i32("condMax", c.max);
                writer.str("condName", c.name);
            }
        }
    }
}

function recordFor(
    orig: Original,
    loader: InstanceType<Original["ArchiveLocTypeLoader"]>,
    id: number,
): GoldenEntry {
    const t = loader.load(id);
    const w = new Writer();
    w.i32("id", t.id);
    b(w, "lowDetail", t.lowDetail);
    w.str("name", t.name);
    b(w, "descPresent", t.desc !== undefined);
    if (t.desc !== undefined) w.str("desc", t.desc);
    b(w, "modelsPresent", t.models !== undefined);
    if (t.models !== undefined) {
        w.i32("modelsRows", t.models.length);
        for (const row of t.models) w.i32s("modelRow", row);
    }
    optI32s(w, "types", t.types);
    optI32s(w, "recolorFrom", t.recolorFrom);
    optI32s(w, "recolorTo", t.recolorTo);
    optI32s(w, "retextureFrom", t.retextureFrom);
    optI32s(w, "retextureTo", t.retextureTo);
    w.i32("sizeX", t.sizeX);
    w.i32("sizeY", t.sizeY);
    w.i32("clipType", t.clipType);
    w.i32("clipMask", t.clipMask);
    b(w, "blocksProjectile", t.blocksProjectile);
    w.i32("isInteractive", t.isInteractive);
    w.i32("contouredGround", t.contouredGround);
    w.i32("contourGroundType", t.contourGroundType);
    w.i32("contourGroundParam", t.contourGroundParam);
    b(w, "mergeNormals", t.mergeNormals);
    b(w, "modelClipped", t.modelClipped);
    w.i32("seqId", t.seqId);
    w.i32("decorDisplacement", t.decorDisplacement);
    w.i32("ambient", t.ambient);
    w.i32("contrast", t.contrast);
    w.i32("actionsLen", t.actions.length);
    for (let i = 0; i < t.actions.length; i++) {
        const a = t.actions[i];
        b(w, `action${i}Present`, a !== undefined);
        if (a !== undefined) w.str(`action${i}`, a);
    }
    writeEntityOps(w, t.entityOps);
    w.i32("mapFunctionId", t.mapFunctionId);
    w.i32("mapSceneId", t.mapSceneId);
    b(w, "flipMapSceneSprite", t.flipMapSceneSprite);
    b(w, "isRotated", t.isRotated);
    b(w, "clipped", t.clipped);
    w.i32("modelSizeX", t.modelSizeX);
    w.i32("modelSizeHeight", t.modelSizeHeight);
    w.i32("modelSizeY", t.modelSizeY);
    w.i32("offsetX", t.offsetX);
    w.i32("offsetHeight", t.offsetHeight);
    w.i32("offsetY", t.offsetY);
    b(w, "obstructsGround", t.obstructsGround);
    b(w, "isHollow", t.isHollow);
    w.i32("supportItems", t.supportItems);
    optI32s(w, "transforms", t.transforms);
    w.i32("transformVarbit", t.transformVarbit);
    w.i32("transformVarp", t.transformVarp);
    w.i32("ambientSoundId", t.ambientSoundId);
    w.i32("soundMaxDistance", t.soundMaxDistance);
    w.i32("ambientSoundChangeTicksMin", t.ambientSoundChangeTicksMin);
    w.i32("ambientSoundChangeTicksMax", t.ambientSoundChangeTicksMax);
    w.i32("soundMinDistance", t.soundMinDistance);
    w.i32("soundDistanceFadeCurve", t.soundDistanceFadeCurve);
    w.i32("soundFadeInDuration", t.soundFadeInDuration);
    w.i32("soundFadeOutDuration", t.soundFadeOutDuration);
    w.i32("soundFadeInCurve", t.soundFadeInCurve);
    w.i32("soundFadeOutCurve", t.soundFadeOutCurve);
    w.i32("soundAreaRadiusOverride", t.soundAreaRadiusOverride);
    b(w, "hasSpatialAmbient", t.hasSpatialAmbient);
    b(w, "loopMultiSoundSequentially", t.loopMultiSoundSequentially);
    b(w, "useExactSoundPosition", t.useExactSoundPosition);
    b(w, "deferredAmbientSwap", t.deferredAmbientSwap);
    b(w, "resetAmbientOnLoopRestart", t.resetAmbientOnLoopRestart);
    optI32s(w, "ambientSoundIds", t.ambientSoundIds);
    b(w, "seqRandomStart", t.seqRandomStart);
    optI32s(w, "randomSeqIds", t.randomSeqIds);
    optI32s(w, "randomSeqDelays", t.randomSeqDelays);
    writeParams(w, t.params);
    return { id: `${id}`, writer: w };
}

async function generate(): Promise<GoldenEntry[]> {
    const orig = await loadOriginal(cacheDir());
    const loader = new orig.ArchiveLocTypeLoader(orig.cacheInfo, orig.archive);
    const count = loader.getCount();
    const entries: GoldenEntry[] = [];
    for (let id = 0; id < count; id++) {
        entries.push(recordFor(orig, loader, id));
    }
    return entries;
}

async function generateOne(id: string): Promise<GoldenEntry | undefined> {
    if (!/^\d+$/.test(id)) return undefined;
    const orig = await loadOriginal(cacheDir());
    const loader = new orig.ArchiveLocTypeLoader(orig.cacheInfo, orig.archive);
    return recordFor(orig, loader, Number(id));
}

const driver: GoldenDriver = { name: "loctypes", generate, generateOne };
export default driver;
