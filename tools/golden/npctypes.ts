// Golden "npctypes": every NPC definition in the configs index (index 2,
// archive 9), decoded by the original ArchiveNpcTypeLoader. One record per
// id ("<id>"), fields in the fixed order mirrored by
// pkg/tsps/golden/npctypes_tests.blood. Booleans are i32 0/1; optional
// lists/strings carry a present flag before their value.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, cacheDir, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

// The original tree lives outside this repo at a runtime path (TSPS_DIR), so
// its modules are dynamic-imported and described structurally.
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

interface NpcTypeLike {
    id: number;
    name: string;
    desc?: string;
    size: number;
    modelIds?: number[];
    chatheadModelIds?: number[];
    idleSeqId: number;
    turnLeftSeqId: number;
    turnRightSeqId: number;
    walkSeqId: number;
    walkBackSeqId: number;
    walkLeftSeqId: number;
    walkRightSeqId: number;
    runSeqId: number;
    runBackSeqId: number;
    runLeftSeqId: number;
    runRightSeqId: number;
    crawlSeqId: number;
    crawlBackSeqId: number;
    crawlLeftSeqId: number;
    crawlRightSeqId: number;
    recolorFrom?: number[];
    recolorTo?: number[];
    retextureFrom?: number[];
    retextureTo?: number[];
    actions: (string | undefined)[];
    entityOps: unknown;
    drawMapDot: boolean;
    combatLevel: number;
    attackLevel: number;
    defenceLevel: number;
    strengthLevel: number;
    hitpoints: number;
    rangedLevel: number;
    magicLevel: number;
    attackSpeed: number;
    widthScale: number;
    heightScale: number;
    isVisible: boolean;
    drawPriority: number;
    ambient: number;
    contrast: number;
    headIconPrayer: number;
    headIconSpriteIds?: number[];
    headIconSpriteIndices?: number[];
    rotationSpeed: number;
    canHideForOverlap: boolean;
    overlapTintHsl: number;
    transforms?: number[];
    transformVarbit: number;
    transformVarp: number;
    isInteractable: boolean;
    isClickable: boolean;
    isClipped: boolean;
    isFollower: boolean;
    lowPriorityFollowerOps: boolean;
    category: number;
    loginScreenProps: number;
    spawnDirection: number;
    heightOffset: number;
    footprintSize: number;
    basTypeId: number;
    params?: Map<number, number | string>;
    isPet?: boolean;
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
    ArchiveNpcTypeLoader: new (cacheInfo: CacheInfoLike, archive: ArchiveLike) => {
        load(id: number): NpcTypeLike;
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
    const npcLoaderMod = (await importFrom("rs/config/npctype/NpcTypeLoader.ts")) as {
        ArchiveNpcTypeLoader: Original["ArchiveNpcTypeLoader"];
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
    const ref = table.getArchiveReference(9);
    const raw = store.read(2, 9);
    const archive = archMod.Archive.decode(
        9,
        ref.lastFileId,
        ref.fileCount,
        ref.fileIds,
        ref.fileNameHashes,
        new bbMod.ByteBuffer(contMod.Container.decode(new bbMod.ByteBuffer(raw)).data),
    );

    return {
        Archive: archMod.Archive,
        ArchiveNpcTypeLoader: npcLoaderMod.ArchiveNpcTypeLoader,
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

function writeParams(writer: Writer, params: Map<number, number | string> | undefined): void {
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
    loader: InstanceType<Original["ArchiveNpcTypeLoader"]>,
    id: number,
): GoldenEntry {
    const t = loader.load(id);
    const w = new Writer();
    w.i32("id", t.id);
    w.str("name", t.name);
    b(w, "descPresent", t.desc !== undefined);
    if (t.desc !== undefined) w.str("desc", t.desc);
    w.i32("size", t.size);
    optI32s(w, "modelIds", t.modelIds);
    optI32s(w, "chatheadModelIds", t.chatheadModelIds);
    w.i32("idleSeqId", t.idleSeqId);
    w.i32("turnLeftSeqId", t.turnLeftSeqId);
    w.i32("turnRightSeqId", t.turnRightSeqId);
    w.i32("walkSeqId", t.walkSeqId);
    w.i32("walkBackSeqId", t.walkBackSeqId);
    w.i32("walkLeftSeqId", t.walkLeftSeqId);
    w.i32("walkRightSeqId", t.walkRightSeqId);
    w.i32("runSeqId", t.runSeqId);
    w.i32("runBackSeqId", t.runBackSeqId);
    w.i32("runLeftSeqId", t.runLeftSeqId);
    w.i32("runRightSeqId", t.runRightSeqId);
    w.i32("crawlSeqId", t.crawlSeqId);
    w.i32("crawlBackSeqId", t.crawlBackSeqId);
    w.i32("crawlLeftSeqId", t.crawlLeftSeqId);
    w.i32("crawlRightSeqId", t.crawlRightSeqId);
    optI32s(w, "recolorFrom", t.recolorFrom);
    optI32s(w, "recolorTo", t.recolorTo);
    optI32s(w, "retextureFrom", t.retextureFrom);
    optI32s(w, "retextureTo", t.retextureTo);
    w.i32("actionsLen", t.actions.length);
    for (let i = 0; i < t.actions.length; i++) {
        const a = t.actions[i];
        b(w, `action${i}Present`, a !== undefined);
        if (a !== undefined) w.str(`action${i}`, a);
    }
    writeEntityOps(w, t.entityOps);
    b(w, "drawMapDot", t.drawMapDot);
    w.i32("combatLevel", t.combatLevel);
    w.i32("attackLevel", t.attackLevel);
    w.i32("defenceLevel", t.defenceLevel);
    w.i32("strengthLevel", t.strengthLevel);
    w.i32("hitpoints", t.hitpoints);
    w.i32("rangedLevel", t.rangedLevel);
    w.i32("magicLevel", t.magicLevel);
    w.i32("attackSpeed", t.attackSpeed);
    w.i32("widthScale", t.widthScale);
    w.i32("heightScale", t.heightScale);
    b(w, "isVisible", t.isVisible);
    w.i32("drawPriority", t.drawPriority);
    w.i32("ambient", t.ambient);
    w.i32("contrast", t.contrast);
    w.i32("headIconPrayer", t.headIconPrayer);
    optI32s(w, "headIconSpriteIds", t.headIconSpriteIds);
    optI32s(w, "headIconSpriteIndices", t.headIconSpriteIndices);
    w.i32("rotationSpeed", t.rotationSpeed);
    b(w, "canHideForOverlap", t.canHideForOverlap);
    w.i32("overlapTintHsl", t.overlapTintHsl);
    optI32s(w, "transforms", t.transforms);
    w.i32("transformVarbit", t.transformVarbit);
    w.i32("transformVarp", t.transformVarp);
    b(w, "isInteractable", t.isInteractable);
    b(w, "isClickable", t.isClickable);
    b(w, "isClipped", t.isClipped);
    b(w, "isFollower", t.isFollower);
    b(w, "lowPriorityFollowerOps", t.lowPriorityFollowerOps);
    w.i32("category", t.category);
    w.i32("loginScreenProps", t.loginScreenProps);
    w.i32("spawnDirection", t.spawnDirection);
    w.i32("heightOffset", t.heightOffset);
    w.i32("footprintSize", t.footprintSize);
    w.i32("basTypeId", t.basTypeId);
    writeParams(w, t.params);
    b(w, "isPet", t.isPet);
    return { id: `${id}`, writer: w };
}

async function generate(): Promise<GoldenEntry[]> {
    const orig = await loadOriginal(cacheDir());
    const loader = new orig.ArchiveNpcTypeLoader(orig.cacheInfo, orig.archive);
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
    const loader = new orig.ArchiveNpcTypeLoader(orig.cacheInfo, orig.archive);
    return recordFor(orig, loader, Number(id));
}

const driver: GoldenDriver = { name: "npctypes", generate, generateOne };
export default driver;
