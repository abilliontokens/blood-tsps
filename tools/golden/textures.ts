// Golden "textures": for every texture id in SpriteTextureLoader.load
// (simplified definitions, rev >= 233), the decoded definition fields, the
// loader's per-id answers (index/material/animation/frame count) and the
// ARGB pixels at 128 and 64 (length + CRC32), plus 128 at brightness 0.8.
// One record per texture id ("<id>") plus "__ids" with the full id list;
// field order is the schema shared with pkg/tsps/golden/textures_tests.blood.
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

interface TextureDefinitionLike {
    averageHsl: number;
    opaque: boolean;
    spriteCount: number;
    spriteIds: number[];
    transforms: number[];
    animationDirection: number;
    animationSpeed: number;
    spriteTypes?: number[];
    unused?: number[];
}

interface TextureMaterialLike {
    animU: number;
    animV: number;
    alphaCutOff: number;
    frameCount: number;
    animSpeed: number;
}

interface TextureLoaderLike {
    definitions: Map<number, TextureDefinitionLike>;
    getTextureIds(): number[];
    getTextureIndex(id: number): number;
    isSmall(id: number): boolean;
    isSd(id: number): boolean;
    isTransparent(id: number): boolean;
    getAverageHsl(id: number): number;
    getAnimationUv(id: number): [number, number];
    getMaterial(id: number): TextureMaterialLike;
    getFrameCount(id: number): number;
    getPixelsArgb(id: number, size: number, flipH: boolean, brightness: number, frame?: number): Int32Array;
}

interface CacheSystemLike {
    getIndex(id: number): unknown;
}

interface Original {
    system: CacheSystemLike;
    SpriteTextureLoader: {
        load(textureIndex: unknown, spriteIndex: unknown, isSimplified: boolean): TextureLoaderLike;
    };
    crc32(data: Uint8Array): number;
}

async function loadOriginal(dir: string): Promise<Original> {
    const client = path.join(tspsDir(), "client");
    const importFrom = async (rel: string) =>
        import(pathToFileURL(path.join(client, rel)).href);
    const csMod = (await importFrom("rs/cache/CacheSystem.ts")) as {
        CacheSystem: { fromFiles(info: typeof INFO, files: { files: Map<string, ArrayBuffer> }): CacheSystemLike };
    };
    const stMod = (await importFrom("rs/texture/SpriteTextureLoader.ts")) as { SpriteTextureLoader: Original["SpriteTextureLoader"] };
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
    return { system, SpriteTextureLoader: stMod.SpriteTextureLoader, crc32: crcMod.crc32 };
}

function pixelBlock(w: Writer, label: string, orig: Original, loader: TextureLoaderLike, id: number, size: number, brightness: number): void {
    let pixels: Int32Array | undefined;
    try {
        pixels = loader.getPixelsArgb(id, size, true, brightness);
    } catch {
        pixels = undefined;
    }
    if (!pixels) {
        w.u8(`${label}Present`, 0);
        return;
    }
    const bytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    w.u8(`${label}Present`, 1).i32(`${label}Len`, pixels.length).i32(`${label}Crc`, orig.crc32(bytes) | 0);
}

function recordFor(orig: Original, loader: TextureLoaderLike, id: number): GoldenEntry {
    const w = new Writer();
    const def = loader.definitions.get(id);
    w.u8("defPresent", def ? 1 : 0);
    if (def) {
        w.i32("averageHsl", def.averageHsl)
            .u8("opaque", def.opaque ? 1 : 0)
            .i32("spriteCount", def.spriteCount)
            .i32s("spriteIds", def.spriteIds)
            .i32s("transforms", def.transforms)
            .i32("animationDirection", def.animationDirection)
            .i32("animationSpeed", def.animationSpeed);
        if (def.spriteTypes) {
            w.u8("spriteTypesPresent", 1).i32s("spriteTypes", def.spriteTypes);
        } else {
            w.u8("spriteTypesPresent", 0);
        }
        if (def.unused) {
            w.u8("unusedPresent", 1).i32s("unused", def.unused);
        } else {
            w.u8("unusedPresent", 0);
        }
    }
    w.i32("textureIndex", loader.getTextureIndex(id));
    w.u8("isSd", loader.isSd(id) ? 1 : 0);
    w.u8("isTransparent", loader.isTransparent(id) ? 1 : 0);
    w.i32("averageHslAnswer", loader.getAverageHsl(id));
    w.i32("frameCount", loader.getFrameCount(id));
    const material = loader.getMaterial(id);
    w.f64("animU", material.animU)
        .f64("animV", material.animV)
        .f64("alphaCutOff", material.alphaCutOff)
        .i32("materialFrameCount", material.frameCount)
        .i32("animSpeed", material.animSpeed);
    const uv = loader.getAnimationUv(id);
    w.f64("uvU", uv[0]).f64("uvV", uv[1]);
    let small: boolean | undefined;
    try {
        small = loader.isSmall(id);
    } catch {
        small = undefined;
    }
    if (small === undefined) {
        w.u8("isSmallPresent", 0);
    } else {
        w.u8("isSmallPresent", 1).u8("isSmall", small ? 1 : 0);
    }
    pixelBlock(w, "pixels128", orig, loader, id, 128, 1.0);
    pixelBlock(w, "pixels64", orig, loader, id, 64, 1.0);
    pixelBlock(w, "pixels128dim", orig, loader, id, 128, 0.8);
    return { id: String(id), writer: w };
}

async function entries(): Promise<GoldenEntry[]> {
    const orig = await loadOriginal(cacheDir());
    const loader = orig.SpriteTextureLoader.load(orig.system.getIndex(9), orig.system.getIndex(8), true);
    const out: GoldenEntry[] = [];
    const idsWriter = new Writer().i32s("textureIds", loader.getTextureIds());
    out.push({ id: "__ids", writer: idsWriter });
    for (const id of loader.getTextureIds()) out.push(recordFor(orig, loader, id));
    return out;
}

async function generate(): Promise<GoldenEntry[]> {
    return entries();
}

async function generateOne(id: string): Promise<GoldenEntry | undefined> {
    const all = await entries();
    return all.find((e) => e.id === id);
}

const driver: GoldenDriver = { name: "textures", generate, generateOne };
export default driver;
