// Golden "archives": for every index file in the cache and every archive in
// it, the raw group length and its CRC32. The bytes come from the original
// MemoryStore.read (sector reassembly), so this also pins the dat2 layout.
// Empty clusters (size 0) are skipped, matching the Blood disk layer's
// host.Cache.size() == -1. Record id is "<index>/<archive>"; fields are
// index i32, archive i32, len i32, crc32 i32 (unsigned CRC as bit pattern).
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, cacheDir, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

interface OriginalCache {
    store: { read(indexId: number, archiveId: number): Int8Array };
    crc32(data: Uint8Array): number;
    indices: { indexId: number; clusters: number }[];
}

async function loadOriginal(dir: string): Promise<OriginalCache> {
    // Dynamic import: the original tree lives outside this repo at a runtime
    // path (TSPS_DIR), so no static specifier can name it.
    const client = path.join(tspsDir(), "client");
    const memMod = (await import(
        pathToFileURL(path.join(client, "rs/cache/store/MemoryStore.ts")).href
    )) as { MemoryStore: { fromFiles(files: { files: Map<string, ArrayBuffer> }): OriginalCache["store"] } };
    const crcMod = (await import(
        pathToFileURL(path.join(client, "rs/util/Crc32.ts")).href
    )) as { crc32(data: Uint8Array): number };

    const names = (await readdir(dir)).filter((n) => n.startsWith("main_file_cache."));
    const files = new Map<string, ArrayBuffer>();
    for (const name of names) {
        const buf = await readFile(path.join(dir, name));
        files.set(name, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
    }
    const store = memMod.MemoryStore.fromFiles({ files });

    const indices: { indexId: number; clusters: number }[] = [];
    for (const name of names) {
        const m = /^main_file_cache\.idx(\d+)$/.exec(name);
        if (!m) continue;
        const indexId = Number(m[1]);
        indices.push({ indexId, clusters: Math.floor(files.get(name)!.byteLength / 6) });
    }
    indices.sort((a, b) => a.indexId - b.indexId);
    return { store, crc32: crcMod.crc32, indices };
}

function recordFor(orig: OriginalCache, indexId: number, archiveId: number, raw: Int8Array): GoldenEntry {
    const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    const writer = new Writer()
        .i32("index", indexId)
        .i32("archive", archiveId)
        .i32("len", raw.byteLength)
        .i32("crc32", orig.crc32(bytes) | 0);
    return { id: `${indexId}/${archiveId}`, writer };
}

async function generate(): Promise<GoldenEntry[]> {
    const orig = await loadOriginal(cacheDir());
    const entries: GoldenEntry[] = [];
    for (const { indexId, clusters } of orig.indices) {
        for (let archiveId = 0; archiveId < clusters; archiveId++) {
            const raw = orig.store.read(indexId, archiveId);
            if (raw.byteLength === 0) continue;
            entries.push(recordFor(orig, indexId, archiveId, raw));
        }
    }
    return entries;
}

async function generateOne(id: string): Promise<GoldenEntry | undefined> {
    const m = /^(\d+)\/(\d+)$/.exec(id);
    if (!m) return undefined;
    const orig = await loadOriginal(cacheDir());
    const raw = orig.store.read(Number(m[1]), Number(m[2]));
    if (raw.byteLength === 0) return undefined;
    return recordFor(orig, Number(m[1]), Number(m[2]), raw);
}

const driver: GoldenDriver = { name: "archives", generate, generateOne };
export default driver;
