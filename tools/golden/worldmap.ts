// Golden "worldmap": rendered world map region images (RGBA pixels plus the
// region's icons) and the static+dynamic icon lists, for several areas and
// regions at pixels-per-tile 1, 2 and 4. Record ids:
// "worldmap/<areaId>/<regionX>/<regionY>/<ppt>" (loadTile) and
// "worldicons/<areaId>/<regionX>/<regionY>" (getIcons). Icon fields in
// order: local_x, local_y, element_id, category, sprite_id (i32s), then for
// world_map_visible (u8), name (str), text_color, text_size,
// horizontal_alignment, vertical_alignment, source_plane, source_x,
// source_y, display_plane, display_x, display_y (i32s): a u8 present flag
// followed by the value (0 / "" when absent).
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

interface RenderIconLike {
    localX: number;
    localY: number;
    elementId: number;
    category: number;
    spriteId: number;
    worldMapVisible?: boolean;
    name?: string;
    textColor?: number;
    textSize?: number;
    horizontalAlignment?: number;
    verticalAlignment?: number;
    sourcePlane?: number;
    sourceX?: number;
    sourceY?: number;
    displayPlane?: number;
    displayX?: number;
    displayY?: number;
}

interface RenderedTileLike {
    pixels: Uint8Array;
    width: number;
    height: number;
    icons: RenderIconLike[];
}

interface AreaLike {
    id: number;
    internalName: string;
    [key: string]: unknown;
}

interface WorldMapOriginal {
    renderer: {
        loadTile(area: AreaLike, mapX: number, mapY: number, pixelsPerTile: number): Promise<RenderedTileLike | undefined>;
        getIcons(area: AreaLike, mapX: number, mapY: number): RenderIconLike[] | undefined;
    };
    areas: AreaLike[];
}

const REGIONS: [number, number][] = [
    [50, 50],
    [48, 52],
    [29, 81],
    [32, 32],
];
const PPTS = [1, 2, 4];

async function loadOriginal(dir: string): Promise<WorldMapOriginal> {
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
    const cacheFilesMod = (await importFrom("rs/cache/CacheFiles.ts")) as { CacheFiles: new (files: Map<string, ArrayBuffer>) => unknown };
    const cacheSystemMod = (await importFrom("rs/cache/CacheSystem.ts")) as {
        CacheSystem: { fromFiles(info: CacheInfoLike, files: unknown): unknown };
        getIndex(id: number): { archiveExists(id: number): boolean; getArchive(id: number): unknown };
    };
    const indexTypeMod = (await importFrom("rs/cache/IndexType.ts")) as { IndexType: { DAT2: { configs: number } } };
    const configTypeMod = (await importFrom("rs/cache/ConfigType.ts")) as { ConfigType: { OSRS: { mapFunctions: number } } };
    const factoryMod = (await importFrom("rs/cache/loader/CacheLoaderFactory.ts")) as {
        getCacheLoaderFactory(info: CacheInfoLike, system: unknown): {
            getLocTypeLoader(): unknown;
            getTextureLoader(): unknown;
            getOverlayTypeLoader(): unknown;
            getMapScenes(): unknown[];
        };
    };
    const mapElementLoaderMod = (await importFrom("rs/config/meltype/MapElementTypeLoader.ts")) as {
        ArchiveMapElementTypeLoader: new (info: CacheInfoLike, archive: unknown) => unknown;
    };
    const rendererMod = (await importFrom("rs/map/WorldMapArchiveRenderer.ts")) as {
        WorldMapArchiveRenderer: new (options: Record<string, unknown>) => WorldMapOriginal["renderer"];
    };
    const areaMod = (await importFrom("rs/map/WorldMapArea.ts")) as {
        WorldMapState: { load(cacheSystem: unknown): { areasById: Map<number, AreaLike> } };
    };
    const cacheSystem = cacheSystemMod.CacheSystem.fromFiles(info, new cacheFilesMod.CacheFiles(files)) as {
        getIndex(id: number): { archiveExists(id: number): boolean; getArchive(id: number): unknown };
    };
    const factory = factoryMod.getCacheLoaderFactory(info, cacheSystem);
    const config = cacheSystem.getIndex(indexTypeMod.IndexType.DAT2.configs);
    const mapFunctions = configTypeMod.ConfigType.OSRS.mapFunctions;
    const renderer = new rendererMod.WorldMapArchiveRenderer({
        cacheSystem,
        locTypeLoader: factory.getLocTypeLoader(),
        mapElementTypeLoader: config.archiveExists(mapFunctions)
            ? new mapElementLoaderMod.ArchiveMapElementTypeLoader(info, config.getArchive(mapFunctions))
            : undefined,
        overlayTypeLoader: factory.getOverlayTypeLoader(),
        textureLoader: factory.getTextureLoader(),
        mapScenes: factory.getMapScenes(),
        varManager: undefined,
    });
    const state = areaMod.WorldMapState.load(cacheSystem);
    const areas = [...state.areasById.values()].sort((a, b) => a.id - b.id);
    return { renderer, areas };
}

function writeIcon(writer: Writer, icon: RenderIconLike): void {
    writer
        .i32("local_x", icon.localX | 0)
        .i32("local_y", icon.localY | 0)
        .i32("element_id", icon.elementId | 0)
        .i32("category", icon.category | 0)
        .i32("sprite_id", icon.spriteId | 0);
    const optionalNumber = (label: string, value: number | undefined) => {
        writer.u8(`has_${label}`, value === undefined ? 0 : 1).i32(label, value === undefined ? 0 : value | 0);
    };
    writer.u8("has_world_map_visible", icon.worldMapVisible === undefined ? 0 : 1);
    writer.u8("world_map_visible", icon.worldMapVisible ? 1 : 0);
    writer.u8("has_name", icon.name === undefined ? 0 : 1);
    writer.str("name", icon.name ?? "");
    optionalNumber("text_color", icon.textColor);
    optionalNumber("text_size", icon.textSize);
    optionalNumber("horizontal_alignment", icon.horizontalAlignment);
    optionalNumber("vertical_alignment", icon.verticalAlignment);
    optionalNumber("source_plane", icon.sourcePlane);
    optionalNumber("source_x", icon.sourceX);
    optionalNumber("source_y", icon.sourceY);
    optionalNumber("display_plane", icon.displayPlane);
    optionalNumber("display_x", icon.displayX);
    optionalNumber("display_y", icon.displayY);
}

async function tileRecord(orig: WorldMapOriginal, area: AreaLike, regionX: number, regionY: number, ppt: number): Promise<GoldenEntry | undefined> {
    const tile = await orig.renderer.loadTile(area, regionX, regionY, ppt);
    if (!tile) return undefined;
    const writer = new Writer()
        .i32("area_id", area.id | 0)
        .i32("region_x", regionX)
        .i32("region_y", regionY)
        .i32("pixels_per_tile", ppt)
        .bytes("pixels", tile.pixels)
        .i32("width", tile.width | 0)
        .i32("height", tile.height | 0)
        .i32("icon_count", tile.icons.length);
    for (const icon of tile.icons) {
        writeIcon(writer, icon);
    }
    return { id: `worldmap/${area.id}/${regionX}/${regionY}/${ppt}`, writer };
}

function iconsRecord(orig: WorldMapOriginal, area: AreaLike, regionX: number, regionY: number): GoldenEntry | undefined {
    const icons = orig.renderer.getIcons(area, regionX, regionY);
    if (!icons) return undefined;
    const writer = new Writer()
        .i32("area_id", area.id | 0)
        .i32("region_x", regionX)
        .i32("region_y", regionY)
        .i32("icon_count", icons.length);
    for (const icon of icons) {
        writeIcon(writer, icon);
    }
    return { id: `worldicons/${area.id}/${regionX}/${regionY}`, writer };
}

async function generate(): Promise<GoldenEntry[]> {
    const orig = await loadOriginal(cacheDir());
    const entries: GoldenEntry[] = [];
    for (const area of orig.areas) {
        for (const [regionX, regionY] of REGIONS) {
            const icons = iconsRecord(orig, area, regionX, regionY);
            if (icons) entries.push(icons);
            for (const ppt of PPTS) {
                const tile = await tileRecord(orig, area, regionX, regionY, ppt);
                if (tile) entries.push(tile);
            }
        }
    }
    return entries;
}

async function generateOne(id: string): Promise<GoldenEntry | undefined> {
    const tileMatch = /^worldmap\/(\d+)\/(\d+)\/(\d+)\/(\d)$/.exec(id);
    const iconsMatch = /^worldicons\/(\d+)\/(\d+)\/(\d+)$/.exec(id);
    if (!tileMatch && !iconsMatch) return undefined;
    const orig = await loadOriginal(cacheDir());
    if (tileMatch) {
        const area = orig.areas.find((a) => a.id === Number(tileMatch[1]));
        if (!area) return undefined;
        return tileRecord(orig, area, Number(tileMatch[2]), Number(tileMatch[3]), Number(tileMatch[4]));
    }
    const area = orig.areas.find((a) => a.id === Number(iconsMatch![1]));
    if (!area) return undefined;
    return iconsRecord(orig, area, Number(iconsMatch![2]), Number(iconsMatch![3]));
}

const driver: GoldenDriver = { name: "worldmap", generate, generateOne };
export default driver;
