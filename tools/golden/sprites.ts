// Golden "sprites": for every archive id in the sprite index (8), the
// decoded sprite group the original SpriteLoader produces: group size,
// palette, and per frame the trim, indexed pixels and alpha (length + CRC32,
// as in containers.ts) and the RGB expansion's length + CRC32. One record
// per archive id ("<id>"); field order is the schema shared with
// pkg/tsps/golden/sprites_tests.blood:
//   present u8 (1 loaded, 0 no sprite, 2 loader threw)
//   when present: count, width, height i32, palette i32[],
//   per frame: xOffset, yOffset, subWidth, subHeight i32,
//     pixelsLen, pixelsCrc i32, alphaPresent u8,
//     (alphaLen, alphaCrc i32 when present), rgbLen, rgbCrc i32.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, cacheDir, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

const INFO = {
    name: "osrs-243_2026-12-09",
    game: "oldschool",
    environment: "live",
    revision: 243,
    timestamp: "2026-12-09T12:15:05.785040Z",
    size: 0,
};

interface SpriteLike {
    width: number;
    height: number;
    subWidth: number;
    subHeight: number;
    xOffset: number;
    yOffset: number;
    pixels: Uint8Array;
    palette: Int32Array;
    alpha?: Uint8Array;
    getPixelsRgb(): Int32Array;
}

interface SpriteIndexLike {
    getArchiveIds(): Int32Array;
}

interface Original {
    system: { getIndex(id: number): SpriteIndexLike };
    SpriteLoader: { loadIntoIndexedSprites(index: unknown, id: number): SpriteLike[] | undefined };
    crc32(data: Uint8Array): number;
}

async function loadOriginal(dir: string): Promise<Original> {
    const client = path.join(tspsDir(), "client");
    const importFrom = async (rel: string) =>
        import(pathToFileURL(path.join(client, rel)).href);
    const csMod = (await importFrom("rs/cache/CacheSystem.ts")) as {
        CacheSystem: { fromFiles(info: typeof INFO, files: { files: Map<string, ArrayBuffer> }): Original["system"] };
    };
    const slMod = (await importFrom("rs/sprite/SpriteLoader.ts")) as { SpriteLoader: Original["SpriteLoader"] };
    const crcMod = (await importFrom("rs/util/Crc32.ts")) as { crc32: Original["crc32"] };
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
    const system = csMod.CacheSystem.fromFiles(INFO, { files });
    return { system, SpriteLoader: slMod.SpriteLoader, crc32: crcMod.crc32 };
}

function recordFor(orig: Original, spriteIndex: SpriteIndexLike, id: number): GoldenEntry {
    const w = new Writer();
    let sprites: SpriteLike[] | undefined;
    let threw = false;
    try {
        sprites = orig.SpriteLoader.loadIntoIndexedSprites(spriteIndex, id);
    } catch {
        threw = true;
    }
    if (threw) {
        w.u8("present", 2);
        return { id: String(id), writer: w };
    }
    if (!sprites) {
        w.u8("present", 0);
        return { id: String(id), writer: w };
    }
    w.u8("present", 1);
    w.i32("count", sprites.length);
    const first = sprites[0]!;
    w.i32("width", first.width).i32("height", first.height).i32s("palette", first.palette);
    for (const s of sprites) {
        w.i32("xOffset", s.xOffset)
            .i32("yOffset", s.yOffset)
            .i32("subWidth", s.subWidth)
            .i32("subHeight", s.subHeight)
            .i32("pixelsLen", s.pixels.length)
            .i32("pixelsCrc", orig.crc32(s.pixels) | 0);
        if (s.alpha) {
            w.u8("alphaPresent", 1).i32("alphaLen", s.alpha.length).i32("alphaCrc", orig.crc32(s.alpha) | 0);
        } else {
            w.u8("alphaPresent", 0);
        }
        const rgb = s.getPixelsRgb();
        const rgbBytes = new Uint8Array(rgb.buffer, rgb.byteOffset, rgb.byteLength);
        w.i32("rgbLen", rgb.length).i32("rgbCrc", orig.crc32(rgbBytes) | 0);
    }
    return { id: String(id), writer: w };
}

async function generate(): Promise<GoldenEntry[]> {
    const orig = await loadOriginal(cacheDir());
    const spriteIndex = orig.system.getIndex(8);
    return Array.from(spriteIndex.getArchiveIds()).map((id) => recordFor(orig, spriteIndex, id));
}

async function generateOne(id: string): Promise<GoldenEntry | undefined> {
    if (!/^\d+$/.test(id)) return undefined;
    const orig = await loadOriginal(cacheDir());
    return recordFor(orig, orig.system.getIndex(8), Number(id));
}

const driver: GoldenDriver = { name: "sprites", generate, generateOne };
export default driver;
