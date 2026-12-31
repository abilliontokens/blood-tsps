// Golden "objtypes": every obj definition in the configs index (index 2,
// archive 10), decoded by the original ArchiveObjTypeLoader (without the
// PostProcessed wrapper). One record per id ("<id>"), fields in the fixed
// order mirrored by pkg/tsps/golden/objtypes_tests.blood. Booleans are i32
// 0/1; optional lists/strings carry a present flag before their value.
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

interface ObjTypeLike {
    id: number;
    model?: number;
    name: string;
    examine?: string;
    recolorFrom?: number[];
    recolorTo?: number[];
    retextureFrom?: number[];
    retextureTo?: number[];
    zoom2d: number;
    xan2d: number;
    yan2d: number;
    zan2d: number;
    offsetX2d: number;
    offsetY2d: number;
    op9?: string;
    stackability: number;
    price: number;
    wearPos: number;
    wearPos2: number;
    wearPos3: number;
    isMembers: boolean;
    groundActions: (string | null)[];
    entityOps: unknown;
    inventoryActions: (string | null)[];
    subops: ((string | null)[] | null)[] | null;
    shiftClickIndex: number;
    maleModel: number;
    maleModel1: number;
    maleOffset: number;
    femaleModel: number;
    femaleModel1: number;
    femaleOffset: number;
    maleModel2: number;
    femaleModel2: number;
    maleHeadModel: number;
    maleHeadModel2: number;
    femaleHeadModel: number;
    femaleHeadModel2: number;
    countObj?: (number | undefined)[];
    countCo?: (number | undefined)[];
    note: number;
    noteTemplate: number;
    resizeX: number;
    resizeY: number;
    resizeZ: number;
    ambient: number;
    contrast: number;
    team: number;
    isTradable: boolean;
    isUnlockable: boolean;
    category: number;
    weight: number;
    unnotedId: number;
    notedId: number;
    placeholder: number;
    placeholderTemplate: number;
    params?: Map<number, number | string>;
    manwearXOff: number;
    manwearYOff: number;
    manwearZOff: number;
    womanwearXOff: number;
    womanwearYOff: number;
    womanwearZOff: number;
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
    ArchiveObjTypeLoader: new (cacheInfo: CacheInfoLike, archive: ArchiveLike) => {
        load(id: number): ObjTypeLike;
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
    const objLoaderMod = (await importFrom("rs/config/objtype/ObjTypeLoader.ts")) as {
        ArchiveObjTypeLoader: Original["ArchiveObjTypeLoader"];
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
    const ref = table.getArchiveReference(10);
    const raw = store.read(2, 10);
    const archive = archMod.Archive.decode(
        10,
        ref.lastFileId,
        ref.fileCount,
        ref.fileIds,
        ref.fileNameHashes,
        new bbMod.ByteBuffer(contMod.Container.decode(new bbMod.ByteBuffer(raw)).data),
    );

    return {
        Archive: archMod.Archive,
        ArchiveObjTypeLoader: objLoaderMod.ArchiveObjTypeLoader,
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

function writeActions(writer: Writer, label: string, actions: (string | null | undefined)[]): void {
    writer.i32(`${label}Len`, actions.length);
    for (let i = 0; i < actions.length; i++) {
        const a = actions[i];
        b(writer, `${label}${i}Present`, a !== undefined && a !== null);
        if (a !== undefined && a !== null) writer.str(`${label}${i}`, a);
    }
}

function writeHoles(writer: Writer, label: string, v: (number | undefined)[] | undefined): void {
    b(writer, `${label}Present`, v !== undefined);
    if (v === undefined) return;
    writer.i32(`${label}Len`, v.length);
    for (let i = 0; i < v.length; i++) {
        b(writer, `${label}${i}Present`, v[i] !== undefined);
        writer.i32(`${label}${i}`, v[i] ?? 0);
    }
}

function recordFor(
    orig: Original,
    loader: InstanceType<Original["ArchiveObjTypeLoader"]>,
    id: number,
): GoldenEntry {
    const t = loader.load(id);
    const w = new Writer();
    w.i32("id", t.id);
    b(w, "modelPresent", t.model !== undefined);
    if (t.model !== undefined) w.i32("model", t.model);
    w.str("name", t.name);
    b(w, "examinePresent", t.examine !== undefined);
    if (t.examine !== undefined) w.str("examine", t.examine);
    optI32s(w, "recolorFrom", t.recolorFrom);
    optI32s(w, "recolorTo", t.recolorTo);
    optI32s(w, "retextureFrom", t.retextureFrom);
    optI32s(w, "retextureTo", t.retextureTo);
    w.i32("zoom2d", t.zoom2d);
    w.i32("xan2d", t.xan2d);
    w.i32("yan2d", t.yan2d);
    w.i32("zan2d", t.zan2d);
    w.i32("offsetX2d", t.offsetX2d);
    w.i32("offsetY2d", t.offsetY2d);
    b(w, "op9Present", t.op9 !== undefined);
    if (t.op9 !== undefined) w.str("op9", t.op9);
    w.i32("stackability", t.stackability);
    w.i32("price", t.price);
    w.i32("wearPos", t.wearPos);
    w.i32("wearPos2", t.wearPos2);
    w.i32("wearPos3", t.wearPos3);
    b(w, "isMembers", t.isMembers);
    writeActions(w, "groundActions", t.groundActions);
    writeEntityOps(w, t.entityOps);
    writeActions(w, "inventoryActions", t.inventoryActions);
    b(w, "subopsPresent", t.subops !== null);
    if (t.subops !== null) {
        w.i32("subopsLen", t.subops.length);
        for (let i = 0; i < t.subops.length; i++) {
            const inner = t.subops[i];
            b(w, `subops${i}Present`, inner !== null);
            if (inner !== null) writeActions(w, `subops${i}`, inner);
        }
    }
    w.i32("shiftClickIndex", t.shiftClickIndex);
    w.i32("maleModel", t.maleModel);
    w.i32("maleModel1", t.maleModel1);
    w.i32("maleOffset", t.maleOffset);
    w.i32("femaleModel", t.femaleModel);
    w.i32("femaleModel1", t.femaleModel1);
    w.i32("femaleOffset", t.femaleOffset);
    w.i32("maleModel2", t.maleModel2);
    w.i32("femaleModel2", t.femaleModel2);
    w.i32("maleHeadModel", t.maleHeadModel);
    w.i32("maleHeadModel2", t.maleHeadModel2);
    w.i32("femaleHeadModel", t.femaleHeadModel);
    w.i32("femaleHeadModel2", t.femaleHeadModel2);
    writeHoles(w, "countObj", t.countObj);
    writeHoles(w, "countCo", t.countCo);
    w.i32("note", t.note);
    w.i32("noteTemplate", t.noteTemplate);
    w.i32("resizeX", t.resizeX);
    w.i32("resizeY", t.resizeY);
    w.i32("resizeZ", t.resizeZ);
    w.i32("ambient", t.ambient);
    w.i32("contrast", t.contrast);
    w.i32("team", t.team);
    b(w, "isTradable", t.isTradable);
    b(w, "isUnlockable", t.isUnlockable);
    w.i32("category", t.category);
    w.i32("weight", t.weight);
    w.i32("unnotedId", t.unnotedId);
    w.i32("notedId", t.notedId);
    w.i32("placeholder", t.placeholder);
    w.i32("placeholderTemplate", t.placeholderTemplate);
    writeParams(w, t.params);
    w.i32("manwearXOff", t.manwearXOff);
    w.i32("manwearYOff", t.manwearYOff);
    w.i32("manwearZOff", t.manwearZOff);
    w.i32("womanwearXOff", t.womanwearXOff);
    w.i32("womanwearYOff", t.womanwearYOff);
    w.i32("womanwearZOff", t.womanwearZOff);
    return { id: `${id}`, writer: w };
}

async function generate(): Promise<GoldenEntry[]> {
    const orig = await loadOriginal(cacheDir());
    const loader = new orig.ArchiveObjTypeLoader(orig.cacheInfo, orig.archive);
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
    const loader = new orig.ArchiveObjTypeLoader(orig.cacheInfo, orig.archive);
    return recordFor(orig, loader, Number(id));
}

const driver: GoldenDriver = { name: "objtypes", generate, generateOne };
export default driver;
