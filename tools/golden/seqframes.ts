// Golden "seqframes": every animation frame in the animations index (0),
// decoded by the original Dat2SeqFrame path. One record per frame-map
// archive ("frames/<archiveId>"); field order is the schema shared with
// pkg/tsps/golden/seqframes_tests.blood:
//   archiveId, fileCount,
//   per file: fileId, baseId, frameLength, transformCount, hasAlpha,
//     hasColor, crc32 (over the frame's Int32LE groups/x/y/z/resets),
//     [full fields when archiveId % 50 == 0: groups[], xs[], ys[], zs[],
//      resets[]]
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, cacheDir, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

interface FrameLike {
    frameLength: number;
    base: { id: number };
    transformCount: number;
    transformGroups: number[];
    transformX: number[];
    transformY: number[];
    transformZ: number[];
    resetOriginGroups: number[];
    hasAlphaTransform: boolean;
    hasColorTransform: boolean;
}
interface ArchiveLike {
    files: { id: number; data: Int8Array }[];
}
interface IndexLike {
    getArchiveIds(): number[];
    getArchive(id: number): ArchiveLike;
}
interface BaseLoaderLike {
    load(id: number): unknown;
}
interface Original {
    info: unknown;
    bases: BaseLoaderLike;
    anims: IndexLike;
    loadFrame(data: Int8Array): FrameLike;
    crc32(data: Uint8Array): number;
}

async function loadOriginal(dir: string): Promise<Original> {
    const client = path.join(tspsDir(), "client");
    const imp = async (rel: string): Promise<Record<string, unknown>> =>
        (await import(pathToFileURL(path.join(client, rel)).href)) as Record<string, unknown>;
    const memMod = await imp("rs/cache/store/MemoryStore.ts");
    const idxMod = await imp("rs/cache/CacheIndex.ts");
    const baseMod = await imp("rs/model/seq/SeqBaseLoader.ts");
    const frameMod = await imp("rs/model/seq/SeqFrame.ts");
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
    const skeletons = fromStore(1, store);
    const basesCtor = baseMod.IndexSeqBaseLoader as new (info: unknown, index: unknown) => BaseLoaderLike;
    const bases = new basesCtor(info, skeletons);
    const anims = fromStore(0, store) as unknown as IndexLike;
    const dat2 = frameMod.Dat2SeqFrame as { load(info: unknown, loader: unknown, data: Int8Array): FrameLike };
    return {
        info,
        bases,
        anims,
        loadFrame: (data) => dat2.load(info, bases, data),
        crc32: crcMod.crc32 as (data: Uint8Array) => number,
    };
}

function frameCrc(orig: Original, frame: FrameLike): number {
    const flat = [...frame.transformGroups, ...frame.transformX, ...frame.transformY, ...frame.transformZ, ...frame.resetOriginGroups];
    const buf = Buffer.alloc(flat.length * 4);
    flat.forEach((v, i) => buf.writeInt32LE(v | 0, i * 4));
    return orig.crc32(buf) | 0;
}

function recordFor(orig: Original, archiveId: number): GoldenEntry {
    const archive = orig.anims.getArchive(archiveId);
    const writer = new Writer().i32("archiveId", archiveId).i32("fileCount", archive.files.length);
    const full = archiveId % 50 === 0;
    for (const file of archive.files) {
        const frame = orig.loadFrame(file.data);
        writer
            .i32("fileId", file.id)
            .i32("baseId", frame.base.id)
            .i32("frameLength", frame.frameLength)
            .i32("transformCount", frame.transformCount)
            .i32("hasAlpha", frame.hasAlphaTransform ? 1 : 0)
            .i32("hasColor", frame.hasColorTransform ? 1 : 0)
            .i32("crc32", frameCrc(orig, frame));
        if (full) {
            writer
                .i32s("groups", [...frame.transformGroups])
                .i32s("xs", [...frame.transformX])
                .i32s("ys", [...frame.transformY])
                .i32s("zs", [...frame.transformZ])
                .i32s("resets", [...frame.resetOriginGroups]);
        }
    }
    return { id: `frames/${archiveId}`, writer };
}

async function generate(): Promise<GoldenEntry[]> {
    const orig = await loadOriginal(cacheDir());
    return [...orig.anims.getArchiveIds()]
        .sort((a, b) => a - b)
        .map((id) => recordFor(orig, id));
}

async function generateOne(id: string): Promise<GoldenEntry | undefined> {
    const m = /^frames\/(\d+)$/.exec(id);
    if (!m) return undefined;
    return recordFor(await loadOriginal(cacheDir()), Number(m[1]));
}

const driver: GoldenDriver = { name: "seqframes", generate, generateOne };
export default driver;
