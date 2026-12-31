// Golden "fonts": for every archive id in the font index (13), the decoded
// BitmapFont the original tryLoad produces: metrics, glyph bearings/sizes,
// kerning table, per-glyph pixel planes (length + CRC32), the shared
// palette, then measure() over fixed samples and breakTextLines() at two
// widths (icon widths undefined). One record per font id ("<id>"); field
// order is the schema shared with pkg/tsps/golden/fonts_tests.blood.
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

const MEASURE_SAMPLES: string[] = [
    "Hello, world!",
    "The quick brown fox jumps over the lazy dog 0123456789",
    "<col=ff0000>Red</col> and plain",
    "café € \u00a0nbsp",
    "Willi ams Ii",
    "",
];

const BREAK_SAMPLES: string[] = [
    "aa bb cc dd ee ff gg",
    "aaaa-bbbb-cc",
    "<col=ff0000>aa bb</col> cc",
    "a<br>b",
    "x-<nbh>yy zz",
    "ab<img=1>cd ef",
];

const BREAK_WIDTHS: number[] = [100, 8];

interface FontLike {
    advances: number[];
    leftBearings: number[];
    topBearings: number[];
    widths: number[];
    heights: number[];
    ascent: number;
    lineHeight: number;
    maxAscent: number;
    maxDescent: number;
    glyphPixels: (Uint8Array | undefined)[];
    glyphPalettes?: Int32Array;
    kerning?: Int8Array;
    measure(text: string): number;
}

interface FontIndexLike {
    getArchiveIds(): Int32Array;
}

interface Original {
    system: { getIndex(id: number): FontIndexLike };
    BitmapFont: { tryLoad(system: unknown, fontId: number): FontLike | undefined };
    breakTextLines(text: string, maxWidth: number, metrics: LineBreakMetrics): string[];
    crc32(data: Uint8Array): number;
}

interface LineBreakMetrics {
    advance(ch: number): number;
    kerning(prev: number, ch: number): number;
    iconWidth(id: number): number | undefined;
}

async function loadOriginal(dir: string): Promise<Original> {
    const client = path.join(tspsDir(), "client");
    const importFrom = async (rel: string) =>
        import(pathToFileURL(path.join(client, rel)).href);
    const csMod = (await importFrom("rs/cache/CacheSystem.ts")) as {
        CacheSystem: { fromFiles(info: typeof INFO, files: { files: Map<string, ArrayBuffer> }): Original["system"] };
    };
    const fontMod = (await importFrom("rs/font/BitmapFont.ts")) as { BitmapFont: Original["BitmapFont"] };
    const breakMod = (await importFrom("rs/font/breakTextLines.ts")) as { breakTextLines: Original["breakTextLines"] };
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
    return { system, BitmapFont: fontMod.BitmapFont, breakTextLines: breakMod.breakTextLines, crc32: crcMod.crc32 };
}

function recordFor(orig: Original, id: number): GoldenEntry {
    const w = new Writer();
    const font = orig.BitmapFont.tryLoad(orig.system, id);
    if (!font) {
        w.u8("present", 0);
        return { id: String(id), writer: w };
    }
    w.u8("present", 1);
    w.i32("ascent", font.ascent)
        .i32("lineHeight", font.lineHeight)
        .i32("maxAscent", font.maxAscent)
        .i32("maxDescent", font.maxDescent);
    w.i32s("advances", font.advances)
        .i32s("leftBearings", font.leftBearings)
        .i32s("topBearings", font.topBearings)
        .i32s("widths", font.widths)
        .i32s("heights", font.heights);
    w.i32s("palette", font.glyphPalettes ? Array.from(font.glyphPalettes) : []);
    if (font.kerning) {
        w.u8("kerningPresent", 1).bytes(
            "kerning",
            new Uint8Array(font.kerning.buffer, font.kerning.byteOffset, font.kerning.byteLength),
        );
    } else {
        w.u8("kerningPresent", 0);
    }
    for (let g = 0; g < 256; g++) {
        const gp = font.glyphPixels[g];
        if (gp) {
            w.u8("glyphPresent", 1).i32("glyphLen", gp.length).i32("glyphCrc", orig.crc32(gp) | 0);
        } else {
            w.u8("glyphPresent", 0);
        }
    }
    w.i32("measureCount", MEASURE_SAMPLES.length);
    for (const s of MEASURE_SAMPLES) w.i32("measure", font.measure(s));
    const metrics: LineBreakMetrics = {
        advance: (ch) => font.advances[ch] || font.widths[ch] || 0,
        kerning: (prev, ch) => font.kerning?.[(prev << 8) + ch] || 0,
        iconWidth: () => undefined,
    };
    w.i32("breakWidthCount", BREAK_WIDTHS.length);
    for (const width of BREAK_WIDTHS) {
        for (const s of BREAK_SAMPLES) {
            const lines = orig.breakTextLines(s, width, metrics);
            w.i32("lineCount", lines.length);
            for (const line of lines) w.str("line", line);
        }
    }
    return { id: String(id), writer: w };
}

async function generate(): Promise<GoldenEntry[]> {
    const orig = await loadOriginal(cacheDir());
    const fontIndex = orig.system.getIndex(13);
    return Array.from(fontIndex.getArchiveIds()).map((id) => recordFor(orig, id));
}

async function generateOne(id: string): Promise<GoldenEntry | undefined> {
    if (!/^\d+$/.test(id)) return undefined;
    const orig = await loadOriginal(cacheDir());
    return recordFor(orig, Number(id));
}

const driver: GoldenDriver = { name: "fonts", generate, generateOne };
export default driver;
