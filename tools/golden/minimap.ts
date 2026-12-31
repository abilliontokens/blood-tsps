// Golden "minimap": for several map squares and every floor, the Blood
// MinimapImageRenderer must produce the original's flat minimap picture
// (4px/tile), terrain packing, and wall/sprite placements. Scenes are the
// metadata-only builds (LocLoadType.NO_MODELS) over a 76x76 window with a
// 6-tile border, matching tsps/client/tests/minimap-floors.test.ts.
// Record id is "minimap/<mapX>/<mapY>/<level>"; fields in order: mapX i32,
// mapY i32, level i32, width i32, height i32, pixels i32[], terrain i32[],
// walls bytes, sprites i32[].
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Writer, cacheDir, tspsDir, type GoldenDriver, type GoldenEntry } from "./lib";

interface CacheInfoLike {
    name: string;
    game: string;
    environment: string;
    revision: number;
    timestamp: string;
    size: number;
}

interface MinimapRendererLike {
    renderMinimap(scene: unknown, level: number): Int32Array;
    renderTerrain(scene: unknown, level: number, border: number): Uint32Array;
    collectPlacements(scene: unknown, level: number, border: number): { walls: Uint8Array; sprites: Int16Array };
}

interface SceneBuilderLike {
    buildScene(baseX: number, baseY: number, sizeX: number, sizeY: number, smooth: boolean, locLoadType: number): unknown;
}

interface MinimapOriginal {
    builder: SceneBuilderLike;
    noModels: number;
    renderer: MinimapRendererLike;
}

const SQUARES: [number, number][] = [
    [50, 50],
    [48, 52],
    [32, 32],
];
const BORDER = 6;
const SIZE = 76;

async function loadOriginal(dir: string): Promise<MinimapOriginal> {
    const client = path.join(tspsDir(), "client");
    const importFrom = async (rel: string) => import(pathToFileURL(path.join(client, rel)).href);
    const infos = JSON.parse(await readFile(path.join(tspsDir(), "server/caches/caches.json"), "utf8")) as CacheInfoLike[];
    const name = path.basename(dir);
    const info = infos.find((c) => c.name === name) ?? infos[infos.length - 1];
    const names = (await readdir(dir)).filter((n) => n.startsWith("main_file_cache."));
    const files = new Map<string, ArrayBuffer>();
    for (const n of names) {
        const buf = await readFile(path.join(dir, n));
        files.set(n, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
    }
    const xteasRaw = JSON.parse(await readFile(path.join(dir, "keys.json"), "utf8")) as Record<string, number[]>;
    const xteas = new Map<number, number[]>(Object.entries(xteasRaw).map(([k, v]) => [parseInt(k), v]));
    const cacheFilesMod = (await importFrom("rs/cache/CacheFiles.ts")) as { CacheFiles: new (files: Map<string, ArrayBuffer>) => unknown };
    const cacheSystemMod = (await importFrom("rs/cache/CacheSystem.ts")) as {
        CacheSystem: { fromFiles(info: CacheInfoLike, files: unknown): unknown };
    };
    const factoryMod = (await importFrom("rs/cache/loader/CacheLoaderFactory.ts")) as {
        getCacheLoaderFactory(info: CacheInfoLike, system: unknown): {
            getLocTypeLoader(): unknown;
            getTextureLoader(): unknown;
            getModelLoader(): unknown;
            getSeqTypeLoader(): unknown;
            getSeqFrameLoader(): unknown;
            getSkeletalSeqLoader(): unknown;
            getMapFileLoader(): unknown;
            getUnderlayTypeLoader(): unknown;
            getOverlayTypeLoader(): unknown;
            getMapScenes(): unknown[];
        };
    };
    const locModelLoaderMod = (await importFrom("rs/config/loctype/LocModelLoader.ts")) as {
        LocModelLoader: new (locTypeLoader: unknown, modelLoader: unknown, textureLoader: unknown, seqTypeLoader: unknown, seqFrameLoader: unknown, skeletalSeqLoader: unknown) => unknown;
    };
    const sceneBuilderMod = (await importFrom("rs/scene/SceneBuilder.ts")) as {
        SceneBuilder: new (info: CacheInfoLike, mapFileLoader: unknown, underlay: unknown, overlay: unknown, locTypes: unknown, locModels: unknown, xteas: Map<number, number[]>) => SceneBuilderLike;
        LocLoadType: { NO_MODELS: number };
    };
    const minimapMod = (await importFrom("rs/map/MinimapImageRenderer.ts")) as {
        MinimapImageRenderer: new (locTypeLoader: unknown, mapScenes: unknown[]) => MinimapRendererLike;
    };
    const cacheSystem = cacheSystemMod.CacheSystem.fromFiles(info, new cacheFilesMod.CacheFiles(files));
    const factory = factoryMod.getCacheLoaderFactory(info, cacheSystem);
    const locTypeLoader = factory.getLocTypeLoader();
    const locModelLoader = new locModelLoaderMod.LocModelLoader(
        locTypeLoader,
        factory.getModelLoader(),
        factory.getTextureLoader(),
        factory.getSeqTypeLoader(),
        factory.getSeqFrameLoader(),
        factory.getSkeletalSeqLoader(),
    );
    const builder = new sceneBuilderMod.SceneBuilder(
        info,
        factory.getMapFileLoader(),
        factory.getUnderlayTypeLoader(),
        factory.getOverlayTypeLoader(),
        locTypeLoader,
        locModelLoader,
        xteas,
    );
    const renderer = new minimapMod.MinimapImageRenderer(locTypeLoader, factory.getMapScenes());
    return { builder, noModels: sceneBuilderMod.LocLoadType.NO_MODELS, renderer };
}

function recordFor(orig: MinimapOriginal, mapX: number, mapY: number, level: number): GoldenEntry {
    const scene = orig.builder.buildScene(mapX * 64 - BORDER, mapY * 64 - BORDER, SIZE, SIZE, true, orig.noModels);
    const pixels = orig.renderer.renderMinimap(scene, level);
    const terrain = orig.renderer.renderTerrain(scene, level, BORDER);
    const placements = orig.renderer.collectPlacements(scene, level, BORDER);
    const writer = new Writer()
        .i32("map_x", mapX)
        .i32("map_y", mapY)
        .i32("level", level)
        .i32("width", SIZE * 4)
        .i32("height", SIZE * 4)
        .i32s("pixels", pixels)
        .i32s("terrain", Array.from(terrain, (v) => v | 0))
        .bytes("walls", placements.walls)
        .i32s("sprites", Array.from(placements.sprites));
    return { id: `minimap/${mapX}/${mapY}/${level}`, writer };
}

async function generate(): Promise<GoldenEntry[]> {
    const orig = await loadOriginal(cacheDir());
    const entries: GoldenEntry[] = [];
    for (const [mapX, mapY] of SQUARES) {
        for (let level = 0; level < 4; level++) {
            entries.push(recordFor(orig, mapX, mapY, level));
        }
    }
    return entries;
}

async function generateOne(id: string): Promise<GoldenEntry | undefined> {
    const m = /^minimap\/(\d+)\/(\d+)\/(\d)$/.exec(id);
    if (!m) return undefined;
    const orig = await loadOriginal(cacheDir());
    return recordFor(orig, Number(m[1]), Number(m[2]), Number(m[3]));
}

const driver: GoldenDriver = { name: "minimap", generate, generateOne };
export default driver;
