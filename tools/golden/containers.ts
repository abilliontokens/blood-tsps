// Golden "containers": for every index, its reference table fields and,
// per archive, every decoded file's id, length and CRC32. One record per
// index ("<index>"); the field order is the schema shared with
// pkg/tsps/golden/containers_tests.blood:
//   index, protocol, revision, named, usesWhirlpool, archiveCount,
//   lastArchiveId, archiveIds[],
//   per archive: id, nameHash, crc, revision, fileCount, lastFileId,
//     fileIds[], fileNameHashes[], whirlpool bytes, rawGroupLen (-1 when
//     the group is empty/missing), compression (-1 when missing),
//     decodedFileCount,
//     per file: fileId, len, crc32.
// A missing/empty meta group emits the invalid-table fields (-1, -1, 0, 0,
// 0, -1, []), matching ReferenceTable.INVALID_TABLE.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, cacheDir, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

/** Opaque cursor: constructed from bytes, then handed back to the decoders. */
interface ByteBufferLike {
    readonly __brand: unique symbol;
}

interface DecodedContainer {
    compression: number;
    data: Int8Array;
}

interface ArchiveReferenceLike {
    nameHash: number;
    crc: number;
    revision: number;
    fileCount: number;
    lastFileId: number;
    fileIds: Int32Array;
    fileNameHashes?: Int32Array;
    whirlpool?: Int8Array;
}

interface ReferenceTableLike {
    protocol: number;
    revision: number;
    named: boolean;
    usesWhirlpool: boolean;
    archiveCount: number;
    lastArchiveId: number;
    archiveIds: Int32Array;
    getArchiveReference(id: number): ArchiveReferenceLike;
}

interface ArchiveLike {
    fileIds: Int32Array;
    getFile(id: number): { data: Int8Array };
}

interface Original {
    readGroup(indexId: number, archiveId: number): Int8Array;
    crc32(data: Uint8Array): number;
    indices: number[];
    // Classes loaded from the original tree; this driver only touches the
    // fields and methods named in the structural types above.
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
}

async function loadOriginal(dir: string): Promise<Original> {
    const client = path.join(tspsDir(), "client");
    const importFrom = async (rel: string) =>
        import(pathToFileURL(path.join(client, rel)).href);
    const memMod = (await importFrom("rs/cache/store/MemoryStore.ts")) as {
        MemoryStore: { fromFiles(files: { files: Map<string, ArrayBuffer> }): { read(i: number, a: number): Int8Array } };
    };
    const crcMod = (await importFrom("rs/util/Crc32.ts")) as { crc32(data: Uint8Array): number };
    const bbMod = (await importFrom("rs/io/ByteBuffer.ts")) as { ByteBuffer: Original["ByteBuffer"] };
    const contMod = (await importFrom("rs/cache/Container.ts")) as { Container: Original["Container"] };
    const refMod = (await importFrom("rs/cache/ref/ReferenceTable.ts")) as { ReferenceTable: Original["ReferenceTable"] };
    const archMod = (await importFrom("rs/cache/Archive.ts")) as { Archive: Original["Archive"] };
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

    const indices: number[] = [];
    for (const name of names) {
        const m = /^main_file_cache\.idx(\d+)$/.exec(name);
        if (!m) continue;
        const indexId = Number(m[1]);
        if (indexId !== 255) indices.push(indexId);
    }
    indices.sort((a, b) => a - b);
    return {
        readGroup: (i, a) => store.read(i, a),
        crc32: crcMod.crc32,
        indices,
        Archive: archMod.Archive,
        ByteBuffer: bbMod.ByteBuffer,
        Container: contMod.Container,
        ReferenceTable: refMod.ReferenceTable,
    };
}

function invalidRecord(indexId: number): GoldenEntry {
    const writer = new Writer()
        .i32("index", indexId)
        .i32("protocol", -1)
        .i32("revision", -1)
        .i32("named", 0)
        .i32("usesWhirlpool", 0)
        .i32("archiveCount", 0)
        .i32("lastArchiveId", -1)
        .i32s("archiveIds", []);
    return { id: `${indexId}`, writer };
}

function recordFor(orig: Original, indexId: number): GoldenEntry {
    let meta: Int8Array;
    try {
        meta = orig.readGroup(255, indexId);
    } catch {
        return invalidRecord(indexId);
    }
    if (meta.byteLength === 0) return invalidRecord(indexId);

    const container = orig.Container.decode(new orig.ByteBuffer(meta));
    // ReferenceTable's CRC/revision DataViews use offsets relative to the
    // backing buffer. An uncompressed container is a view past its header.
    const payload = container.data.byteOffset === 0 ? container.data : new Int8Array(container.data);
    const table = orig.ReferenceTable.decode(new orig.ByteBuffer(payload));

    const writer = new Writer()
        .i32("index", indexId)
        .i32("protocol", table.protocol)
        .i32("revision", table.revision)
        .i32("named", table.named ? 1 : 0)
        .i32("usesWhirlpool", table.usesWhirlpool ? 1 : 0)
        .i32("archiveCount", table.archiveCount)
        .i32("lastArchiveId", table.lastArchiveId)
        .i32s("archiveIds", table.archiveIds);

    for (const archiveId of table.archiveIds) {
        const ref = table.getArchiveReference(archiveId);
        writer
            .i32("archiveId", archiveId)
            .i32("nameHash", ref.nameHash)
            .i32("crc", ref.crc)
            .i32("revision", ref.revision)
            .i32("fileCount", ref.fileCount)
            .i32("lastFileId", ref.lastFileId)
            .i32s("fileIds", ref.fileIds)
            .i32s("fileNameHashes", ref.fileNameHashes ?? [])
            .bytes("whirlpool", ref.whirlpool ? new Uint8Array(ref.whirlpool.buffer, ref.whirlpool.byteOffset, ref.whirlpool.byteLength) : new Uint8Array(0));

        let raw: Int8Array;
        try {
            raw = orig.readGroup(indexId, archiveId);
        } catch {
            raw = new Int8Array(0);
        }
        if (raw.byteLength === 0) {
            writer.i32("groupLen", -1).i32("compression", -1).i32("decodedFileCount", 0);
            continue;
        }
        const decoded = orig.Container.decode(new orig.ByteBuffer(raw));
        const archive = orig.Archive.decode(
            archiveId,
            ref.lastFileId,
            ref.fileCount,
            ref.fileIds,
            ref.fileNameHashes,
            new orig.ByteBuffer(decoded.data),
        );
        writer
            .i32("groupLen", raw.byteLength)
            .i32("compression", decoded.compression)
            .i32("decodedFileCount", archive.fileIds.length);
        for (const fileId of archive.fileIds) {
            const file = archive.getFile(fileId);
            const bytes = new Uint8Array(file.data.buffer, file.data.byteOffset, file.data.byteLength);
            writer
                .i32("fileId", fileId)
                .i32("len", file.data.byteLength)
                .i32("crc32", orig.crc32(bytes) | 0);
        }
    }
    return { id: `${indexId}`, writer };
}

async function generate(): Promise<GoldenEntry[]> {
    const orig = await loadOriginal(cacheDir());
    return orig.indices.map((indexId) => recordFor(orig, indexId));
}

async function generateOne(id: string): Promise<GoldenEntry | undefined> {
    if (!/^\d+$/.test(id)) return undefined;
    const orig = await loadOriginal(cacheDir());
    return recordFor(orig, Number(id));
}

const driver: GoldenDriver = { name: "containers", generate, generateOne };
export default driver;
